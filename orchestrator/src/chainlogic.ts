// Pure chain rules. No Node/Bun imports and no side effects: the dashboard imports this file too.

export type ModelKey = "local" | "opus" | "deepseek";
/** Strata's thinking levels a local Coder step may ask for (plan 2026-12-15-coder-effort-dropdown). */
export type Effort = "low" | "high" | "xhigh";
export const EFFORTS: Effort[] = ["low", "high", "xhigh"];
export type Step =
  | { agent: "planner" | "coder" | "task-coder" | "judge" | "quick-review" | "investigate" | "research" | "general" | "commit"; model: ModelKey; effort?: Effort }
  | { agent: "visual-review"; model: ModelKey; rounds?: number; effort?: Effort }   // rounds: the form's dropdown, expanded on add; effort: its Coder rounds'
  | { agent: "approval" }
  | { agent: "switch-model"; model: string; name?: string };   // model: a stack.json model id; name: its name when added
/** A step an agent works on. The others only steer the chain: an Approval pauses it, a Switch model (plan
 *  2026-12-25-switch-model-step) changes the local model for the steps after it. */
export type WorkStep = Exclude<Step, { agent: "approval" } | { agent: "switch-model" }>;
export const isWork = (s: Step): s is WorkStep => s.agent !== "approval" && s.agent !== "switch-model";

/** A local Planner, Coder, Task Coder or Judge takes an effort level (none: the loaded model's own), and so does a Visual
 *  Review, for the Coder rounds it expands to. */
export const takesEffort = (s: { agent: string; model?: string }): boolean =>
  (["planner", "coder", "task-coder", "judge"].includes(s.agent) && s.model === "local") || s.agent === "visual-review";

const isReview = (s: Step) => s.agent === "judge" || s.agent === "quick-review" || s.agent === "investigate";

/** A Coder after the last of each run of judge/quick-review/investigate steps, unless a Coder already follows, or a
 *  Planner, which plans from the report (the Bug fix preset, operator 2026-12-25). After any Switch model steps there. */
export function withAutoCoders(steps: Step[]): Step[] {
  const out: Step[] = [];
  let owed = false;
  steps.forEach((s, i) => {
    out.push(s);
    if (isReview(s)) {
      const next = steps.slice(i + 1).find((x) => x.agent !== "switch-model");
      owed = !(next && (isReview(next) || next.agent === "coder" || next.agent === "planner"));
    }
    if (owed && steps[i + 1]?.agent !== "switch-model") {
      out.push({ agent: "coder", model: "local" });
      owed = false;
    }
  });
  return out;
}

/** A Visual Review with `rounds` is that many rounds of Visual Review then Coder (plan 2026-12-14-art-review-agent):
 *  the form shows one step with a dropdown, the chain runs ordinary steps. */
export function expandRounds(steps: Step[]): Step[] {
  return steps.flatMap((s) => {
    if (s.agent !== "visual-review") return [s];
    const n = Math.max(1, Math.min(5, Math.floor(Number(s.rounds ?? 1)) || 1));
    const coder = { agent: "coder", model: "local", ...(s.effort ? { effort: s.effort } : {}) } as Step;
    return Array.from({ length: n }, () => [{ agent: "visual-review", model: s.model } as Step, { ...coder }]).flat();
  });
}

/** The inverse of expandRounds, for editing a queued chain (plan 2026-12-14-queue-edit): each run of
 *  Visual Review + local Coder pairs with one model becomes one Visual Review with that many rounds. */
export function collapseRounds(steps: Step[]): Step[] {
  const out: Step[] = [];
  for (let i = 0; i < steps.length; i++) {
    const s = steps[i];
    if (s.agent !== "visual-review" || steps[i + 1]?.agent !== "coder" || steps[i + 1]?.model !== "local") { out.push(s); continue; }
    const effort = (steps[i + 1] as { effort?: Effort }).effort;
    let n = 1;
    while (n < 5 && steps[i + 2 * n]?.agent === "visual-review" && steps[i + 2 * n].model === s.model
      && steps[i + 2 * n + 1]?.agent === "coder" && steps[i + 2 * n + 1]?.model === "local"
      && (steps[i + 2 * n + 1] as { effort?: Effort }).effort === effort) n++;
    out.push({ agent: "visual-review", model: s.model, rounds: n, ...(effort ? { effort } : {}) } as Step);
    i += 2 * n - 1;
  }
  return out;
}

