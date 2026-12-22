// Planner v2: scope first, then requirements and the task graph, in one planner session.
//   Stage 1 (scope): restate the goal, name the domain, use or write a domain brief, list features by priority,
//                    and ask the questions that change the build (each with a recommended option).
//   Stage 2 (plan):  given the answers, numbered testable requirements, assumptions, out of scope, risks,
//                    cross-task contracts, and the task graph with `covers` on every task.
// Code checks both stages and sends problems back (up to 3 tries each), like the original planner.
// The know-how lives in skills/plan/*.md (markdown, editable); this file only drives and checks.

import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { extractJson, validate, ancestors, orderProblems, type Graph, type Task } from "./graph";
import type { Backend, Session, Turn } from "./opencode";
import { guideKinds } from "./guides";

export const PRIORITIES = ["must", "should", "could", "wont"] as const;
// `ui`: a script drives the running product (keys, clicks, requests). Older plans call it `playtest`; still accepted.
export const CHECKS = ["unit", "ui", "playtest", "screenshot", "build", "manual"] as const;

export interface Feature { name: string; priority: (typeof PRIORITIES)[number]; reason: string }
export interface Question { id: string; question: string; why: string; options: string[]; recommended: string }
export interface Scope {
  goal: string; domain: string; domain_slug: string; kind?: string; brief?: string;
  features: Feature[]; questions: Question[];
}
export interface Requirement { id: string; text: string; priority: "must" | "should" | "could"; check: (typeof CHECKS)[number] }
export interface Contract { name: string; owner: string; users: string[]; text: string }
export interface PlanDoc {
  summary: string; test_command: string;
  requirements: Requirement[]; pitfalls?: string[]; assumptions: string[]; out_of_scope: string[]; risks: string[]; contracts: Contract[];
  tasks: (Task & { covers: string[] })[];
}
export interface PlanResult { scope: Scope; answers: Record<string, string>; plan: PlanDoc; graph: Graph; markdown: string; briefPath?: string; briefText?: string }

export interface PlannerOptions {
  backend: Backend;
  agent?: string;                       // the planner's OpenCode agent (default planner-local; cli.ts plan --agent)
  model?: string;                       // its model entry, for an effort level (default the agent's own; cli.ts plan --model)
  root: string;                         // project directory
  request: string;
  testCommand: string;
  repoMap: string;
  skillsDir: string;                    // harness skills folder (plan/*.md, domains/*.md)
  answers?: Record<string, string>;     // operator answers by question id; missing ones use the recommendation
  lenient?: boolean;                    // continuous mode: only task ids, goals and order are checked; the rest is a warning
  turn: (s: Session, text: string) => Promise<Turn>;
  say?: (line: string) => void;
  event?: (kind: string, data: Record<string, unknown>) => void;
}

/** The planner's agent when none is chosen: the local model (plan 2026-12-12-agent-chains). */
export const PLANNER_AGENT = "planner-local";

const SLUG = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const RID = /^R[0-9]{1,2}$/;

// ------------------------------------------------------------------ checks (messages are written for the model)
export function validateScope(s: any, briefExists: (slug: string) => boolean): string[] {
  const e: string[] = [];
  if (typeof s !== "object" || s === null || Array.isArray(s)) return ["the reply must be one JSON object"];
  for (const k of Object.keys(s)) if (!["goal", "domain", "domain_slug", "kind", "brief", "features", "questions"].includes(k)) e.push(`unknown key "${k}"`);
  if (typeof s.goal !== "string" || s.goal.trim().length < 15) e.push("goal must restate the request in one sentence");
  if (typeof s.domain !== "string" || s.domain.trim().length < 3) e.push("domain must name the kind of product");
  if (typeof s.domain_slug !== "string" || !SLUG.test(s.domain_slug)) e.push("domain_slug must be lowercase words joined by hyphens, like booking-web-app");
  else if (!briefExists(s.domain_slug) && (typeof s.brief !== "string" || s.brief.trim().length < 400))
    e.push(`there is no brief for "${s.domain_slug}" yet: include "brief" (markdown, at least a few paragraphs: main job, features by group, pitfalls, quality bar, how each is checked)`);
  if (!Array.isArray(s.features) || s.features.length < 5) e.push("features must list at least 5 features from the brief");
  else s.features.forEach((f: any, i: number) => {
    if (typeof f?.name !== "string" || !f.name.trim()) e.push(`feature ${i + 1}: name missing`);
    if (!PRIORITIES.includes(f?.priority)) e.push(`feature ${f?.name ?? i + 1}: priority must be one of ${PRIORITIES.join(", ")}`);
    if (typeof f?.reason !== "string" || !f.reason.trim()) e.push(`feature ${f?.name ?? i + 1}: give a one-line reason`);
  });
  e.push(...validateQuestions(s.questions, 6, []));
  return e;
}

