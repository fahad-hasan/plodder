// The harness tools (plan harness-v3 Part B, step 4): each a thin wrapper over a check the harness itself makes
// (checks.ts, planner.ts's planCheck), so a tool's answer is what the harness will judge. The model calls them when it
// chooses; the enforced checks stay as the backstop. OpenCode offers them as harness_<name> (server "harness",
// codemode off). Every call is logged to the run's events.jsonl:
//   {"type":"tool","at","name","task","session","ok","ms","note"}
// plus {"type":"worker_tasks",...} from set_tasks and {"type":"worker_task_done",...} from task_done.

import { join, resolve } from "node:path";
import { readdirSync, existsSync } from "node:fs";
import { extractJson } from "./graph";
import { checkReport, checkShots } from "./chainlogic";
import { planCheck } from "./planner";
import type { Probe } from "./acceptance";
import {
  activeRun, appendEvent, sameDir, verifyCandidates, checksNow, checksText, playtestNow, playtestText, PLAYTEST_CAP_MS, tryText, TRY_CAP_MS,
  checkpointNow, setTasksNow, taskDoneNow, statusNow, TOOL_CHECKS_CAP_MS, type RunPointer, type CallLimits,
} from "./checks";

export interface ToolDef { name: string; description: string; inputSchema: Record<string, unknown> }

const DIR = { dir: { type: "string", description: "The project folder (optional; must be the running project)" } };

// A complete acceptance.json, generic on purpose (run 9c's worker spent ~4 min guessing the format, then read the harness).
export const ACCEPTANCE_EXAMPLE = {
  web: {
    start: [{ click: "#start" }], started: { harness: "screen", op: "==", value: "main" },
    steps: [
      { name: "add an item", ap: "AP1", click: "#add", type: "milk", press: ["Enter"], expect: [{ selector: "#list li", text: "milk" }, { harness: "count", op: ">=", value: 1, at: "end" }] },
      { name: "many items", ap: "AP2", call: "loadSample", args: [50], wait: 500, expect: [{ text: "50 items" }] },
    ],
    visible: [{ ap: "AP1", text: "the list with its items" }],
  },
};

// Short on purpose: every schema costs prompt tokens on every turn (plan target: under 1.5k tokens for all).
export const TOOLS: ToolDef[] = [
  { name: "verify_plan", description: "Check a plan JSON exactly as the harness will: problems to fix, warnings, and the plan-size note. Pass the whole plan.",
    inputSchema: { type: "object", properties: { plan: { description: "The plan: a JSON object, or its text" } }, required: ["plan"] } },
  { name: "run_checks", description: "Run the project's checks exactly as the harness judges them after your turn, and say which passed before (those must keep passing).",
    inputSchema: { type: "object", properties: { ...DIR } } },
  { name: "playtest", description: "Build, serve and run the project's acceptance.json the way the end check does (up to 90 s). Returns failures, page errors and screenshot paths to read. "
      + `Format, web: ${JSON.stringify(ACCEPTANCE_EXAMPLE)}. A CLI, API or library uses {"commands": [{"run": "...", "exit": 0, "stdout": "..."}]}. `
      + "A step can: call (a window.__harness function, with args), click (a selector or \"center\"), type, press or hold (key names, ms), wait. "
      + "An expect checks one thing: selector (with text), text, a harness field (op, value; at: end), changes, or fps_min."
      + "During each step the end check also samples the plain fields of window.__harness (or what window.__harness.state() returns) and shows the judge how they changed.",
    inputSchema: { type: "object", properties: { ...DIR } } },
  { name: "try", description: "Build, serve and drive the product from a fresh page through your steps. Returns a screenshot (or a strip of four moments) after each step, page errors, and the state the page publishes. "
      + "A step: name, and any of call (window.__harness function) with args, click (selector or \"center\"), type, press or hold (key names) with ms, wait (ms), expect.",
    inputSchema: { type: "object", properties: { steps: { type: "array", items: { type: "object" } }, dir: { type: "string", description: "The project folder (needed when no harness run is going)" } }, required: ["steps"] } },
  { name: "checkpoint", description: "Save the project as a rollback point, only if the checks pass. If the milestone later fails, the harness rolls back to your latest checkpoint instead of the milestone start.",
    inputSchema: { type: "object", properties: { note: { type: "string", description: "What works at this point" }, ...DIR }, required: ["note"] } },
  { name: "status", description: "Time left in this turn and the run, turns used, your tasks, the latest checkpoint and open findings.",
    inputSchema: { type: "object", properties: { ...DIR } } },
  { name: "set_tasks", description: "Declare or revise your tasks for a milestone (default: the current one). Checked for unique ids, goals and a valid order.",
    inputSchema: { type: "object", properties: { milestone: { type: "string" }, tasks: { type: "array", items: { type: "object", properties: { id: { type: "string" }, goal: { type: "string" }, depends_on: { type: "array", items: { type: "string" } } }, required: ["id", "goal"] } } }, required: ["tasks"] } },
  { name: "task_done", description: "Mark one of your tasks done: runs the checks; if they pass it saves a checkpoint and marks the task done, else it says what broke and the task stays open.",
    inputSchema: { type: "object", properties: { id: { type: "string" }, note: { type: "string", description: "What now works" } }, required: ["id"] } },
  { name: "report", description: "Report your review's findings to the harness, worst first: an empty list when there are none. Call it once, before your reply.",
    inputSchema: { type: "object", properties: { findings: { type: "array", items: { type: "object", properties: {
      severity: { type: "string", enum: ["critical", "major", "minor"] }, title: { type: "string", description: "What the user hits" },
      where: { type: "string", description: "file:line" }, detail: { type: "string", description: "Why, and what to change" } }, required: ["severity", "title"] } } }, required: ["findings"] } },
  { name: "take_shots", description: "Visual Review only: ask for screenshots of views you need to compare with the references. A local agent takes them; the pictures come in your next message. End your turn after calling it.",
    inputSchema: { type: "object", properties: { views: { type: "array", items: { type: "object", properties: {
      name: { type: "string", description: "lowercase-hyphen name" }, show: { type: "string", description: "What is in frame, camera, state, which reference" } }, required: ["name", "show"] } } }, required: ["views"] } },
];

