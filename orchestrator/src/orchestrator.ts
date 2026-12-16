// The orchestrator: plan -> run each task through the test gate -> retry, split, or stop.
// Code owns control and state; the model only writes the plan, the tests, the code and short reports.

import { existsSync, mkdirSync, readFileSync, writeFileSync, appendFileSync, readdirSync, statSync, copyFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { extractJson, validate, ready, type Graph, type Task, type TaskState } from "./graph";
import { repoMap, detectTestCommand } from "./repomap";
import { snapshot, changedFiles, restore, runCommand, checkTestPhase, checkImplementPhase, inList, unifiedDiff, extraAllowed, writeSnapshot, readSnapshot, runVerify, type Snapshot, type VerifyResult } from "./gate";
import { makePlan, validatePlan, validatePlanLenient, PLANNER_AGENT, type Requirement, type Contract, type PlanDoc } from "./planner";
import { runAcceptance, fixTask, buildCommand, isGpu, type Check, type Probe, type AcceptanceResult, type StepTimeline } from "./acceptance";
import { timelineBlock } from "./timeline";
export { describeField, settled, timelineBlock } from "./timeline";
import { GUIDES_DIR, guidePart, projectKind, declareKind } from "./guides";
import { WorkerSession, WORKER_AGENT, handover, taskMessage as v2TaskMessage, designMessage, DESIGN_FILE } from "./worker";
import { WRITE_TOOLS, type Backend, type Session, type Turn } from "./opencode";
import { verifyCandidates as projectChecks, checksNow, playtestNow, writePointer, readPointer, latestCheckpoint, checkpointSnapshot, readWorkerTasks, type RunPointer, type WorkerTasks } from "./checks";

/** Planner, design and judge turn limit: a safety cap for a hung session, not a pace (operator 2026-12-07: "Planner
 * should have a much higher cut off time"; 45 -> 90 min 2026-12-10, plan 2026-12-10-next-full-build D6: the judge
 * playing three tracks runs past 45). */
export const PLAN_TIMEOUT_MS = 90 * 60_000;
export interface Need { path: string; reason: string }
export interface Report { status: string; changed: string; check: string; notes: string; needs: Need[] }
export interface Review { verdict: "approve" | "fix"; problems: string; fix_goal: string; missing?: true }

// A verdict line, markdown tolerated ("**Verdict:** fix", "- verdict: approve"); the last one wins.
const VERDICT_LINE = /^[\W_]*verdict[\W_]*?:[\s*_`]*(approve|fix)\b(.*)$/gim;

/** Reads the REVIEW block. A reply with no readable verdict (empty, cut off, "verdict: needs changes", or the
 *  template line "verdict: approve | fix" echoed back) approves, but is marked `missing` so the caller can say so:
 *  a missing review must never pass silently as an approval (plan step 3). */
export function parseReview(text: string): Review {
  let verdict: "approve" | "fix" | undefined, at = -1;
  for (const m of text.matchAll(VERDICT_LINE)) {
    if (/^\s*[|/]\s*(approve|fix)\b/i.test(m[2])) continue;   // the template echoed back
    verdict = m[1].toLowerCase() as "approve" | "fix"; at = m.index!;
  }
  const i = text.lastIndexOf("REVIEW");
  const block = at >= 0 ? text.slice(at) : i >= 0 ? text.slice(i) : text;
  const pIdx = block.search(/^[\W_]*problems[\W_]*?:/mi), fIdx = block.search(/^[\W_]*fix_goal[\W_]*?:/mi);
  const problems = pIdx >= 0 ? block.slice(pIdx, fIdx > pIdx ? fIdx : undefined).replace(/^[\W_]*problems[\W_]*?:\s*/i, "").trim() : "";
  const fix_goal = fIdx >= 0 ? block.slice(fIdx).replace(/^[\W_]*fix_goal[\W_]*?:\s*/i, "").trim() : "";
  const r: Review = { verdict: verdict ?? "approve", problems: /^none\.?$/i.test(problems) ? "" : problems, fix_goal: /^none\.?$/i.test(fix_goal) ? "" : fix_goal };
  if (!verdict) r.missing = true;
  return r;
}

/** What a turn is for: the dashboard draws turns by task and kind. */
export interface TurnMeta { task?: string; kind?: "plan" | "design" | "work" | "fix" | "review" | "judge"; attempt?: number; watch?: boolean;
  /** A continuous worker turn ends only at its milestone's limit: [the milestone's start, its end] (epoch ms). */
  milestone?: { from: number; until: number } }

export interface TaskRecord {
  state: TaskState;
  attempts: number;
  report?: Report;
  problem?: string;
  sessions: string[];
  tokens: { input: number; output: number; reasoning: number; peakContext?: number };
  seconds: number;
  splitFrom?: string;
  granted?: Need[];          // files added to the task's writes on the worker's request
  deferredOn?: string[];     // tasks it waited for after asking for their files
  reviewMissing?: number;    // reviews that gave no readable verdict (counted as approve)
  turns?: number;            // v2: worker turns spent on the task (watchdog nudges and retries included)
  testPlan?: string;         // v2: the task's test plan, as the worker wrote it
}

export interface RunState {
  version: 1;
  request: string;
  root: string;
  created: string;
  graph?: Graph;
  // From planner v2: what the build must deliver, and what tasks share. Task cards carry the parts they need.
  plan?: { requirements: Requirement[]; contracts: Contract[]; assumptions: string[]; out_of_scope: string[]; source: string };
  tasks: Record<string, TaskRecord>;
  split: string[];          // ids of tasks that were already split once
  acceptance?: { rounds: number; ok: boolean; checks: Check[]; shots?: Record<string, string>; fps?: number; renderer?: string };
  finished?: string;
  outcome?: "done" | "failed";
  checkErrors?: string[];   // end checks that could not run (judge or review turn errored): never read as "nothing found"
  worker?: "phased" | "continuous";   // the worker mode; resume keeps it
  mode?: "continuous";                // the same, for the dashboard (set on continuous runs only)
  designTried?: boolean;              // v3 Part A: the design turn ran (with or without a file), so resume skips it
  design?: string;                    // v3 Part A: the worker's design file, relative to the project, once written
  verify?: string[];                  // continuous: the project's checks that passed at the last good point (run start,
                                      // then after each finished task); they must keep passing (governing rule 2)
  findings?: { round: number; items: string[] }[];   // continuous: what acceptance, the judge and the review found
  openFindings?: string[];            // continuous: findings still open when the fix rounds ran out
  uncheckedFixes?: string[];          // the last fix round's findings: the worker was sent them, nothing re-judged them
  judgeSession?: string;              // the first judge pass's session: its re-check continues there (plan 2026-12-10-judge-observe-warm-after-review)
  deadlineHit?: boolean;              // continuous: tasks were left undone because the run deadline passed
  workerAgent?: string;               // the continuous worker's agent, fixed at run start (resume keeps it)
  noTools?: boolean;                  // the worker runs without the harness tools: started so, or from before them (stored worker-v2, or no agent)
  bareWorker?: boolean;               // plain mode: the tools-mode messages without any harness tool named (plan 2026-12-09-bare-worker-judge-shell)
  workerTasks?: WorkerTasks;          // v3 Part B: the worker's own tasks per milestone (set_tasks, task_done), from
                                      // <run>/worker-tasks.json, which only the tool server writes
}

export interface Options {
  root: string;
  request?: string;
  resume?: boolean;
  slots?: number;           // how many tasks may run at once (1 or 2)
  taskTimeoutMs?: number;
  planTimeoutMs?: number;    // planner, design and judge turns (default 90 min: a safety cap for a hung session, not a pace)
  backend: Backend;
  log?: (line: string) => void;
  planDir?: string;         // an approved plan (plan.json from `cli.ts plan`): build it instead of planning
  retryFailed?: boolean;    // with resume: failed tasks run again, even in a finished run
  skillsDir?: string;       // harness skills (plan/*.md, domains/*.md) for planning in one go
  guidesDir?: string;       // product guides (opencode/guides); tests point it at their own
  acceptance?: boolean;     // check the built product after the last task (default: on; runs what the project declares)
  probe?: Probe;            // tests replace the browser
  // Continuous worker (plan v2). Defaults are starting points, all run options (CLI flags), none tuned to a project.
  worker?: "phased" | "continuous";
  budget?: number;          // worker turns per task, watchdog nudges and send-backs included (default 5)
  watchdogMin?: number;     // a turn with no new tool call for this long is interrupted and nudged (default 10)
  pollMs?: number;          // how often a running turn is looked at (default 30 s)
  deadlineMin?: number;     // optional run deadline: past it no new task starts, the end checks still run. None by default
                            // (operator 2026-12-07: "No deadline for future runs, we watch and evaluate"; 60 min is a hope, not a limit)
  fixRounds?: number;       // fix rounds at the end (default 2: checks, fix, checks again, fix, then a last acceptance run)
  finalReview?: boolean;    // one review of the whole change at the end (default off since 2026-12-12: the operator runs Judge & Fix from Plodder; --review)
  milestoneReview?: boolean; // continuous: a quick capped review after each milestone but the last, handed to the next (default on)
  judge?: boolean;          // the judge in the end checks (default off since 2026-12-12, plan 2026-12-12-judge-fix-button; --judge). By hand: cli.ts judge, or Judge & Fix in Plodder
  milestoneMaxMs?: number;  // continuous worker: wall-clock limit of one milestone, all its turns (default MILESTONE_MAX_MS)
  // v3 Part B: the safety net as tools.
  pointerFile?: string;     // where to write the run pointer the tool server reads (cli.ts: defaultPointerFile()); none: not written
  workerAgent?: string;     // the continuous worker's agent (default harness-worker; plan 2026-12-12-agent-chains)
  plannerAgent?: string;    // the planner's agent (default planner-local; cli.ts --agent)
  harnessTools?: boolean;   // false: the worker has no harness tools and no message names them (default true; cli.ts: false unless --harness-tools)
  tools?: boolean;          // the worker has the harness tools: task messages ask for set_tasks instead of a step file
  modelRetryWaitsMs?: number[];   // waits before resending a turn the model could not be reached for (default MODEL_RETRY_WAITS_MS)
}

const ACCEPTANCE_ROUNDS = 2;  // fix tasks made from acceptance failures, at most

const SPLIT_MAX_TASKS = 20;   // a split may take the graph past the planner's 12-task limit

// Continuous worker turns are not cut on a timer (operator 2026-12-08: "drop the timeout and context limit"): the cut
// interrupted working turns mid-file (run 11: t1 and t2). The watchdog interrupts a turn that stops acting; this is the
// safety net for one that acts forever: the old 6 timeouts x 20 min.
export const MILESTONE_MAX_MS = 2 * 60 * 60_000;
const CONTINUE_MAX_CONTEXT = 40_000;  // phased mode: a retry continues the last session only while its context is under this
const MAX_GRANTS = 3;                 // files a worker may add to one task by asking
// Run 10 (2026-12-07): llama-server crashed (out of memory) during the fix turn; that turn and the re-check judge came
// back as errors with no tokens and counted as done and "nothing found". A turn the model could not be reached for now
// waits and is sent again (1 + 2 + 4 + 8 min, inside the turn's own limit); if it still errors, it is reported as such.
export const MODEL_RETRY_WAITS_MS = [60_000, 120_000, 240_000, 480_000];
/** An error that means the model server did not answer (not a bad request): worth waiting for. */
export function isUnreachable(e?: { type?: string; message?: string }): boolean {
  return !!e && /transport|ECONNREFUSED|ECONNRESET|socket|Unable to connect|fetch failed|timed? ?out|50[234]/i.test(`${e.type ?? ""} ${e.message ?? ""}`);
}
const MAX_COMPACTIONS = 2;            // compactions the harness starts within one turn whose context filled up

const FILE_INLINE_MAX = 8_000;     // inline a file's contents into the task message up to this size
const FILES_INLINE_TOTAL = 30_000; // and up to this much in total (~7.5k tokens)

const REVIEW_DIFF_MAX = 160_000;   // the final review's diff, ~45k tokens (was 80k: racer diffs were cut to file names)
const REVIEW_FILE_MAX = 16_000;    // one file's diff in it (was 8k)

/** What the final reviewer gets from the playtest (plan 2026-12-09-judge-motion): how the declared commands ran,
 *  with their output, and the page's published state per step. Empty when the playtest did not run. */
export function reviewEvidence(acc?: AcceptanceResult): string {
  if (!acc?.applies) return "";
  const cmds = acc.checks.filter((c) => c.name.startsWith("command"));
  const timeline = timelineBlock(acc.probe?.frames ?? []);
  return [
    cmds.length ? `PLAYTEST COMMANDS (run in the project folder by the harness):\n${cmds.map((c) => `- ${c.ok ? "pass" : "FAIL"} ${c.name}\n  ${c.detail.slice(0, c.ok ? 500 : 1000).replace(/\n/g, "\n  ")}`).join("\n")}` : "",
    timeline ? `${timeline}\nUse it to check behaviour the diff alone cannot show: an input a requirement says should change something, but nothing changed, or a change the requirements say should not happen. A field that stays the same is fine unless a requirement says it should change.` : "",
  ].filter(Boolean).join("\n\n");
}

/** The judge's message (plan 2026-12-09-judge-hands): the agreed spec and what to report. The judge drives the product
 *  itself (its own shell) and reads the code; nothing of the worker's own acceptance steps is shown, so it picks its
 *  own tests. Re-check: re-test last round's findings, [still|fixed|new]. */
export function judgePrompt(o: { requirements?: Requirement[]; request: string; previous?: string[]; evidence?: string; review?: string[]; changed?: string[] }): string {
  const { requirements, request, previous, evidence, review, changed } = o;
  return [
    previous?.length
      ? `RE-CHECK. The worker was asked to fix these bugs:\n${previous.map((f) => `- ${f}`).join("\n")}\nRe-test each one, and report any new critical or major bug you come across.`
      : "FIND BUGS in the built product against the spec below. Cover every must requirement.",
    // A re-check (plan 2026-12-10-judge-observe-warm-after-review): what the fix touched, so it need not reread the rest.
    previous?.length && changed?.length ? `FILES CHANGED BY THE FIX: ${changed.slice(0, 30).join(", ")}${changed.length > 30 ? ` and ${changed.length - 30} more` : ""}` : "",
    requirements?.length ? `SPEC:\n${requirements.map((q) => `- ${q.id} (${q.priority}): ${q.text}`).join("\n")}` : `SPEC (the request):\n${request}`,
    // The harness's own playtest of this build (plan 2026-12-10-judge-playtest-evidence): start from what it did not cover.
    evidence ? `THE HARNESS PLAYTEST (already run on this build; build on it, do not repeat it):\n${evidence}` : "",
    // The final review runs first (same plan); the judge checks its findings by use, not only the code (Fable review:
    // run21's review found mirrored steering from the code, and only use shows whether a fix got the sign right).
    review?.length ? `THE CODE REVIEW (already run on this build) found these from the code. Report any you see when using the product, as you saw it:\n${review.map((f) => `- ${f}`).join("\n")}` : "",
    "Report critical and major bugs only. Critical: a must requirement missing or broken, a crash, an error, lost data, or the product unusable. Major: a should requirement missing or broken, or anything that breaks the user's experience of what the product is for, even if the spec does not name it.",
    previous?.length
      ? "End your reply with:\nNOTES\n- [still|fixed|new] <the bug, how you saw it, file:line if known> (<requirement id, if one>)"
      : `End your reply with:\nNOTES\n- [critical|major] <the bug, how you saw it, file:line if known> (<requirement id, if one>)\n(worst first), or NOTES followed by none.`,
  ].filter(Boolean).join("\n\n");
}

/** What the judge gets of the playtest: the reviewer's evidence block and the screenshot files (inside the project). */
export function judgeEvidence(acc?: AcceptanceResult, dir?: string): string {
  const shots = Object.entries(acc?.probe?.shots ?? {});
  return [
    reviewEvidence(acc),
    shots.length ? `PLAYTEST SCREENSHOTS (open them with the read tool):\n${shots.map(([k, f]) => `- ${k}: ${dir ? join(dir, f) : f}`).join("\n")}` : "",
  ].filter(Boolean).join("\n\n");
}

export function turnNote(text: string): { done: string; changed: string; next: string } | null {
  const field = (k: string) => [...text.matchAll(new RegExp(`^[\\W_]*${k}[\\W_]*?:\\s*(.+)$`, "gim"))].at(-1)?.[1]?.trim() ?? "";
  const n = { done: field("done"), changed: field("changed"), next: field("next") };
  return n.done || n.changed || n.next ? n : null;
}

export function parseReport(text: string): Report | null {
  const block = text.slice(text.lastIndexOf("REPORT"));
  if (!block.startsWith("REPORT")) return null;
  const field = (k: string) => (block.match(new RegExp(`^${k}:\\s*(.*)$`, "mi"))?.[1] ?? "").trim();
  const notesIdx = block.search(/^notes:/mi);
  const notes = notesIdx >= 0 ? block.slice(notesIdx).replace(/^notes:\s*/i, "").trim().split("\n").filter((l) => !/^needs:/i.test(l)).slice(0, 3).join("\n") : "";
  // needs: <path> - <why>, one line per file the worker asks to change outside its writes (at most 3).
  const needs: Need[] = [...block.matchAll(/^needs:\s*(.+)$/gmi)].map((m) => m[1].trim()).filter((v) => !/^none\.?$/i.test(v)).slice(0, 3)
    .map((v) => { const [, path, reason] = v.match(/^[`'"]?([^\s`'"]+)[`'"]?\s*(?:[-:\u2013\u2014]\s*)?(.*)$/) ?? [, v, ""]; return { path: path!.replace(/[:,;.]+$/, ""), reason: (reason ?? "").trim() }; });
  return { status: field("status"), changed: field("changed"), check: field("check"), notes, needs };
}