// Questions for the operator: at most `max`, ids q1, q2, ... not already taken, each with why it matters, 2 to 4
// options and a recommended option copied exactly.
export function validateQuestions(list: any, max: number, taken: string[]): string[] {
  const e: string[] = [];
  if (!Array.isArray(list) || list.length > max) return [`questions must be a list of 0 to ${max} questions`];
  const ids = new Set<string>(taken);
  list.forEach((q: any, i: number) => {
    const w = `question ${q?.id ?? i + 1}`;
    for (const k of Object.keys(q ?? {})) if (!["id", "question", "why", "options", "recommended"].includes(k)) e.push(`${w}: unknown key "${k}"`);
    if (typeof q?.id !== "string" || !/^q[0-9]{1,2}$/.test(q.id) || ids.has(q.id)) e.push(`${w}: id must be q1, q2, ..., unique${taken.length ? ` and not one of ${taken.join(", ")}` : ""}`);
    ids.add(q?.id);
    if (typeof q?.question !== "string" || q.question.trim().length < 10) e.push(`${w}: question text missing`);
    if (typeof q?.why !== "string" || q.why.trim().length < 8) e.push(`${w}: "why" must say in one line what changes in the build depending on the answer`);
    if (!Array.isArray(q?.options) || q.options.length < 2 || q.options.length > 4 || q.options.some((o: any) => typeof o !== "string" || !o.trim())) e.push(`${w}: options must be 2 to 4 strings`);
    else if (!q.options.includes(q.recommended)) e.push(`${w}: recommended must be exactly one of its options (copy the text)`);
  });
  return e;
}

