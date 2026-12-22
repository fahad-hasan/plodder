// Command-line entry:
//   bun run orchestrator/src/cli.ts plan-and-run <project dir> "<request>" | --request-file <path> [--slots 2]
//       [--budget 5] [--turn-timeout-min 20] [--plan-timeout-min 45] [--watchdog-min 10] [--deadline-min n (none by default)]
//       [--fix-rounds 1] [--no-review] [--milestone-max-min 120]       (run options; the defaults are starting points)
//   bun run orchestrator/src/cli.ts plan <project dir> ("<request>" | --request-file <path>) [--answers <json file>] [--out <dir>] [--agent <id>]
//   bun run orchestrator/src/cli.ts resume <project dir>
//   bun run orchestrator/src/cli.ts status <project dir>
//   bun run orchestrator/src/cli.ts map <project dir>

import { takeShots, shotsReport } from "./shots";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync, appendFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { Orchestrator, judgePrompt, type RunState } from "./orchestrator";
import { OpencodeClient } from "./opencode";
import { repoMap, detectTestCommand } from "./repomap";
import { runAcceptance } from "./acceptance";
import { defaultPointerFile } from "./checks";
import { makePlan, scopeStage, planStage, followUpStage, renderQuestions, resolveAnswers, repairPlan, validatePlan, renderPlan, PLANNER_AGENT, type PlannerOptions, type PlanResult, type ScopeResult } from "./planner";
import { WORKER_AGENT } from "./worker";
import type { Backend, Session, Turn } from "./opencode";

export function statusText(root: string): string {
  const runs = join(root, ".harness", "runs");
  if (!existsSync(runs)) return "No harness runs in this project yet.";
  const last = readdirSync(runs).filter((d) => existsSync(join(runs, d, "state.json"))).sort().at(-1);
  if (!last) return "No harness runs in this project yet.";
  const st: RunState = JSON.parse(readFileSync(join(runs, last, "state.json"), "utf8"));
  const lines = [`Run ${last}: ${st.request}`, `Outcome: ${st.outcome ?? "in progress"}${st.worker ? ` (worker: ${st.worker})` : ""}`];
  for (const t of st.graph?.tasks ?? []) {
    const r = st.tasks[t.id];
    if (!r) continue;
    const tok = r.tokens.input + r.tokens.output;
    lines.push(`  ${t.id} ${r.state.padEnd(7)} ${String(r.seconds).padStart(5)}s ${String(tok).padStart(7)} tok${r.turns ? ` ${r.turns} turn(s)` : ""}  ${t.goal.slice(0, 70)}${r.problem ? `  [${r.problem.slice(0, 80)}]` : ""}`);
  }
  if (st.uncheckedFixes?.length) lines.push(`Sent to the last fix round, not re-judged:\n${st.uncheckedFixes.map((f) => `  - ${f.replace(/^vision: /, "judge: ").slice(0, 160)}`).join("\n")}`);
  if (st.openFindings?.length) lines.push(`Open findings:\n${st.openFindings.map((f) => `  - ${f.replace(/^vision: /, "judge: ").slice(0, 160)}`).join("\n")}`);
  return lines.join("\n");
}

/** Who answers the planner's questions (operator 2026-12-08: "in the ideal world it should be operator inclusive, but
 *  for testing we can leave a --accept-recommendations flag"). "operator": stop after the questions so the operator
 *  answers them and approves the plan before any build. "given": the operator's answers came with --answers or
 *  --continue. "recommendations": --accept-recommendations, unattended (benchmarks, tests). A build of an approved
 *  plan (--plan) and resume ask nothing. */