export function chainWarnings(steps: Step[], o: { hasInput: boolean; hasText: boolean }): string[] {
  const w: string[] = [];
  const list = Array.isArray(steps) ? steps : [];
  list.forEach((s, i) => {
    if (s.agent === "task-coder" && !o.hasInput && !list.slice(0, i).some((p) => p.agent === "planner")) {
      if (!w.includes("Task Coder has no plan before it")) w.push("Task Coder has no plan before it");
    }
  });
  // A Judge or Quick Review reads the code itself, so it needs no request text (the operator's findings are optional).
  const first = list.find(isWork);
  const reads = first?.agent === "judge" || first?.agent === "quick-review";
  if (!o.hasText && !o.hasInput && !reads) w.push("The first step has no request text and no input");
  if (list[0]?.agent === "approval") w.push("Approval is first");
  if (list.some((s, i) => s.agent === "approval" && list[i + 1]?.agent === "approval")) w.push("two Approvals in a row");
  return w;
}

/** Ported from the direct2.ts runner. A null cap means no step cap, so a turn never continues on cap. */
export function turnDecision(o: {
  steps: number;
  cap: number | null;
  text: string;
  changed: boolean;
  idle: number;
  turns: number;
  endedBare?: boolean;
}): { decision: "continue" | "answer" | "done" | "stuck"; idle: number } {
  let decision: "continue" | "answer" | "done" | "stuck";
  if (o.cap !== null && o.steps >= o.cap) decision = "continue";
  // Reasoning only at the end (a tool call written inside the reasoning) is unfinished work, not an answer.
  else if (o.endedBare) decision = "continue";
  else if (/\?\s*$/.test(o.text)) decision = "answer";
  // An empty turn that changed nothing is a false finish, not the end; the idle guard ends it after 3 in a row.
  else if (!o.text && !o.changed) decision = "continue";
  else decision = "done";
  const idle = decision === "continue" && !o.changed ? o.idle + 1 : 0;
  if (idle >= 3) decision = "stuck";
  return { decision, idle };
}

const FINDING = /^(?:[-*]|\d+[.)])\s*[*_`]*\[(\w+)\]/;
// `none` may be a list item ("- none", "1. none"): chain mxqt5vkl8h04, 2026-12-17.
const NONE = /^(?:#*\s*[*_]*NOTES[*_]*:?\s*)?(?:(?:[-*]|\d+[.)])\s+)?[`*_"]*none[`*_".]*$/i;

/** Counts critical and major findings in a judge's reply: finding lines (`- [severity] ...`) wherever they are, since
 *  the count only decides whether the next Coder has anything to fix. 0 for a reply with no finding but a `none`;
 *  null when it has neither (plan 2026-12-14-judge-reliability). */
export function countFindings(reply: string): number | null {
  const lines = reply.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const sev = lines.map((l) => FINDING.exec(l)?.[1]).filter((x): x is string => !!x);
  if (sev.length) return sev.filter((x) => /^(critical|major)$/i.test(x)).length;
  return lines.some((l) => NONE.test(l)) ? 0 : null;
}

// ---- harness_report (plan 2026-12-17-review-report-tool): a review's findings as data, not parsed from prose ----
export type Severity = "critical" | "major" | "minor";
export interface Finding { severity: Severity; title: string; where?: string; detail?: string }

/** Checks harness_report's input: the findings (an empty list is none), or what to fix. Severity is lower-cased. */
export function checkReport(input: any): { findings: Finding[] } | { problems: string[] } {
  let list = input?.findings;
  if (typeof list === "string") { try { list = JSON.parse(list); } catch { return { problems: ["findings is text that is not a JSON list"] }; } }
  if (!Array.isArray(list)) return { problems: ["findings must be a list (an empty list when there are none)"] };
  const problems: string[] = [], findings: Finding[] = [];
  list.forEach((f: any, k: number) => {
    const sev = String(f?.severity ?? "").trim().toLowerCase();
    const title = typeof f?.title === "string" ? f.title.trim() : "";
    if (!/^(critical|major|minor)$/.test(sev)) problems.push(`finding ${k + 1}: severity must be critical, major or minor (got ${JSON.stringify(f?.severity ?? null)})`);
    if (!title) problems.push(`finding ${k + 1}: title is empty`);
    const out: Finding = { severity: sev as Severity, title };
    for (const key of ["where", "detail"] as const) if (typeof f?.[key] === "string" && f[key].trim()) out[key] = f[key].trim();
    findings.push(out);
  });
  return problems.length ? { problems } : { findings };
}

