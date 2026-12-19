// The safety net's checks as functions both sides call (plan harness-v3 Part B, step 3): the orchestrator's enforced
// path and the tools the model may call (tools.ts). One function per check, so a tool's answer is exactly what the
// harness will judge. Also the run pointer (step 2), checkpoints (step 5) and the worker's own task lists.
// Nothing here assumes a type of project: the checks are the project's own test command and declared build, and the
// playtest runs only what the project declares (acceptance.json) or a plain web entry point.

import { existsSync, mkdirSync, readFileSync, writeFileSync, appendFileSync, statSync, renameSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { runVerify, runCommand, snapshot, changedFiles, writeSnapshot, readSnapshot, type VerifyResult, type Snapshot } from "./gate";
import { buildCommand, runAcceptance, isGpu, type AcceptanceResult, type Probe } from "./acceptance";
import { orderProblems, type Task } from "./graph";
import { timelineBlock } from "./timeline";
import { detectTestCommand } from "./repomap";
import { dataPath } from "../../stack/paths";


// ------------------------------------------------------------------ the run pointer (step 2)
// One run on the PC at a time (one llama slot), so the tool server finds the current run from one file.

export interface RunPointer {
  version: 1;
  root: string;                 // the project folder
  runDir: string;               // <root>/.harness/runs/<id>
  mode: "continuous" | "phased";
  pid: number;
  started: string;
  updated: string;
  finished?: string | null;
  testCommand: string;          // the plan's test command ("none" when there is none)
  verify: string[];             // the checks that passed at the last good point: they must keep passing
  milestones: string[];         // the plan's task ids
  turn?: { task: string | null; kind: string; session: string; started: string; deadline: string; milestoneStarted?: string; taskCheck?: string } | null;
  runDeadline?: string | null;
  budget?: number;              // worker turns per milestone
  turnsUsed?: number;           // turns the current milestone has used, this one included
  watchdogMin?: number;
  openFindings?: string[];
}

/** Where the orchestrator writes the pointer and the tool server reads it: HARNESS_POINTER, else
 *  data/state/current-run.json under the Plodder repo (stack/paths.ts). */
export function defaultPointerFile(): string {
  return process.env.HARNESS_POINTER ?? dataPath("state", "current-run.json");
}

export function readPointer(file: string): RunPointer | null {
  try { return JSON.parse(readFileSync(file, "utf8")) as RunPointer; } catch { return null; }
}

/** Written to a temp file and renamed, so a reader never sees half a file. */
export function writePointer(file: string, p: RunPointer): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(p, null, 2));
  renameSync(tmp, file);
}

const STALE_MS = 3 * 60_000;   // the run's heartbeat is touched every 30 s; older than this, the process is gone

/** The pointer of a run that is going on now, or why there is none. */
export function activeRun(file: string, now = Date.now()): { run?: RunPointer; why?: string } {
  const p = readPointer(file);
  if (!p) return { why: "no harness run is going on (no run pointer)" };
  if (p.finished) return { why: `the last harness run finished at ${p.finished}` };
  const hb = join(p.runDir, "heartbeat");
  try { if (existsSync(hb) && now - statSync(hb).mtimeMs > STALE_MS) return { why: "the harness run stopped (its heartbeat is old)" }; } catch { /* no heartbeat: trust the pointer */ }
  return { run: p };
}

const normDir = (d: string) => resolve(d).replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
/** Tools take an optional project folder; a folder other than the run's is refused. */
export function sameDir(a: string, b: string): boolean { return normDir(a) === normDir(b); }

/** One line in the run's events.jsonl (the dashboard contract: {"type", "at", ...}). */
export function appendEvent(runDir: string, type: string, data: Record<string, unknown>): void {
  try { appendFileSync(join(runDir, "events.jsonl"), JSON.stringify({ type, at: new Date().toISOString(), ...data }) + "\n"); } catch { /* best effort */ }
}

// ------------------------------------------------------------------ the project's checks
/** The project's own checks: its test command and its declared build. Nothing guessed. With no test command from the
 *  plan, the project's own is detected now, not only at run start (run 9c: the folder was empty at the start, so the
 *  31 tests the worker wrote never ran as a check). */