export function whoAnswers(o: { cmd: string; planDir?: string; ask?: boolean; cont?: string; answersFile?: string; acceptRecommendations?: boolean }): "operator" | "given" | "recommendations" | "none" {
  if (o.cmd === "resume" || (o.cmd === "plan-and-run" && o.planDir)) return "none";
  if (o.cmd !== "plan" && o.cmd !== "plan-and-run") return "none";
  // plan-and-run plans inside the orchestrator, which takes no answers file: answers go through plan --continue.
  if (o.cmd === "plan-and-run") return o.acceptRecommendations && !o.ask ? "recommendations" : "operator";
  if (o.ask) return "operator";
  if (o.cont || o.answersFile) return "given";
  return o.acceptRecommendations ? "recommendations" : "operator";
}

/** Plan only (no build): writes scope.json, plan.json, plan.md, events.jsonl and meta.json to .harness/plans/<id>
 *  (or --out). Used by plan mode and by the planner benchmark. */
// plan <dir> request                 stage 1 only, as --ask (the operator answers); both stages with --answers <file>
//                                    or --accept-recommendations
// plan <dir> request --ask           stage 1 only: writes scope.json and questions.md, prints the questions
// plan <dir> --continue <plandir>    after --ask, with --answers (letters or text; {} accepts the recommendations):
//                                    round 2 questions if the answers unlocked any (at most once), else stage 2
// --agent <id>                       the planner's OpenCode agent (default planner-local)
// --model <provider/model#variant>    plan: its model entry, for an effort level (default the agent's own)
// meta*.json and scope.json list `sessions`: every session the plan used so far, the ask stage's and each --continue's
// (the chain runner sums their cost). `backend` is for tests; the command line talks to OpenCode.
export async function planOnly(root: string, request: string, o: { answersFile?: string; out?: string; ask?: boolean; cont?: string; lenient?: boolean; agent?: string; model?: string; backend?: Backend }) {
  const dir = o.cont ? resolve(o.cont) : o.out ? resolve(o.out) : join(root, ".harness", "plans", new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19));
  mkdirSync(dir, { recursive: true });
  const saved = o.cont ? JSON.parse(readFileSync(join(dir, "scope.json"), "utf8")) : null;
  if (saved) request = saved.request;
  if (!request) throw new Error("a request is required");
  const client = o.backend ?? new OpencodeClient();
  const agent = o.agent ?? PLANNER_AGENT;
  // Sessions of earlier calls on this plan folder first (scope.json from --ask kept only `session` before the list).
  const sessions: string[] = saved ? [...(saved.sessions ?? (saved.session?.id ? [saved.session.id] : []))] : [];
  const started = Date.now();
  const event = (kind: string, data: Record<string, unknown> = {}) => appendFileSync(join(dir, "events.jsonl"), JSON.stringify({ t: new Date().toISOString(), kind, ...data }) + "\n");
  const say = (line: string) => { console.log(line); event("say", { line }); };
  const timeout = Number(process.env.HARNESS_TURN_TIMEOUT_MS ?? 45 * 60_000);   // planner turns: see PLAN_TIMEOUT_MS
  const turns: Turn[] = [];
  const turn = async (s: Session, text: string): Promise<Turn> => {
    if (!sessions.includes(s.id)) { sessions.push(s.id); writeFileSync(join(dir, "sessions.json"), JSON.stringify({ sessions })); }   // now, so the chain shows it while it works
    await client.prompt(s, text);
    let t: Turn;
    try { await client.wait(s, timeout); t = await client.lastTurn(s); }
    catch (e: any) { if (!/did not finish within/.test(e.message)) throw e; t = { ...(await client.lastTurn(s)), finish: "timeout" }; }
    turns.push(t);
    return t;
  };
  const given = o.answersFile ? JSON.parse(readFileSync(o.answersFile, "utf8")) : undefined;
  const opts: PlannerOptions = { backend: client, root, model: o.model, request, testCommand: detectTestCommand(root), repoMap: repoMap(root, 12_000), skillsDir: process.env.HARNESS_SKILLS_DIR ?? join(import.meta.dir, "..", "..", "skills"), turn, say, event , lenient: o.lenient, agent };
  const stats = () => ({ seconds: Math.round((Date.now() - started) / 1000), turns: turns.length, generated: turns.reduce((a, t) => a + t.outputTokens, 0), toolCalls: turns.reduce((a, t) => a + t.toolCalls, 0), sessions: [...sessions] });
  const metaFile = join(dir, o.ask ? "meta.scope.json" : "meta.json");
  try {
    let r: PlanResult;
    if (o.ask) {
      const sr = await scopeStage(opts);
      writeFileSync(join(dir, "scope.json"), JSON.stringify({ request, ...sr, sessions }, null, 2));
      writeFileSync(join(dir, "questions.md"), renderQuestions(sr.scope));
      writeFileSync(metaFile, JSON.stringify({ request, ...stats(), briefPath: sr.briefPath ?? null, ok: true }, null, 2));
      console.log(`\n${sr.scope.goal}\n\n${renderQuestions(sr.scope)}\nAnswer with a JSON file such as {"q1": "b", "q2": "my own answer"} (unanswered questions use the recommendation), then:\n  cli.ts plan ${root} --continue ${dir} --answers <file>`);
      return;
    }
    if (saved) {
      // A fresh session each time: everything is resent, so it works even if OpenCode restarted in between.
      const session = await client.createSession(root, agent, "harness: planner (continued)", o.model);
      const sr: ScopeResult = { scope: saved.scope, session, briefText: saved.briefText ?? "", briefPath: saved.briefPath, briefIsNew: !!saved.briefIsNew };
      const answers: Record<string, string> = { ...(saved.answers ?? {}), ...(given ? resolveAnswers(sr.scope, given) : {}) };
      if ((saved.round ?? 1) === 1 && given) {
        const more = await followUpStage(opts, sr, answers);
        if (more.length) {
          sr.scope.questions.push(...more);
          writeFileSync(join(dir, "scope.json"), JSON.stringify({ ...saved, scope: sr.scope, answers, round: 2, sessions }, null, 2));
          writeFileSync(join(dir, "questions.md"), renderQuestions(sr.scope, more));
          writeFileSync(join(dir, "meta.followup.json"), JSON.stringify({ request, ...stats(), ok: true }, null, 2));
          console.log(`\nRound 2 (last): your answers raised ${more.length} more question(s).\n\n${renderQuestions(sr.scope, more)}\nAnswer the same way, then run the same --continue command again.`);
          return;
        }
        say("No follow-up questions.");
      }
      // The operator took part, so a recommendation they left alone is one they accepted.
      if (given) for (const q of sr.scope.questions) answers[q.id] ??= q.recommended;
      opts.answers = answers;
      r = await planStage(opts, sr, false);
    } else {
      opts.answers = given;
      r = await makePlan(opts);
    }
    writeFileSync(join(dir, "scope.json"), JSON.stringify({ request, ...(saved ?? {}), scope: r.scope, answers: r.answers, sessions }, null, 2));
    writeFileSync(join(dir, "plan.json"), JSON.stringify(r.plan, null, 2));
    writeFileSync(join(dir, "plan.md"), r.markdown);
    const meta = { request, ...stats(), briefPath: r.briefPath ?? null, ok: true };
    writeFileSync(metaFile, JSON.stringify(meta, null, 2));
    say(`Plan written: ${join(dir, "plan.md")} (${meta.seconds}s, ${meta.turns} turns, ${r.plan.requirements.length} requirements, ${r.plan.tasks.length} tasks)`);
  } catch (e: any) {
    writeFileSync(metaFile, JSON.stringify({ request, ...stats(), ok: false, error: e.message }, null, 2));
    throw e;
  }
}