// Mechanical repairs, made before the checks so the planner is not asked again for them (round 2 of the plan bench:
// 5 of 8 plans were sent back only for these). A link is added only when it cannot create a cycle. Returns notes.
export function repairPlan(p: any): string[] {
  const notes: string[] = [];
  if (!p || !Array.isArray(p.tasks) || p.tasks.some((t: any) => typeof t?.id !== "string")) return notes;
  const by = new Map<string, any>(p.tasks.map((t: any) => [t.id, t]));
  for (const t of p.tasks) if (!Array.isArray(t.depends_on)) return notes;
  const reaches = (a: string, b: string): boolean => {          // does a depend on b, directly or not?
    const seen = new Set<string>(), stack = [...(by.get(a)?.depends_on ?? [])];
    while (stack.length) { const x = stack.pop(); if (x === b) return true; if (seen.has(x) || !by.has(x)) continue; seen.add(x); stack.push(...by.get(x).depends_on); }
    return false;
  };
  const link = (from: string, to: string, why: string) => {
    if (from === to || reaches(from, to) || reaches(to, from)) return;
    by.get(from).depends_on.push(to);
    notes.push(`${from} now depends on ${to} (${why})`);
  };
  for (const c of Array.isArray(p.contracts) ? p.contracts : []) {
    if (!by.has(c?.owner) || !Array.isArray(c?.users)) continue;
    for (const u of c.users) if (by.has(u)) link(u, c.owner, `it uses "${c.name}"`);
  }
  const norm = (f: unknown) => String(f).replace(/\\/g, "/").replace(/^\.\//, "").toLowerCase();
  for (let i = 0; i < p.tasks.length; i++) for (let j = i + 1; j < p.tasks.length; j++) {
    const a = p.tasks[i], b = p.tasks[j];
    if (!Array.isArray(a.writes) || !Array.isArray(b.writes)) continue;
    const shared = a.writes.map(norm).filter((w: string) => b.writes.map(norm).includes(w));
    if (shared.length) link(b.id, a.id, `both write ${shared.join(", ")}`);
  }
  // The setup task often lists no requirement; it delivers the build/start requirement.
  const buildReq = Array.isArray(p.requirements) ? p.requirements.find((r: any) => r?.check === "build" && typeof r?.id === "string") : undefined;
  for (const t of p.tasks) if (!t.depends_on.length && Array.isArray(t.covers) && !t.covers.length && buildReq) { t.covers.push(buildReq.id); notes.push(`${t.id} covers ${buildReq.id} (the setup task)`); }
  return notes;
}

/** Continuous mode (governing rule 2): a plan is usable when its tasks have ids, goals and a valid order. Missing
 *  lists are filled in; everything validatePlan would say beyond that comes back as warnings, not problems. */
export function validatePlanLenient(p: any): { problems: string[]; warnings: string[] } {
  if (typeof p !== "object" || p === null || Array.isArray(p)) return { problems: ["the reply must be one JSON object"], warnings: [] };
  if (!Array.isArray(p.tasks) || !p.tasks.length) return { problems: ["tasks must be a list of at least one task"], warnings: [] };
  const problems: string[] = [], ids = new Set<string>();
  p.tasks.forEach((t: any, i: number) => {
    if (typeof t !== "object" || t === null) return void problems.push(`task ${i + 1} must be an object`);
    if (typeof t.id !== "string" || !t.id.trim() || ids.has(t.id)) problems.push(`task ${t.id ?? i + 1}: needs a unique id`);
    ids.add(t.id);
    if (typeof t.goal !== "string" || !t.goal.trim()) problems.push(`task ${t.id ?? i + 1}: needs a goal`);
    for (const k of ["reads", "writes", "tests", "depends_on", "covers"]) if (!Array.isArray(t[k])) t[k] = [];
    if (typeof t.done_when !== "string" || !t.done_when.trim()) t.done_when = "none";
  });
  if (!problems.length) problems.push(...orderProblems(p.tasks));
  for (const k of ["requirements", "pitfalls", "assumptions", "out_of_scope", "risks", "contracts"]) if (!Array.isArray(p[k])) p[k] = [];
  if (typeof p.summary !== "string" || !p.summary.trim()) p.summary = String(p.tasks[0]?.goal ?? "the request");
  if (typeof p.test_command !== "string" || !p.test_command.trim()) p.test_command = "none";
  // The strict task-card checks do not apply to a milestone plan (v3 Part A: outcomes, no files): no warnings for it.
  const warnings = problems.length || p.tasks.some((t: any) => t.outcome) ? [] : validatePlan(p);
  return { problems, warnings };
}

export function validatePlan(p: any): string[] {
  const e: string[] = [];
  if (typeof p !== "object" || p === null || Array.isArray(p)) return ["the reply must be one JSON object"];
  const keys = ["summary", "test_command", "requirements", "assumptions", "out_of_scope", "risks", "contracts", "tasks"];
  for (const k of Object.keys(p)) if (!keys.includes(k)) e.push(`unknown top-level key "${k}"`);
  const rids = new Set<string>();
  if (!Array.isArray(p.requirements) || p.requirements.length < 1 || p.requirements.length > 30) e.push("requirements must be a list of 1 to 30 requirements");
  else p.requirements.forEach((r: any, i: number) => {
    const w = `requirement ${r?.id ?? i + 1}`;
    if (typeof r?.id !== "string" || !RID.test(r.id) || rids.has(r.id)) e.push(`${w}: id must be R1, R2, ... and unique`);
    rids.add(r?.id);
    if (typeof r?.text !== "string" || r.text.trim().length < 10) e.push(`${w}: text must say what the user can do or see`);
    if (!["must", "should", "could"].includes(r?.priority)) e.push(`${w}: priority must be must, should or could`);
    if (!CHECKS.includes(r?.check)) e.push(`${w}: check must be one of ${CHECKS.join(", ")}`);
  });
  for (const k of ["assumptions", "out_of_scope", "risks"]) if (!Array.isArray(p[k]) || p[k].some((x: any) => typeof x !== "string")) e.push(`${k} must be a list of strings`);
  if (!Array.isArray(p.contracts)) e.push("contracts must be a list (empty if tasks share nothing)");
  // The task graph itself: the existing checks, with `covers` allowed on tasks.
  const graph = { summary: p.summary, test_command: p.test_command, tasks: Array.isArray(p.tasks) ? p.tasks.map(({ covers, ...t }: any) => t) : p.tasks };
  const ge = validate(graph);
  e.push(...ge);
  if (ge.length || !Array.isArray(p.tasks)) return e;
  const tids = new Set(p.tasks.map((t: any) => t.id));
  const covered = new Set<string>();
  for (const t of p.tasks) {
    if (!Array.isArray(t.covers) || !t.covers.length) { e.push(`task ${t.id}: covers must list the requirement ids it delivers`); continue; }
    for (const r of t.covers) { if (!rids.has(r)) e.push(`task ${t.id}: covers unknown requirement ${r}`); else covered.add(r); }
  }
  for (const r of p.requirements ?? []) if (r?.priority === "must" && !covered.has(r.id)) e.push(`requirement ${r.id} is a must but no task covers it`);
  if (Array.isArray(p.contracts)) {
    const before = ancestors(p.tasks);
    p.contracts.forEach((c: any, i: number) => {
      const w = `contract ${c?.name ?? i + 1}`;
      if (typeof c?.name !== "string" || typeof c?.text !== "string" || c.text.trim().length < 10) e.push(`${w}: needs a name and text saying exactly what is shared`);
      if (!tids.has(c?.owner)) e.push(`${w}: owner must be the task id that creates it`);
      if (!Array.isArray(c?.users) || !c.users.length || c.users.some((u: any) => !tids.has(u))) e.push(`${w}: users must list the task ids that use it`);
      else if (tids.has(c?.owner)) for (const u of c.users) if (u !== c.owner && !before.get(u)!.has(c.owner)) e.push(`${w}: task ${u} uses it, so ${u} must depend (directly or not) on ${c.owner}`);
    });
  }
  return e;
}

// ------------------------------------------------------------------ domain briefs
function briefFiles(dir: string): { slug: string; path: string; draft: boolean; title: string }[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((n) => n.endsWith(".md")).map((n) => {
    const draft = n.endsWith(".draft.md"), slug = n.replace(/(\.draft)?\.md$/, ""), path = join(dir, n);
    const title = (readFileSync(path, "utf8").split("\n").find((l) => l.trim()) ?? slug).replace(/^#+\s*/, "").slice(0, 100);
    return { slug, path, draft, title };
  });
}

// ------------------------------------------------------------------ rendering
export function renderPlan(r: { scope: Scope; answers: Record<string, string>; plan: PlanDoc; request: string }): string {
  const { scope: s, plan: p } = r;
  const L: string[] = [`# Plan: ${p.summary}`, "", `**Request:** ${r.request}`, "", `**Goal:** ${s.goal}`, "", `**Domain:** ${s.domain}`, ""];
  L.push("## Features", "", "| Feature | Priority | Why |", "|---|---|---|", ...s.features.map((f) => `| ${f.name} | ${f.priority} | ${f.reason} |`), "");
  if (s.questions.length) {
    L.push("## Questions", "");
    for (const q of s.questions) L.push(`- **${q.id}. ${q.question}** Options: ${q.options.join(" / ")}. Answer: **${r.answers[q.id]}**${r.answers[q.id] === q.recommended ? " (recommended)" : ""}`);
    L.push("");
  }
  const withCheck = p.requirements.some((x) => x.check);
  L.push("## Requirements", "", withCheck ? "| Id | Requirement | Priority | Check |" : "| Id | Requirement | Priority |", withCheck ? "|---|---|---|---|" : "|---|---|---|",
    ...p.requirements.map((x) => withCheck ? `| ${x.id} | ${x.text} | ${x.priority} | ${x.check} |` : `| ${x.id} | ${x.text} | ${x.priority} |`), "");
  const list = (title: string, xs: string[]) => { L.push(`## ${title}`, "", ...(xs.length ? xs.map((x) => `- ${x}`) : ["- none"]), ""); };
  if (p.pitfalls?.length) list("Pitfalls to avoid", p.pitfalls);
  list("Assumptions", p.assumptions); list("Out of scope", p.out_of_scope); list("Risks", p.risks);
  if (p.contracts.length) L.push("## Contracts between tasks", "", ...p.contracts.map((c) => `- **${c.name}** (made by ${c.owner}, used by ${c.users.join(", ")}): ${c.text}`), "");
  L.push(p.tasks.some((t: any) => t.outcome) ? "## Milestones" : "## Tasks", "");
  for (const t of p.tasks) {
    const after = t.depends_on.length ? ` (after ${t.depends_on.join(", ")})` : "";
    if ((t as any).outcome) L.push(`- [ ] **${t.id}**${after}: ${t.goal} _Done when ${String((t as any).outcome).replace(/^done when /i, "")}. Covers ${t.covers.join(", ")}._`);
    else L.push(`- [ ] **${t.id}**${after}: ${t.goal} _Covers ${t.covers.join(", ")}. Writes ${t.writes.join(", ")}. Check: \`${t.done_when}\`._`);
  }
  return L.join("\n") + "\n";
}

// ------------------------------------------------------------------ the two stages
export const SCOPE_SHAPE = `{
  "goal": "the request restated in one sentence",
  "domain": "the kind of product, e.g. web app for booking rooms, command-line tool, library",
  "domain_slug": "booking-web-app",
  "kind": "which product guide fits: one of ${[...guideKinds(), "none"].join(", ")}; none if no guide fits",
  "brief": "markdown domain brief (only when no brief exists for this slug)",
  "features": [{ "name": "...", "priority": "must|should|could|wont", "reason": "one line" }],
  "questions": [{ "id": "q1", "question": "...", "why": "one line: what changes in the build depending on the answer", "options": ["...", "..."], "recommended": "one of the options, copied exactly" }]
}`;
// Continuous mode: no brief (plan 2026-12-09-planner-comments).
const SCOPE_SHAPE_CONTINUOUS = `{
  "goal": "the request restated in one sentence",
  "domain": "the kind of product, e.g. web app for booking rooms, command-line tool, library",
  "domain_slug": "booking-web-app",
  "kind": "which product guide fits: one of ${[...guideKinds(), "none"].join(", ")}; none if no guide fits",
  "features": [{ "name": "...", "priority": "must|should|could|wont", "reason": "one line" }],
  "questions": [{ "id": "q1", "question": "...", "why": "one line: what changes in the build depending on the answer", "options": ["...", "..."], "recommended": "one of the options, copied exactly" }]
}`;
const FOLLOWUP_SHAPE = `{
  "questions": [{ "id": "q7", "question": "...", "why": "one line: what changes in the build depending on the answer", "options": ["...", "..."], "recommended": "one of the options, copied exactly" }]
}`;
const PLAN_SHAPE = `{
  "summary": "one sentence describing the whole build",
  "test_command": "command that runs the whole fast test suite",
  "requirements": [{ "id": "R1", "text": "what the user can do or see", "priority": "must|should|could", "check": "unit|ui|screenshot|build|manual" }],
  "assumptions": ["every default you picked"],
  "out_of_scope": ["the won't list"],
  "risks": ["..."],
  "contracts": [{ "name": "booking record", "owner": "t2", "users": ["t5"], "text": "exact names, fields and meaning shared between the tasks" }],
  "tasks": [{ "id": "t1", "goal": "...", "covers": ["R1"], "reads": [], "writes": ["path"], "tests": ["path"], "depends_on": [], "done_when": "command" }]
}`;

async function ask<T>(o: PlannerOptions, s: Session, first: string, check: (x: any) => string[], stage: string): Promise<T> {
  let reply = await o.turn(s, first);
  for (let attempt = 1; attempt <= 3; attempt++) {
    let problems: string[], x: any = null;
    try { x = extractJson(reply.text); problems = check(x); } catch (err: any) { problems = [`could not read JSON: ${err.message}`]; }
    o.event?.(stage, { attempt, problems, finish: reply.finish, generated: reply.outputTokens, tools: reply.toolCalls });
    if (!problems.length) return x as T;
    if (attempt === 3) throw new Error(`the planner could not produce a valid ${stage}:\n- ${problems.join("\n- ")}`);
    o.say?.(`${stage}: ${problems.length} problem(s), asking the planner to fix them`);
    reply = await o.turn(s, `Your ${stage} JSON has these problems:\n- ${problems.join("\n- ")}\n\nReply with the corrected JSON block only.`);
  }
  throw new Error("unreachable");
}

export interface ScopeResult { scope: Scope; session: Session; briefText: string; briefPath?: string; briefIsNew: boolean }

// Stage 1: scope. Researches (or reuses) the domain brief and returns the questions for the operator.
export async function scopeStage(o: PlannerOptions): Promise<ScopeResult> {
  const domains = join(o.skillsDir, "domains");
  const briefs = briefFiles(domains);
  const briefExists = (slug: string) => briefs.some((b) => b.slug === slug);
  const session = await o.backend.createSession(o.root, o.agent ?? PLANNER_AGENT, "harness: planner", o.model);

  o.say?.("Scoping the request...");
  const briefList = briefs.length ? briefs.map((b) => `- ${b.slug}${b.draft ? " (draft)" : ""}: ${o.lenient ? b.title.replace(/[ \t]*\([^)]*\)[ \t]*$/, "") : b.title}`).join("\n") : "- none yet";
  const scope = await ask<Scope>(o, session, (o.lenient ? [
    "TURN 1 OF 2: SCOPE AND QUESTIONS. No plan yet.",
    `REQUEST:\n${o.request}`,
    `PROJECT:\n${o.repoMap || "(empty folder: a new product)"}`,
    FEATURES_RULE_CONTINUOUS,
    `Reply with one \`\`\`json block and nothing else, in this shape:\n\`\`\`json\n${SCOPE_SHAPE_CONTINUOUS}\n\`\`\``,
  ] : [
    "STAGE 1 OF 2: SCOPE. Do not plan tasks yet.",
    skillText(o, "scope.md"),
    `REQUEST:\n${o.request}`,
    `TEST COMMAND: ${o.testCommand}`,
    "OS: Windows, shell: PowerShell",
    `REPO MAP:\n${o.repoMap || "(empty project)"}`,
    `DOMAIN BRIEFS THAT EXIST (use the matching slug; its content is given to you in stage 2):\n${briefList}`,
    `Reply with one \`\`\`json block and nothing else, in this shape:\n\`\`\`json\n${SCOPE_SHAPE}\n\`\`\``,
  ]).filter(Boolean).join("\n\n"), (x) => validateScope(x, o.lenient ? () => true : briefExists), "scope");
  // No domain briefs in continuous mode (operator 2026-12-09: "Remove briefs completely between builds while we are
  // testing. Dont force it to write briefs either."): none is read, written, or passed on to the worker.
  if (o.lenient) return { scope: { ...scope, brief: undefined }, session, briefText: "", briefIsNew: false };

  // A new brief is saved as a draft for the operator to approve; an existing one (approved or draft) is reused.
  const existing = briefs.find((b) => b.slug === scope.domain_slug);
  if (existing) return { scope, session, briefText: readFileSync(existing.path, "utf8"), briefIsNew: false };
  if (!scope.brief) return { scope, session, briefText: "", briefIsNew: false };
  mkdirSync(domains, { recursive: true });
  const briefPath = join(domains, `${scope.domain_slug}.draft.md`);
  writeFileSync(briefPath, scope.brief.trim() + "\n");
  o.say?.(`Domain brief drafted: ${briefPath}`);
  return { scope, session, briefText: scope.brief, briefPath, briefIsNew: true };
}

// Round 2 of questions (only when the operator answered round 1): 0 to 3 questions that the answers unlocked.
// The planner gets everything again, so this works in a fresh session.
export async function followUpStage(o: PlannerOptions, sr: ScopeResult, answers: Record<string, string>): Promise<Question[]> {
  const taken = sr.scope.questions.map((q) => q.id);
  const answered = sr.scope.questions.map((q) => `- ${q.id} ${q.question} -> ${answers[q.id] ?? q.recommended}${answers[q.id] ? " (operator)" : " (recommended; operator accepted it)"}`);
  o.say?.("Checking what the answers unlocked...");
  const r = await ask<{ questions: Question[] }>(o, sr.session, [
    "FOLLOW-UP QUESTIONS (round 2, the last round). Do not plan tasks yet.",
    skillText(o, "followup.md"),
    `REQUEST:\n${o.request}`,
    `SCOPE YOU WROTE:\n${JSON.stringify({ ...sr.scope, brief: undefined }, null, 1)}`,
    sr.briefText ? `DOMAIN BRIEF (${sr.scope.domain_slug}):\n${sr.briefText}` : "",
    `ANSWERS SO FAR:\n${answered.join("\n")}`,
    `Reply with one \`\`\`json block and nothing else, in this shape (ids continue after ${taken.at(-1) ?? "q0"}; an empty list is a good answer):\n\`\`\`json\n${FOLLOWUP_SHAPE}\n\`\`\``,
  ].filter(Boolean).join("\n\n"), (x) => {
    if (!x || typeof x !== "object" || Array.isArray(x)) return ["reply with an object that has a questions list"];
    const extra = Object.keys(x).filter((k) => k !== "questions").map((k) => `unknown key "${k}"`);
    return [...extra, ...validateQuestions(x.questions, 3, taken)];
  }, "follow-up");
  return r.questions;
}

/** Continuous mode: one worker builds the tasks in order in one session, so the card rules for separate workers
 *  relax. This overrides the task rules in the planner's instructions (governing rules 1 and 2 of plan v2). */
/** Above this many tasks, a continuous-mode plan gets one note back about milestones (guidance, not a limit). */
export const MILESTONE_HINT = 5;   // operator 2026-12-07: fewer, bigger milestones (was 7)
export function planSizeNote(n: number): string {
  return [
    `Your plan has ${n} tasks. The guidance is a few milestones (usually 3 to ${MILESTONE_HINT}), each leaving the product runnable or usable, so problems show up early instead of at the last task.`,
    "Check your plan against that: merge tasks into milestones where it helps, and make sure the product can be run before the last task.",
    "If your plan is already right for this request, keep it and add one line to \"assumptions\" saying why.",
    "Reply with the complete plan as one ```json block and nothing else, in the same shape as before.",
  ].join("\n");
}

/** The plan check the harness makes, as one function (v3 Part B, step 3): the planner's enforced path and the
 *  verify_plan tool both call it. Mechanical repairs first (repairPlan mutates the plan), then the strict validator
 *  (phased) or the lenient one (continuous: problems block, warnings advise), and the size note continuous mode sends
 *  once when a plan has more than MILESTONE_HINT tasks. */
export function planCheck(x: any, lenient: boolean): { problems: string[]; warnings: string[]; repairs: string[]; sizeNote?: string } {
  const repairs = repairPlan(x);
  if (!lenient) return { problems: validatePlan(x), warnings: [], repairs };
  const v = validatePlanLenient(x);
  const n = Array.isArray(x?.tasks) ? x.tasks.length : 0;
  return { problems: v.problems, warnings: v.warnings, repairs, ...(!v.problems.length && n > MILESTONE_HINT ? { sizeNote: planSizeNote(n) } : {}) };
}

/** Continuous mode (v3, operator 2026-12-07 "simplify the planner significantly"): the planner's rules live in its own
 *  system prompt, opencode/agents/planner.md (a product requirements planner). The turn messages carry only the
 *  request, the answers and the reply shape. */
export const FEATURES_RULE_CONTINUOUS = "Features: at most 15, one line each.";

/** Continuous mode (v3 Part A): the plan the operator reads; the worker designs the rest. */
const PLAN_SHAPE_CONTINUOUS = `{
  "summary": "one sentence: what will be built",
  "requirements": [{ "id": "R1", "text": "what the user can do or see, one or two lines", "priority": "must|should" }],
  "pitfalls": ["a common mistake products of this kind make, and what to do instead"],
  "assumptions": ["every default you picked"],
  "out_of_scope": ["the won't list"],
  "risks": ["..."],
  "tasks": [{ "id": "t1", "goal": "what this milestone adds, in user terms", "outcome": "done when the user can ...", "covers": ["R1"], "depends_on": [] }]
}`;

// Stage 2: requirements and tasks, from the scope and the operator's answers (missing answers use the
// recommendation). sameSession: the planner still has stage 1 in its context, so a brief it just wrote is not resent.
export async function planStage(o: PlannerOptions, sr: ScopeResult, sameSession: boolean): Promise<PlanResult> {
  const { scope, session } = sr;
  const answers: Record<string, string> = {};
  for (const q of scope.questions) answers[q.id] = o.answers?.[q.id] ?? q.recommended;
  const answerLines = scope.questions.map((q) => `- ${q.id} ${q.question} -> ${answers[q.id]}${o.answers?.[q.id] ? " (operator)" : " (your recommendation; nobody answered: write it as recommended, not confirmed)"}`);
  const sendBrief = sr.briefText && (!sameSession || !sr.briefIsNew);

  o.say?.("Writing requirements and tasks...");
  const plan = await ask<PlanDoc>(o, session, (o.lenient ? [
    "TURN 2 OF 2: THE PLAN.",
    sameSession ? "" : `REQUEST:\n${o.request}\n\nYOUR SCOPE FROM TURN 1:\n${JSON.stringify({ ...scope, brief: undefined }, null, 1)}`,
    answerLines.length ? `ANSWERS:\n${answerLines.join("\n")}` : "No questions were asked.",
    `Reply with one \`\`\`json block and nothing else, in this shape:\n\`\`\`json\n${PLAN_SHAPE_CONTINUOUS}\n\`\`\``,
  ] : [
    "STAGE 2 OF 2: REQUIREMENTS AND TASKS.",
    sameSession ? "" : `REQUEST:\n${o.request}\n\nSCOPE YOU WROTE IN STAGE 1:\n${JSON.stringify({ ...scope, brief: undefined }, null, 1)}`,
    skillText(o, "requirements.md"),
    sendBrief ? `DOMAIN BRIEF (${scope.domain_slug}):\n${sr.briefText}` : "",
    answerLines.length ? `ANSWERS:\n${answerLines.join("\n")}` : "",
    `Reply with one \`\`\`json block and nothing else, in this shape:\n\`\`\`json\n${PLAN_SHAPE}\n\`\`\``,
  ]).filter(Boolean).join("\n\n"), (x) => {
    const c = planCheck(x, !!o.lenient);                      // = the verify_plan tool (v3 Part B)
    if (c.repairs.length) o.event?.("plan_repaired", { notes: c.repairs });
    if (o.lenient && c.warnings.length) o.event?.("plan_warnings", { warnings: c.warnings });
    return c.problems;
  }, "plan");

  // Plan size (operator 2026-12-07, "one warning back"): guidance asks for a few runnable milestones. A larger plan is
  // sent back once with that note; the planner may keep it if it says why. Never a rejection: if the second answer is
  // unusable, the first plan stands.
  let final = plan;
  if (o.lenient && plan.tasks.length > MILESTONE_HINT) {
    o.event?.("plan_size_note", { tasks: plan.tasks.length });
    o.say?.(`plan: ${plan.tasks.length} tasks, asking the planner once whether milestones fit better`);
    try {
      const again = await o.turn(session, planSizeNote(plan.tasks.length));
      const x: any = extractJson(again.text);
      const v = planCheck(x, true);
      if (!v.problems.length) final = x as PlanDoc;
      o.event?.("plan_size_reply", { tasks: Array.isArray(x?.tasks) ? x.tasks.length : null, kept: final === plan, problems: v.problems });
    } catch (err: any) { o.event?.("plan_size_reply", { kept: true, error: String(err?.message ?? err) }); }
  }

  const graph: Graph = { summary: final.summary, test_command: final.test_command, tasks: final.tasks.map((t) => ({ ...t })) };
  const markdown = renderPlan({ scope, answers, plan: final, request: o.request });
  return { scope, answers, plan: final, graph, markdown, briefPath: sr.briefPath, briefText: sr.briefText || undefined };
}

// Both stages in one go (answers given up front, or the recommendations).
export async function makePlan(o: PlannerOptions): Promise<PlanResult> {
  return planStage(o, await scopeStage(o), true);
}

function skillText(o: PlannerOptions, name: string): string {
  const p = join(o.skillsDir, "plan", name);
  return existsSync(p) ? readFileSync(p, "utf8") : "";
}

// The questions as the operator sees them: lettered options, the recommendation marked.
export function renderQuestions(scope: Scope, only?: Question[]): string {
  const list = only ?? scope.questions;
  if (!list.length) return "No questions: nothing important is open.\n";
  return list.map((q) => `${q.id}. ${q.question}\n   Why it matters: ${q.why ?? ""}\n` + q.options.map((opt, i) => `   ${String.fromCharCode(97 + i)}) ${opt}${opt === q.recommended ? "  (recommended)" : ""}`).join("\n")).join("\n\n") + "\n";
}

// Turns "a"/"b"/... into the option text; anything else is kept as the operator's own answer.
export function resolveAnswers(scope: Scope, given: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const q of scope.questions) {
    const a = given[q.id]?.trim();
    if (!a) continue;
    const letter = /^[a-d]\)?$/i.test(a) ? a.toLowerCase().charCodeAt(0) - 97 : -1;
    out[q.id] = letter >= 0 && letter < q.options.length ? q.options[letter] : a;
  }
  return out;
}