export function verifyCandidates(testCommand: string | undefined, root: string): string[] {
  const cmds: string[] = [];
  const tc = testCommand && !/^\s*none\s*$/i.test(testCommand) ? testCommand : detectTestCommand(root);
  if (!/^\s*none\s*$/i.test(tc)) cmds.push(tc);
  const b = buildCommand(root);
  if (b) cmds.push(b);
  return [...new Set(cmds)];
}

export interface ChecksResult { results: VerifyResult[]; broke: VerifyResult[]; passing: string[]; ok: boolean; cancelled?: boolean }

/** A tool call's checks in total stay under this, below the MCP execution limit apply-config sets (600 s). */
export const TOOL_CHECKS_CAP_MS = 480_000;

export interface CallLimits { signal?: AbortSignal; totalMs?: number }

/** Runs the checks and says which of those that must keep passing now fail. The enforced path after each turn and
 *  the run_checks tool both call this. The tools pass limits (a cancel signal and a total time cap); a command that
 *  could not run within them counts as failing, so a tool never reports more than the harness would. */
export async function checksNow(root: string, candidates: string[], mustPass: string[], limits?: CallLimits): Promise<ChecksResult> {
  let results: VerifyResult[];
  if (!limits) results = await runVerify(candidates, root);
  else {
    results = [];
    const end = Date.now() + (limits.totalMs ?? TOOL_CHECKS_CAP_MS);
    for (const cmd of candidates) {
      const left = end - Date.now();
      if (limits.signal?.aborted) { results.push({ cmd, ok: false, out: "(not run: the tool call was cancelled)" }); continue; }
      if (left <= 0) { results.push({ cmd, ok: false, out: `(not run: the checks used the tool's ${Math.round((limits.totalMs ?? TOOL_CHECKS_CAP_MS) / 1000)} s limit)` }); continue; }
      const r = await runCommand(cmd, root, Math.min(300_000, left), 3000, limits.signal);
      results.push({ cmd, ok: r.code === 0, out: r.timedOut ? `${r.out}\n(stopped: the tool's time limit)` : r.out });
    }
  }
  const broke = results.filter((r) => mustPass.includes(r.cmd) && !r.ok);
  return { results, broke, passing: results.filter((r) => r.ok).map((r) => r.cmd), ok: broke.length === 0, ...(limits?.signal?.aborted ? { cancelled: true } : {}) };
}

/** The checks for a model to read. */
export function checksText(c: ChecksResult, mustPass: string[]): string {
  if (!c.results.length) return "This project declares no checks (no test command, no build script), so nothing can regress by that measure. Run the product yourself to see that it works.";
  const lines = c.results.map((r) => {
    const held = mustPass.includes(r.cmd);
    return `${r.ok ? "PASS" : "FAIL"} ${r.cmd} (${held ? "passed before: must keep passing" : r.ok ? "new: from now on it must keep passing" : "failed before too: not held against you"})`;
  });
  const out = c.broke.map((r) => `--- ${r.cmd}\n${r.out.slice(-1200)}`);
  return [c.ok ? "OK: nothing that passed before fails now." : `BROKEN: ${c.broke.map((r) => r.cmd).join(", ")} passed before and fail now. Fix the cause; do not weaken tests.`, ...lines, ...out].join("\n");
}

// ------------------------------------------------------------------ playtest
export const PLAYTEST_CAP_MS = 90_000;

export interface PlaytestResult { result?: AcceptanceResult; timedOut?: boolean; cancelled?: boolean; outDir: string }

/** runAcceptance, optionally capped (the tool: 90 s; the end check: no cap, as before). A capped run that times out
 *  leaves its probe to finish on its own (the probe kills itself after 180 s). */