export interface ToolContext { pointerFile: string; session?: string; probe?: Probe; now?: number; signal?: AbortSignal; checksCapMs?: number }
export interface ToolResult { text: string; ok: boolean; isError?: boolean; note: string }

const refuse = (text: string): ToolResult => ({ text, ok: false, isError: true, note: text.slice(0, 120) });

/** The active run, if the calling session is the one whose turn it is (or the call names no session). The pointer is
 *  global (one run at a time), so a session from another run, or one whose turn is over, must not act on it. */
function myRun(ctx: ToolContext): { run?: RunPointer; why?: string } {
  const a = activeRun(ctx.pointerFile, ctx.now);
  if (!a.run) return a;
  const turn = a.run.turn?.session;
  if (ctx.session && turn && ctx.session !== turn) return { why: `this session (${ctx.session}) is not the one the harness run is working in now (${turn})` };
  return a;
}

/** The run a project tool works on, or why it cannot. */
function runFor(ctx: ToolContext, dir?: unknown): { run?: RunPointer; err?: ToolResult } {
  const a = myRun(ctx);
  if (!a.run) return { err: refuse(`Not available: ${a.why}.`) };
  if (typeof dir === "string" && dir.trim() && !sameDir(dir, a.run.root)) return { err: refuse(`This tool works on the running harness project (${a.run.root}), not ${dir}.`) };
  return { run: a.run };
}

const candidatesOf = (r: RunPointer) => verifyCandidates(r.testCommand, r.root);

function nextDir(base: string): string {
  const n = existsSync(base) ? readdirSync(base).length + 1 : 1;
  return join(base, String(n));
}