// ---- harness_take_shots (plan 2026-12-20-visual-review-take-shots): the views a Visual Review asks the harness for ----
/** A view name in the project's views file (.harness/shots.json): lowercase words joined by hyphens. */
export const SHOT_NAME = /^[a-z0-9]+(-[a-z0-9]+)*$/;
export const MAX_SHOT_VIEWS = 12;
export interface ShotView { name: string; show: string }

/** Checks harness_take_shots' input: 1 to 12 views, each a name and in plain words what it shows; or what to fix. */
export function checkShots(input: any): { views: ShotView[] } | { problems: string[] } {
  let list = input?.views;
  if (typeof list === "string") { try { list = JSON.parse(list); } catch { return { problems: ["views is text that is not a JSON list"] }; } }
  if (!Array.isArray(list) || !list.length) return { problems: ["views must be a list of 1 to 12 views"] };
  if (list.length > MAX_SHOT_VIEWS) return { problems: [`views: at most ${MAX_SHOT_VIEWS} in one request (got ${list.length})`] };
  const problems: string[] = [], views: ShotView[] = [];
  list.forEach((v: any, k: number) => {
    const name = typeof v?.name === "string" ? v.name.trim() : "";
    const show = typeof v?.show === "string" ? v.show.trim() : "";
    if (!SHOT_NAME.test(name)) problems.push(`view ${k + 1}: name must be lowercase words joined by hyphens (got ${JSON.stringify(v?.name ?? null)})`);
    if (!show) problems.push(`view ${k + 1}: show is empty (say in plain words what is in frame, the camera and the product's state)`);
    views.push({ name, show });
  });
  if (new Set(views.map((v) => v.name)).size < views.length) problems.push("views: each name once");
  return problems.length ? { problems } : { views };
}

/** The findings as NOTES lines countFindings reads back (`- [major] title (where): detail`), or `none`. */
export function reportLines(findings: Finding[]): string {
  if (!findings.length) return "none";
  return findings.map((f) => `- [${f.severity}] ${f.title}${f.where ? ` (${f.where})` : ""}${f.detail ? `: ${f.detail}` : ""}`).join("\n");
}

/** The planner asks questions when nothing automatic follows it (next is an Approval, or it is last). */
export function plannerMode(steps: Step[], i: number): "ask" | "auto" {
  const next = steps.slice(i + 1).find((s) => s.agent !== "switch-model");
  return !next || next.agent === "approval" ? "ask" : "auto";
}

/** Paths from two tree() listings (`path:size:mtimeMs`) that were added, removed or modified; each once, sorted. */
export function changedFiles(before: string[], after: string[]): string[] {
  // Strip the last two `:` segments; the path itself may contain `:` (Windows `D:\...`).
  const parse = (e: string) => {
    const j = e.lastIndexOf(":", e.lastIndexOf(":") - 1);
    return j < 0 ? ([e, ""] as const) : ([e.slice(0, j), e.slice(j)] as const);
  };
  const b = new Map(before.map(parse));
  const a = new Map(after.map(parse));
  const out: string[] = [];
  for (const [p, sig] of a) if (b.get(p) !== sig) out.push(p);
  for (const p of b.keys()) if (!a.has(p)) out.push(p);
  return out.sort();
}

/** Background shell jobs whose result has not come back (plan 2026-12-15-background-shell-step-end). A shell call with
 *  OpenCode's `background: true` returns at once (its metadata says running, with a shellID); the result arrives later
 *  as a synthetic message naming that shellID, and wakes the session for another turn. Messages newest first; tool
 *  parts in `content` (or `parts`). */
export function pendingJobs(messages: any[]): string[] {
  return pendingJobInfo(messages).map((j) => j.id);
}

/** The same jobs with the command each one runs (plan 2026-12-20-chain-job-wait: the stop turn and the stall alert name
 *  them). The command is "" when the tool part does not carry one. */
export function pendingJobInfo(messages: any[]): { id: string; command: string }[] {
  const started: { id: string; command: string }[] = [], back = new Set<string>();
  for (const m of messages ?? []) {
    if (m?.type === "synthetic") { const id = m.metadata?.shellID ?? m.metadata?.jobID; if (id) back.add(String(id)); continue; }
    for (const p of [...(m?.content ?? []), ...(m?.parts ?? [])]) {
      const md = p?.state?.metadata ?? p?.metadata;
      if (p?.type === "tool" && md?.shellID && md.status === "running")
        started.push({ id: String(md.shellID), command: String(p?.state?.input?.command ?? p?.input?.command ?? "").replace(/\s+/g, " ").trim() });
    }
  }
  return started.filter((j) => !back.has(j.id));
}