// check-plan <plandir>: repair what is mechanical, check the rest, write plan.md (plan mode and approval edits).
function checkPlan(dir: string) {
  const file = join(dir, "plan.json");
  if (!existsSync(file)) { console.log(`no plan.json in ${dir}`); process.exit(1); }
  let plan: any;
  try { plan = JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, "")); } catch (e: any) { console.log(`plan.json is not valid JSON: ${e.message}`); process.exit(1); }
  const notes = repairPlan(plan);
  const problems = validatePlan(plan);
  for (const n of notes) console.log(`repaired: ${n}`);
  if (problems.length) { console.log(`INVALID, fix these:\n- ${problems.join("\n- ")}`); process.exit(1); }
  const sc = existsSync(join(dir, "scope.json")) ? JSON.parse(readFileSync(join(dir, "scope.json"), "utf8").replace(/^\uFEFF/, "")) : {};
  const scope = sc.scope ?? { goal: plan.summary, domain: "", domain_slug: "", features: [], questions: [] };
  writeFileSync(file, JSON.stringify(plan, null, 2));
  writeFileSync(join(dir, "plan.md"), renderPlan({ scope, answers: sc.answers ?? {}, plan, request: sc.request ?? "" }));
  console.log(`valid: ${plan.requirements.length} requirements, ${plan.tasks.length} tasks. Wrote ${join(dir, "plan.md")}`);
}