async function dispatch(name: string, args: any, ctx: ToolContext): Promise<ToolResult> {
  // A review's findings (plan 2026-12-17-review-report-tool): checked, not stored, no run needed; the chain reads the call from the session.
  // A Visual Review's screenshot request (plan 2026-12-20-visual-review-take-shots): checked only; the chain reads the
  // call from the session at the end of the turn and has a local agent take the pictures.
  if (name === "take_shots") {
    const r = checkShots(args);
    if ("problems" in r) return { text: `Not requested; fix these and call take_shots again:\n- ${r.problems.join("\n- ")}`, ok: false, note: r.problems[0].slice(0, 120) };
    return { text: `${r.views.length} view${r.views.length === 1 ? "" : "s"} requested. End your turn now: the pictures come in your next message.`, ok: true, note: `${r.views.length} view(s)` };
  }
  if (name === "report") {
    const r = checkReport(args);
    if ("problems" in r) return { text: `Not recorded; fix these and call report again:\n- ${r.problems.join("\n- ")}`, ok: false, note: r.problems[0].slice(0, 120) };
    const n = (s: string) => r.findings.filter((f) => f.severity === s).length;
    return r.findings.length
      ? { text: `Recorded ${r.findings.length} finding(s): ${n("critical")} critical, ${n("major")} major, ${n("minor")} minor. Now give your reply as the prompt asks.`, ok: true, note: `${r.findings.length} finding(s)` }
      : { text: "Recorded: no findings. Now give your reply as the prompt asks.", ok: true, note: "none" };
  }

  if (name === "verify_plan") {
    let plan = args?.plan;
    try { if (typeof plan === "string") plan = extractJson(plan); } catch (e: any) { return { text: `Could not read the plan as JSON: ${e.message}`, ok: false, note: "unreadable JSON" }; }
    // The run's mode when this session is the run's turn; otherwise the plan's own shape says it (operator 2026-12-07,
    // plancheck12: checking both ways showed a milestone plan the phased complaints, and the planner argued with them).
    // Milestones carry an "outcome"; phased task cards do not.
    const a = myRun(ctx);
    const shapeContinuous = Array.isArray(plan?.tasks) && plan.tasks.some((t: any) => t && typeof t === "object" && "outcome" in t);
    const lenient = a.run ? a.run.mode === "continuous" : shapeContinuous;
    const r = planCheck(plan, lenient);
    const text = [
      r.problems.length ? `PROBLEMS (the harness sends the plan back for these):\n- ${r.problems.join("\n- ")}` : "VALID: the harness will accept this plan.",
      r.repairs.length ? `Repaired for you (no need to change): ${r.repairs.join("; ")}` : "",
      r.warnings.length ? `Warnings (guidance; fix them or keep your choice):\n- ${r.warnings.slice(0, 12).join("\n- ")}` : "",
      r.sizeNote ? `SIZE NOTE:\n${r.sizeNote.split("\n").filter((l) => !/^Reply with/.test(l)).join("\n")}` : "",
    ].filter(Boolean).join("\n\n");
    return { text, ok: !r.problems.length, note: r.problems.length ? `${r.problems.length} problem(s)` : `valid${r.warnings.length ? `, ${r.warnings.length} warning(s)` : ""}${r.sizeNote ? ", size note" : ""}` };
  }

  // try (the judge's and the worker's hands): the running project when this session's turn is going, else any project
  // folder given as dir, so the judge can be called by hand (plan 2026-12-09-judge-manual-worker-selftest).
  if (name === "try") {
    const a = myRun(ctx);
    const dirArg = typeof args?.dir === "string" && args.dir.trim() ? resolve(args.dir.trim()) : undefined;
    let root: string, base: string;
    if (a.run && (!dirArg || sameDir(dirArg, a.run.root))) { root = a.run.root; base = join(a.run.runDir, "try"); }
    else if (dirArg && existsSync(dirArg)) { root = dirArg; base = join(dirArg, ".harness", "judge", "try"); }
    else return refuse(dirArg ? `No such folder: ${dirArg}.` : `Not available: ${a.why}. Pass the project folder as dir.`);
    const outDir = nextDir(base);
    const p = await playtestNow({ root, outDir, probe: ctx.probe, capMs: TRY_CAP_MS, signal: ctx.signal, steps: args?.steps ?? [] });   // never the project's acceptance.json
    const r = p.result;
    const ok = !p.timedOut && !p.cancelled && !!r?.probe;
    return { text: tryText(p), ok, note: p.timedOut ? "timed out" : p.cancelled ? "cancelled" : r?.probe ? `${r.probe.frames?.length ?? 0} screenshot(s), ${r.probe.errors.length} page error(s)` : (r?.checks.find((c) => !c.ok)?.detail ?? "not run").slice(0, 120) };
  }

  const { run, err } = runFor(ctx, args?.dir);
  if (!run) return err!;
  const task = run.turn?.task ?? null;
  const session = ctx.session ?? run.turn?.session;
  const limits: CallLimits = { signal: ctx.signal, totalMs: ctx.checksCapMs ?? TOOL_CHECKS_CAP_MS };

  if (name === "status") return { text: statusNow(run, ctx.now), ok: true, note: task ? `on ${task}` : run.turn?.kind ?? "" };

  if (name === "run_checks") {
    const c = await checksNow(run.root, candidatesOf(run), run.verify, limits);
    let text = checksText(c, run.verify);
    const tc = run.turn?.taskCheck;
    if (tc && !/^\s*none\s*$/i.test(tc) && !c.results.some((r) => r.cmd === tc)) text += `\nThe milestone's own check (${tc}) is reported back once if it fails; it does not block.`;
    return { text, ok: c.ok, note: !c.results.length ? "no checks declared" : c.ok ? `${c.passing.length} of ${c.results.length} pass` : `broke: ${c.broke.map((r) => r.cmd).join(", ")}`.slice(0, 120) };
  }

  if (name === "playtest") {
    const outDir = nextDir(join(run.runDir, "playtest"));
    const p = await playtestNow({ root: run.root, outDir, probe: ctx.probe, capMs: PLAYTEST_CAP_MS, signal: ctx.signal });
    const r = p.result;
    const ok = !p.timedOut && !p.cancelled && !!r && (!r.applies || r.ok);
    const note = p.timedOut ? "timed out" : p.cancelled ? "cancelled" : !r!.applies ? "nothing declared" : r!.ok ? `passed, ${r!.probe?.frames?.length ?? 0} screenshot(s)` : `failed: ${r!.checks.filter((c) => !c.ok && !c.advisory).map((c) => c.name).join(", ")}`.slice(0, 120);
    return { text: playtestText(p), ok, note };
  }

  if (name === "checkpoint") {
    if (!task) return refuse("Not available: checkpoints belong to a milestone, and no milestone is running (this is a plan or design turn).");
    const r = await checkpointNow({ root: run.root, runDir: run.runDir, task, note: String(args?.note ?? ""), candidates: candidatesOf(run), mustPass: run.verify, limits });
    if (r.problem) return { text: `NOT SAVED: ${r.problem}.`, ok: false, note: r.problem.slice(0, 120) };
    if (!r.ok) return { text: `NOT SAVED: a checkpoint must be a safe place to roll back to.\n${checksText(r.checks, run.verify)}`, ok: false, note: "checks fail, not saved" };
    return { text: `Saved ${r.checkpoint!.label}. If ${task} fails later, the harness rolls back to here instead of the milestone start.`, ok: true, note: r.checkpoint!.label };
  }

  if (name === "set_tasks") {
    const milestone = typeof args?.milestone === "string" && args.milestone.trim() ? args.milestone.trim() : task;
    if (!milestone) return refuse("Not available: say which milestone (no milestone is running).");
    if (run.milestones.length && !run.milestones.includes(milestone)) return { text: `There is no milestone "${milestone}" (milestones: ${run.milestones.join(", ")}).`, ok: false, note: `unknown milestone ${milestone}` };
    const r = setTasksNow(run.runDir, milestone, args?.tasks);
    if (!r.ok) return { text: `Not saved; fix these and call set_tasks again:\n- ${r.problems.join("\n- ")}`, ok: false, note: r.problems[0].slice(0, 120) };
    appendEvent(run.runDir, "worker_tasks", { milestone, tasks: r.tasks!.map((t) => ({ id: t.id, goal: t.goal, depends_on: t.depends_on })) });
    return { text: `Saved ${r.tasks!.length} task(s) for ${milestone}: ${r.tasks!.map((t) => `${t.id}${t.state === "done" ? " (done)" : ""}`).join(", ")}. Call task_done when one works.`, ok: true, note: `${r.tasks!.length} task(s) for ${milestone}` };
  }

  if (name === "task_done") {
    if (!task) return refuse("Not available: no milestone is running.");
    const id = String(args?.id ?? "");
    const note = String(args?.note ?? "");
    const r = await taskDoneNow({ root: run.root, runDir: run.runDir, milestone: task, id, note, candidates: candidatesOf(run), mustPass: run.verify, limits });
    if (r.problem) return { text: r.problem, ok: false, note: r.problem.slice(0, 120) };
    appendEvent(run.runDir, "worker_task_done", { milestone: task, id, ok: r.ok, note: r.ok ? note.slice(0, 200) : `broke: ${r.checks!.broke.map((b) => b.cmd).join(", ")}` });
    if (!r.ok) return { text: `${id} stays open.\n${checksText(r.checks!, run.verify)}`, ok: false, note: `${id} open: checks fail` };
    return { text: `${id} done; checkpoint ${r.checkpoint!.label} saved.\n${checksText(r.checks!, run.verify).split("\n")[0]}`, ok: true, note: `${id} done, ${r.checkpoint!.label}` };
  }

  return refuse(`Unknown tool ${name}.`);
}

/** Runs a tool and logs the call to the run's events (when a run is going on). Never throws. */
export async function callTool(name: string, args: any, ctx: ToolContext): Promise<ToolResult> {
  const t0 = Date.now();
  let r: ToolResult;
  try { r = await dispatch(name, args ?? {}, ctx); }
  catch (e: any) { r = { text: `The tool failed: ${e?.message ?? e}`, ok: false, isError: true, note: `error: ${String(e?.message ?? e).slice(0, 100)}` }; }
  const a = myRun(ctx);                      // only the run whose turn this is gets the event
  if (a.run) appendEvent(a.run.runDir, "tool", { name, task: a.run.turn?.task ?? null, session: ctx.session ?? a.run.turn?.session ?? null, ok: r.ok, ms: Date.now() - t0, note: r.note });
  return r;
}