/** A path a worker may be given: relative, inside the project, not in .git, node_modules or the harness folder. */
export function projectPath(p: string): boolean {
  const n = p.replace(/\\/g, "/").replace(/^\.\//, "");
  if (!n || /^[a-z]:|^\//i.test(n) || n.split("/").includes("..")) return false;
  return !/^(\.git|node_modules|\.harness)(\/|$)/i.test(n);
}

/** Test files belong in "tests" only: a worker may never edit them in the implement phase. */
export function normalize(g: Graph): Graph {
  const key = (p: string) => p.replace(/\\/g, "/").replace(/^\.\//, "").toLowerCase();
  for (const t of g.tasks) {
    const tests = new Set(t.tests.map(key));
    const writes = t.writes.filter((w) => !tests.has(key(w)));
    if (writes.length) t.writes = writes;
  }
  return g;
}

export class Orchestrator {
  private st!: RunState;
  private dir!: string;
  private log: (line: string) => void;
  private slots: number;
  private seq = 0;                                   // counts task starts (othersSince)
  private startSeq: Record<string, number> = {};     // task id -> seq when it last started
  private timeout: number;
  private taskStart: Record<string, Snapshot> = {};  // task id -> files when it last started (rollback on failure)
  private splitting: Promise<unknown> = Promise.resolve();  // splits run one at a time
  private ws?: WorkerSession;                         // continuous: the worker session carried across tasks
  private wasRunning: string[] = [];                  // tasks a stopped run left running (rolled back on resume)
  private stopNew = false;                            // continuous: a task failed, start no more (fail fast)
  private fixTasks = new Set<string>();               // continuous: the tasks the end checks added
  private stepsReminded = new Set<string>();          // continuous: sessions already reminded to keep a step list

  constructor(private o: Options) {
    this.log = o.log ?? ((l) => console.log(l));
    this.slots = Math.max(1, Math.min(2, o.slots ?? 1));
    this.timeout = o.taskTimeoutMs ?? 20 * 60_000;
  }

  private get continuous() { return this.st?.worker === "continuous"; }
  /** The worker has the harness tools: decided by the agent stored in the run, so a resumed v2 run stays v2. */
  private get tools() { return this.o.tools !== false && !!this.st?.workerAgent && !this.st.noTools; }

  // ------------------------------------------------------------ state on disk
  private runsDir() { return join(this.o.root, ".harness", "runs"); }

  private save() {
    const wt = readWorkerTasks(this.dir);
    if (wt) this.st.workerTasks = wt;
    writeFileSync(join(this.dir, "state.json"), JSON.stringify(this.st, null, 2));
  }

  /** The run pointer (v3 Part B step 2): what the tool server needs to make the harness's own checks for this run.
   *  Written at run start and resume, at each turn start, and when the run ends. Best effort: a pointer that cannot be
   *  written costs the tools, never the run. */
  private pointer(over: Partial<RunPointer> = {}) {
    if (!this.o.pointerFile || !this.st) return;
    try {
      const prev = readPointer(this.o.pointerFile);
      const same = prev?.runDir === this.dir ? prev : null;
      const now = new Date().toISOString();
      writePointer(this.o.pointerFile, {
        version: 1, root: this.o.root, runDir: this.dir, mode: this.continuous ? "continuous" : "phased", pid: process.pid,
        started: same?.started ?? now, updated: now, finished: null, testCommand: this.st.graph?.test_command ?? "none",
        verify: this.st.verify ?? [], milestones: this.st.graph?.tasks.map((t) => t.id) ?? [], turn: same?.turn ?? null,
        runDeadline: this.continuous && this.o.deadlineMin ? new Date(Date.parse(this.st.created) + this.o.deadlineMin * 60_000).toISOString() : null,
        budget: this.continuous ? this.o.budget ?? 5 : undefined, turnsUsed: same?.turnsUsed, watchdogMin: this.continuous ? this.o.watchdogMin ?? 10 : undefined,
        openFindings: this.st.openFindings ?? [], ...over,
      });
    } catch (e: any) { this.event("pointer_error", { error: e.message }); }
  }

  private event(kind: string, data: Record<string, unknown> = {}) {
    appendFileSync(join(this.dir, "events.jsonl"), JSON.stringify({ t: new Date().toISOString(), kind, ...data }) + "\n");
  }

  private say(line: string) { this.log(line); this.event("say", { line }); }

  /** Events in the dashboard contract for continuous runs (plan amendment "the dashboard shows v2 runs"):
   *  {"type": ..., "at": <iso>, ...}. Phased runs keep the older {t, kind} events only. */
  private emit(type: string, data: Record<string, unknown> = {}) {
    if (!this.continuous) return;
    appendFileSync(join(this.dir, "events.jsonl"), JSON.stringify({ type, at: new Date().toISOString(), ...data }) + "\n");
  }

  private open() {
    mkdirSync(this.runsDir(), { recursive: true });
    this.ensureGitignore();
    if (this.o.resume) {
      const runs = readdirSync(this.runsDir()).filter((d) => existsSync(join(this.runsDir(), d, "state.json"))).sort();
      const last = runs.at(-1);
      if (!last) throw new Error("nothing to resume: no earlier run in .harness/runs");
      this.dir = join(this.runsDir(), last);
      this.st = JSON.parse(readFileSync(join(this.dir, "state.json"), "utf8"));
      if (this.st.finished && !this.o.retryFailed) throw new Error(`the last run (${last}) already finished: ${this.st.outcome}. Use --retry-failed to run its failed tasks again.`);
      for (const [id, r] of Object.entries(this.st.tasks)) if (r.state === "running") { r.state = "pending"; this.wasRunning.push(id); }
      if (this.o.retryFailed) {
        const again = Object.entries(this.st.tasks).filter(([, r]) => r.state === "failed").map(([id]) => id);
        for (const id of again) { this.st.tasks[id].state = "pending"; delete this.st.tasks[id].problem; }
        delete this.st.finished; delete this.st.outcome;
        this.event("retry_failed", { tasks: again });
        this.say(`Retrying failed task(s): ${again.join(", ") || "none"}`);
      }
      this.say(`Resuming run ${last}: ${this.st.request}`);
    } else {
      if (!this.o.request) throw new Error("a request is required for a new run");
      const id = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
      this.dir = join(this.runsDir(), id);
      mkdirSync(this.dir, { recursive: true });
      this.st = { version: 1, request: this.o.request, root: this.o.root, created: new Date().toISOString(), tasks: {}, split: [] };
      this.say(`New run ${id}: ${this.o.request}`);
    }
    this.save();
    this.pointer({ turn: null });
  }

  private ensureGitignore() {
    const gi = join(this.o.root, ".gitignore");
    const has = existsSync(gi) && /^\.harness\/?\s*$/m.test(readFileSync(gi, "utf8"));
    if (!has && existsSync(join(this.o.root, ".git"))) appendFileSync(gi, "\n.harness/\n");
  }

  // ------------------------------------------------------------ model calls
  private async turn(session: Session, text: string, meta?: TurnMeta): Promise<Turn> {
    const kind = meta?.kind ?? "work";
    // Planner turns (operator 2026-12-07) get a much longer limit: a plan is one long piece of writing with no tool calls,
    // and cutting it means writing it all again. The limit only catches a hung session.
    // The worker's design turn (v3 Part A) is one long think too: same limit, and it is never watched.
    // The judge plays the product itself (plan 2026-12-09-judge-hands): same limit, which only catches a hung session.
    const deadline = meta?.milestone?.until ?? Date.now() + (kind === "plan" || kind === "design" || kind === "judge" ? (this.o.planTimeoutMs ?? PLAN_TIMEOUT_MS) : this.timeout);
    const card = meta?.task ? this.st.graph?.tasks.find((x) => x.id === meta.task) : undefined;
    this.pointer({ turn: { task: meta?.task ?? null, kind, session: session.id, started: new Date().toISOString(), deadline: new Date(deadline).toISOString(),
      ...(meta?.milestone ? { milestoneStarted: new Date(meta.milestone.from).toISOString() } : {}), ...(card?.done_when ? { taskCheck: card.done_when } : {}) },
      turnsUsed: meta?.task ? this.st.tasks[meta.task]?.turns ?? meta?.attempt ?? 1 : undefined });
    this.emit("turn", { edge: "start", task: meta?.task ?? null, kind, session: session.id, attempt: meta?.attempt ?? 1 });
    let t: Turn;
    try { t = await this.turnInner(session, text, deadline, meta); }
    catch (e) {
      this.emit("turn", { edge: "end", task: meta?.task ?? null, kind, session: session.id, attempt: meta?.attempt ?? 1, tokens: { output: 0, reasoning: 0, input: 0 }, outcome: "error" });
      throw e;
    }
    if (t.compacted) this.event("compaction", { task: meta?.task, session: session.id, context: t.contextTokens ?? 0 });
    this.emit("turn", { edge: "end", task: meta?.task ?? null, kind, session: session.id, attempt: meta?.attempt ?? 1,
      tokens: { output: t.outputTokens, reasoning: t.reasoningTokens, input: t.inputTokens }, context: t.lastContext ?? t.contextTokens ?? 0,
      ...(turnNote(t.text) ? { note: turnNote(t.text) } : {}),
      outcome: t.finish === "timeout" || t.finish === "watchdog" ? t.finish : t.finish === "error" ? "error" : "done" });
    return t;
  }

  private async turnInner(session: Session, text: string, deadline: number, meta?: TurnMeta): Promise<Turn> {
    // The turn's own limit: the planner's and the design turn's long one, or the worker's (Fable review: the first
    // call used this.timeout, so the 45 min planner limit was never applied).
    let t = await this.turnOnce(session, text, Math.max(1, deadline - Date.now()), meta);
    // OpenCode's automatic compaction is on (apply-config.ps1, operator 2026-12-07) and usually acts first; when a turn
    // still reports an overflow, the harness compacts and the turn carries on, within the same limit, at most twice.
    for (let n = 1; n <= MAX_COMPACTIONS && t.overflow && this.o.backend.compact && Date.now() < deadline; n++) {
      this.event("context_overflow", { session: session.id, context: t.contextTokens ?? 0, compaction: n });
      await this.o.backend.compact(session);
      const before = t;
      t = await this.turnOnce(session, [
        "Your context filled up, so the conversation so far has been summarized. Carry on from where you stopped and do not redo finished work.",
        `The instructions you were working on, for reference:\n\n${text}`,
      ].join("\n\n"), deadline - Date.now(), meta);
      // The run's token counts include the work done before the overflow.
      t = { ...t, inputTokens: t.inputTokens + before.inputTokens, outputTokens: t.outputTokens + before.outputTokens,
        reasoningTokens: t.reasoningTokens + before.reasoningTokens, toolCalls: t.toolCalls + before.toolCalls,
        contextTokens: Math.max(t.contextTokens ?? 0, before.contextTokens ?? 0), tools: [...(before.tools ?? []), ...(t.tools ?? [])] };
    }
    const waits = this.o.modelRetryWaitsMs ?? MODEL_RETRY_WAITS_MS;
    for (let n = 0; n < waits.length && t.finish === "error" && !t.overflow && isUnreachable(t.error) && Date.now() + waits[n] < deadline; n++) {
      this.event("model_unreachable", { session: session.id, task: meta?.task, error: t.error?.message, retry: n + 1, waitMs: waits[n] });
      this.say(`${meta?.task ?? meta?.kind ?? "turn"}: the model did not answer (${t.error?.message?.slice(0, 80)}); waiting ${Math.round(waits[n] / 60_000)} min and sending the turn again`);
      await new Promise((r) => setTimeout(r, waits[n]));
      const before = t;
      t = await this.turnOnce(session, [
        "The model server stopped answering and your turn was cut off. The files are as you left them: carry on from where you stopped and do not redo finished work.",
        `The instructions you were working on, for reference:\n\n${text}`,
      ].join("\n\n"), deadline - Date.now(), meta);
      t = { ...t, inputTokens: t.inputTokens + before.inputTokens, outputTokens: t.outputTokens + before.outputTokens,
        reasoningTokens: t.reasoningTokens + before.reasoningTokens, toolCalls: t.toolCalls + before.toolCalls, tools: [...(before.tools ?? []), ...(t.tools ?? [])] };
    }
    return t;
  }

  /** Waits for a turn while watching it (continuous mode): idle, out of time, or no new tool call for watchdogMin
   *  minutes (a spiral: the model thinks without acting). The latter two interrupt the session. */
  private async watchedWait(session: Session, timeoutMs: number, task?: string): Promise<"idle" | "timeout" | "watchdog"> {
    const deadline = Date.now() + timeoutMs, pollMs = this.o.pollMs ?? 30_000, limit = (this.o.watchdogMin ?? 10) * 60_000;
    let tools = -1, since = Date.now();
    for (;;) {
      const left = deadline - Date.now();
      if (left <= 0) { await this.o.backend.interrupt(session).catch(() => {}); return "timeout"; }
      if (await this.o.backend.poll!(session, Math.min(pollMs, left))) return "idle";
      const now = await this.o.backend.lastTurn(session).catch(() => null);
      const n = now?.toolCalls ?? tools;
      if (n !== tools) { tools = n; since = Date.now(); continue; }
      if (Date.now() - since >= limit) {
        await this.o.backend.interrupt(session).catch(() => {});
        this.event("watchdog", { task, session: session.id, minutes: Math.round((Date.now() - since) / 60_000), toolCalls: n });
        this.emit("watchdog", { task: task ?? null, session: session.id, idleMin: Math.round((Date.now() - since) / 60_000) });
        this.say(`${task ?? "turn"}: no tool call for ${Math.round((Date.now() - since) / 60_000)} min, interrupted (watchdog)`);
        return "watchdog";
      }
    }
  }

  private async turnOnce(session: Session, text: string, timeoutMs: number, meta?: TurnMeta): Promise<Turn> {
    await this.o.backend.prompt(session, text);
    if (meta?.watch && this.o.backend.poll) {
      const r = await this.watchedWait(session, timeoutMs, meta.task);
      if (r === "idle") return this.o.backend.lastTurn(session);
      if (r === "timeout") this.event("turn_timeout", { session: session.id, task: meta.task });
      const partial = await this.o.backend.lastTurn(session).catch(() => ({ text: "", inputTokens: 0, outputTokens: 0, reasoningTokens: 0, toolCalls: 0 } as Turn));
      return { ...partial, finish: r };
    }
    try {
      await this.o.backend.wait(session, timeoutMs);
    } catch (e: any) {
      // Out of time: the client has interrupted the session. The phase counts it as one failed attempt
      // (racer run 2 failed a whole task on one slow turn). Other errors still propagate.
      if (!/did not finish within/.test(e.message)) throw e;
      this.event("turn_timeout", { session: session.id, error: e.message });
      const partial = await this.o.backend.lastTurn(session).catch(() => ({ text: "", inputTokens: 0, outputTokens: 0, reasoningTokens: 0, toolCalls: 0 } as Turn));
      return { ...partial, finish: "timeout" };
    }
    return this.o.backend.lastTurn(session);
  }

  private timeoutNote(): string {
    return `your previous attempt ran out of time (${Math.round(this.timeout / 60_000)} min limit) before it finished. Work in smaller steps, run the check once, and end with the REPORT block.`;
  }

  /** The pending rejection plus the timeout note: a timeout never replaces a finding still to be fixed (plan step 4;
   *  racer run 6 lost a review finding this way). */
  private withTimeoutNote(pending: string): string {
    const base = pending.split("\nALSO: ")[0];
    return base && !base.startsWith("your previous attempt ran out of time") ? `${base}\nALSO: ${this.timeoutNote()}` : this.timeoutNote();
  }

  /** New files a worker left behind that belong to no task (probe or scratch files): deleted, not held against it.
   *  A new file that some task writes or tests is not scratch, so implementing early is still caught. */
  private dropScratch(t: Task, before: Snapshot, changed: string[]): string[] {
    const known = this.st.graph!.tasks.flatMap((x) => [...x.writes, ...x.tests]);
    const scratch = changed.filter((f) => !before.has(f) && !inList(f, known) && !extraAllowed(this.o.root, f, before));
    if (!scratch.length) return changed;
    restore(this.o.root, before, scratch);
    this.event("scratch_removed", { task: t.id, files: scratch });
    this.say(`${t.id}: deleted scratch file(s) the worker left behind: ${scratch.join(", ")}`);
    return changed.filter((f) => !scratch.includes(f));
  }

  private addUsage(id: string, t: Turn) {
    const r = this.st.tasks[id];
    if (!r) return;
    r.tokens.input += t.inputTokens; r.tokens.output += t.outputTokens; r.tokens.reasoning += t.reasoningTokens;
    r.tokens.peakContext = Math.max(r.tokens.peakContext ?? 0, t.contextTokens ?? 0);
  }

  // ------------------------------------------------------------ planning
  /** An approved plan from `cli.ts plan` when given, else planner v2 in one go on its own recommendations. */
  private async plan(): Promise<Graph> {
    let doc: PlanDoc, source: string;
    if (this.o.planDir) {
      const file = join(this.o.planDir, "plan.json");
      if (!existsSync(file)) throw new Error(`no plan.json in ${this.o.planDir}`);
      doc = JSON.parse(readFileSync(file, "utf8"));
      let problems: string[];
      if (this.continuous) {
        const v = validatePlanLenient(doc);
        if (v.warnings.length) this.event("plan_warnings", { warnings: v.warnings });
        problems = v.problems;
      } else problems = validatePlan(doc);
      if (problems.length) throw new Error(`the plan in ${this.o.planDir} is not valid:\n- ${problems.join("\n- ")}`);
      source = this.o.planDir;
      for (const f of ["plan.md", "scope.json", "plan.json"]) if (existsSync(join(this.o.planDir, f))) copyFileSync(join(this.o.planDir, f), join(this.dir, f));
      try { this.declareKind(JSON.parse(readFileSync(join(this.o.planDir, "scope.json"), "utf8").replace(/^\uFEFF/, "")).scope?.kind); } catch {}
      this.say(`Building the approved plan from ${this.o.planDir}`);
    } else {
      this.say(`Planning (${this.continuous ? `continuous: planner, then ${this.st.workerAgent}` : "phased: planner, task cards"})...`);
      const r = await makePlan({
        backend: this.o.backend, root: this.o.root, request: this.st.request,
        testCommand: detectTestCommand(this.o.root), repoMap: repoMap(this.o.root, 12_000),
        skillsDir: this.o.skillsDir ?? process.env.HARNESS_SKILLS_DIR ?? join(import.meta.dir, "..", "..", "skills"),
        turn: (sess, text) => this.turn(sess, text, { kind: "plan" }), say: (l) => this.say(l), event: (k, d) => this.event(k, d),
        lenient: this.continuous, agent: this.o.plannerAgent,
      });
      doc = r.plan; source = "planned in one go (recommendations used)";
      this.declareKind(r.scope.kind);
      writeFileSync(join(this.dir, "plan.md"), r.markdown);
      if (r.briefText) writeFileSync(join(this.dir, "brief.md"), r.briefText);
      writeFileSync(join(this.dir, "plan.json"), JSON.stringify(r.plan, null, 2));
    }
    this.st.plan = { requirements: doc.requirements, contracts: doc.contracts, assumptions: doc.assumptions, out_of_scope: doc.out_of_scope, source };
    return normalize({ summary: doc.summary, test_command: doc.test_command, tasks: doc.tasks.map((t) => ({ ...t, depends_on: [...t.depends_on] })) });
  }

  /** The planner's guide kind for a new build, written to .harness/project.json (the project's own file wins), so
   *  this build's worker and judge and later chains get the guide (plan 2026-12-16-guides-for-all-agents). */
  private declareKind(kind: unknown) {
    if (declareKind(this.o.root, kind, this.o.guidesDir ?? GUIDES_DIR)) this.event("kind_declared", { kind });
  }
  private guide(part: "Build" | "Check") { return guidePart(this.o.guidesDir ?? GUIDES_DIR, projectKind(this.o.root), part); }

  /** v3 Part A: the worker's first turn. It thinks the whole build through once and writes .harness/design.md, so the
   *  milestones after it are implementation (the baseline's shape: one long think, then fast building). Guidance, not a
   *  gate: a missing file gets one note back, then the milestones go ahead without it. */
  private async designTurn() {
    const b = await this.ws!.begin("harness: worker");
    if (b.fresh) this.event("session_new", { task: null, session: b.session.id, reason: "design" });
    const s = b.session, file = join(this.o.root, DESIGN_FILE);
    const planMd = existsSync(join(this.dir, "plan.md")) ? readFileSync(join(this.dir, "plan.md"), "utf8") : JSON.stringify(this.st.graph, null, 1);
    const brief = existsSync(join(this.dir, "brief.md")) ? readFileSync(join(this.dir, "brief.md"), "utf8") : "";
    this.say(`Design: the worker thinks the whole build through and writes ${DESIGN_FILE}`);
    let turn = await this.turn(s, designMessage({ summary: this.st.graph!.summary, planMarkdown: planMd, brief, repoMap: repoMap(this.o.root, 6_000), verify: this.st.verify ?? [], guide: this.guide("Build") }), { kind: "design" });
    this.ws!.after(turn);
    if (!existsSync(file) && turn.finish !== "error") {
      this.event("design_missing", { attempt: 1, finish: turn.finish ?? "done" });
      turn = await this.turn(s, `${DESIGN_FILE} does not exist yet. Write it now from what you worked out, then end with the REPORT block.`, { kind: "design", attempt: 2 });
      this.ws!.after(turn);
    }
    this.st.designTried = true;
    if (existsSync(file)) {
      this.st.design = DESIGN_FILE;
      const chars = readFileSync(file, "utf8").length;
      this.event("design", { file: DESIGN_FILE, chars, session: s.id });
      this.say(`Design written: ${DESIGN_FILE} (${chars} characters)`);
    } else {
      this.event("design_missing", { attempt: 2 });
      this.say(`Design: no ${DESIGN_FILE} was written; the milestones go ahead without it`);
    }
    this.save();
  }

  private designText(): string | undefined {
    if (!this.st.design) return undefined;
    const f = join(this.o.root, this.st.design);
    return existsSync(f) ? readFileSync(f, "utf8") : undefined;
  }

  /** The requirements a task delivers and the contracts it makes or uses, for its card and its reviews. */
  private planContext(t: Task): string {
    const p = this.st.plan;
    if (!p) return "";
    const reqs = p.requirements.filter((r) => t.covers?.includes(r.id));
    const cons = p.contracts.filter((c) => c.owner === t.id || c.users.includes(t.id));
    return [
      reqs.length ? `${this.continuous ? "REQUIREMENTS THIS MILESTONE DELIVERS (check each one the way that fits: a test, or running the product)" : "REQUIREMENTS THIS TASK DELIVERS (each needs a test that checks it)"}:\n${reqs.map((r) => `- ${r.id} (${r.priority}${r.check ? `, checked by ${r.check}` : ""}): ${r.text}`).join("\n")}` : "",
      cons.length ? `CONTRACTS (match these names and fields exactly):\n${cons.map((c) => `- ${c.name}: ${c.owner === t.id ? "YOU MAKE THIS" : `made by ${c.owner}, you use it`}. ${c.text}`).join("\n")}` : "",
    ].filter(Boolean).join("\n\n");
  }

  // ------------------------------------------------------------ one task
  private taskMessage(t: Task, phase: string, extra = ""): string {
    const g = this.st.graph!;
    const deps = t.depends_on.map((d) => `- ${d}: ${this.st.tasks[d]?.report?.notes || "done"}`).join("\n");
    let budget = FILES_INLINE_TOTAL;
    const files: string[] = [];
    for (const p of [...new Set([...t.writes, ...t.tests, ...t.reads])]) {
      const full = join(this.o.root, p);
      if (!existsSync(full)) { files.push(`=== ${p} ===\n(does not exist yet)`); continue; }
      const text = readFileSync(full, "utf8");
      if (text.length <= FILE_INLINE_MAX && text.length <= budget) { files.push(`=== ${p} ===\n${text}`); budget -= text.length; }
      else files.push(`=== ${p} ===\n(${text.length} characters: read the parts you need with the read tool)`);
    }
    return [
      `TASK CARD\n${JSON.stringify(t, null, 2)}`,
      this.planContext(t),
      `PROJECT: ${g.summary}\nFull test suite: ${g.test_command}`,
      deps ? `FROM EARLIER TASKS\n${deps}` : "",
      `FILES (current contents)\n${files.join("\n\n")}`,
      extra,
      phase,
    ].filter(Boolean).join("\n\n");
  }

  private protectedTests(except: string): string[] {
    return Object.entries(this.st.tasks)
      .filter(([id, r]) => id !== except && r.state === "done")
      .flatMap(([id]) => this.st.graph!.tasks.find((t) => t.id === id)?.tests ?? []);
  }

  /** Files other running tasks own, so a parallel task's changes are not blamed on this one. */
  private othersFiles(id: string): string[] {
    return this.st.graph!.tasks.filter((t) => t.id !== id && this.st.tasks[t.id]?.state === "running").flatMap((t) => [...t.writes, ...t.tests]);
  }

  /** Taken when a phase starts: the task-start counter and the files running tasks own at that moment. */
  private mark(id: string): { seq: number; files: string[] } {
    return { seq: this.seq, files: this.othersFiles(id) };
  }

  /** Files other tasks may have written during a phase that began at `m`: tasks running then, tasks started
   *  since, and tasks running now. A parallel task can finish mid-phase; its files must still not be blamed on
   *  this task (racer run 2026-12-06: they were, and restoring them deleted the finished task's work). */
  private othersSince(id: string, m: { seq: number; files: string[] }): string[] {
    const later = this.st.graph!.tasks.filter((t) => t.id !== id && (this.startSeq[t.id] ?? 0) > m.seq).flatMap((t) => [...t.writes, ...t.tests]);
    return [...new Set([...m.files, ...later, ...this.othersFiles(id)])];
  }

  /** Runs one task. False only when it failed (the caller then tries a split); a deferred task returns true. */
  private async runTask(t: Task): Promise<boolean> {
    const rec = this.st.tasks[t.id];
    rec.state = "running";
    this.startSeq[t.id] = ++this.seq;
    this.save();
    const started = Date.now();
    this.taskStart[t.id] = snapshot(this.o.root);
    this.say(`${t.id} started: ${t.goal}`);
    try {
      let carry = "";          // why the tests are being written again (from the implement phase)
      for (let round = 1; round <= 2; round++) {
        const testStart = snapshot(this.o.root);
        // Tests are optional per task (governing rule 2026-12-07): a task without test files goes straight to implement.
        const tp = t.tests.length ? await this.testPhase(t, carry) : { ok: true, out: "(this task has no test files)", problem: "" };
        if (!tp.ok) return this.fail(t, `could not write a valid failing test: ${tp.problem.split("\n")[0]}`, started);
        const ip = await this.implementPhase(t, tp.out);
        if (ip.result === "done") {
          rec.report = ip.report;
          rec.state = "done";
          rec.seconds += Math.round((Date.now() - started) / 1000);
          this.save();
          this.say(`${t.id} done in ${rec.seconds}s (${ip.changed.join(", ")})`);
          return true;
        }
        if (ip.result === "deferred") return this.defer(t, ip.waitFor!, ip.problem, started);
        if (ip.result === "test_wrong" && round === 1) {
          // Put the task's test files back as they were before this round, then write the tests again.
          const testFiles = changedFiles(testStart, snapshot(this.o.root)).filter((f) => inList(f, t.tests));
          restore(this.o.root, testStart, testFiles);
          carry = `The previous test for this task was wrong and has been removed: ${ip.problem}`;
          this.say(`${t.id}: the test was wrong, writing it again`);
          continue;
        }
        return this.fail(t, ip.problem, started);
      }
      return this.fail(t, "the test was wrong twice", started);
    } catch (e: any) {
      return this.fail(t, `error: ${e.message}`, started);
    }
  }

  /** PHASE test, then a test review. Up to 3 attempts. A test the reviewer rejects stays on disk and the next attempt
   *  fixes it (it used to be deleted and written again from scratch); an attempt that breaks a rule is undone. */
  private async testPhase(t: Task, carry: string): Promise<{ ok: boolean; out: string; problem: string }> {
    const rec = this.st.tasks[t.id];
    let problem = carry;
    const phaseStart = snapshot(this.o.root);
    const phase = `PHASE test: write the failing test(s) in ${t.tests.join(", ")}. Change no other file. Then end with the REPORT block.`;
    let prev: { session: Session; turn: Turn } | undefined;
    for (let a = 1; a <= 3; a++) {
      rec.attempts++;
      const cont = this.canContinue(a, prev);
      const s = cont ? prev!.session : await this.o.backend.createSession(this.o.root, "harness-worker", `harness: ${t.id} test`);
      if (cont) this.event("session_continued", { task: t.id, phase: "test", attempt: a, session: s.id });
      else rec.sessions.push(s.id);
      const before = snapshot(this.o.root);
      const m = this.mark(t.id);
      const retry = problem ? `YOUR PREVIOUS ATTEMPT WAS REJECTED: ${problem}` : "";
      const turn = await this.turn(s, cont ? this.continueMessage(t, phase, problem) : this.taskMessage(t, phase, retry));
      prev = { session: s, turn };
      this.addUsage(t.id, turn);
      const after = snapshot(this.o.root);
      let changed = changedFiles(before, after).filter((f) => !inList(f, this.othersSince(t.id, m)));
      if (turn.finish === "timeout") {
        this.event("test_phase", { task: t.id, attempt: a, changed, ok: false, problem: "timeout", finish: turn.finish });
        problem = this.withTimeoutNote(problem);
        this.say(`${t.id}: test phase ran out of time, retrying`);
        restore(this.o.root, before, changed);
        continue;
      }
      changed = this.dropScratch(t, before, changed);
      // The gate and the review see everything this phase wrote, so an attempt may edit the last attempt's new lines.
      const sincePhase = changedFiles(phaseStart, snapshot(this.o.root)).filter((f) => !inList(f, this.othersSince(t.id, m)));
      const chk = await checkTestPhase(this.o.root, sincePhase, t.tests, t.done_when, phaseStart);
      this.event("test_phase", { task: t.id, attempt: a, changed: sincePhase, ok: chk.ok, problem: chk.problem, finish: turn.finish });
      if (chk.ok) {
        const diff = sincePhase.map((f) => unifiedDiff(f, phaseStart.get(f)?.data?.toString("utf8") ?? "", readFileSync(join(this.o.root, f), "utf8"))).join("\n\n");
        const rv = await this.review(t, "TEST REVIEW", `NEW TEST CODE (diff):\n${diff}\n\nTHE TEST FAILS NOW (expected, the feature is missing):\n${(chk.run?.out ?? "").slice(-1000)}`);
        this.event("test_review", { task: t.id, attempt: a, verdict: rv.verdict, problems: rv.problems });
        if (rv.verdict !== "fix") { this.say(`${t.id}: failing test written and reviewed`); return { ok: true, out: chk.run?.out ?? "", problem: "" }; }
        problem = `a reviewer found problems in the test: ${rv.problems}. ${rv.fix_goal}\nThe test is still there: fix it in place and keep what is right.`;
        this.say(`${t.id}: test review asked for changes (${rv.problems.split("\n")[0]})`);
        continue;                                   // the test stays for the next attempt to fix
      }
      problem = chk.problem! + (chk.run ? `\nTest output:\n${chk.run.out.slice(-1200)}` : "");
      this.say(`${t.id}: test phase rejected (${chk.problem})`);
      restore(this.o.root, before, changed);        // a rule break: undo this attempt only
    }
    // Out of attempts: put back everything this phase wrote.
    const left = changedFiles(phaseStart, snapshot(this.o.root)).filter((f) => !inList(f, this.othersFiles(t.id)));
    if (left.length) restore(this.o.root, phaseStart, left);
    return { ok: false, out: "", problem };
  }

  /** Attempt 2 goes back to the attempt-1 session, which knows what it wrote. Attempt 3, a retry after a timeout, and
   *  a session whose context passed CONTINUE_MAX_CONTEXT start fresh, so a new look stays the last resort. */
  private canContinue(a: number, prev?: { turn: Turn }): boolean {
    return a === 2 && !!prev && prev.turn.finish !== "timeout" && (prev.turn.contextTokens ?? 0) < CONTINUE_MAX_CONTEXT;
  }

  /** The message for a continued session: it already has the files, so only the card, the rejection and the phase. */
  private continueMessage(t: Task, phase: string, rejection: string): string {
    return [`TASK CARD\n${JSON.stringify(t, null, 2)}`,
      `YOUR LAST ATTEMPT WAS REJECTED. The files are as you left them: fix them in place, do not start over.\n${rejection}`, phase].join("\n\n");
  }

  /** PHASE implement with the gate, the full suite, and a code review. Up to 3 attempts; attempt 2 continues the
   *  attempt-1 session (canContinue). A worker may ask for files outside its writes (decideNeeds). */
  private async implementPhase(t: Task, failOut: string): Promise<{ result: "done" | "test_wrong" | "failed" | "deferred"; problem: string; changed: string[]; report?: Report; waitFor?: string[] }> {
    const rec = this.st.tasks[t.id];
    const guard = [...this.protectedTests(t.id), ...t.tests];
    const taskStart = snapshot(this.o.root);
    let lastOut = failOut, lastProblem = "", lastRule = "";
    const phase = () => `PHASE implement: make the test(s) pass by changing only ${t.writes.join(", ")}. Do not edit the tests. Run: ${t.done_when}\nThen end with the REPORT block.`;
    let prev: { session: Session; turn: Turn } | undefined;
    for (let a = 1; a <= 3; a++) {
      rec.attempts++;
      const cont = this.canContinue(a, prev);
      const s = cont ? prev!.session : await this.o.backend.createSession(this.o.root, "harness-worker", `harness: ${t.id} implement`);
      if (cont) this.event("session_continued", { task: t.id, phase: "implement", attempt: a, session: s.id });
      else rec.sessions.push(s.id);
      const before = snapshot(this.o.root);
      const m = this.mark(t.id);
      const context = a === 1
        ? `THE TEST NOW FAILS AS EXPECTED:\n${lastOut.slice(-1500)}`
        : `THE PREVIOUS ATTEMPT WAS REJECTED: ${lastProblem}\nOutput:\n${lastOut.slice(-1500)}`;
      let turn = await this.turn(s, cont ? this.continueMessage(t, phase(), `${lastProblem}\nOutput:\n${lastOut.slice(-1500)}`) : this.taskMessage(t, phase(), context));
      this.addUsage(t.id, turn);
      let report = parseReport(turn.text);

      // The worker asks for files outside its writes: decided by rule; a grant carries on in the same session.
      let refused = "";
      while (turn.finish !== "timeout" && report?.status === "blocked" && report.needs.length) {
        const d = this.decideNeeds(t, report.needs, guard);
        this.event("file_request", { task: t.id, attempt: a, needs: report.needs, decision: d.kind, detail: d.detail });
        if (d.kind === "defer") return { result: "deferred", problem: d.detail, changed: [], waitFor: d.waitFor };
        if (d.kind === "refuse") { refused = d.detail; break; }
        const paths = report.needs.map((n) => n.path);
        for (const p of paths) if (!inList(p, t.writes)) t.writes.push(p);
        (rec.granted ??= []).push(...report.needs);
        this.save();
        this.say(`${t.id}: granted ${paths.join(", ")} (${report.needs[0].reason || "no reason given"})`);
        turn = await this.turn(s, [`TASK CARD\n${JSON.stringify(t, null, 2)}`,
          `GRANTED: you may now also change ${paths.join(", ")}. Carry on with the task in this session.`, phase()].join("\n\n"));
        this.addUsage(t.id, turn);
        report = parseReport(turn.text);
      }
      prev = { session: s, turn };

      let changed = changedFiles(before, snapshot(this.o.root)).filter((f) => !inList(f, this.othersSince(t.id, m)));
      changed = this.dropScratch(t, before, changed);
      const forbiddenOf = (files: string[]) => files.filter((f) => inList(f, guard) || (!inList(f, t.writes) && !extraAllowed(this.o.root, f, before)));
      if (turn.finish === "timeout") {
        // Keep its changes (the retry can build on them) unless the gate forbids them.
        const forbidden = forbiddenOf(changed);
        if (forbidden.length) restore(this.o.root, before, forbidden);
        this.event("implement_phase", { task: t.id, attempt: a, changed, ok: false, problem: "timeout", finish: turn.finish });
        lastProblem = this.withTimeoutNote(lastProblem);
        this.say(`${t.id}: implement attempt ${a} ran out of time, retrying`);
        continue;
      }
      if (refused) {
        const forbidden = forbiddenOf(changed);
        if (forbidden.length) restore(this.o.root, before, forbidden);
        lastProblem = `you asked for files outside the task's writes and the request was refused: ${refused}. Meet the goal by changing only ${t.writes.join(", ")}.`;
        lastOut = "";
        this.say(`${t.id}: file request refused (${refused})`);
        continue;
      }

      // The worker says the test is wrong: a reviewer decides whether to believe it.
      if (report?.status === "blocked" && /test wrong/i.test(report.notes)) {
        restore(this.o.root, before, changed);
        const rv = await this.review(t, "TEST REVIEW", `The implementer refused to implement, saying: ${report.notes}\n\nTEST FILES:\n${this.fileDump(t.tests)}`);
        this.event("test_challenge", { task: t.id, attempt: a, claim: report.notes, verdict: rv.verdict, problems: rv.problems });
        if (rv.verdict === "fix") return { result: "test_wrong", problem: `${rv.problems}. ${rv.fix_goal}`, changed: [] };
        lastProblem = `you said the test is wrong, but a reviewer checked it against the goal and found it correct. Implement the goal so the test passes.`;
        lastOut = "";
        this.say(`${t.id}: implementer said the test is wrong; reviewer disagreed`);
        continue;
      }

      const chk = await checkImplementPhase(this.o.root, changed, t.writes, guard, t.done_when, before);
      this.event("implement_phase", { task: t.id, attempt: a, changed, ok: chk.ok, problem: chk.problem, finish: turn.finish });
      if (!chk.ok) {
        // The same rule broken twice in a row (not a test failure, whose output changes): stop, with the real reason.
        if (!chk.run && chk.problem === lastRule) return { result: "failed", problem: `the same rejection twice: ${chk.problem}`, changed: [] };
        lastRule = chk.run ? "" : chk.problem!;
        lastProblem = chk.problem!; lastOut = chk.run?.out ?? "";
        if (/outside the task's writes/.test(lastProblem))
          lastProblem += ". Those changes were undone. If the goal really needs one of these files, do not change it: stop and ask with status: blocked and a needs: line.";
        // Undo changes the gate forbids; keep honest attempts so the retry can build on them.
        const forbidden = forbiddenOf(changed);
        if (forbidden.length) restore(this.o.root, before, forbidden);
        this.say(`${t.id}: implement attempt ${a} rejected (${chk.problem})`);
        continue;
      }
      // No regressions: the whole fast suite, when nothing else is running at the same time.
      const g = this.st.graph!;
      if (g.test_command !== "none" && this.othersFiles(t.id).length === 0) {
        const reg = await runCommand(g.test_command, this.o.root);
        if (reg.code !== 0) {
          lastProblem = "the task's tests pass but the full test suite now fails"; lastOut = reg.out;
          this.say(`${t.id}: regression in the full suite, retrying`);
          continue;
        }
      }
      // Code review of everything this task changed so far (all attempts together).
      const now = snapshot(this.o.root);
      const all = changedFiles(taskStart, now).filter((f) => inList(f, t.writes));
      const diff = all.map((f) => unifiedDiff(f, taskStart.get(f)?.data?.toString("utf8") ?? "", now.get(f)?.data?.toString("utf8") ?? "")).join("\n\n");
      const granted = rec.granted?.length
        ? `FILES ADDED TO THIS TASK ON THE WORKER'S REQUEST (not in the plan):\n${rec.granted.map((n) => `- ${n.path}: ${n.reason || "no reason given"}`).join("\n")}\nCheck that each change there is needed for the goal and keeps that file's other behaviour.\n\n`
        : "";
      const rv = await this.review(t, "CODE REVIEW", `${granted}DIFF:\n${diff}\n\nTESTS:\n${this.fileDump(t.tests)}`);
      this.event("code_review", { task: t.id, attempt: a, verdict: rv.verdict, problems: rv.problems });
      if (rv.verdict === "fix" && a < 3) {
        lastProblem = `the tests pass, but a code review found: ${rv.problems}. ${rv.fix_goal}`; lastOut = "";
        this.say(`${t.id}: code review asked for changes (${rv.problems.split("\n")[0]})`);
        continue;
      }
      if (rv.verdict === "fix") this.say(`${t.id}: accepted with open review notes: ${rv.problems.split("\n")[0]}`);
      const rep = report ?? { status: "done", changed: all.join(", "), check: `${t.done_when} -> pass`, notes: "", needs: [] };
      if (rv.verdict === "fix") rep.notes = `${rep.notes}\nreview (unresolved): ${rv.problems}`.trim();
      return { result: "done", problem: "", changed: all, report: rep };
    }
    return { result: "failed", problem: lastProblem, changed: [] };
  }

  /** Decides a worker's request for files outside its writes, by rule (no model call):
   *  unowned, new, or a finished task's file: grant (the full suite and the code review watch the earlier task);
   *  a test file, a path outside the project, a failed task's file, or a task that builds on this one: refuse;
   *  a file a pending or running task will write: wait for that task (once). */
  private decideNeeds(t: Task, needs: Need[], guard: string[]): { kind: "grant" | "refuse" | "defer"; detail: string; waitFor?: string[] } {
    const rec = this.st.tasks[t.id];
    const g = this.st.graph!;
    const fresh = needs.filter((n) => !inList(n.path, t.writes));
    if ((rec.granted?.length ?? 0) + fresh.length > MAX_GRANTS) return { kind: "refuse", detail: `at most ${MAX_GRANTS} files can be added to one task` };
    const refuse: string[] = [], wait = new Set<string>();
    for (const n of needs) {
      const p = n.path;
      if (!projectPath(p)) { refuse.push(`${p}: not a project source file`); continue; }
      if (inList(p, guard) || g.tasks.some((x) => inList(p, x.tests))) { refuse.push(`${p}: test files are protected`); continue; }
      const owner = g.tasks.find((x) => x.id !== t.id && inList(p, x.writes));
      if (!owner) continue;
      const state = this.st.tasks[owner.id]?.state;
      if (state === "done") continue;
      if (state === "failed") { refuse.push(`${p}: belongs to ${owner.id}, which failed`); continue; }
      if (this.dependsOn(owner, t.id)) { refuse.push(`${p}: belongs to ${owner.id}, which builds on this task`); continue; }
      if (rec.deferredOn?.length) { refuse.push(`${p}: belongs to ${owner.id}, and this task already waited once`); continue; }
      wait.add(owner.id);
    }
    if (refuse.length) return { kind: "refuse", detail: refuse.join("; ") };
    if (wait.size) return { kind: "defer", detail: `${needs.map((n) => n.path).join(", ")} from ${[...wait].join(", ")}`, waitFor: [...wait] };
    return { kind: "grant", detail: needs.map((n) => n.path).join(", ") };
  }

  /** Does task `x` depend on task `id`, directly or through other tasks? */
  private dependsOn(x: Task, id: string, seen = new Set<string>()): boolean {
    if (seen.has(x.id)) return false;
    seen.add(x.id);
    return x.depends_on.some((d) => d === id || ((y) => !!y && this.dependsOn(y, id, seen))(this.st.graph!.tasks.find((t) => t.id === d)));
  }

  private fileDump(paths: string[], max = 12_000): string {
    let left = max;
    return paths.map((p) => {
      const full = join(this.o.root, p);
      if (!existsSync(full)) return `=== ${p} ===\n(missing)`;
      const text = readFileSync(full, "utf8");
      const cut = text.length > left ? text.slice(0, Math.max(0, left)) + "\n... (truncated)" : text;
      left -= cut.length;
      return `=== ${p} ===\n${cut}`;
    }).join("\n\n");
  }

  /** One reviewer session. Anything unreadable counts as approve, so the review never blocks on format, but a missing
   *  verdict is logged and counted on the task (`review_missing`, `reviewMissing`), never silent. */
  private async review(t: Task, kind: "TEST REVIEW" | "CODE REVIEW", body: string): Promise<Review> {
    try {
      let turn: Turn | undefined, rv: Review | undefined;
      for (let attempt = 1; attempt <= 2; attempt++) {        // a reply with no verdict is retried once, in a fresh session
        const s = await this.o.backend.createSession(this.o.root, "harness-reviewer", `harness: ${t.id} ${kind.toLowerCase()}${attempt > 1 ? " retry" : ""}`);
        this.st.tasks[t.id]?.sessions.push(s.id);
        turn = await this.turn(s, [`${kind}`, `TASK CARD\n${JSON.stringify(t, null, 2)}`, this.planContext(t), body, "End with the REVIEW block."].filter(Boolean).join("\n\n"), { task: t.id, kind: "review", attempt });
        this.addUsage(t.id, turn);
        rv = parseReview(turn.text);
        if (!rv.missing) return rv;
        if (attempt === 1) this.event("review_retry", { task: t.id, review: kind, finish: turn.finish ?? "" });
      }
      return this.noteMissing(t.id, kind, rv!, turn!);
    } catch (e: any) {
      this.event("review_error", { task: t.id, kind, error: e.message });
      return { verdict: "approve", problems: "", fix_goal: "" };
    }
  }

  private noteMissing(id: string, kind: string, rv: Review, turn: Turn): Review {
    if (!rv.missing) return rv;
    const rec = this.st.tasks[id];
    if (rec) rec.reviewMissing = (rec.reviewMissing ?? 0) + 1;
    this.event("review_missing", { task: id, review: kind, finish: turn.finish ?? "", reply: turn.text.slice(-300) });
    this.say(`${id}: the ${kind.toLowerCase()} gave no readable verdict (${turn.finish === "timeout" ? "timed out" : turn.text.trim() ? "no verdict line" : "empty reply"}); counted as approve`);
    return rv;
  }

  /** Puts the task's own files back as they were when it started, so a retry, a split or a restart starts clean
   *  (Fable review: a failed task left half-done code behind for the next task to trip over). */
  private rollBack(t: Task) {
    const start = this.taskStart[t.id];
    if (!start) return;
    const mine = changedFiles(start, snapshot(this.o.root)).filter((f) => inList(f, [...t.writes, ...t.tests]) && !inList(f, this.othersFiles(t.id)));
    if (mine.length) { restore(this.o.root, start, mine); this.event("rolled_back", { task: t.id, files: mine }); this.say(`${t.id}: put back ${mine.join(", ")}`); }
  }

  /** The task needs files a pending or running task will write: put it back and start it again after that task. */
  private defer(t: Task, waitFor: string[], what: string, started: number): true {
    const rec = this.st.tasks[t.id];
    this.rollBack(t);
    t.depends_on = [...new Set([...t.depends_on, ...waitFor])];
    rec.deferredOn = waitFor;
    rec.state = "pending";
    rec.seconds += Math.round((Date.now() - started) / 1000);
    this.save();
    this.event("deferred", { task: t.id, waitFor, what });
    this.say(`${t.id}: needs ${what}; waits for ${waitFor.join(", ")} and starts again after it`);
    return true;
  }

  private fail(t: Task, problem: string, started: number): false {
    const rec = this.st.tasks[t.id];
    this.rollBack(t);
    rec.state = "failed";
    rec.problem = problem;
    rec.seconds += Math.round((Date.now() - started) / 1000);
    this.save();
    this.say(`${t.id} FAILED: ${problem}`);
    return false;
  }

  // ------------------------------------------------------------ splitting a task that failed twice
  /** Splits run one at a time: two at once would both number their tasks from the same graph (Fable review). */
  private split(t: Task): Promise<boolean> {
    const next = this.splitting.then(() => this.splitNow(t));
    this.splitting = next.catch(() => {});
    return next;
  }

  private async splitNow(t: Task): Promise<boolean> {
    if (this.st.split.includes(t.id) || this.st.tasks[t.id].splitFrom) return false;
    this.st.split.push(t.id);
    this.say(`${t.id}: asking the planner to split it into smaller tasks`);
    const g = this.st.graph!;
    const session = await this.o.backend.createSession(this.o.root, this.o.plannerAgent ?? PLANNER_AGENT, `harness: split ${t.id}`);
    const reply = await this.turn(session, [
      `A task failed twice. Split it into 2 to 4 smaller tasks that together achieve its goal.`,
      `FAILED TASK:\n${JSON.stringify(t, null, 2)}`,
      `WHY IT FAILED: ${this.st.tasks[t.id].problem}`,
      `Name the new tasks ${t.id}.1, ${t.id}.2, and so on. They may depend on each other and on: ${t.depends_on.join(", ") || "nothing"}.`,
      `Use the same JSON shape (summary, test_command "${g.test_command}", tasks).`,
    ].join("\n\n"));
    // Like the first plan, an invalid split is sent back with its problems (racer run 2 gave up on the first one).
    let merged: any = null, newIds: string[] = [], current = reply;
    for (let attempt = 1; attempt <= 3; attempt++) {
      let problems: string[];
      try {
        const sub = extractJson(current.text) as { tasks?: Task[] };
        // The new tasks are named after the failed one (t3 -> t3.1, t3.2) whatever ids the planner used, and their
        // dependencies on each other follow the new names.
        const rename = new Map((sub.tasks ?? []).map((x: Task, i: number) => [x.id, `${t.id}.${i + 1}`]));
        // New tasks deliver the failed task's requirements unless they say which ones.
        const subTasks = (sub.tasks ?? []).map((x: Task) => ({ ...x, id: rename.get(x.id) ?? x.id, depends_on: (x.depends_on ?? []).map((d) => rename.get(d) ?? d) }))
          .map((x: Task) => (t.covers && !x.covers?.length ? { ...x, covers: [...t.covers] } : x));
        merged = { ...g, tasks: [...g.tasks.filter((x) => x.id !== t.id), ...subTasks].map((x: Task) => ({ ...x, depends_on: [...(x.depends_on ?? [])] })) };
        newIds = subTasks.map((x: Task) => x.id);
        // Whatever depended on the failed task now depends on all of its replacements.
        for (const x of merged.tasks) if (x.depends_on.includes(t.id)) x.depends_on = [...x.depends_on.filter((d: string) => d !== t.id), ...newIds];
        problems = validate(merged, SPLIT_MAX_TASKS);
        if (newIds.length < 2) problems.push(`split into at least 2 tasks (got ${newIds.length})`);
      } catch (e: any) { problems = [`could not read JSON: ${e.message}`]; }
      this.event("split", { task: t.id, attempt, problems });
      if (!problems.length) break;
      if (attempt === 3) { this.event("split_rejected", { task: t.id, problems }); return false; }
      this.say(`${t.id}: split had ${problems.length} problem(s), asking the planner to fix them`);
      current = await this.turn(session, `Your split has these problems:\n- ${problems.join("\n- ")}\n\nReply with the corrected JSON block only (the new tasks only).`);
    }
    this.st.graph = normalize(merged);
    for (const id of newIds) this.st.tasks[id] = this.newRecord(t.id);
    delete this.st.tasks[t.id];
    this.save();
    this.say(`${t.id} split into ${newIds.join(", ")}`);
    return true;
  }

  private newRecord(splitFrom?: string): TaskRecord {
    return { state: "pending", attempts: 0, sessions: [], tokens: { input: 0, output: 0, reasoning: 0 }, seconds: 0, ...(splitFrom ? { splitFrom } : {}) };
  }


  // ------------------------------------------------------------ continuous worker (plan v2, governing rule 2)
  // The harness guards; the model decides. Enforced: work is never lost (durable snapshots, rollback, resume), the
  // project is never left more broken than at the last good point (its checks that passed must keep passing), every
  // task is bounded (turn budget, timeout, watchdog, run deadline). Everything else is guidance in worker.md, and
  // what the controller notices (files outside the card, a test plan written after the code) is only logged.

  /** The project's own checks: its test command and its declared build. A check that fails before a task is not held
   *  against it; once it passes it must keep passing. */
  private verifyCandidates(): string[] {
    return projectChecks(this.st.graph?.test_command, this.o.root);   // the same list the run_checks tool uses
  }

  private snapDir(label: string) { return join(this.dir, "snap", label); }

  private pastDeadline(): boolean {
    return !!this.o.deadlineMin && Date.now() > Date.parse(this.st.created) + this.o.deadlineMin * 60_000;
  }

  private filesInline(t: Task, total = 12_000, each = 6_000): string {
    let budget = total;
    return [...new Set([...t.writes, ...t.tests, ...t.reads])].map((p) => {
      const full = join(this.o.root, p);
      if (!existsSync(full)) return `=== ${p} ===\n(does not exist yet)`;
      const text = readFileSync(full, "utf8");
      if (text.length <= each && text.length <= budget) { budget -= text.length; return `=== ${p} ===\n${text}`; }
      return `=== ${p} ===\n(${text.length} characters: read the parts you need)`;
    }).join("\n\n");
  }

  private doneTasks() {
    return this.st.graph!.tasks.filter((x) => this.st.tasks[x.id]?.state === "done")
      .map((x) => ({ id: x.id, goal: x.goal, notes: this.st.tasks[x.id].report?.notes ?? "" }));
  }

  /** Logged, never enforced: did the turn write its test plan before its first code change (plan step 8, D1)? */
  private checkOrder(t: Task, turn: Turn) {
    const writes = (turn.tools ?? []).map((c, i) => ({ ...c, i })).filter((c) => WRITE_TOOLS.test(c.name) && c.path);
    const plan = writes.find((c) => /[\\/]testplans[\\/]/.test(c.path!) || /^\.harness/.test(c.path!));
    const code = writes.find((c) => !/[\\/]\.harness[\\/]|^\.harness/.test(c.path!));
    const order = !plan ? "no test plan" : !code || plan.i < code.i ? "plan first" : "code first";
    this.event("test_plan_order", { task: t.id, order, tools: writes.length });
    if (order === "code first") this.say(`${t.id}: note: the test plan was written after the first code change`);
  }

  /** The session's step list: OpenCode 2.4.3 has no todo route in its API and its todowrite tool is off by default
   *  (an experimental flag), so the worker keeps the list in a file the harness and the dashboard read. */
  private stepsFile(s: Session) { return join(this.dir, "steps", `${s.id}.json`); }
  private stepsDirReady() { mkdirSync(join(this.dir, "steps"), { recursive: true }); }
  private pendingReminder = "";
  private pendingReview = "";   // the quick review of the last milestone, for the start of the next one

  /** Observability, not method: a work turn that edits files before any step list exists gets one reminder per
   *  session (the next message carries it); never a failure. */
  /** The worker's own open tasks for a milestone (set_tasks), as "id (goal); ...", or "" when none or no list. */
  private openWorkerTasks(id: string): string {
    const list = readWorkerTasks(this.dir)?.[id]?.tasks ?? [];
    return list.filter((x) => x.state !== "done").map((x) => `${x.id} (${x.goal.slice(0, 120)})`).join("; ");
  }

  private stepsReminder(s: Session, turn: Turn, hadSteps: boolean): string {
    if (this.stepsReminded.has(s.id) || this.st.bareWorker) return "";   // plain mode keeps no list the controller reads
    const calls = turn.tools ?? [];
    const isSteps = (c: { name: string; path?: string }) => /todo|set_steps|set_tasks/i.test(c.name) || (WRITE_TOOLS.test(c.name) && /[\\/]steps[\\/]/.test(c.path ?? ""));
    const firstEdit = calls.findIndex((c) => WRITE_TOOLS.test(c.name) && !isSteps(c));
    if (firstEdit < 0) return "";
    const firstSteps = calls.findIndex(isSteps);
    if ((firstSteps >= 0 && firstSteps < firstEdit) || (firstSteps < 0 && hadSteps)) return "";
    this.stepsReminded.add(s.id);
    this.event("steps_reminder", { session: s.id });
    return this.tools
      ? "REMINDER: declare this milestone's tasks with harness_set_tasks before you edit, and call harness_task_done as each one works.\n\n"
      : `REMINDER: keep your step list in ${this.stepsFile(s)} (write it before you edit, update the statuses as you go).\n\n`;
  }

  /** Logged, never enforced: files the card did not name, and tests of finished tasks that changed. */
  private scopeNotes(t: Task, changed: string[]) {
    const own = [...t.writes, ...t.tests, "acceptance.json"];
    const outside = changed.filter((f) => !inList(f, own) && !extraAllowed(this.o.root, f, this.taskStart[t.id]));
    const tests = changed.filter((f) => inList(f, this.protectedTests(t.id)));
    if (outside.length || tests.length) {
      this.event("scope_note", { task: t.id, outside, tests });
      this.say(`${t.id}: note: changed outside its card: ${[...outside, ...tests.map((f) => `${f} (an earlier task's test)`)].join(", ")}`);
    }
  }

  /** Puts back everything changed since the task started (one slot, so all of it is this task's), from the durable
   *  snapshot when the run was restarted. */
  /** v3 Part B step 5: a rollback goes to the task's latest checkpoint (the worker saved it while the checks passed),
   *  else to where the task started. */
  private rollBackAll(id: string, reason: string) {
    const cp = latestCheckpoint(this.dir, id);
    const cpSnap = cp ? checkpointSnapshot(this.dir, cp) : null;
    const start = cpSnap ?? this.taskStart[id] ?? readSnapshot(this.snapDir(id));
    if (!start) return;
    const to = cpSnap ? cp!.label : "task start";
    const mine = changedFiles(start, snapshot(this.o.root));
    if (mine.length) { restore(this.o.root, start, mine); this.event("rolled_back", { task: id, files: mine, to }); this.say(`${id}: put back ${mine.join(", ")}${cpSnap ? ` (to checkpoint ${to})` : ""}`); }
    this.emit("rollback", { task: id, reason, files: mine, to });
    this.ws?.rolledBack();
  }

  /** What a rollback of the task would keep, for the send-back message. */
  private rollbackTarget(id: string): string {
    const cp = latestCheckpoint(this.dir, id);
    return cp ? `rolled back to your checkpoint ${cp.label} ("${cp.note}"), which keeps the work up to then` : "rolled back to where it started";
  }

  private failV2(t: Task, problem: string, started: number): false {
    const rec = this.st.tasks[t.id];
    this.rollBackAll(t.id, problem);
    rec.state = "failed"; rec.problem = problem;
    rec.seconds += Math.round((Date.now() - started) / 1000);
    this.stopNew = true;
    this.save();
    this.say(`${t.id} FAILED: ${problem}`);
    return false;
  }

  /** One task in one worker turn (more only for send-backs and watchdog nudges, within the budget). */
  private async runTaskV2(t: Task, extra = ""): Promise<boolean> {
    const rec = this.st.tasks[t.id];
    rec.state = "running";
    this.save();
    const started = Date.now(), until = started + (this.o.milestoneMaxMs ?? MILESTONE_MAX_MS);
    const start = snapshot(this.o.root);
    this.taskStart[t.id] = start;
    writeSnapshot(this.snapDir(t.id), start);
    const planFile = join(this.o.root, ".harness", "testplans", `${t.id}.md`);
    if (existsSync(planFile)) rmSync(planFile);
    this.say(`${t.id} started: ${t.goal}`);
    try {
      const b = await this.ws!.begin("harness: worker");   // one session spans tasks (operator 2026-12-07: name it by role)
      if (b.fresh) { rec.sessions.push(b.session.id); this.event("session_new", { task: t.id, session: b.session.id, reason: b.reason }); }
      const s = b.session;
      const g = this.st.graph!;
      const earlier = t.depends_on.map((d) => `- ${d}: ${this.st.tasks[d]?.report?.notes || "done"}`).join("\n");
      this.stepsDirReady();
      let msg = [
        b.fresh ? handover({ summary: g.summary, requirements: this.st.plan?.requirements, done: this.doneTasks(), repoMap: repoMap(this.o.root, 6_000), design: this.designText() }) : "",
        this.pendingReminder,
        this.pendingReview,
        v2TaskMessage({ task: t, planContext: this.planContext(t), testCommand: g.test_command, verify: this.st.verify ?? [], earlier, files: this.filesInline(t), stepsFile: this.stepsFile(s), harnessTools: !this.st.bareWorker, design: !!this.st.design, tools: this.tools }),
        extra,
      ].filter(Boolean).join("\n\n");
      this.pendingReview = "";
      this.pendingReminder = "";
      const budget = this.o.budget ?? 5;
      let turns = 0, sentRegression = false, sentCheck = false, sentOpen = false, pending = "", checked = false;
      for (;;) {
        if (turns >= budget) return this.failV2(t, `used its ${budget} worker turns${pending ? `; still open: ${pending.split("\n")[0]}` : ""}`, started);
        turns++; rec.turns = (rec.turns ?? 0) + 1; rec.attempts++;   // a timed-out turn gives its turn back below
        const hadSteps = existsSync(this.stepsFile(s)) || !!readWorkerTasks(this.dir)?.[t.id];
        const turn = await this.turn(s, msg, { task: t.id, kind: this.fixTasks.has(t.id) ? "fix" : "work", attempt: turns, watch: true, milestone: { from: started, until } });
        this.addUsage(t.id, turn);
        this.ws!.after(turn);
        if (turn.finish === "timeout") return this.failV2(t, `ran past the ${Math.round((until - started) / 60_000)} min limit for one milestone`, started);
        if (turn.finish === "error") {
          // Still an error after the waits in turnInner: the work did not happen, so the milestone cannot pass as done.
          return this.failV2(t, `the model could not answer: ${turn.error?.message ?? "error with no message"}`, started);
        }
        if (turn.finish === "watchdog") {
          msg = `You have thought for ${this.o.watchdogMin ?? 10} minutes without acting: make the next tool call now, in smaller steps, and carry on with the milestone.${pending ? `\nSTILL TO FIX: ${pending}` : ""}`;
          continue;
        }
        // A turn that ends with no reply and no tool call did nothing (racer-run17, racer-run15, zombie-run6, zombie-xl t1:
        // long thinking, then the model ended its turn); it used to pass as done. Plan 2026-12-09-empty-turn.
        if (!turn.text.trim() && !turn.toolCalls) {
          this.event("empty_turn", { task: t.id, reasoningTokens: turn.reasoningTokens });
          this.say(`${t.id}: the turn ended with no reply and no action, asked to carry on`);
          msg = `Your last turn ended without a reply or any action. Carry on with the milestone: make the next tool call now.${pending ? `\nSTILL TO FIX: ${pending}` : ""}`;
          continue;
        }
        if (!checked && !this.tools) { this.checkOrder(t, turn); checked = true; }   // v3 has no test-plan file
        const reminder = this.stepsReminder(s, turn, hadSteps);
        if (!this.tools) this.scopeNotes(t, changedFiles(start, snapshot(this.o.root)));   // v3 cards name no files: every file was "outside"
        // Enforced: the project's checks that passed before this task still pass.
        const { results, broke } = await checksNow(this.o.root, this.verifyCandidates(), this.st.verify ?? []);   // = run_checks
        this.event("verify", { task: t.id, results: results.map((r) => ({ cmd: r.cmd, ok: r.ok })), broke: broke.map((r) => r.cmd) });
        if (broke.length) {
          for (const r of broke) this.emit("regression", { task: t.id, command: r.cmd, detail: r.out.slice(-600) });
          const what = broke.map((r) => `${r.cmd}:\n${r.out.slice(-1200)}`).join("\n\n");
          if (sentRegression) return this.failV2(t, `broke ${broke.map((r) => r.cmd).join(", ")}, which passed before the task`, started);
          sentRegression = true; pending = `these checks passed before this milestone and fail now: ${broke.map((r) => r.cmd).join(", ")}`;
          msg = `${reminder}REGRESSION: ${pending}. Fix the cause (do not weaken tests). This is the only send-back for it; if it still fails, your milestone is ${this.rollbackTarget(t.id)}.\n\n${what}\n\nEnd with the REPORT block.`;
          this.say(`${t.id}: broke ${broke.map((r) => r.cmd).join(", ")}, sent back once`);
          continue;
        }
        // Guidance: the task's own check, if it declares one, is reported back once; it does not block.
        let note = "";
        if (t.done_when && !/^\s*none\s*$/i.test(t.done_when) && !results.some((r) => r.cmd === t.done_when)) {
          const r = await runCommand(t.done_when, this.o.root);
          if (r.code !== 0 && !sentCheck) {
            sentCheck = true; pending = `the task's check fails: ${t.done_when}`;
            msg = `${reminder}FINDING: ${pending}\n${r.out.slice(-1500)}\nFix it if the failure is real; if the check itself is wrong, say why in your notes. End with the REPORT block.`;
            this.say(`${t.id}: its own check fails, sent back once`);
            continue;
          }
          if (r.code !== 0) note = `its own check still fails (${t.done_when})`;
        }
        // The worker's own task list for this milestone still has open tasks: sent back once (run 9c t4 reported done
        // with 2 of its 3 tasks open). It may drop a task it no longer needs with set_tasks, saying why.
        const open = this.openWorkerTasks(t.id);
        if (open && !sentOpen) {
          sentOpen = true;
          msg = `${reminder}YOUR TASK LIST FOR ${t.id} STILL HAS OPEN TASKS: ${open}\nFinish them and mark each one with task_done. If one is no longer needed, call set_tasks without it and say why in your notes. Then end with the REPORT block.`;
          this.event("open_tasks", { task: t.id, open });
          this.say(`${t.id}: reported done with open tasks (${open}), sent back once`);
          continue;
        }
        this.st.verify = results.filter((r) => r.ok).map((r) => r.cmd);
        rec.report = parseReport(turn.text) ?? { status: "done", changed: changedFiles(start, snapshot(this.o.root)).join(", "), check: "", notes: "", needs: [] };
        if (note) rec.report.notes = `${rec.report.notes}\n${note}`.trim();
        if (existsSync(planFile)) {
          rec.testPlan = readFileSync(planFile, "utf8").slice(0, 4000);
          mkdirSync(join(this.dir, "testplans"), { recursive: true });
          copyFileSync(planFile, join(this.dir, "testplans", `${t.id}.md`));
        }
        if (reminder) this.pendingReminder = reminder;      // no send-back to carry it: it goes with the next task
        rec.state = "done";
        rec.seconds += Math.round((Date.now() - started) / 1000);
        this.save();
        this.say(`${t.id} done in ${rec.seconds}s, ${turns} turn(s)${note ? ` (${note})` : ""}`);
        await this.milestoneReview(t, start);
        return true;
      }
    } catch (e: any) {
      return this.failV2(t, `error: ${e.message}`, started);
    }
  }

  /** The judge: a session (a fresh one, or on a re-check the first pass's) uses the product for what is broken or missing against the accepted
   *  plan, not for polish (operator 2026-12-07: "only things that are major and critical against the original accepted
   *  plan"). Its notes are findings for the worker, never a verdict (governing rule 2). */
  private async judgeNotes(r: AcceptanceResult, previous?: string[], dir?: string, review?: string[], since?: Snapshot | null): Promise<string[]> {
    if (!r.probe) return [];   // the judge drives the product itself; it needs one that builds and serves
    const t0 = Date.now();
    try {
      const text = judgePrompt({ requirements: this.st.plan?.requirements, request: this.st.request, previous, evidence: judgeEvidence(r, dir), review,
        changed: previous?.length && since ? this.diffSince(since).files : undefined });
      // A re-check continues the first pass's session, which still holds the spec, its scripts and what it saw
      // (plan 2026-12-10-judge-observe-warm-after-review: run23's fresh re-check spent 15 min redoing that); a new
      // session when there is none or that turn fails.
      let turn: Turn | undefined, warm = false;
      if (previous?.length && this.st.judgeSession) {
        try {
          turn = await this.turn({ id: this.st.judgeSession }, text, { kind: "judge" });
          if (turn.finish === "error") throw new Error(turn.error?.message ?? "no message");
          warm = true;
        } catch (e: any) {
          if (isUnreachable({ message: e.message })) throw e;   // the model is down: a fresh session would only wait again
          this.event("judge", { warm_failed: e.message });
          turn = undefined;
        }
      }
      if (!turn) {
        const s = await this.o.backend.createSession(this.o.root, "harness-judge", "harness: judge");
        if (!previous?.length) { this.st.judgeSession = s.id; this.save(); }
        // A fresh session gets the guide's Check part; a warm re-check already has it.
        turn = await this.turn(s, [text, this.guide("Check")].filter(Boolean).join("\n\n"), { kind: "judge" });
      }
      if (turn.finish === "error") throw new Error(`the judge's turn errored: ${turn.error?.message ?? "no message"}`);
      const block = turn.text.slice(Math.max(0, turn.text.lastIndexOf("NOTES")));
      const notes = block.split("\n").map((l) => l.trim()).filter((l) => /^[-*]\s+\S/.test(l)).map((l) => l.replace(/^[-*]\s+/, "")).filter((l) => !/^none\b/i.test(l) && !/^\[fixed\]/i.test(l));   // a re-check's [fixed] lines are not findings; no cap (operator 2026-12-09)
      this.event("judge", { notes, recheck: !!previous?.length, warm, seconds: Math.round((Date.now() - t0) / 1000), renderer: r.probe?.renderer });
      return notes;
    } catch (e: any) {
      this.event("judge", { error: e.message });
      (this.st.checkErrors ??= []).push(`judge: ${e.message}`);
      this.say(`End checks: the judge could not run (${e.message.slice(0, 120)})`);
      return [];
    }
  }

  /** The diff from a snapshot to now, each file within REVIEW_FILE_MAX and all within REVIEW_DIFF_MAX; past that, a
   *  file is named for the reviewer to read. */
  private diffSince(start: Snapshot): { files: string[]; diffs: string[] } {
    const now = snapshot(this.o.root);
    const files = changedFiles(start, now);
    let budget = REVIEW_DIFF_MAX;
    const diffs = files.map((f) => {
      const a = start.get(f)?.data?.toString("utf8") ?? "", b = now.get(f)?.data?.toString("utf8") ?? "";
      const d = unifiedDiff(f, a, b, 2, REVIEW_FILE_MAX);
      if (d.length <= budget) { budget -= d.length; return d; }
      return `--- ${f}\n(${a ? "changed" : "new file"}, ${b.split("\n").length} lines: read it if you need it)`;
    });
    return { files, diffs };
  }

  /** A quick look at one finished milestone by reviewer-quick (capped in roles.json) while the build goes on (plan
   *  2026-12-10-milestone-review). Its problems go to the start of the next milestone; nothing waits on its verdict.
   *  Skipped after the last milestone (the final review runs then) and after end-check fix milestones. */
  private async milestoneReview(t: Task, start: Snapshot) {
    if (this.o.milestoneReview === false || this.fixTasks.has(t.id) || this.stopNew) return;
    if (!Object.values(this.st.tasks).some((r) => r.state === "pending")) return;
    const { files, diffs } = this.diffSince(start);
    if (!files.length) return;
    const p = this.st.plan, t0 = Date.now();
    try {
      const s = await this.o.backend.createSession(this.o.root, "harness-reviewer-quick", `harness: ${t.id} milestone review`);
      const turn = await this.turn(s, [
        "MILESTONE REVIEW",
        `PROJECT: ${this.st.graph!.summary}`,
        `MILESTONE CARD\n${JSON.stringify(t, null, 2)}`,
        p?.requirements.length ? `REQUIREMENTS:\n${p.requirements.map((r) => `- ${r.id} (${r.priority}): ${r.text}`).join("\n")}` : `REQUEST:\n${this.st.request}`,
        p?.contracts.length ? `CONTRACTS:\n${p.contracts.map((c) => `- ${c.name}: ${c.text}`).join("\n")}` : "",
        `FILES CHANGED: ${files.join(", ")}`,
        `DIFF:\n${diffs.join("\n\n")}`,
        "End with the REVIEW block.",
      ].filter(Boolean).join("\n\n"), { task: t.id, kind: "review" });
      if (turn.finish === "error") throw new Error(`the turn errored: ${turn.error?.message ?? "no message"}`);
      const rv = parseReview(turn.text);
      this.event("milestone_review", { task: t.id, verdict: rv.verdict, problems: rv.problems, missing: !!rv.missing, seconds: Math.round((Date.now() - t0) / 1000) });
      if (rv.verdict === "fix" && rv.problems && !/^none\b/i.test(rv.problems.trim())) {
        this.pendingReview = `REVIEW OF ${t.id} (a quick review of your last milestone):\n${rv.problems}${rv.fix_goal ? `\nSuggested: ${rv.fix_goal}` : ""}\nFix what is real before you start this milestone. If a point is wrong, say why in your notes.`;
        this.say(`${t.id}: the milestone review found: ${rv.problems.replace(/\s+/g, " ").slice(0, 200)}`);
      }
    } catch (e: any) {
      this.event("milestone_review", { task: t.id, error: e.message, seconds: Math.round((Date.now() - t0) / 1000) });
      this.say(`${t.id}: the milestone review could not run (${e.message.slice(0, 120)})`);
    }
  }

  /** One review of the whole change since the run started (plan step 10): requirements, contracts, test plans and the
   *  diff within a size cap. Its findings are advice for the worker. */
  private async finalReview(re?: { previous: string[]; since: Snapshot | null }, acc?: AcceptanceResult): Promise<string[]> {
    const start = re?.since ?? readSnapshot(this.snapDir("start"));
    if (!start) return [];
    const { files, diffs } = this.diffSince(start);
    if (!files.length) return [];
    const plans = Object.entries(this.st.tasks).filter(([, r]) => r.testPlan).map(([id, r]) => `${id}:\n${r.testPlan}`).join("\n\n");
    const p = this.st.plan;
    const t0 = Date.now();
    try {
      const s = await this.o.backend.createSession(this.o.root, "harness-reviewer", "harness: final review");
      const turn = await this.turn(s, [
        re ? "FINAL REVIEW (RE-CHECK)" : "FINAL REVIEW",
        `PROJECT: ${this.st.graph!.summary}`,
        re ? `RE-CHECK. The worker was asked to fix these problems in the last round:\n${re.previous.map((f) => `- ${f}`).join("\n")}\nThe diff below is what changed since. Give the verdict fix only for one of these problems that is still there, or for something the change broke; otherwise approve.` : "",
        p?.requirements.length ? `REQUIREMENTS:\n${p.requirements.map((r) => `- ${r.id} (${r.priority}${r.check ? `, ${r.check}` : ""}): ${r.text}`).join("\n")}` : `REQUEST:\n${this.st.request}`,
        p?.contracts.length ? `CONTRACTS:\n${p.contracts.map((c) => `- ${c.name}: ${c.text}`).join("\n")}` : "",
        plans ? `TEST PLANS:\n${plans}` : "",
        `FILES CHANGED: ${files.join(", ")}`,
        `DIFF:\n${diffs.join("\n\n")}`,
        reviewEvidence(acc),
        "End with the REVIEW block.",
      ].filter(Boolean).join("\n\n"), { kind: "review" });
      if (turn.finish === "error") throw new Error(`the review's turn errored: ${turn.error?.message ?? "no message"}`);
      const rv = this.noteMissing("review", "FINAL REVIEW", parseReview(turn.text), turn);
      this.event("final_review", { verdict: rv.verdict, missing: !!rv.missing, problems: rv.problems, recheck: !!re, seconds: Math.round((Date.now() - t0) / 1000) });
      return rv.verdict === "fix" ? [`${rv.problems}${rv.fix_goal ? ` (suggested: ${rv.fix_goal})` : ""}`] : [];
    } catch (e: any) {
      this.event("review_error", { task: "final", error: e.message });
      (this.st.checkErrors ??= []).push(`review: ${e.message}`);
      this.say(`End checks: the final review could not run (${e.message.slice(0, 120)})`);
      return [];
    }
  }

  /** After the last task: acceptance (whatever the project declares), the judge and the final review; their findings
   *  go to the worker as a fix milestone, fixRounds times (operator 2026-12-09: judge, fix, judge again, fix, complete).
   *  The first round checks everything; later rounds run the playtest in full, but the judge and the review only
   *  re-check what they found (and report new bugs they meet), and only if they found something. After the last fix
   *  only the playtest runs, so the final state is not stale; nothing is sent back after it. */
  private async finishV2(): Promise<void> {
    const rounds = this.o.fixRounds ?? 2;
    let prev: string[] = [], since: Snapshot | null = null;
    // A run resumed from before 2026-12-09 saved the judge's findings as "vision: " (plan 2026-12-09-agent-names).
    const from = (src: string) => prev.map((f) => f.replace(/^vision: /, "judge: ")).filter((f) => f.startsWith(`${src}: `)).map((f) => f.slice(src.length + 2));
    for (let round = 0; ; round++) {
      const findings: string[] = [];
      const last = round >= rounds;   // after the last fix: the playtest only
      let lastAcc: AcceptanceResult | undefined;
      const out = join(this.dir, `acceptance-${round}`);
      if (this.o.acceptance !== false) {
        const t0 = Date.now();
        const r = (await playtestNow({ root: this.o.root, outDir: out, probe: this.o.probe })).result!;   // = the playtest tool, uncapped
        if (r.applies) {
          lastAcc = r;
          this.st.acceptance = { rounds: round, ok: r.ok, checks: r.checks, shots: r.probe?.shots, fps: r.probe?.fps, renderer: r.probe?.renderer };
          this.event("acceptance", { round, ok: r.ok, checks: r.checks, fps: r.probe?.fps, renderer: r.probe?.renderer, shots: r.probe?.shots, seconds: Math.round((Date.now() - t0) / 1000) });
          for (const c of r.checks) this.say(`  ${c.ok ? "pass" : c.advisory ? "note" : "FAIL"} ${c.name}: ${c.detail.split("\n")[0]}`);
          findings.push(...r.checks.filter((c) => !c.ok && !c.advisory).map((c) => `acceptance: ${c.name}: ${c.detail.slice(0, 600)}`));
        }
      }
      // The review runs before the judge, and the judge is told what it found (plan 2026-12-10-judge-observe-warm-after-review).
      let reviewed: string[] = [];
      if (!last && this.o.finalReview === true && (round ? from("review").length > 0 : !this.pastDeadline())) {
        reviewed = await this.finalReview(round ? { previous: from("review"), since } : undefined, lastAcc);
        findings.push(...reviewed.map((f) => `review: ${f}`));
      }
      if (lastAcc && !last && this.o.judge === true && (round === 0 || from("judge").length))
        findings.push(...(await this.judgeNotes(lastAcc, round ? from("judge") : undefined, out, reviewed, since)).map((n) => `judge: ${n}`));
      (this.st.findings ??= []).push({ round, items: findings });
      for (const f of findings) this.emit("finding", { task: null, source: f.split(":")[0], text: f.slice(f.indexOf(":") + 2) });
      this.save();
      if (last && prev.length) this.st.uncheckedFixes = prev;
      if (!findings.length) { this.say(this.st.checkErrors?.length ? `End checks: nothing found by the checks that ran; ${this.st.checkErrors.length} could not run.` : last ? `End checks: done after ${round} fix round(s).` : "End checks: nothing found."); return; }
      if (last || (round >= 1 && this.pastDeadline())) {
        this.st.openFindings = findings;
        this.say(`End checks: ${findings.length} finding(s) left open after ${round} round(s).`);
        return;
      }
      const g = this.st.graph!;
      const id = `t${Math.max(0, ...g.tasks.map((x) => parseInt(x.id.slice(1), 10)).filter((n) => !isNaN(n))) + 1}`;
      const fix: Task = { id, goal: `Address the findings of the end checks (round ${round + 1}); decide what is real and fix it.`, reads: [],
        writes: [...new Set(g.tasks.flatMap((x) => x.writes))].slice(0, 12), tests: [], depends_on: g.tasks.map((x) => x.id), done_when: "none" };
      g.tasks.push(fix);
      this.fixTasks.add(id);
      this.st.tasks[id] = this.newRecord();
      this.save();
      // The fix milestone keeps the worker's session when its context allows (run 9c: a fresh session spent 5 min
      // re-reading before fixing a one-line problem); the usual context rule decides.
      this.say(`End checks: ${findings.length} finding(s), sent to the worker as ${id}`);
      since = snapshot(this.o.root);
      prev = findings;
      const ok = await this.runTaskV2(fix, `FINDINGS (advice, not verdicts: fix what is real, say in your notes what you left and why):\n${findings.map((f) => `- ${f}`).join("\n")}`);
      if (!ok) { this.st.openFindings = findings; this.save(); return; }
    }
  }

  // ------------------------------------------------------------ main loop
  /** Runs ready tasks (up to the slot count) until nothing more can start. */
  private async drain(): Promise<void> {
    const running = new Map<string, Promise<void>>();
    for (;;) {
      const g = this.st.graph!;
      const states = Object.fromEntries(Object.entries(this.st.tasks).map(([id, r]) => [id, r.state])) as Record<string, TaskState>;
      if (this.continuous && (this.stopNew || this.pastDeadline())) {
        if (!this.stopNew && !running.size && Object.values(this.st.tasks).some((r) => r.state === "pending")) {
          this.st.deadlineHit = true;
          this.emit("deadline", { action: "no new task starts; the end checks still run" });
          this.say(`Run deadline (${this.o.deadlineMin} min) passed: no new task starts; the end checks still run.`);
        }
        if (!running.size) break;
      }
      for (const t of this.continuous && (this.stopNew || this.pastDeadline()) ? [] : ready(g.tasks, states, this.slots)) {
        // Continuous: no splits (fail fast; with a handful of coarse tasks a split means the run has failed).
        const p = (this.continuous ? this.runTaskV2(t) : this.runTask(t).then(async (ok) => {
          if (!ok && !(await this.split(t).catch(() => false))) { /* stays failed */ }
        })).then(() => {}).finally(() => running.delete(t.id));
        running.set(t.id, p);
        states[t.id] = "running";
      }
      if (!running.size) break;
      await Promise.race(running.values());
    }
  }

  async run(): Promise<RunState> {
    this.open();
    // Heartbeat (dashboard): the run's process touches <run>/heartbeat every 30 s while it lives, so a killed or crashed
    // run shows as stopped within minutes instead of looking like it is still going.
    const beat = () => { try { writeFileSync(join(this.dir, "heartbeat"), new Date().toISOString()); } catch { /* best effort */ } };
    beat();
    const hb = setInterval(beat, 30_000); (hb as any).unref?.();
    try { return await this.runInner(); } finally { clearInterval(hb); }
  }

  private async runInner(): Promise<RunState> {
    // The worker mode is fixed when a run starts; resume keeps it.
    this.st.worker ??= this.o.worker ?? "phased";
    // The worker agent too. Agent names lost their versions (plan 2026-12-09-agent-names), then the worker became the
    // hidden harness-worker (plan 2026-12-12-agent-chains): a stored worker or worker-v3 is harness-worker; a worker-v2
    // run, or one from before v3 (which stored none), is harness-worker without the harness tools.
    if (this.st.workerAgent === "worker-v3" || this.st.workerAgent === "worker") this.st.workerAgent = WORKER_AGENT;
    else if (this.st.workerAgent === "worker-v2" || (!this.st.workerAgent && this.o.resume)) { this.st.workerAgent = WORKER_AGENT; this.st.noTools = true; }
    if (!this.st.workerAgent) {   // a new run: resume keeps these
      this.st.workerAgent = this.o.workerAgent ?? WORKER_AGENT;
      if (this.o.tools === false) this.st.noTools = true;
      if (this.o.harnessTools === false) this.st.bareWorker = true;
    }
    if (this.continuous) {
      this.st.mode = "continuous";
      this.slots = 1;
      // Turn time (operator 2026-12-07): no shorter limit in v2. Cutting a working turn loses more time than it saves (run 7
      // lost 11 min when the 8 min limit cut the planner mid-plan), so turns keep the 20 min default; the watchdog and the
      // run deadline are what bound a spiral.
      this.ws = new WorkerSession(this.o.backend, this.o.root, this.st.workerAgent);
      if (!readSnapshot(this.snapDir("start"))) writeSnapshot(this.snapDir("start"), snapshot(this.o.root));
      // A task a stopped run left running is rolled back from its durable start snapshot before it runs again.
      for (const id of this.wasRunning) this.rollBackAll(id, "the run stopped while the task was running");
    }
    this.save();
    if (!this.st.graph) {
      this.st.graph = await this.plan();
      for (const t of this.st.graph.tasks) this.st.tasks[t.id] = this.newRecord();
      this.save();
      this.say(`Plan: ${this.st.graph.tasks.length} tasks. ${this.st.graph.summary}`);
      for (const t of this.st.graph.tasks) this.say(`  ${t.id}${t.depends_on.length ? ` (after ${t.depends_on.join(", ")})` : ""}: ${t.goal}`);
    }
    if (this.continuous && !this.st.verify) {
      const c = await checksNow(this.o.root, this.verifyCandidates(), []), r = c.results;
      this.st.verify = c.passing;
      this.event("verify", { task: "start", results: r.map((x) => ({ cmd: x.cmd, ok: x.ok })) });
      this.say(`Checks that pass at the start and must keep passing: ${this.st.verify.join(", ") || "none yet"}`);
      this.save();
    }
    this.pointer();
    if (this.continuous && !this.st.design && !this.st.designTried && Object.values(this.st.tasks).some((r) => r.state === "pending")) await this.designTurn();
    await this.drain();
    if (this.continuous) {
      // The end checks run unless a task failed (they also run when the deadline left tasks undone). Their findings
      // never fail the run; only runtime breakage does: the product does not build, open, or run without errors.
      const planned = Object.values(this.st.tasks);
      if (!planned.some((r) => r.state === "failed")) await this.finishV2();
      const runtime = (this.st.acceptance?.checks ?? []).filter((c) => !c.ok && !c.advisory && /^(builds|opens|no errors|acceptance\.json)$/.test(c.name));
      return this.finish(planned.every((r) => r.state === "done") && !runtime.length);
    }
    // Acceptance: open the built product like a player. A failure becomes a fix task; at most ACCEPTANCE_ROUNDS.
    while (this.o.acceptance !== false && Object.values(this.st.tasks).every((r) => r.state === "done")) {
      const rounds = this.st.acceptance?.rounds ?? 0;
      this.say("Acceptance: building the product and opening it in a browser...");
      const r = await runAcceptance({ root: this.o.root, outDir: this.dir, probe: this.o.probe });
      if (!r.applies) { this.say("Acceptance: nothing declared and not a web project, skipped"); break; }
      this.st.acceptance = { rounds, ok: r.ok, checks: r.checks, shots: r.probe?.shots, fps: r.probe?.fps, renderer: r.probe?.renderer };
      this.event("acceptance", { round: rounds, ok: r.ok, checks: r.checks, fps: r.probe?.fps, renderer: r.probe?.renderer, shots: r.probe?.shots });
      for (const c of r.checks) this.say(`  ${c.ok ? "pass" : c.advisory ? "note" : "FAIL"} ${c.name}: ${c.detail.split("\n")[0]}`);
      this.save();
      if (r.ok) { this.say("Acceptance passed."); break; }
      if (rounds >= ACCEPTANCE_ROUNDS) { this.say(`Acceptance failed after ${rounds} fix round(s).`); break; }
      const t = fixTask(this.st.graph!, r, rounds + 1, this.st.plan?.requirements);
      this.st.graph!.tasks.push(t);
      this.st.tasks[t.id] = this.newRecord();
      this.st.acceptance.rounds = rounds + 1;
      this.save();
      this.say(`Acceptance failed: added ${t.id} to fix it (${t.goal.slice(0, 160)})`);
      await this.drain();
    }
    return this.finish(Object.values(this.st.tasks).every((r) => r.state === "done") && this.st.acceptance?.ok !== false);
  }

  private finish(ok: boolean): RunState {
    const recs = Object.values(this.st.tasks);
    this.st.finished = new Date().toISOString();
    this.st.outcome = ok ? "done" : "failed";
    this.save();
    this.pointer({ finished: this.st.finished, turn: null });
    const blocked = Object.entries(this.st.tasks).filter(([, r]) => r.state === "pending").map(([id]) => id);
    const failed = Object.entries(this.st.tasks).filter(([, r]) => r.state === "failed").map(([id, r]) => `${id} (${r.problem})`);
    const open = this.st.openFindings?.length ? ` Open findings: ${this.st.openFindings.length}.` : "";
    const acc = this.st.acceptance && !this.st.acceptance.ok && !this.continuous ? ` Acceptance failed: ${this.st.acceptance.checks.filter((c) => !c.ok && !c.advisory).map((c) => c.name).join(", ")}.` : "";
    this.say(ok ? `All ${recs.length} tasks done${this.st.acceptance ? (this.st.acceptance.ok ? ", acceptance passed" : ", acceptance has findings") : ""}${this.st.checkErrors?.length ? ` (could not run: ${this.st.checkErrors.map((e) => e.split(":")[0]).join(", ")})` : ""}.${open}` : `Stopped. Failed: ${failed.join("; ") || "none"}. Blocked: ${blocked.join(", ") || "none"}.${acc}${open}`);
    return this.st;
  }
}
