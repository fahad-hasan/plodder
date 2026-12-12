// Plodder task queue: tasks added from the dashboard, started one at a time when the stack has been idle for a minute.
// Kinds: "fix" (the fix agent) and "change" (the code agent) are one OpenCode session in the project folder; "feature" is the full
// harness in three stages (questions, plan, build), each a job of orchestrator/src/cli.ts. The operator answers the
// questions and approves the plan in the dashboard before anything is built.
// State: D:\Code\_harness\queue\queue.json (tasks + pause switch). Harness jobs run through queue_job.ps1, started by
// the scheduled task PlodderQueueJob (desktop session) so they outlive dashboard restarts; each writes jobs\<id>-<stage>.result.json.
// A task may name a model from queue\models.json (default: the live coder). The queue loads it before the task (a
// model job: start_llm_remote.ps1 -ConfigPath ... -Restart) and loads the live coder again once nothing is queued.
// A feature task may also name an existing plan folder: it then skips planning and builds that plan.
// "chain" (plan 2026-12-12-agent-chains): a list of agent steps snapshotted at add() to
// <project>\.harness\chains\<id>\chain.json and run by orchestrator\src\chain.ts as one job per launch. The job
// ends done, failed, stopped or waiting (questions or approval); the queue reads which from the chain's state.json,
// writes the operator's answers, approval or stop into it, and launches the runner again. A waiting task holds its
// project (later tasks there wait) but not the queue (chainq.ts).
// PLODDER_QUEUE_LAUNCH=spawn (dry runs off the PC): jobs run as `bun run` children instead of the scheduled task.

import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import type { ChainFile, ChainState } from "../orchestrator/src/chain";
import { withAutoCoders, type Step } from "../orchestrator/src/chainlogic";
import { chainTaskState, editChainState, nextTask, planLabel, queueOrder, readOutputs } from "./chainq";

export type Kind = "fix" | "change" | "feature" | "judge-fix" | "chain";   // judge-fix: Plodder's Judge & Fix (plan 2026-12-12-judge-fix-button)
// Kinds and agents lost their old names (plan 2026-12-09-agent-names): tasks saved before then are read as the new ones.
const OLD_KIND: Record<string, Kind> = { bugfix: "fix", local: "change" };
// Agent ids from opencode\agents.json (plan 2026-12-12-agent-chains): the fix and code agents are now the local Coder.
const AGENT_OF: Record<Kind, string> = { fix: "coder-local", change: "coder-local", feature: "planner", "judge-fix": "coder-local", chain: "" };
export type Priority = "low" | "normal" | "high";
export type State = "queued" | "running" | "questions" | "plan_ready" | "done" | "failed" | "cancelled";
type Stage = "ask" | "continue" | "build" | "run" | "chain";   // run: unattended, plan on the recommendations and build in one job; chain: one chain.ts launch

export interface Task {
  id: string; dir: string; title: string; text: string; kind: Kind; priority: Priority; state: State;
  stage?: Stage;                    // feature: the stage that runs next (queued) or now (running)
  created: number; updated: number; started?: number; finished?: number; by?: string;
  session?: string;                 // fix / change: the OpenCode session
  pid?: number; job?: string;       // feature: the running job's process and name (<id>-<stage>)
  planDir?: string; questions?: { id: string; question: string; why?: string; options: string[]; recommended: string }[];
  answers?: Record<string, string>; runId?: string; result?: string; error?: string;
  model?: string;                   // id in models.json; absent = the live coder
  plan?: string;                    // feature: an existing plan folder to build (no planning)
  auto?: boolean;                   // feature: unattended (benchmarks, operator away): one plan-and-run job on the
                                    // planner's recommendations, v3 (continuous worker), no questions, no approval stop
  compactions?: number;             // session tasks: times the queue compacted a full context and carried on
  resumed?: number;                 // ... and when it last did (an idle time before this is the old turn)
  judge?: "cloud" | "local" | "none"; // judge-fix: which judge reads the code first ("none": the operator's findings only)
  images?: string[];                // the operator's screenshots, saved in queue\jobs (only their paths in queue.json)
  chain?: Step[];                   // chain: the steps as added (also in the chain folder's chain.json)
  continuesFrom?: string;           // chain: the output it starts from (a path in the project's outputs.json)
  step?: number;                    // chain: the step it waits at or ended at (1-based)
  sessions?: string[];              // chain: every step's OpenCode sessions, as of the last launch (for cost)
}
export interface ModelChoice { id: string; label: string; config: string | null }

export interface QueueDeps {
  harnessDir: string;                                   // D:\Code\_harness
  roots: string[];                                      // project roots (D:/Code)
  opencode: string; authHeader: () => string;
  sessions: () => Promise<any[]>; isBusy: (s: any) => boolean;
  slotBusy: () => boolean;                              // the model is processing a request now
  timer?: boolean;                                      // false: no tick timer (tests call tick() themselves)
  kill?: (pid: number) => void;                         // ends a job and its children (default: taskkill /T /F)
}

// Feature jobs run the harness: planner, then worker with the harness tools, then the judge. The flag is the only mode
// left (phased is retired, plan 2026-12-09-agent-names); it stays so the job command lines read the same.
const V3 = ["--worker", "continuous"];
const IDLE_MS = 60_000, TICK_MS = 5_000, SESSION_LIMIT_MS = 8 * 60 * 60_000;   // 90 min -> 8 h (operator 2026-12-12: no run deadline by default; a change task outgrew 90 min)
const BUN = "C:\\Users\\USER\\.local\\bin\\bun.cmd";
const AGENTS_FILE = join(import.meta.dir, "..", "opencode", "agents.json");   // the agent registry (keyless)
const spawnLaunch = () => process.env.PLODDER_QUEUE_LAUNCH === "spawn";