/** The judge, called by hand (plan 2026-12-09-judge-manual-worker-selftest): one judge session on the project with the
 *  latest run's requirements (else the request file, else REQUEST.txt); it tests the product its own way (a shell) on this
 *  folder and reads the code. Prints its NOTES, the time and its tool calls; saves prompt and reply under the harness
 *  state folder (state/judge/<project>/<time>), not in the project. */
async function judgeNow(root: string, request?: string) {
  const runs = join(root, ".harness", "runs");
  const last = existsSync(runs) ? readdirSync(runs).filter((d) => /^\d/.test(d) && existsSync(join(runs, d, "plan.json"))).sort().at(-1) : undefined;
  const plan = last ? JSON.parse(readFileSync(join(runs, last, "plan.json"), "utf8")) : undefined;
  const req = request ?? (existsSync(join(root, "REQUEST.txt")) ? readFileSync(join(root, "REQUEST.txt"), "utf8").trim() : "");
  if (!plan?.requirements?.length && !req) throw new Error("no spec: the project has no run with a plan; give --request-file or a REQUEST.txt");
  const msg = `${judgePrompt({ requirements: plan?.requirements, request: req })}\n\nPROJECT: ${root}`;
  // Saved outside the project: a later judge reads the project, and must not read an earlier judge's reply.
  const out = join(dirname(defaultPointerFile()), "judge", basename(root), new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19));
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, "prompt.md"), msg);
  const c = new OpencodeClient();
  const t0 = Date.now();
  const s = await c.createSession(root, "harness-judge", "harness: judge (by hand)");
  console.log(`judge session ${s.id} on ${root} (spec: ${plan ? `plan ${last}, ${plan.requirements.length} requirements` : "request"})`);
  await c.prompt(s, msg);
  await c.wait(s, 60 * 60_000);
  const turn = await c.lastTurn(s);
  writeFileSync(join(out, "reply.md"), turn.text);
  const i = turn.text.lastIndexOf("NOTES");
  const calls = (turn.tools ?? []).map((x, n) => `${n + 1}. ${x.name}${x.path ? ` ${x.path.replace(root, "").replace(/^[\\/]/, "")}` : ""}`);
  console.log(`\n${turn.text.slice(i >= 0 ? i : 0).trim()}\n\n${Math.round((Date.now() - t0) / 1000)} s, ${turn.toolCalls ?? calls.length} tool calls:\n${calls.join("\n")}\nreply saved to ${join(out, "reply.md")}`);
}