export async function playtestNow(o: { root: string; outDir: string; probe?: Probe; capMs?: number; signal?: AbortSignal; steps?: unknown }): Promise<PlaytestResult> {
  mkdirSync(o.outDir, { recursive: true });
  if (!o.capMs && !o.signal) return { result: await runAcceptance({ root: o.root, outDir: o.outDir, probe: o.probe, steps: o.steps }), outDir: o.outDir };
  // Capped or cancellable (the tool): on the cap or a cancel, the build, the commands and the probe are killed and
  // awaited, so nothing keeps running in the project after the tool returns (it would race the harness's own checks).
  const ac = new AbortController();
  let capped = false;
  const timer = o.capMs ? setTimeout(() => { capped = true; ac.abort(); }, o.capMs) : undefined;
  const onCancel = () => ac.abort();
  o.signal?.addEventListener("abort", onCancel, { once: true });
  try {
    const result = await runAcceptance({ root: o.root, outDir: o.outDir, probe: o.probe, signal: ac.signal, steps: o.steps });
    if (ac.signal.aborted) return { timedOut: capped, cancelled: !capped, outDir: o.outDir };
    return { result, outDir: o.outDir };
  } finally { clearTimeout(timer); o.signal?.removeEventListener("abort", onCancel); }
}

export function playtestText(p: PlaytestResult, capMs = PLAYTEST_CAP_MS): string {
  if (p.timedOut) return `The playtest did not finish within ${Math.round(capMs / 1000)} s (a slow build or page); it was stopped. The end check runs it without this limit.`;
  if (p.cancelled) return "The playtest was cancelled and stopped.";
  const r = p.result!;
  if (!r.applies) return "Nothing to playtest: the project has no acceptance.json and no web entry point (index.html or a build script). Run the product with its own command to see it work, or describe how to check it in acceptance.json.";
  const lines = r.checks.map((c) => `${c.ok ? "PASS" : c.advisory ? "NOTE" : "FAIL"} ${c.name}: ${c.detail.split("\n").slice(0, 6).join(" | ").slice(0, 600)}`);
  const shots = (r.probe?.frames ?? []).map((f) => `- ${f.name}: ${join(p.outDir, f.file)}`);
  return [
    r.ok ? "PLAYTEST PASSED (the same checks the end of the run makes)." : "PLAYTEST FOUND PROBLEMS (the end of the run makes the same checks; runtime errors there count as breakage).",
    ...lines,
    shots.length ? `SCREENSHOTS (read them with the read tool):\n${shots.join("\n")}` : "",
  ].filter(Boolean).join("\n");
}

// ------------------------------------------------------------------ try (the judge's hands, plan 2026-12-09-judge-hands)
export const TRY_CAP_MS = 170_000;   // the probe kills itself at 180 s

/** What one try call saw, for the judge: problems with the steps or the build, page errors, each step's picture (a strip
 *  when the picture kept changing), frame rate and expects, what window.__harness publishes, and the TIMELINE. */
export function tryText(p: PlaytestResult): string {
  if (p.timedOut) return `The try did not finish within ${Math.round(TRY_CAP_MS / 1000)} s; it was stopped. Use fewer or shorter steps.`;
  if (p.cancelled) return "The try was cancelled.";
  const r = p.result!;
  if (!r.applies) return "Nothing to try: the project has no web entry point (index.html or a build script).";
  const failed = r.checks.filter((c) => !c.ok);
  const pr = r.probe;
  if (!pr) return failed.map((c) => `${c.name}: ${c.detail.slice(0, 1200)}`).join("\n") || "The product could not be run.";
  const exp = (name: string) => (pr.expects ?? []).filter((e) => e.step === name).map((e) => `${e.ok ? "pass" : "FAIL"} ${e.expect} (actual ${e.actual})`);
  const steps = (pr.frames ?? []).map((f) => {
    const x = exp(f.name);
    return `- ${f.name}: ${join(p.outDir, f.strip ?? f.file)}${f.strip ? " (strip: four moments of the step)" : ""}${f.fps ? `, ${f.fps} fps` : ""}${x.length ? `\n  ${x.join("\n  ")}` : ""}`;
  });
  const h = pr.harness;
  return [
    failed.length ? `PROBLEMS:\n${failed.map((c) => `- ${c.name}: ${c.detail.split("\n").slice(0, 8).join(" | ").slice(0, 800)}`).join("\n")}` : "",
    `PAGE ERRORS: ${pr.errors.length ? `\n- ${pr.errors.slice(0, 12).join("\n- ")}` : "none"}`,
    `SCREENSHOTS after each step (read them with the read tool; "loaded" and "started" are the page before your steps):\n${steps.join("\n")}`,
    isGpu(pr.renderer) ? "" : `The page rendered without a GPU (${pr.renderer ?? "unknown"}): fine visual detail and frame rate may be off.`,
    h ? `window.__harness publishes: functions ${h.functions.join(", ") || "none"}; fields ${h.fields.join(", ") || "none"}` : "window.__harness: the page publishes nothing.",
    timelineBlock(pr.frames ?? [], 8_000),
  ].filter(Boolean).join("\n\n");
}