export function createQueue(d: QueueDeps) {
  const qDir = join(d.harnessDir, "queue"), jobsDir = join(qDir, "jobs"), file = join(qDir, "queue.json");
  mkdirSync(jobsDir, { recursive: true });
  // loaded: the model the queue last loaded (null = the live coder). modelJob: a model load in progress.
  let db: { paused: boolean; tasks: Task[]; loaded: string | null; modelJob: { job: string; pid: number; target: string; started: number; forTask?: string } | null } = { paused: false, tasks: [], loaded: null, modelJob: null };
  try { db = { paused: false, tasks: [], loaded: null, modelJob: null, ...JSON.parse(readFileSync(file, "utf8")) }; } catch { /* first start */ }
  for (const t of db.tasks) t.kind = OLD_KIND[t.kind] ?? t.kind;
  const modelsFile = join(qDir, "models.json");
  if (!existsSync(modelsFile)) writeFileSync(modelsFile, JSON.stringify([{ id: "default", label: "Live coder", config: null }], null, 2));
  const models = (): ModelChoice[] => { try { return JSON.parse(readFileSync(modelsFile, "utf8").replace(/^\uFEFF/, "")); } catch { return [{ id: "default", label: "Live coder", config: null }]; } };
  const modelOf = (id?: string | null) => models().find((m) => m.id === (id ?? "default")) ?? models()[0];
  const save = () => writeFileSync(file, JSON.stringify(db, null, 2));
  let idleSince: number | null = null, status = "starting", checking = false;

  const find = (id: string) => db.tasks.find((t) => t.id === id);
  const touch = (t: Task, patch: Partial<Task>) => { Object.assign(t, patch, { updated: Date.now() }); save(); };
  const next = () => nextTask(db.tasks);
  const running = () => db.tasks.find((t) => t.state === "running");

  /** The project folder, only if it is an existing direct child of a root (no other paths are accepted). */
  function projectDir(dir: string): string | null {
    const full = resolve(String(dir ?? ""));
    for (const r of d.roots) if (resolve(dirname(full)).toLowerCase() === resolve(r).toLowerCase() && existsSync(full) && statSync(full).isDirectory() && !basename(full).startsWith(".")) return full;
    return null;
  }

  async function oc(method: string, path: string, body?: unknown, timeoutMs = 30_000): Promise<any> {
    const r = await fetch(d.opencode + path, { method, headers: { Authorization: d.authHeader(), "Content-Type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs) });
    const text = await r.text();
    if (!r.ok) throw new Error(`${method} ${path} -> ${r.status}: ${text.slice(0, 200)}`);
    return text ? JSON.parse(text) : null;
  }

  /** The final text of a session's last turn. */
  async function lastAnswer(id: string): Promise<string> {
    const r = await oc("GET", `/api/session/${id}/message?order=desc&limit=100`);
    for (const m of r?.data ?? []) {
      if (m.type === "user") break;
      if (m.type !== "assistant") continue;
      const t = (m.content ?? []).filter((p: any) => p.type === "text").map((p: any) => p.text).join("\n").trim();
      if (t) return t.slice(0, 20_000);
    }
    return "";
  }

  /** The error the session's last step ended with, when it did. */
  async function lastError(id: string): Promise<{ type: string; message: string } | null> {
    const r = await oc("GET", `/api/session/${id}/message?order=desc&limit=20`);
    const m = (r?.data ?? []).find((x: any) => x.type === "assistant");
    return m?.finish === "error" && m.error ? { type: String(m.error.type ?? ""), message: String(m.error.message ?? "") } : null;
  }
  /** Same test as the orchestrator's isOverflow (orchestrator/src/opencode.ts): the context window filled up. */
  const overflowed = (e: { type: string; message: string } | null) => !!e && (/overflow/i.test(e.type) ||
    (/invalid-request/i.test(e.type) && /context (size|length|window)|exceeds? .*context|too long|too many tokens|maximum context/i.test(e.message)));

  // ---- harness jobs ----
  /** Starts queue_job.ps1 for a job name and spec (cli.ts arguments, or { model: config path or "" }); returns the pid. */
  function launch(job: string, spec: unknown): number {
    writeFileSync(join(jobsDir, `${job}.args.json`), JSON.stringify(spec));
    try { require("node:fs").rmSync(join(jobsDir, `${job}.result.json`)); } catch { /* none */ }
    if (spawnLaunch()) return spawnJob(job, spec);
    const script = join(d.harnessDir, "dashboard", "queue_job.ps1"), pidFile = join(jobsDir, `${job}.pid`);
    try { require("node:fs").rmSync(pidFile); } catch { /* none */ }
    // A scheduled task in the operator's desktop session (as the harness runs are started), not WMI: a WMI child
    // lands in session 0, where browsers for play-tests behave differently. Jobs run one at a time, so one task name.
    const arg = `--headless powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "${script}" -Job ${job}`;
    const ps = [
      `$a = New-ScheduledTaskAction -Execute 'conhost.exe' -Argument '${arg.replace(/'/g, "''")}' -WorkingDirectory '${d.harnessDir}'`,
      `$p = New-ScheduledTaskPrincipal -UserId ([Security.Principal.WindowsIdentity]::GetCurrent().Name) -LogonType Interactive -RunLevel Limited`,
      `$s = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew`,
      `Register-ScheduledTask -TaskName PlodderQueueJob -Action $a -Principal $p -Settings $s -Force -ErrorAction Stop | Out-Null`,
      // A registration that fails (an older task owned by an elevated account, say) must not start the old action.
      `if ((Get-ScheduledTask PlodderQueueJob).Actions[0].Arguments -notmatch '-Job ${job}$') { throw 'task PlodderQueueJob still holds another job' }`,
      `Start-ScheduledTask -TaskName PlodderQueueJob -ErrorAction Stop; 'ok'`,
    ].join("; ");
    const out = Bun.spawnSync(["powershell.exe", "-NoProfile", "-Command", ps], { stdout: "pipe", stderr: "pipe" });
    if (!out.stdout.toString().includes("ok")) throw new Error(`could not start the job (${out.stderr.toString().trim().slice(0, 200)})`);
    let pid = 0;
    for (let i = 0; i < 80 && !pid; i++) { Bun.sleepSync(250); try { pid = Number(readFileSync(pidFile, "utf8").trim()); } catch { /* not yet */ } }
    if (!pid) throw new Error("the job did not start within 20 s (task PlodderQueueJob)");
    return pid;
  }
  /** PLODDER_QUEUE_LAUNCH=spawn: the job as a `bun run` child of this process (cli.ts or chain.ts), logging and writing
   *  its result as queue_job.ps1 does. No model loads and no PowerShell scripts on this path. */
  function spawnJob(job: string, spec: any): number {
    const log = join(jobsDir, `${job}.log`);
    const done = (exit: number) => writeFileSync(join(jobsDir, `${job}.result.json`), JSON.stringify({ exit, finished: new Date().toISOString() }));
    if (spec && !Array.isArray(spec) && spec.model !== undefined) { appendFileSync(log, "spawn launch: no model load\n"); done(0); return process.pid; }
    const src = join(d.harnessDir, "orchestrator", "src");
    const argv = Array.isArray(spec) ? [join(src, "cli.ts"), ...spec.map(String)] : spec?.script === "chain" ? [join(src, "chain.ts"), String(spec.file)] : null;
    if (!argv) throw new Error(`the spawn launch cannot run ${JSON.stringify(spec).slice(0, 80)}`);
    appendFileSync(log, `==== ${new Date().toISOString()} ${argv.join(" ")}\n`);
    const fd = openSync(log, "a");
    const p = Bun.spawn([process.execPath, "run", ...argv], { cwd: d.harnessDir, stdout: fd, stderr: fd });
    closeSync(fd);
    p.exited.then((code) => { appendFileSync(log, `==== exit ${code}\n`); done(code ?? 1); });
    return p.pid;
  }
  function startJob(t: Task, stage: Stage, args: unknown) {
    const job = `${t.id}-${stage}`;
    const pid = launch(job, args);
    touch(t, { state: "running", stage, job, pid, started: t.started ?? Date.now(), error: undefined });
  }
  /** Loads a model (id from models.json) for the queue. The task that needs it stays queued until it is up. */
  function loadModel(target: string, forTask?: Task) {
    const m = modelOf(target), job = `model-${target}-${Date.now().toString(36)}`;
    const pid = launch(job, { model: m.config ?? "" });
    db.modelJob = { job, pid, target: m.id, started: Date.now(), forTask: forTask?.id }; save();
  }

  function alive(pid?: number): boolean {
    if (!pid) return false;
    try { process.kill(pid, 0); return true; } catch { return false; }
  }

  function planQuestions(t: Task) {
    const sc = JSON.parse(readFileSync(join(t.planDir!, "scope.json"), "utf8").replace(/^\uFEFF/, ""));
    const answered = sc.answers ?? {};
    return { all: sc.scope?.questions ?? [], open: (sc.scope?.questions ?? []).filter((q: any) => !(q.id in answered)) };
  }

  // ---- chains ----
  const chainDir = (t: Task) => join(t.dir, ".harness", "chains", t.id);
  const chainState = (t: Task): ChainState | null => { try { return JSON.parse(readFileSync(join(chainDir(t), "state.json"), "utf8").replace(/^\uFEFF/, "")); } catch { return null; } };
  const registry = (): { agents: { key: string; label: string; models?: Record<string, unknown> }[] } => JSON.parse(readFileSync(AGENTS_FILE, "utf8").replace(/^\uFEFF/, ""));

  /** The steps of a new chain, checked against agents.json; the auto-added Coders only when the request asks for them. */
  function chainSteps(raw: unknown, autoCoders: boolean): Step[] | string {
    if (!Array.isArray(raw) || !raw.length) return "a chain needs at least one step";
    const agents = registry().agents, steps: Step[] = [];
    for (const [i, s] of raw.entries()) {
      if (s?.agent === "approval") { steps.push({ agent: "approval" }); continue; }
      const a = agents.find((x) => x.key === s?.agent);
      if (!a) return `step ${i + 1}: unknown agent ${String(s?.agent)}`;
      if (typeof s?.model !== "string" || !Object.hasOwn(a.models ?? {}, s.model)) return `step ${i + 1}: ${a.label} has no ${String(s?.model)} model`;
      steps.push({ agent: a.key, model: s.model } as Step);
    }
    return autoCoders ? withAutoCoders(steps) : steps;
  }

  /** The Planner's open questions at a chain's step: the ones its scope.json has no answer for yet. */
  function chainQuestions(t: Task, step: number): NonNullable<Task["questions"]> {
    try {
      const sc = JSON.parse(readFileSync(join(chainDir(t), `${step}-planner`, "scope.json"), "utf8").replace(/^\uFEFF/, ""));
      const all = sc.scope?.questions ?? [], open = all.filter((q: any) => !(q.id in (sc.answers ?? {})));
      return open.length ? open : all;
    } catch { return []; }
  }

  /** Edits the step a chain waits at in its state.json, if it waits for `want`; returns an error for the operator, or null. */
  function editChain(t: Task, want: "questions" | "approval", edit: (s: ChainState["steps"][number]) => void): string | null {
    const now = chainState(t);
    if (!now) return "the chain has no state yet";
    const cur = now.steps?.[now.step - 1];
    if (now.result !== "waiting" || cur?.status !== "waiting" || cur.wait !== want)
      return `step ${now.step} of the chain is not waiting for ${want === "questions" ? "answers" : "an approval"}`;
    try {
      editChainState(join(chainDir(t), "state.json"), (s) => edit(s.steps[s.step - 1]));
      return null;
    } catch (e: any) { return `could not update the chain: ${String(e?.message ?? e).slice(0, 200)}`; }
  }

  /** A chain job ended: the chain's state.json says how (chain.ts exits 0 unless the chain failed or crashed). */
  function chainDone(t: Task, exit: number, tail: string) {
    const st = chainState(t);
    const sessions = st?.steps?.flatMap((s) => s?.sessions ?? []) ?? [];
    const base = { pid: undefined, sessions, ...(st ? { step: st.step } : {}) };
    if (!st || (exit !== 0 && st.result !== "failed")) return touch(t, { ...base, state: "failed", finished: Date.now(), error: `the chain runner ended without a result (exit ${exit})\n${tail}` });
    const m = chainTaskState(st);
    if (m.state === "questions") {
      const questions = chainQuestions(t, st.step);
      if (!questions.length) return touch(t, { ...base, state: "failed", finished: Date.now(), error: `${m.stage}, but its scope.json has no questions` });
      return touch(t, { ...base, state: "questions", questions, result: m.stage });
    }
    if (m.state === "plan_ready") return touch(t, { ...base, state: "plan_ready", result: m.stage });
    if (m.state === "failed") return touch(t, { ...base, state: "failed", finished: Date.now(), error: `${m.stage}\n${tail}` });
    touch(t, { ...base, state: m.state, finished: Date.now(), result: m.state === "done" ? `chain done (${st.steps.length} steps)` : m.stage });
  }

  /** A feature job ended: move the task to its next state. */
  function jobDone(t: Task, exit: number) {
    const log = (() => { try { return readFileSync(join(jobsDir, `${t.job}.log`), "utf8"); } catch { return ""; } })();
    const tail = log.trim().split(/\r?\n/).slice(-6).join("\n");
    if (t.kind === "chain") return chainDone(t, exit, tail);
    if (t.kind === "judge-fix") {
      const report = (() => { try { return readFileSync(join(jobsDir, `${t.job}.report.md`), "utf8"); } catch { return ""; } })();
      if (exit !== 0) return touch(t, { state: "failed", pid: undefined, finished: Date.now(), error: `Judge & Fix failed (exit ${exit})\n${tail}`, ...(report ? { result: report } : {}) });
      return touch(t, { state: "done", pid: undefined, finished: Date.now(), result: report || tail });
    }
    if (exit !== 0) return touch(t, { state: "failed", pid: undefined, finished: Date.now(), error: `${t.stage} step failed (exit ${exit})\n${tail}` });
    if (t.stage === "ask" || t.stage === "continue") {
      if (t.stage === "continue" && existsSync(join(t.planDir!, "plan.json"))) return touch(t, { state: "plan_ready", pid: undefined, questions: undefined });
      const q = planQuestions(t);
      if (q.open.length) return touch(t, { state: "questions", pid: undefined, questions: q.open });
      if (t.stage === "continue") return touch(t, { state: "failed", pid: undefined, finished: Date.now(), error: `planning ended without a plan\n${tail}` });
      return touch(t, { state: "queued", stage: "continue", pid: undefined, answers: t.answers ?? {} });   // nothing to ask: plan now
    }
    // build finished: the newest run in the project is this one
    const runs = join(t.dir, ".harness", "runs");
    const ids = existsSync(runs) ? readdirSync(runs).sort().reverse() : [];
    let outcome = "", runId = ids[0];
    try { const st = JSON.parse(readFileSync(join(runs, runId, "state.json"), "utf8")); outcome = st.outcome ?? ""; } catch { /* no state */ }
    touch(t, { state: outcome && outcome !== "done" && outcome !== "passed" ? "failed" : "done", pid: undefined, finished: Date.now(), runId, result: outcome ? `run ${runId}: ${outcome}` : tail });
  }

  /** The spec of a project's last queue build (its request and plan), for the judge of a judge-fix task. */
  function specsFor(dir: string): string[] {
    const b = db.tasks.filter((x) => x.kind === "feature" && x.state === "done" && x.dir.toLowerCase() === dir.toLowerCase())
      .sort((a, b) => (b.finished ?? 0) - (a.finished ?? 0))[0];
    if (!b) return [];
    return [join(jobsDir, `${b.id}.request.txt`), ...(b.planDir ? [join(b.planDir, "plan.md")] : [])].filter((f) => existsSync(f));
  }

  /** The task's text, plus where its screenshots are (session and feature tasks read them with their read tool). */
  function withImages(t: Task): string {
    if (!t.images?.length) return t.text;
    return `${t.text}\n\nThe operator attached ${t.images.length === 1 ? "a screenshot" : `${t.images.length} screenshots`}; open ${t.images.length === 1 ? "it" : "them"} with your read tool:\n${t.images.map((f) => `- ${f}`).join("\n")}`;
  }

  function dispatch(t: Task) {
    // A chain: chain.ts runs (or resumes) it from the chain.json written at add().
    if (t.kind === "chain") return startJob(t, "chain", { script: "chain", file: join(chainDir(t), "chain.json") });
    if (t.kind === "judge-fix") {
      // One job: snapshot, pack, judge, merge with the operator's findings, fix (dashboard\judge_fix.ps1).
      const notes = join(jobsDir, `${t.id}.notes.txt`);
      writeFileSync(notes, t.text);
      return startJob(t, "run", { script: "judge_fix", dir: t.dir, judge: t.judge ?? "cloud", notes: t.text ? notes : "", images: t.images ?? [], specs: specsFor(t.dir) });
    }
    if (t.kind === "feature") {
      t.planDir ??= t.plan ?? join(t.dir, ".harness", "plans", `queue-${t.id}`);
      mkdirSync(t.planDir, { recursive: true });
      const stage = t.stage ?? "ask";
      if (stage === "run") {
        const req = join(jobsDir, `${t.id}.request.txt`);
        writeFileSync(req, withImages(t));
        return startJob(t, stage, ["plan-and-run", t.dir, "--request-file", req, "--accept-recommendations", ...V3]);
      }
      if (stage === "ask") {
        const req = join(jobsDir, `${t.id}.request.txt`);
        writeFileSync(req, withImages(t));
        return startJob(t, stage, ["plan", t.dir, "--request-file", req, "--ask", "--out", t.planDir, ...V3]);
      }
      if (stage === "continue") {
        const ans = join(jobsDir, `${t.id}.answers.json`);
        writeFileSync(ans, JSON.stringify(t.answers ?? {}));
        return startJob(t, stage, ["plan", t.dir, "--continue", t.planDir, "--answers", ans, ...V3]);
      }
      return startJob(t, "build", ["plan-and-run", t.dir, "--plan", t.planDir, ...V3]);
    }
    // fix / change: one OpenCode session; the turn runs inside OpenCode, so it survives dashboard restarts too
    touch(t, { state: "running", started: Date.now() });
    (async () => {
      try {
        const s = await oc("POST", "/api/session", { title: `queue: ${t.title}`, agent: AGENT_OF[t.kind], location: { directory: t.dir } });
        touch(t, { session: s.data.id });
        await oc("POST", `/api/session/${s.data.id}/prompt`, { text: withImages(t) });
      } catch (e: any) { touch(t, { state: "failed", finished: Date.now(), error: String(e?.message ?? e) }); }
    })();
  }

  /** Harness activity the cheap checks cannot see: scheduled runs, benchmarks, cli.ts processes. Slow (~1 s), so
   *  it runs only when a task is about to start. Returns what is going on, or "" when nothing is. */
  function harnessActivity(): string {
    if (spawnLaunch()) return "";   // a dry run off the PC: no scheduled tasks to look at
    if (existsSync("D:\\Code\\_utils\\logs\\bench-current.txt")) return "a benchmark config is loaded";
    const ps = `$t = Get-ScheduledTask -TaskName LocalHarnessRun,HarnessReplay,PlanBench -ErrorAction SilentlyContinue | Where-Object State -eq 'Running' | ForEach-Object TaskName; $p = Get-CimInstance Win32_Process -Filter "Name='bun.exe'" | Where-Object { $_.CommandLine -match 'cli\\.ts' -and $_.CommandLine -notmatch 'queue_job' } | Select-Object -First 1; (@($t) + @($(if ($p) { 'cli.ts process' }))) -join ', '`;
    const out = Bun.spawnSync(["powershell.exe", "-NoProfile", "-Command", ps], { stdout: "pipe" });
    const busy = out.stdout.toString().trim();
    // our own feature job counts as queue work, not foreign harness activity
    return busy && !running() ? busy : "";
  }

  async function tick() {
    if (checking) return;
    checking = true;
    try {
      const all = await d.sessions();
      const now = Date.now();
      // a model load in progress blocks everything else
      if (db.modelJob) {
        const mj = db.modelJob, res = join(jobsDir, `${mj.job}.result.json`);
        if (existsSync(res)) {
          const x = JSON.parse(readFileSync(res, "utf8").replace(/^\uFEFF/, ""));
          db.modelJob = null;
          if (Number(x.exit) === 0) { db.loaded = mj.target === "default" ? null : mj.target; save(); idleSince = now; status = `loaded ${modelOf(mj.target).label}`; }
          else {
            save();
            const t = mj.forTask ? find(mj.forTask) : undefined;
            if (t && t.state === "queued") touch(t, { state: "failed", finished: now, error: `${modelOf(mj.target).label} did not load (exit ${x.exit}); see queue\\jobs\\${mj.job}.log` });
            status = `model load failed: ${modelOf(mj.target).label}`;
          }
        } else if (!alive(mj.pid) && now - mj.started > 30_000) { db.modelJob = null; save(); status = "model load stopped without a result"; }
        else { status = `loading model: ${modelOf(mj.target).label} (${Math.round((now - mj.started) / 1000)} s)`; return; }
      }
      // follow the running task
      const r = running();
      if (r?.kind === "feature" || r?.kind === "judge-fix" || r?.kind === "chain") {
        const res = join(jobsDir, `${r.job}.result.json`);
        if (existsSync(res)) { const x = JSON.parse(readFileSync(res, "utf8").replace(/^\uFEFF/, "")); jobDone(r, Number(x.exit ?? 1)); }
        else if (!alive(r.pid) && now - (r.updated ?? 0) > 30_000) touch(r, { state: "failed", finished: now, pid: undefined, error: "the job stopped without a result (killed or the PC restarted)" });
      } else if (r && r.session) {
        const s = all.find((x) => x.id === r.session);
        if (!s) { if (now - (r.started ?? now) > 60_000) touch(r, { state: "failed", finished: now, error: "the OpenCode session is gone" }); }
        else if (!d.isBusy(s) && (s.time?.idle ?? 0) > Math.max(r.started ?? 0, r.resumed ?? 0)) {
          // OpenCode's automatic compaction is off: a turn that filled the context is compacted here and carries on
          // (at most twice), as the orchestrator does for harness turns.
          const err = await lastError(r.session).catch(() => null);
          if (overflowed(err) && (r.compactions ?? 0) < 2) {
            await oc("POST", `/api/session/${r.session}/compact`, { delivery: "steer" });
            await oc("POST", `/api/session/${r.session}/prompt`, { text: `Your context filled up, so the conversation so far has been summarized. Carry on from where you stopped and do not redo finished work. The task, for reference:\n\n${r.text}` });
            touch(r, { compactions: (r.compactions ?? 0) + 1, resumed: now });
            status = `running: ${r.title} (context compacted)`;
            return;
          }
          if (err && !/aborted/i.test(err.type)) touch(r, { state: "failed", finished: now, error: `the session stopped with an error: ${err.message.slice(0, 200)}` });
          else touch(r, { state: "done", finished: now, result: await lastAnswer(r.session).catch(() => "") });
        }
        else if (now - (r.started ?? now) > SESSION_LIMIT_MS) { await oc("POST", `/api/session/${r.session}/interrupt`, {}).catch(() => {}); touch(r, { state: "failed", finished: now, error: `stopped after ${SESSION_LIMIT_MS / 3_600_000} hours` }); }
      } else if (r && now - (r.started ?? now) > 60_000) touch(r, { state: "failed", finished: now, error: "the session never started" });

      // idle rule: model not processing, no OpenCode session working, no queue task running, for a minute
      const why = running() ? `running: ${running()!.title}` : d.slotBusy() ? "waiting: the model is working" : all.some(d.isBusy) ? "waiting: an OpenCode session is working" : "";
      if (why) { idleSince = null; status = why; return; }
      idleSince ??= now;
      const t = next();
      const left = IDLE_MS - (now - idleSince);
      if (!t) {
        // nothing queued: put the live coder back if the queue loaded another model
        if (db.loaded && !db.paused) {
          if (left > 0) { status = `idle: loads the live coder again in ${Math.ceil(left / 1000)} s`; return; }
          if (harnessActivity()) { idleSince = now; status = "idle"; return; }
          loadModel("default"); status = "loading model: the live coder"; return;
        }
        // Queued tasks that wait behind a task the operator has to answer or approve in the same project.
        const held = [...new Set(db.tasks.filter((x) => x.state === "queued").map((x) => basename(x.dir)))];
        status = held.length ? `held: ${held.join(", ")} ${held.length === 1 ? "waits" : "wait"} for you` : "idle: nothing queued"; return;
      }
      if (db.paused) { status = "paused"; return; }
      if (left > 0) { status = `waiting: starts after ${Math.ceil(left / 1000)} s more idle`; return; }
      const other = harnessActivity();
      if (other) { idleSince = now; status = `waiting: ${other}`; return; }
      const want = modelOf(t.model).id, have = db.loaded ?? "default";
      if (want !== have) { loadModel(want, t); status = `loading model: ${modelOf(want).label}`; return; }
      dispatch(t);
      status = `running: ${t.title}`;
    } catch (e: any) {
      status = `queue error: ${String(e?.message ?? e).slice(0, 160)}`;
    } finally { checking = false; }
  }
  if (d.timer !== false) setInterval(tick, TICK_MS);

  return {
    view() {
      const order = queueOrder(db.tasks).map((t) => t.id);   // held tasks (an earlier task in the project waits) last
      // Model labels lose a trailing config file name: "Live coder (llm-stack.json)" reads "Live coder".
      const recent = Date.now() - 7 * 86400_000;
      return { paused: db.paused, status, idleSince, order, models: models().map(({ id, label }) => ({ id, label: label.replace(/\s*\([\w.-]+\.json\)$/, "") })), loaded: db.loaded ?? "default", loading: db.modelJob?.target ?? null, tasks: db.tasks.filter((t) => !["done", "failed", "cancelled"].includes(t.state) || (t.finished ?? t.updated) > recent).sort((a, b) => b.created - a.created) };
    },
    add(body: any, by: string): Task | string {
      const dir = projectDir(body?.dir);
      if (!dir) return "unknown project folder";
      if (typeof body?.text !== "string") return "describe the task (text must be a string)";
      const text = body.text.replace(/\r\n/g, "\n").trim().slice(0, 20_000);
      const kind = (["fix", "change", "feature", "judge-fix", "chain"] as const).find((k) => k === (OLD_KIND[body?.kind] ?? body?.kind));
      if (!kind) return "unknown kind";
      if (text.length < 5 && kind !== "judge-fix" && kind !== "chain") return "describe the task";   // a chain only warns (the add form)
      let chain: Step[] | undefined, continuesFrom: string | undefined;
      if (kind === "chain") {
        const steps = chainSteps(body?.steps, body?.autoCoders === true);
        if (typeof steps === "string") return steps;
        chain = steps;
        // Always read (seed) the project's outputs first: once chain.ts writes outputs.json, its old plans are never listed.
        const outs = readOutputs(dir);
        if (body?.continuesFrom) {
          const want = String(body.continuesFrom);
          const o = outs.find((x) => x.id === want || resolve(x.path) === resolve(want));
          if (!o) return "continues from an unknown output";
          continuesFrom = o.path;
        }
      }
      // Judge & Fix: the judge to use, the operator's findings (optional unless there is no judge), screenshots.
      const judge = kind === "judge-fix" ? (["cloud", "local", "none"] as const).find((j) => j === body?.judge) : undefined;
      if (kind === "judge-fix" && !judge) return "pick a judge: cloud, local or none";
      if (judge === "none" && !text) return "with no judge, write the findings to fix";
      const imgs: { ext: string; data: Buffer }[] = [];
      if (body?.images != null && !(Array.isArray(body.images) && !body.images.length)) {
        if (!Array.isArray(body.images) || body.images.length > 8) return "at most 8 images";
        for (const u of body.images) {
          const m = /^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/=]+)$/.exec(String(u));
          if (!m) return "images must be PNG, JPEG or WebP";
          const data = Buffer.from(m[2], "base64");
          if (data.length > 10 * 1024 * 1024) return "an image is over 10 MB";
          imgs.push({ ext: m[1] === "jpeg" ? "jpg" : m[1], data });
        }
      }
      const priority = (["low", "normal", "high"] as const).find((p) => p === body?.priority) ?? "normal";
      const model = body?.model && body.model !== "default" ? models().find((m) => m.id === body.model)?.id : undefined;
      if (body?.model && body.model !== "default" && !model) return "unknown model";
      let plan: string | undefined;
      if (body?.plan) {
        if (kind !== "feature") return "an existing plan is built by a feature task";
        const pd = resolve(String(body.plan));
        if (resolve(dirname(pd)).toLowerCase() !== join(dir, ".harness", "plans").toLowerCase() || !existsSync(join(pd, "plan.json"))) return "no such plan in this project";
        plan = pd;
      }
      const auto = kind === "feature" && body?.auto === true && !plan ? true : undefined;
      const labels = () => { const ag = registry().agents; return chain!.map((s) => (s.agent === "approval" ? "Approval" : ag.find((a) => a.key === s.agent)!.label)).join(" > "); };
      const first = kind === "judge-fix" ? `Judge & Fix (${judge}): ${text.split("\n")[0] || basename(dir)}` : kind === "chain" && !text ? `${labels()}: ${basename(dir)}` : text.split("\n")[0];
      const t: Task = { id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6), dir, text, kind, priority, state: "queued",
        title: first.length > 80 ? first.slice(0, 77) + "..." : first, created: Date.now(), updated: Date.now(), by,
        ...(model && kind !== "judge-fix" ? { model } : {}), ...(judge ? { judge } : {}), ...(kind === "feature" ? { stage: (plan ? "build" : auto ? "run" : "ask") as Stage, ...(auto ? { auto } : {}), ...(plan ? { plan, planDir: plan } : {}) } : {}),
        ...(chain ? { chain, ...(continuesFrom ? { continuesFrom } : {}) } : {}) };
      if (imgs.length) t.images = imgs.map((im, i) => { const f = join(jobsDir, `${t.id}.img-${i + 1}.${im.ext}`); writeFileSync(f, im.data); return f; });
      if (chain) {
        // The snapshot chain.ts runs: editing a template later never changes this chain.
        const cf: ChainFile = { task: t.id, dir, request: text, images: t.images ?? [], ...(continuesFrom ? { input: continuesFrom } : {}), steps: chain };
        mkdirSync(chainDir(t), { recursive: true });
        writeFileSync(join(chainDir(t), "chain.json"), JSON.stringify(cf, null, 1));
      }
      db.tasks.push(t); save(); return t;
    },
    async cancel(id: string): Promise<string | null> {
      const t = find(id);
      if (!t) return "no such task";
      if (["done", "failed", "cancelled"].includes(t.state)) return "already finished";
      if (t.state === "running") {
        if (t.session) await oc("POST", `/api/session/${t.session}/interrupt`, {}).catch(() => {});
        if (t.pid) {
          if (d.kill) d.kill(t.pid);
          else if (spawnLaunch()) { try { process.kill(t.pid); } catch { /* gone */ } }
          else Bun.spawnSync(["taskkill", "/PID", String(t.pid), "/T", "/F"]);
          // the harness's own sessions in that folder keep generating unless interrupted
          for (const s of (await d.sessions()).filter((s) => d.isBusy(s) && (s.location?.directory ?? s.directory ?? "").toLowerCase() === t.dir.toLowerCase()))
            await oc("POST", `/api/session/${s.id}/interrupt`, {}).catch(() => {});
        }
      }
      // A chain is stopped in its state too, after the kill: a write while the runner lives could replace one of its
      // saves (losing its sessions) or be dropped by its next one.
      if (t.kind === "chain") try { editChainState(join(chainDir(t), "state.json"), (s) => { s.stopped = true; s.result = "stopped"; }); } catch { /* unreadable: the task is cancelled anyway */ }
      touch(t, { state: "cancelled", finished: Date.now(), pid: undefined });
      return null;
    },
    answer(id: string, given: any): string | null {
      const t = find(id);
      if (!t || t.state !== "questions") return "the task is not waiting for answers";
      if (t.kind === "chain") {
        // One answers object per question round, on the step the chain waits at; unanswered ones take the recommendation.
        const round: Record<string, string> = {};
        for (const q of t.questions ?? []) round[q.id] = String(given?.[q.id] ?? "").trim().slice(0, 2000) || q.recommended;
        const err = editChain(t, "questions", (s) => { (s.answers ??= []).push(round); });
        if (err) return err;
        touch(t, { state: "queued", questions: undefined });
        return null;
      }
      const answers: Record<string, string> = { ...(t.answers ?? {}) };
      for (const q of t.questions ?? []) {
        const a = String(given?.[q.id] ?? "").trim().slice(0, 2000);
        answers[q.id] = a || q.recommended;
      }
      touch(t, { state: "queued", stage: "continue", answers, questions: undefined });
      return null;
    },
    /** Approves a plan (feature) or the Approval step a chain waits at, with an optional note for the next step. */
    approve(id: string, note?: unknown): string | null {
      const t = find(id);
      if (!t || t.state !== "plan_ready") return "the task has no plan waiting for approval";
      if (t.kind === "chain") {
        const n = typeof note === "string" ? note.replace(/\r\n/g, "\n").trim().slice(0, 2000) : "";
        const err = editChain(t, "approval", (s) => { s.approved = true; if (n) s.note = n; });
        if (err) return err;
        touch(t, { state: "queued" });
        return null;
      }
      touch(t, { state: "queued", stage: "build" });
      return null;
    },
    /** A failed chain runs again: chain.ts resumes at the failed step from its state.json (finished steps never rerun). */
    retry(id: string): string | null {
      const t = find(id);
      if (!t || t.kind !== "chain" || t.state !== "failed") return "only a failed chain can be retried";
      touch(t, { state: "queued", error: undefined, finished: undefined, pid: undefined });
      return null;
    },
    /** A chain task's snapshot and state (null state before its first launch). */
    chain(id: string): { chain: ChainFile | null; state: ChainState | null; planLabel?: string } | null {
      const t = find(id);
      if (!t || t.kind !== "chain") return null;
      let chain: ChainFile | null = null;
      try { chain = JSON.parse(readFileSync(join(chainDir(t), "chain.json"), "utf8")); } catch { /* none */ }
      const state = chainState(t);
      // The plan of record is a step input (the Judge's spec, Task Coder's tasks), so the card names it.
      return { chain, state, ...(state?.planOfRecord ? { planLabel: planLabel(t.dir, state.planOfRecord) } : {}) };
    },
    /** The text of a chain step's output, read only from that chain's own folder (403 outside it, 404 when missing). */
    output(id: string, stepIn: string): { text: string } | { status: number; error: string } {
      const t = find(id);
      if (!t || t.kind !== "chain") return { status: 404, error: "no such chain" };
      const n = Number(stepIn), p = Number.isInteger(n) && n > 0 ? chainState(t)?.steps?.[n - 1]?.output : undefined;
      if (!p) return { status: 404, error: "that step has no output" };
      const root = resolve(chainDir(t)), full = resolve(root, p), rel = relative(root, full);
      if (!rel || rel.startsWith("..") || isAbsolute(rel)) return { status: 403, error: "the output is not in this chain's folder" };
      if (!existsSync(full)) return { status: 404, error: "the output file is gone" };
      return { text: readFileSync(full, "utf8").slice(0, 300_000) };
    },
    /** A project's outputs, newest first (seeded from its plans the first time); one whose file is gone is left out. */
    outputs(dirIn: string) {
      const dir = projectDir(dirIn);
      return dir ? readOutputs(dir).filter((o) => existsSync(o.path)) : [];
    },
    plan(id: string): string | null {
      const t = find(id);
      if (t?.kind === "chain") {
        // A chain waiting at an Approval: the output before it (the newest one so far), else the carried-forward input.
        const st = chainState(t);
        const out = st?.steps.slice(0, Math.max(0, st.step - 1)).map((s) => s?.output).filter((p): p is string => !!p && existsSync(p)).at(-1)
          ?? (t.continuesFrom && existsSync(t.continuesFrom) ? t.continuesFrom : undefined);
        return out ? readFileSync(out, "utf8") : null;
      }
      if (!t?.planDir || !existsSync(join(t.planDir, "plan.md"))) return null;
      return readFileSync(join(t.planDir, "plan.md"), "utf8");
    },
    log(id: string): string {
      const t = find(id);
      if (!t?.job) return "";
      try { return readFileSync(join(jobsDir, `${t.job}.log`), "utf8").slice(-30_000); } catch { return ""; }
    },
    pause(on: boolean) { db.paused = on; save(); },
    /** Plans in a project's .harness\plans that can be built (they have a plan.json). */
    plans(dirIn: string) {
      const dir = projectDir(dirIn);
      if (!dir) return [];
      const root = join(dir, ".harness", "plans");
      if (!existsSync(root)) return [];
      return readdirSync(root).map((n) => join(root, n)).filter((p) => existsSync(join(p, "plan.json"))).map((p) => {
        let tasks = 0, summary = "";
        try { const pl = JSON.parse(readFileSync(join(p, "plan.json"), "utf8").replace(/^\uFEFF/, "")); tasks = pl.tasks?.length ?? 0; summary = String(pl.summary ?? "").slice(0, 200); } catch { /* unreadable */ }
        return { dir: p, name: basename(p), tasks, summary, modified: statSync(join(p, "plan.json")).mtimeMs };
      }).sort((a, b) => b.modified - a.modified);
    },
    tick,
  };
}