async function main() {
  const [cmd, dir, ...rest] = process.argv.slice(2);
  if (!cmd || !dir) {
    console.log("usage: cli.ts plan-and-run <dir> (\"<request>\" | --request-file <path> | --plan <plandir>) [--accept-recommendations] [--slots 1|2] [--no-acceptance] [--worker phased|continuous] [--budget n] [--turn-timeout-min n] [--watchdog-min n] [--deadline-min n] [--fix-rounds n] [--no-review] [--no-milestone-review] [--no-judge] [--milestone-max-min n] | judge <dir> [--request-file <path>] | plan <dir> (<request> | --request-file <path>) [--ask] [--answers <file> | --accept-recommendations] [--out <dir>] [--agent <id>] | plan <dir> --continue <plandir> [--answers <file>] [--agent <id>] | resume <dir> [--retry-failed] | accept <dir> [--out <dir>] | check-plan <plandir> | status <dir> | map <dir>");
    process.exit(2);
  }
  const root = resolve(dir);
  const opt = (name: string) => { const i = rest.indexOf(name); return i >= 0 ? rest.splice(i, 2)[1] : undefined; };
  const flag = (name: string) => { const i = rest.indexOf(name); if (i >= 0) rest.splice(i, 1); return i >= 0; };
  // Screenshots from the project's views file (plan 2026-12-16-shots-runner): shots <dir> [--out <dir>] [--extra <views.json>] [view names...]
  if (cmd === "shots") {
    const out = resolve(opt("--out") ?? join(root, ".harness", "shots"));
    const extra = opt("--extra");   // one-off views in a JSON file (plan 2026-12-19-screenshot-gallery-and-tool)
    const r = await takeShots({ root, outDir: out, names: rest, extra: extra ? resolve(extra) : undefined });
    console.log(shotsReport(r));
    process.exit(r.problems?.length ? 1 : r.ok ? 0 : 2);
  }
  const slots = Number(opt("--slots") ?? 1);
  // --worker is read ONCE: opt() removes what it reads, and reading it twice left plan-and-run without it, so run 9b
  // (2026-12-07) ran phased with the old planner. plan --worker continuous: the planner as plan-and-run uses it.
  const worker = opt("--worker");
  // Phased mode and the versioned agents are retired (plan 2026-12-09-agent-names): one planner, one worker, one judge.
  // --worker continuous is still accepted, so older scripts and queue jobs keep working.
  if (worker && worker !== "continuous") throw new Error("--worker phased is retired: runs are continuous (plan 2026-12-09-agent-names)");
  if (rest.includes("--worker-agent")) throw new Error("--worker-agent is retired: the worker is always harness-worker (plans 2026-12-09-agent-names, 2026-12-12-agent-chains)");
  const planOpts = { answersFile: opt("--answers"), out: opt("--out"), cont: opt("--continue"), ask: flag("--ask"), lenient: true, agent: opt("--agent"), model: opt("--model") };
  const planDir = opt("--plan");                 // plan-and-run: build an approved plan
  const acceptRecommendations = flag("--accept-recommendations"); // read before the request is joined from the rest
  const retryFailed = flag("--retry-failed");    // resume: run failed tasks again, even in a finished run
  const noAcceptance = flag("--no-acceptance"); // skip the end checks of the built product
  const num = (name: string) => { const v = opt(name); if (v === undefined) return undefined; const n = Number(v); if (!(n > 0)) throw new Error(`${name} needs a positive number`); return n; };
  const runOpts = { worker: "continuous" as const, budget: num("--budget"), watchdogMin: num("--watchdog-min"), deadlineMin: num("--deadline-min"),
    fixRounds: num("--fix-rounds"), milestoneMaxMs: num("--milestone-max-min") ? num("--milestone-max-min")! * 60_000 : undefined, finalReview: flag("--review") ? true : (flag("--no-review"), undefined), milestoneReview: flag("--no-milestone-review") ? false : undefined, judge: flag("--judge") ? true : (flag("--no-judge"), undefined) };
  const turnMin = num("--turn-timeout-min");
  const planMin = num("--plan-timeout-min");     // read once: opt() splices the flag out (the --worker bug, P1)
  const workerAgent = WORKER_AGENT;
  // The worker's harness tools are off for now (operator 2026-12-09, plan 2026-12-09-bare-worker-judge-shell): a run
  // has them only with --harness-tools, and apply-config.ps1 must grant them again too.
  const harnessTools = flag("--harness-tools");
  // --request-file avoids shell quoting trouble (PowerShell 5.1 splits arguments that contain quotes).
  const file = opt("--request-file");
  const request = (file ? readFileSync(file, "utf8") : rest.join(" ")).trim();
  if (cmd === "status") return console.log(statusText(root));
  if (cmd === "map") return console.log(`test command: ${detectTestCommand(root)}\n\n${repoMap(root)}`);
  const who = whoAnswers({ cmd, planDir, ...planOpts, acceptRecommendations });
  if (cmd === "plan") return planOnly(root, request, { ...planOpts, ask: who === "operator" });
  if (cmd === "plan-and-run" && who === "operator") {
    // Operator-inclusive by default: plan up to the questions and stop. The build starts from the approved plan.
    const out = planOpts.out ? resolve(planOpts.out) : join(root, ".harness", "plans", new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19));
    await planOnly(root, request, { ...planOpts, out, ask: true });
    console.log(`\nNo build yet: the operator answers the questions and approves the plan first.\n  1. cli.ts plan ${root} --continue ${out} --answers <file>\n  2. read ${join(out, "plan.md")}\n  3. cli.ts plan-and-run ${root} --plan ${out}\nUnattended (benchmarks, tests): add --accept-recommendations.`);
    return;
  }
  if (cmd === "check-plan") return checkPlan(root);
  if (cmd === "judge") return judgeNow(root, file ? request : undefined);
  if (cmd === "accept") {
    // Build, serve and open the product in a browser now; screenshots go to --out (default .harness/accept).
    const outDir = resolve(planOpts.out ?? join(root, ".harness", "accept"));
    mkdirSync(outDir, { recursive: true });
    const r = await runAcceptance({ root, outDir });
    if (!r.applies) return console.log("not a web project (no index.html and no build script)");
    for (const c of r.checks) console.log(`${c.ok ? "pass" : c.advisory ? "note" : "FAIL"} ${c.name}: ${c.detail}`);
    console.log(`\n${r.ok ? "ACCEPTED" : "NOT ACCEPTED"}; screenshots in ${outDir}`);
    process.exit(r.ok ? 0 : 1);
  }
  if (cmd !== "plan-and-run" && cmd !== "resume") throw new Error(`unknown command ${cmd}`);
  const client = new OpencodeClient();
  for (const sig of ["SIGINT", "SIGTERM", "SIGBREAK"] as const) {
    process.on(sig, async () => {
      console.error(`\nharness: stopping, interrupting ${client.busy.size} running session(s). Resume with: cli.ts resume ${dir}`);
      await client.interruptAll();
      process.exit(130);
    });
  }
  const approved = planDir ? JSON.parse(readFileSync(join(resolve(planDir), "scope.json"), "utf8")).request ?? request : request;
  const orch = new Orchestrator({ root, request: request || approved, resume: cmd === "resume", slots, backend: client, planDir: planDir ? resolve(planDir) : undefined, retryFailed, skillsDir: process.env.HARNESS_SKILLS_DIR, acceptance: noAcceptance ? false : undefined,
    ...runOpts, pointerFile: defaultPointerFile(), workerAgent, plannerAgent: planOpts.agent, harnessTools, taskTimeoutMs: turnMin ? turnMin * 60_000 : undefined, planTimeoutMs: planMin ? planMin * 60_000 : undefined });
  const st = await orch.run();
  console.log("\n" + statusText(root));
  process.exit(st.outcome === "done" ? 0 : 1);
}

if (import.meta.main) main().catch((e) => { console.error(`harness: ${e.message}`); process.exit(1); });