// ------------------------------------------------------------------ checkpoints (step 5)
export interface Checkpoint { task: string; n: number; label: string; dir: string; note: string; at: string; workerTask?: string }

const cpFile = (runDir: string) => join(runDir, "checkpoints.json");

export function readCheckpoints(runDir: string): Checkpoint[] {
  try { return JSON.parse(readFileSync(cpFile(runDir), "utf8")) as Checkpoint[]; } catch { return []; }
}

/** The task's latest checkpoint (only checkpoints whose checks passed are ever saved). */
export function latestCheckpoint(runDir: string, task: string): Checkpoint | null {
  return readCheckpoints(runDir).filter((c) => c.task === task).at(-1) ?? null;
}

export function checkpointSnapshot(runDir: string, cp: Checkpoint): Snapshot | null {
  return readSnapshot(join(runDir, cp.dir));
}

/** Saves the project as a rollback point for the task, but only when the checks that must keep passing still pass
 *  AND no file changed while they ran (a model's edit can run in parallel with the tool call: OpenCode runs one
 *  message's tool calls at once), so the saved files are exactly the files the checks saw. `checks` and `before`
 *  reuse a result just made (task_done). A cancelled call saves nothing. */
export async function checkpointNow(o: { root: string; runDir: string; task: string; note: string; candidates: string[]; mustPass: string[]; checks?: ChecksResult; before?: Snapshot; workerTask?: string; limits?: CallLimits }): Promise<{ ok: boolean; checks: ChecksResult; checkpoint?: Checkpoint; problem?: string }> {
  const before = o.checks ? o.before : snapshot(o.root);
  const checks = o.checks ?? await checksNow(o.root, o.candidates, o.mustPass, o.limits);
  if (o.limits?.signal?.aborted || checks.cancelled) return { ok: false, checks, problem: "the tool call was cancelled; nothing was saved" };
  if (!checks.ok) return { ok: false, checks };
  const after = snapshot(o.root);
  const moved = before ? changedFiles(before, after) : [];
  if (!before || moved.length) return { ok: false, checks, problem: `files changed during the checks (${moved.slice(0, 5).join(", ") || "unknown"}), so the checks did not see what would be saved; call it again when nothing else is editing` };
  const all = readCheckpoints(o.runDir);
  const n = all.filter((c) => c.task === o.task).length + 1;
  const label = `${o.task}-cp${n}`;
  const dir = join("snap", label);
  writeSnapshot(join(o.runDir, dir), after);
  const cp: Checkpoint = { task: o.task, n, label, dir: dir.replace(/\\/g, "/"), note: o.note.slice(0, 200), at: new Date().toISOString(), ...(o.workerTask ? { workerTask: o.workerTask } : {}) };
  const tmp = `${cpFile(o.runDir)}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify([...all, cp], null, 2));
  renameSync(tmp, cpFile(o.runDir));
  return { ok: true, checks, checkpoint: cp };
}

// ------------------------------------------------------------------ the worker's own task graph
export interface WorkerTask { id: string; goal: string; depends_on: string[]; state: "open" | "done"; note?: string; done_at?: string; checkpoint?: string }
export type WorkerTasks = Record<string, { tasks: WorkerTask[]; updated: string }>;

const wtFile = (runDir: string) => join(runDir, "worker-tasks.json");

export function readWorkerTasks(runDir: string): WorkerTasks | null {
  try { return JSON.parse(readFileSync(wtFile(runDir), "utf8")) as WorkerTasks; } catch { return null; }
}

function writeWorkerTasks(runDir: string, wt: WorkerTasks) {
  const tmp = `${wtFile(runDir)}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(wt, null, 2));
  renameSync(tmp, wtFile(runDir));
}

/** Problems with a worker's task list: the same lenient rules the planner's milestones get (unique ids, goals, a
 *  valid order). Nothing about size, files or tests. */
export function workerTaskProblems(tasks: unknown): string[] {
  if (!Array.isArray(tasks) || !tasks.length) return ["tasks must be a list of at least one task"];
  const problems: string[] = [], ids = new Set<string>();
  tasks.forEach((t: any, i: number) => {
    if (typeof t !== "object" || t === null) return void problems.push(`task ${i + 1} must be an object`);
    if (typeof t.id !== "string" || !t.id.trim() || ids.has(t.id)) problems.push(`task ${t.id ?? i + 1}: needs a unique id`);
    ids.add(t.id);
    if (typeof t.goal !== "string" || !t.goal.trim()) problems.push(`task ${t.id ?? i + 1}: needs a goal`);
    if (t.depends_on !== undefined && (!Array.isArray(t.depends_on) || t.depends_on.some((d: unknown) => typeof d !== "string"))) problems.push(`task ${t.id ?? i + 1}: depends_on must be a list of task ids`);
  });
  if (problems.length) return problems;
  return orderProblems(tasks.map((t: any) => ({ id: t.id, depends_on: t.depends_on ?? [] }) as Task));
}

/** Declares or revises a milestone's task list. Tasks kept by id keep their done state. */
export function setTasksNow(runDir: string, milestone: string, tasks: unknown): { ok: boolean; problems: string[]; tasks?: WorkerTask[] } {
  const problems = workerTaskProblems(tasks);
  if (problems.length) return { ok: false, problems };
  const wt = readWorkerTasks(runDir) ?? {};
  const old = new Map((wt[milestone]?.tasks ?? []).map((t) => [t.id, t]));
  const list: WorkerTask[] = (tasks as any[]).map((t) => {
    const was = old.get(t.id);
    return { id: t.id, goal: String(t.goal).slice(0, 300), depends_on: [...(t.depends_on ?? [])], state: was?.state ?? "open", ...(was?.note ? { note: was.note } : {}), ...(was?.done_at ? { done_at: was.done_at } : {}), ...(was?.checkpoint ? { checkpoint: was.checkpoint } : {}) };
  });
  wt[milestone] = { tasks: list, updated: new Date().toISOString() };
  writeWorkerTasks(runDir, wt);
  return { ok: true, problems: [], tasks: list };
}

/** Marks a worker task done when the checks pass (then a checkpoint is taken); otherwise it stays open. */
export async function taskDoneNow(o: { root: string; runDir: string; milestone: string; id: string; note: string; candidates: string[]; mustPass: string[]; limits?: CallLimits }): Promise<{ ok: boolean; problem?: string; checks?: ChecksResult; checkpoint?: Checkpoint; task?: WorkerTask }> {
  const wt = readWorkerTasks(o.runDir) ?? {};
  const task = wt[o.milestone]?.tasks.find((t) => t.id === o.id);
  if (!task) return { ok: false, problem: `there is no task "${o.id}" in ${o.milestone}'s list${wt[o.milestone] ? ` (it has: ${wt[o.milestone].tasks.map((t) => t.id).join(", ")})` : ""}: call set_tasks first` };
  const before = snapshot(o.root);
  const checks = await checksNow(o.root, o.candidates, o.mustPass, o.limits);
  if (!checks.ok) return checks.cancelled ? { ok: false, problem: "the tool call was cancelled; the task stays open", task } : { ok: false, checks, task };
  const cp = await checkpointNow({ ...o, task: o.milestone, note: o.note || `${o.id} done`, checks, before, workerTask: o.id });
  if (!cp.ok) return { ok: false, problem: `${o.id} stays open: ${cp.problem}`, checks, task };
  const fresh = readWorkerTasks(o.runDir) ?? wt;                  // re-read: the list may have been revised meanwhile
  const t = fresh[o.milestone]?.tasks.find((x) => x.id === o.id) ?? task;
  Object.assign(t, { state: "done", note: o.note.slice(0, 300), done_at: new Date().toISOString(), checkpoint: cp.checkpoint?.label });
  if (fresh[o.milestone]) fresh[o.milestone].updated = new Date().toISOString();
  writeWorkerTasks(o.runDir, fresh);
  return { ok: true, checks, checkpoint: cp.checkpoint, task: t };
}

// ------------------------------------------------------------------ steps and status
export interface Step { id: string | number; title: string; status: "pending" | "in_progress" | "done" }

/** The session's step list, in the file the dashboard reads (<run>/steps/<session>.json). */
export function setStepsNow(runDir: string, session: string, steps: unknown): { ok: boolean; problems: string[]; file?: string } {
  if (!Array.isArray(steps) || !steps.length) return { ok: false, problems: ["steps must be a list of at least one step"] };
  const problems: string[] = [];
  const list: Step[] = steps.map((s: any, i: number) => {
    if (!s || typeof s.title !== "string" || !s.title.trim()) problems.push(`step ${i + 1}: needs a title`);
    const status = ["pending", "in_progress", "done"].includes(s?.status) ? s.status : "pending";
    return { id: s?.id ?? i + 1, title: String(s?.title ?? ""), status };
  });
  if (problems.length) return { ok: false, problems };
  const file = join(runDir, "steps", `${session.replace(/[^\w.-]/g, "_")}.json`);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(list, null, 2));
  return { ok: true, problems: [], file };
}

const mins = (ms: number) => `${Math.max(0, Math.round(ms / 60_000))} min`;

/** Time left, turns used, the worker's tasks, the latest checkpoint and open findings, for the model to pace itself. */
export function statusNow(p: RunPointer, now = Date.now()): string {
  const t = p.turn;
  const lines = [`Project: ${p.root} (${p.mode} run)`];
  if (t) {
    lines.push(t.milestoneStarted
      ? `This turn: ${t.kind}${t.task ? ` on ${t.task}` : ""}. It is not cut on a timer; the milestone has ${mins(Date.parse(t.deadline) - now)} left of its ${mins(Date.parse(t.deadline) - Date.parse(t.milestoneStarted))} limit.`
      : `This turn: ${t.kind}${t.task ? ` on ${t.task}` : ""}, ${mins(Date.parse(t.deadline) - now)} left of ${mins(Date.parse(t.deadline) - Date.parse(t.started))}.`);
    if (t.kind !== "plan" && t.kind !== "design" && p.watchdogMin) lines.push(`A turn with no tool call for ${p.watchdogMin} min is interrupted.`);
  }
  if (t?.task && p.budget) lines.push(`Turns on ${t.task}: ${p.turnsUsed ?? 1} of ${p.budget}.`);
  if (p.runDeadline) lines.push(`Run deadline: ${mins(Date.parse(p.runDeadline) - now)} left (after it no new milestone starts; the end checks still run).`);
  lines.push(p.verify.length ? `Checks that must keep passing: ${p.verify.join(" ; ")}` : "Checks that must keep passing: none yet.");
  const wt = t?.task ? readWorkerTasks(p.runDir)?.[t.task] : undefined;
  if (wt) lines.push(`Your tasks for ${t!.task}: ${wt.tasks.map((x) => `${x.id} ${x.state}`).join(", ")}`);
  else if (t?.task && p.mode === "continuous") lines.push(`Your tasks for ${t.task}: none declared yet (set_tasks).`);
  const cp = t?.task ? latestCheckpoint(p.runDir, t.task) : null;
  lines.push(cp ? `Latest checkpoint: ${cp.label} "${cp.note}" (${mins(now - Date.parse(cp.at))} ago); a rollback goes there.` : t?.task ? "No checkpoint yet: a rollback goes to where the milestone started." : "");
  if (p.openFindings?.length) lines.push(`Open findings:\n${p.openFindings.map((f) => `- ${f.slice(0, 300)}`).join("\n")}`);
  return lines.filter(Boolean).join("\n");
}
