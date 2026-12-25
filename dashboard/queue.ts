// Plodder task queue: tasks added from the dashboard, started one at a time when the stack has been idle for a minute.
// State: data\queue\queue.json (tasks + pause switch). Jobs run through queue_job.ps1, started by
// the scheduled task PlodderQueueJob (desktop session) so they outlive dashboard restarts; each writes jobs\<id>-<stage>.result.json.
// A task may name a model from queue\models.json (default: the live coder). The queue loads it before the task (a
// model job: stack.ps1 -Action Restart -Model <id>) and loads the live coder again once nothing is queued.
// A chain's Switch model step (plan 2026-12-25-switch-model-step) works the same way in the middle of a job: chain.ts
// ends its launch there, the queue loads the model (a stack.json id) and launches the same job again at once.
// Every task is a "chain" (plan 2026-12-12-agent-chains): a list of agent steps snapshotted at add() to
// <project>\.harness\chains\<id>\chain.json and run by orchestrator\src\chain.ts as one job per launch. The job
// ends done, failed, stopped or waiting (questions or approval); the queue reads which from the chain's state.json,
// writes the operator's answers, approval or stop into it, and launches the runner again. A waiting task holds its
// project (later tasks there wait) but not the queue (chainq.ts).
// The old kinds (fix, change, feature, judge-fix) were removed once chains replaced them (plan Task 8): their finished
// tasks stay in queue.json as history, and one left unfinished is failed when the queue starts, never run.
// PLODDER_QUEUE_LAUNCH=spawn (dry runs off the PC): jobs run as `bun run` children instead of the scheduled task.

import { appendFileSync, closeSync, copyFileSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { switchedTo, type ChainFile, type ChainState } from "../orchestrator/src/chain";
import { collapseRounds, EFFORTS, expandRounds, takesEffort, withAutoCoders, type Step } from "../orchestrator/src/chainlogic";
import { stackRaw } from "../stack/paths";
import { chainTaskState, editChainState, nextTask, planLabel, queueOrder, readOutputs, resumable } from "./chainq";

export type Kind = "chain";
/** The removed kinds: only finished tasks of these are left, shown as history. */
export type OldKind = "fix" | "change" | "feature" | "judge-fix";
export type Priority = "low" | "normal" | "high";
export type State = "queued" | "running" | "questions" | "plan_ready" | "done" | "failed" | "cancelled";
const FINISHED: State[] = ["done", "failed", "cancelled"];
type Stage = "chain";   // one chain.ts launch (old tasks keep their old stage names)

export interface Task {
  id: string; dir: string; title: string; text: string; kind: Kind | OldKind; priority: Priority; state: State;
  stage?: Stage;
  created: number; updated: number; started?: number; finished?: number; by?: string;
  session?: string;                 // old fix / change tasks: their OpenCode session (the card links to it)
  pid?: number; job?: string;       // the running job's process and name (<id>-<stage>)
  questions?: { id: string; question: string; why?: string; options: string[]; recommended: string }[];
  runId?: string;                   // old feature tasks: the harness run they built (the card links to it)
  result?: string; error?: string;
  model?: string;                   // id in models.json; absent = the live coder
  images?: string[];                // the operator's screenshots, saved in queue\jobs (only their paths in queue.json)
  chain?: Step[];                   // chain: the steps as added (also in the chain folder's chain.json)
  continuesFrom?: string;           // chain: the output it starts from (a path in the project's outputs.json)
  switching?: boolean;              // chain: queued only to load a Switch model step's model; goes on before all others
  step?: number;                    // chain: the step it waits at or ended at (1-based)
  sessions?: string[];              // chain: every step's OpenCode sessions, as of the last launch (for cost)
}
export interface ModelChoice { id: string; label: string; config: string | null }

export interface QueueDeps {
  harnessDir: string;                                   // the Plodder repo (code)
  dataDir: string;                                      // runtime data (stack/paths.ts dataDir)
  roots: string[];                                      // project roots (D:/Code)
  opencode: string; authHeader: () => string;
  sessions: () => Promise<any[]>; isBusy: (s: any) => boolean;
  slotBusy: () => boolean;                              // the model is processing a request now
  timer?: boolean;                                      // false: no tick timer (tests call tick() themselves)
  stack?: () => { defaultModel?: string; models?: { id: string; name: string }[] };   // default: stack.json as written
  lastLoaded?: () => string | null;                     // the name of the model stack.ps1 last brought up, if known
  kill?: (pid: number) => void;                         // ends a job and its children (default: taskkill /T /F)
}

const IDLE_MS = 60_000, TICK_MS = 5_000;
const STOPPED = "stopped";   // db.loaded after the operator stopped the model from Plodder
const UNKNOWN = "unknown";   // db.loaded after a load that failed: the old model was stopped, the new one is not up
const AGENTS_FILE = join(import.meta.dir, "..", "opencode", "agents.json");   // the agent registry (keyless)
const spawnLaunch = () => process.env.PLODDER_QUEUE_LAUNCH === "spawn";

export function createQueue(d: QueueDeps) {
  const qDir = join(d.dataDir, "queue"), jobsDir = join(qDir, "jobs"), file = join(qDir, "queue.json");
  mkdirSync(jobsDir, { recursive: true });
  // loaded: the model the queue last loaded (null = the live coder). modelJob: a model load in progress.
  let db: { paused: boolean; tasks: Task[]; loaded: string | null; modelJob: { job: string; pid: number; target: string; started: number; forTask?: string; label?: string; stop?: boolean } | null } = { paused: false, tasks: [], loaded: null, modelJob: null };
  try { db = { paused: false, tasks: [], loaded: null, modelJob: null, ...JSON.parse(readFileSync(file, "utf8")) }; } catch { /* first start */ }
  // An old-kind task left unfinished (queue.json from before plan Task 8) is never run: it fails here, once.
  const stale = db.tasks.filter((t) => t.kind !== "chain" && !FINISHED.includes(t.state));
  for (const t of stale) Object.assign(t, { state: "failed", finished: Date.now(), updated: Date.now(), pid: undefined, error: "The old task kinds no longer run. Add this task again as a chain." });
  const modelsFile = join(qDir, "models.json");
  if (!existsSync(modelsFile)) writeFileSync(modelsFile, JSON.stringify([{ id: "default", label: "Live coder", config: null }], null, 2));
  const models = (): ModelChoice[] => { try { return JSON.parse(readFileSync(modelsFile, "utf8").replace(/^\uFEFF/, "")); } catch { return [{ id: "default", label: "Live coder", config: null }]; } };
  const modelOf = (id?: string | null) => models().find((m) => m.id === (id ?? "default")) ?? models()[0];
  const stack = () => { const s = (d.stack ?? stackRaw)() ?? {}; return { def: s.defaultModel as string | undefined, models: (Array.isArray(s.models) ? s.models : []) as { id: string; name: string }[] }; };
  /** What a load target is called: a stack.json model's name, else its label in models.json. */
  const nameOf = (target: string) => (target === "default" ? undefined : stack().models.find((m) => m.id === target)?.name) ?? modelOf(target).label;
  /** stack.json's default model is the same as "default", so switching to it loads nothing that is already up. */
  const target = (id: string) => (id === stack().def ? "default" : id);
  /** The model that is loaded, as a load target. stack.ps1's log knows of a load the queue did not start (a PC restart
   *  brings the default back; the tray); what the queue remembers counts otherwise. */
  function loadedNow(): string {
    if (db.loaded === STOPPED || db.loaded === UNKNOWN) return db.loaded;
    const name = d.lastLoaded?.(), seen = name ? stack().models.find((m) => m.name === name)?.id : undefined;
    if (seen && models().some((m) => m.id === db.loaded && m.config === seen)) return db.loaded!;   // models.json's own name for it
    return seen ? target(seen) : db.loaded ?? "default";
  }
  const save = () => writeFileSync(file, JSON.stringify(db, null, 2));
  if (stale.length) save();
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

  // ---- harness jobs ----
  /** Starts queue_job.ps1 for a job name and spec ({ script: "chain", file }, or { model: config path or "" }); returns the pid. */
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
  /** PLODDER_QUEUE_LAUNCH=spawn: the job as a `bun run` child of this process (chain.ts), logging and writing
   *  its result as queue_job.ps1 does. No model loads and no PowerShell scripts on this path. */
  function spawnJob(job: string, spec: any): number {
    const log = join(jobsDir, `${job}.log`);
    const done = (exit: number) => writeFileSync(join(jobsDir, `${job}.result.json`), JSON.stringify({ exit, finished: new Date().toISOString() }));
    if (spec?.model !== undefined || spec?.stack) { appendFileSync(log, "spawn launch: no model load\n"); done(0); return process.pid; }
    const argv = spec?.script === "chain" ? [join(d.harnessDir, "orchestrator", "src", "chain.ts"), String(spec.file)] : null;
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
    touch(t, { state: "running", stage, job, pid, started: t.started ?? Date.now(), error: undefined, switching: undefined });
  }
  /** Loads a model (an id from models.json or stack.json) for the queue. The task that needs it stays queued until it is up. */
  function loadModel(target: string, forTask?: Task) {
    const own = models().find((m) => m.id === target), job = `model-${target}-${Date.now().toString(36)}`;
    const pid = launch(job, { model: own ? own.config ?? "" : target });
    db.modelJob = { job, pid, target, started: Date.now(), forTask: forTask?.id }; save();
  }

  function alive(pid?: number): boolean {
    if (!pid) return false;
    try { process.kill(pid, 0); return true; } catch { return false; }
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
      if (s?.agent === "switch-model") {
        const m = stack().models.find((x) => x.id === s.model);
        if (!m) return `step ${i + 1}: Switch model has no ${String(s.model)} model`;
        steps.push({ agent: "switch-model", model: m.id, name: m.name }); continue;
      }
      const a = agents.find((x) => x.key === s?.agent);
      if (!a) return `step ${i + 1}: unknown agent ${String(s?.agent)}`;
      if (typeof s?.model !== "string" || !Object.hasOwn(a.models ?? {}, s.model)) return `step ${i + 1}: ${a.label} has no ${String(s?.model)} model`;
      if (a.key === "visual-review" && s.rounds !== undefined && !(Number.isInteger(s.rounds) && s.rounds >= 1 && s.rounds <= 5)) return `step ${i + 1}: ${a.label} rounds must be 1 to 5`;
      // An effort level only on a local Coder, Task Coder or Visual Review (plan 2026-12-15-coder-effort-dropdown).
      if (s.effort !== undefined && !takesEffort({ agent: a.key, model: s.model })) return `step ${i + 1}: ${a.label} takes no effort setting`;
      if (s.effort !== undefined && !EFFORTS.includes(s.effort)) return `step ${i + 1}: ${a.label} effort must be ${EFFORTS.slice(0, -1).join(", ")} or ${EFFORTS.at(-1)}`;
      steps.push({ agent: a.key, model: s.model, ...(a.key === "visual-review" && s.rounds !== undefined ? { rounds: s.rounds } : {}), ...(s.effort !== undefined ? { effort: s.effort } : {}) } as Step);
    }
    // A Visual Review's rounds become ordinary steps (plan 2026-12-14-art-review-agent).
    const flat = expandRounds(steps);
    return autoCoders ? withAutoCoders(flat) : flat;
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
    const sessions = st?.steps?.flatMap((s) => [...(s?.sessions ?? []), ...(s?.shotSessions ?? [])]) ?? [];
    const base = { pid: undefined, sessions, ...(st ? { step: st.step } : {}) };
    if (!st || (exit !== 0 && st.result !== "failed")) return touch(t, { ...base, state: "failed", finished: Date.now(), error: `the chain runner ended without a result (exit ${exit})\n${tail}` });
    const m = chainTaskState(st);
    if (m.state === "questions") {
      const questions = chainQuestions(t, st.step);
      if (!questions.length) return touch(t, { ...base, state: "failed", finished: Date.now(), error: `${m.stage}, but its scope.json has no questions` });
      return touch(t, { ...base, state: "questions", questions, result: m.stage });
    }
    if (m.state === "plan_ready") return touch(t, { ...base, state: "plan_ready", result: m.stage });
    if (m.state === "queued") return touch(t, { ...base, state: "queued", job: undefined, switching: true, result: m.stage });
    if (m.state === "failed") return touch(t, { ...base, state: "failed", finished: Date.now(), error: `${m.stage}\n${tail}` });
    touch(t, { ...base, state: m.state, finished: Date.now(), result: m.state === "done" ? `chain done (${st.steps.length} steps)` : m.stage });
  }

  /** A chain job ended: its log's last lines go with a failure. */
  function jobDone(t: Task, exit: number) {
    const log = (() => { try { return readFileSync(join(jobsDir, `${t.job}.log`), "utf8"); } catch { return ""; } })();
    chainDone(t, exit, log.trim().split(/\r?\n/).slice(-6).join("\n"));
  }

  /** chain.ts runs (or resumes) the chain from the chain.json written at add(). */
  const dispatch = (t: Task) => startJob(t, "chain", { script: "chain", file: join(chainDir(t), "chain.json") });

  /** Harness activity the cheap checks cannot see: scheduled runs, benchmarks, cli.ts processes. Slow (~1 s), so
   *  it runs only when a task is about to start. Returns what is going on, or "" when nothing is. */
  function harnessActivity(): string {
    if (spawnLaunch()) return "";   // a dry run off the PC: no scheduled tasks to look at
    if (existsSync(join(d.dataDir, "bench", "current.txt"))) return "a benchmark config is loaded";
    const ps = `$t = Get-ScheduledTask -TaskName LocalHarnessRun,HarnessReplay,PlanBench -ErrorAction SilentlyContinue | Where-Object State -eq 'Running' | ForEach-Object TaskName; $p = Get-CimInstance Win32_Process -Filter "Name='bun.exe'" | Where-Object { $_.CommandLine -match 'cli\\.ts' -and $_.CommandLine -notmatch 'queue_job' } | Select-Object -First 1; (@($t) + @($(if ($p) { 'cli.ts process' }))) -join ', '`;
    const out = Bun.spawnSync(["powershell.exe", "-NoProfile", "-Command", ps], { stdout: "pipe" });
    const busy = out.stdout.toString().trim();
    // our own job counts as queue work, not foreign harness activity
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
          if (Number(x.exit) === 0) { db.loaded = mj.stop ? STOPPED : mj.target === "default" ? null : mj.target; save(); idleSince = now; status = mj.label ? `done: ${mj.label}` : `loaded ${nameOf(mj.target)}`; }
          else {
            // The model that ran was stopped first, so nothing may be up now: a later job loads what it needs. The live
            // coder is not tried again until a job needs it.
            if (!mj.label) db.loaded = mj.target === "default" ? STOPPED : UNKNOWN;
            save();
            const t = mj.forTask ? find(mj.forTask) : undefined;
            const error = `${nameOf(mj.target)} did not load (exit ${x.exit}); see queue\\jobs\\${mj.job}.log`;
            if (t && t.state === "queued") {
              // The job's own step says so too; it keeps waiting for its model, which Retry loads again.
              try { editChainState(join(chainDir(t), "state.json"), (s) => { const c = s.steps[s.step - 1]; if (c?.wait === "model") { s.result = "failed"; Object.assign(c, { status: "failed", error }); } }); } catch { /* the card says it */ }
              touch(t, { state: "failed", finished: now, error, switching: undefined });
            }
            status = mj.label ? `failed: ${mj.label}; see queue\\jobs\\${mj.job}.log` : `model load failed: ${nameOf(mj.target)}`;
          }
        } else if (!alive(mj.pid) && now - mj.started > 30_000) { db.modelJob = null; save(); status = "model load stopped without a result"; }
        else { status = `${mj.label ?? `loading model: ${nameOf(mj.target)}`} (${Math.round((now - mj.started) / 1000)}s)`; return; }
      }
      // follow the running task (always a chain job: no other kind is ever started)
      const r = running();
      if (r) {
        const res = join(jobsDir, `${r.job}.result.json`);
        if (existsSync(res)) { const x = JSON.parse(readFileSync(res, "utf8").replace(/^\uFEFF/, "")); jobDone(r, Number(x.exit ?? 1)); }
        else if (!alive(r.pid) && now - (r.updated ?? 0) > 30_000) touch(r, { state: "failed", finished: now, pid: undefined, error: "the job stopped without a result (killed or the PC restarted)" });
      }

      // idle rule: model not processing, no OpenCode session working, no queue task running, for a minute
      const why = running() ? `running: ${running()!.title}` : d.slotBusy() ? "waiting: the model is working" : all.some(d.isBusy) ? "waiting: an OpenCode session is working" : "";
      if (why) { idleSince = null; status = why; return; }
      idleSince ??= now;
      const t = next();
      const left = IDLE_MS - (now - idleSince);
      if (!t) {
        // nothing queued: put the live coder back if the queue loaded another model
        if (db.loaded && db.loaded !== STOPPED && !db.paused) {   // stopped from Plodder: stays stopped until a task needs it
          if (left > 0) { status = `idle: loads the live coder again in ${Math.ceil(left / 1000)}s`; return; }
          if (harnessActivity()) { idleSince = now; status = "idle"; return; }
          loadModel("default"); status = "loading model: the live coder"; return;
        }
        // Queued tasks that wait behind a task the operator has to answer or approve in the same project.
        const held = [...new Set(db.tasks.filter((x) => x.state === "queued").map((x) => basename(x.dir)))];
        status = held.length ? `held: ${held.join(", ")} ${held.length === 1 ? "waits" : "wait"} for you` : "idle: nothing queued"; return;
      }
      // A job at a Switch model step is still the running one: a pause lets it finish, and it does not wait to be idle.
      if (db.paused && !t.switching) { status = "paused"; return; }
      if (left > 0 && !t.switching) { status = `waiting: starts after ${Math.ceil(left / 1000)}s more idle`; return; }
      const other = harnessActivity();
      if (other) { idleSince = now; status = `waiting: ${other}`; return; }
      const st = chainState(t), switched = switchedTo(t.chain ?? [], st, (st?.step ?? 1) - 1);
      const want = switched ? target(switched) : modelOf(t.model).id;
      if (want !== loadedNow()) { loadModel(want, t); status = `loading model: ${nameOf(want)}`; return; }
      dispatch(t);
      status = `running: ${t.title}`;
    } catch (e: any) {
      status = `queue error: ${String(e?.message ?? e).slice(0, 160)}`;
    } finally { checking = false; }
  }
  if (d.timer !== false) setInterval(tick, TICK_MS);

  /** Queued and never launched: no state.json yet (a chain back in the queue after questions or an approval has one). */
  const notStarted = (t: Task) => t.state === "queued" && !existsSync(join(chainDir(t), "state.json"));

  /** Can be edited: not started, or failed with no step finished (nothing to lose; operator 2026-12-22). */
  const editable = (t: Task) => notStarted(t) || (t.kind === "chain" && t.state === "failed" && !chainState(t)?.steps.some((s) => s.status === "done"));

  /** A chain job from the Add form's body, checked; with `prev` it replaces that job in place (plan 2026-12-14-queue-edit). */
  function make(body: any, by: string, prev?: Task): Task | string {
      const dir = projectDir(body?.dir);
      if (!dir) return "unknown project folder";
      if (typeof body?.text !== "string") return "describe the task (text must be a string)";
      const text = body.text.replace(/\r\n/g, "\n").trim().slice(0, 20_000);
      if (body?.kind !== "chain") return "unknown kind";   // the old kinds too (plan Task 8)
      const chain = chainSteps(body?.steps, body?.autoCoders === true);
      if (typeof chain === "string") return chain;
      let continuesFrom: string | undefined;
      // Always read (seed) the project's outputs first: once chain.ts writes outputs.json, its old plans are never listed.
      const outs = readOutputs(dir);
      if (body?.continuesFrom) {
        const want = String(body.continuesFrom);
        const o = outs.find((x) => x.id === want || resolve(x.path) === resolve(want));
        if (!o) return "continues from an unknown output";
        continuesFrom = o.path;
      }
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
      const labels = () => { const ag = registry().agents; return chain.map((s) => (s.agent === "approval" ? "Approval" : s.agent === "switch-model" ? "Switch model" : ag.find((a) => a.key === s.agent)!.label)).join(" > "); };
      const first = text ? text.split("\n")[0] : `${labels()}: ${basename(dir)}`;
      const t: Task = { id: prev?.id ?? Date.now().toString(36) + Math.random().toString(36).slice(2, 6), dir, text, kind: "chain", priority, state: "queued",
        title: first.length > 80 ? first.slice(0, 77) + "..." : first, created: prev?.created ?? Date.now(), updated: Date.now(), by: prev?.by ?? by,
        ...(model ? { model } : {}), chain, ...(continuesFrom ? { continuesFrom } : {}) };
      // An edit replaces the job's images with the ones sent (the form sends back the ones kept).
      if (prev) rmSync(join(jobsDir, `${prev.id}.images`), { recursive: true, force: true });
      // Each image keeps its file name (plan 2026-12-14-image-names), so a request can name the images it sends.
      if (imgs.length) {
        const folder = join(jobsDir, `${t.id}.images`), used = new Set<string>();
        mkdirSync(folder, { recursive: true });
        t.images = imgs.map((im, i) => {
          const raw = Array.isArray(body?.imageNames) ? String(body.imageNames[i] ?? "") : "";
          const stem = raw.split(/[\\/]/).pop()!.replace(/\.[A-Za-z0-9]{1,5}$/, "").replace(/[^A-Za-z0-9 ._-]+/g, "-").trim().slice(0, 80) || `image-${i + 1}`;
          let name = `${stem}.${im.ext}`;
          for (let n = 2; used.has(name.toLowerCase()); n++) name = `${stem}-${n}.${im.ext}`;
          used.add(name.toLowerCase());
          const f = join(folder, name); writeFileSync(f, im.data); return f;
        });
      }
      // The snapshot chain.ts runs: editing a template later never changes this chain.
      const cf: ChainFile = { task: t.id, dir, request: text, images: t.images ?? [], ...(continuesFrom ? { input: continuesFrom } : {}), steps: chain };
      mkdirSync(chainDir(t), { recursive: true });
      writeFileSync(join(chainDir(t), "chain.json"), JSON.stringify(cf, null, 1));
      if (prev) rmSync(join(chainDir(t), "state.json"), { force: true });   // a failed try: the edited steps start from the first
      if (prev) db.tasks[db.tasks.indexOf(prev)] = t; else db.tasks.push(t);
      save(); return t;
  }

  function killJob(pid: number) {
    if (d.kill) d.kill(pid);
    else if (spawnLaunch()) { try { process.kill(pid); } catch { /* gone */ } }
    else Bun.spawnSync(["taskkill", "/PID", String(pid), "/T", "/F"]);
  }
  /** The harness's own sessions in that folder keep generating after the job is killed unless interrupted. */
  async function interruptSessions(dir: string) {
    for (const s of (await d.sessions()).filter((s) => d.isBusy(s) && (s.location?.directory ?? s.directory ?? "").toLowerCase() === dir.toLowerCase()))
      await oc("POST", `/api/session/${s.id}/interrupt`, {}).catch(() => {});
  }

  return {
    view() {
      const order = queueOrder(db.tasks).map((t) => t.id);   // held tasks (an earlier task in the project waits) last
      // Model labels lose a trailing config file name: "Live coder (stack.json)" reads "Live coder".
      const recent = Date.now() - 30 * 86400_000;
      return { paused: db.paused, status, idleSince, order, models: models().map(({ id, label }) => ({ id, label: label.replace(/\s*\([\w.-]+\.json\)$/, "") })), loaded: db.loaded ?? "default", loading: db.modelJob?.target ?? null, stackAction: db.modelJob?.label ?? null, tasks: db.tasks.filter((t) => !["done", "failed", "cancelled"].includes(t.state) || (t.finished ?? t.updated) > recent).sort((a, b) => b.created - a.created)
        .map((t) => (editable(t) ? { ...t, editable: true } : t)) };
    },
    /** The tray's model actions from Plodder (plan 2026-12-19-plodder-model-controls): start (that model becomes
     *  stack.json's defaultModel, the live coder: operator's choice), restart the live coder, or stop the model (OpenCode stays up).
     *  A model job like the queue's own loads; refused while work is going on. Returns null or why not. */
    async stack(action: "start" | "restart" | "stop", model?: string, name?: string): Promise<string | null> {
      if (!["start", "restart", "stop"].includes(action)) return `unknown action ${String(action)}`;
      if (action === "start" && !(model && /^[\w.-]+$/.test(model) && !model.startsWith("."))) return "start needs a model id from stack.json";
      const r = running();
      if (r) return `a queue task is running (${r.title}); try when it has finished`;
      if (db.modelJob) return `a model job is already under way (${db.modelJob.label ?? modelOf(db.modelJob.target).label})`;
      if (d.slotBusy()) return "the model is working on a request; try when it is idle";
      try { if ((await d.sessions()).some(d.isBusy)) return "an OpenCode session is working; try when it is idle"; } catch { /* OpenCode down: nothing works */ }
      const label = action === "start" ? `Starting ${name || model}` : action === "restart" ? "Restarting the live coder" : "Stopping the model";
      const job = `stack-${action}-${Date.now().toString(36)}`;
      const pid = launch(job, action === "start" ? { stack: action, model } : { stack: action });
      db.modelJob = { job, pid, target: "default", started: Date.now(), label, stop: action === "stop" }; save();
      status = `${label} (0s)`;
      return null;
    },
    add(body: any, by: string): Task | string { return make(body, by); },
    /** Replaces a job that has not started, or failed before finishing a step (it is queued again, from step 1; plan
     *  2026-12-14-queue-edit): checked like add; keeps id, place and folder. */
    edit(id: string, body: any, by: string): Task | string {
      const t = find(id);
      if (!t || !editable(t)) return "only a job that has not started, or failed before finishing a step, can be edited (it may have started meanwhile)";
      return make({ ...body, dir: t.dir }, by, t);   // the folder never changes (the form fixes it; its spelling may differ)
    },
    /** What the edit form needs to show a job that has not started: its request as the Add form sends it. */
    job(id: string): Record<string, unknown> | null {
      const t = find(id);
      if (!t || !editable(t)) return null;
      let cf: ChainFile | null = null;
      try { cf = JSON.parse(readFileSync(join(chainDir(t), "chain.json"), "utf8")); } catch { /* none */ }
      const from = t.continuesFrom ? readOutputs(t.dir).find((o) => resolve(o.path) === resolve(t.continuesFrom!)) : undefined;
      const mime = (f: string) => (/\.jpe?g$/i.test(f) ? "jpeg" : /\.webp$/i.test(f) ? "webp" : "png");
      const images = (t.images ?? []).filter((f) => existsSync(f)).map((f) => ({ name: basename(f), data: `data:image/${mime(f)};base64,${readFileSync(f).toString("base64")}` }));
      return { id: t.id, failed: t.state === "failed", dir: t.dir, text: t.text, priority: t.priority, model: t.model ?? "default", steps: collapseRounds(cf?.steps ?? t.chain ?? []),
        continuesFrom: from?.id ?? null, continuesLost: !!t.continuesFrom && !from, images };
    },
    async cancel(id: string): Promise<string | null> {
      const t = find(id);
      if (!t) return "no such task";
      if (["done", "failed", "cancelled"].includes(t.state)) return "already finished";
      if (t.state === "running" && t.pid) { killJob(t.pid); await interruptSessions(t.dir); }
      // A chain is stopped in its state too, after the kill: a write while the runner lives could replace one of its
      // saves (losing its sessions) or be dropped by its next one.
      try { editChainState(join(chainDir(t), "state.json"), (s) => { s.stopped = true; s.result = "stopped"; }); } catch { /* unreadable: the task is cancelled anyway */ }
      touch(t, { state: "cancelled", finished: Date.now(), pid: undefined, switching: undefined });
      return null;
    },
    answer(id: string, given: any): string | null {
      const t = find(id);
      if (!t || t.state !== "questions") return "the task is not waiting for answers";
      // One answers object per question round, on the step the chain waits at; unanswered ones take the recommendation.
      const round: Record<string, string> = {};
      for (const q of t.questions ?? []) round[q.id] = String(given?.[q.id] ?? "").trim().slice(0, 2000) || q.recommended;
      const err = editChain(t, "questions", (s) => { (s.answers ??= []).push(round); });
      if (err) return err;
      touch(t, { state: "queued", questions: undefined });
      return null;
    },
    /** Approves the Approval step a chain waits at, with an optional note for the next step. */
    approve(id: string, note?: unknown): string | null {
      const t = find(id);
      if (!t || t.state !== "plan_ready") return "the task has no plan waiting for approval";
      const n = typeof note === "string" ? note.replace(/\r\n/g, "\n").trim().slice(0, 2000) : "";
      const err = editChain(t, "approval", (s) => { s.approved = true; if (n) s.note = n; });
      if (err) return err;
      touch(t, { state: "queued" });
      return null;
    },
    /** Stops the queue at once (plan 2026-12-23-queue-stop-restart): pauses it and puts the running job back in line. */
    async stop(): Promise<string | null> {
      db.paused = true;
      // A job that has just ended keeps its result, read here: it may have ended at a Switch model step.
      const t = running(), res = t?.job ? join(jobsDir, `${t.job}.result.json`) : "", ended = !!res && existsSync(res);
      if (ended) try { jobDone(t!, Number(JSON.parse(readFileSync(res, "utf8").replace(/^\uFEFF/, "")).exit ?? 1)); } catch { /* half written: the next tick reads it */ }
      for (const x of db.tasks) delete x.switching;   // a job between two models waits like the others
      save();
      if (!t || ended) return null;
      if (t.pid) killJob(t.pid);
      let err: string | null = null;
      try { editChainState(join(chainDir(t), "state.json"), resumable); } catch (e: any) { err = `the job is back in line, but its saved state could not be read: ${String(e?.message ?? e).slice(0, 120)}`; }
      touch(t, { state: "queued", pid: undefined, job: undefined, error: undefined, finished: undefined });
      await interruptSessions(t.dir);
      return err;
    },
    /** A new copy of a stopped or failed chain, from its first step. The old one stays as history. */
    restart(id: string): Task | string {
      const t = find(id);
      if (!t || t.kind !== "chain" || !["failed", "cancelled"].includes(t.state)) return "only a stopped or failed chain can be restarted";
      if (!existsSync(t.dir)) return "the project folder is gone";
      let cf: ChainFile;
      try { cf = JSON.parse(readFileSync(join(chainDir(t), "chain.json"), "utf8")); } catch { return "the job's saved steps cannot be read"; }
      const now = Date.now(), nid = now.toString(36) + Math.random().toString(36).slice(2, 6);
      const folder = join(jobsDir, `${nid}.images`), kept = (t.images ?? []).filter((f) => existsSync(f));
      if (kept.length) mkdirSync(folder, { recursive: true });
      const images = kept.map((f) => { const to = join(folder, basename(f)); copyFileSync(f, to); return to; });
      const n: Task = { id: nid, dir: t.dir, title: t.title, text: t.text, kind: "chain", priority: t.priority, state: "queued", created: now, updated: now, by: t.by, chain: cf.steps,
        ...(t.model ? { model: t.model } : {}), ...(t.continuesFrom ? { continuesFrom: t.continuesFrom } : {}), ...(images.length ? { images } : {}) };
      mkdirSync(chainDir(n), { recursive: true });
      writeFileSync(join(chainDir(n), "chain.json"), JSON.stringify({ ...cf, task: nid, images }, null, 1));
      db.tasks.push(n); save(); return n;
    },
    /** A failed chain runs again: chain.ts resumes at the failed step from its state.json (finished steps never rerun).
     *  A stopped one carries on the same way, once its stop marks are gone. */
    retry(id: string): string | null {
      const t = find(id);
      if (!t || t.kind !== "chain" || !["failed", "cancelled"].includes(t.state)) return "only a failed or stopped chain can carry on";
      if (t.state === "cancelled") try { editChainState(join(chainDir(t), "state.json"), resumable); } catch { return "the job's saved state cannot be read; restart it instead"; }
      touch(t, { state: "queued", error: undefined, finished: undefined, pid: undefined });
      return null;
    },
    /** The operator's message to a chain (plan 2026-12-18-chain-messages): appended to messages.jsonl, which the runner
     *  hands to the step in progress at its next turn boundary and to every later step. Never the operator's login. */
    message(id: string, text: unknown): string | null {
      const t = find(id);
      if (!t || t.kind !== "chain" || t.state === "done" || t.state === "cancelled") return "only a chain that has not finished takes messages";
      const n = typeof text === "string" ? text.replace(/\r\n/g, "\n").trim().slice(0, 2000) : "";
      if (!n) return "the message is empty";
      mkdirSync(chainDir(t), { recursive: true });
      appendFileSync(join(chainDir(t), "messages.jsonl"), JSON.stringify({ at: new Date().toISOString(), text: n }) + "\n");
      return null;
    },
    /** A chain task's snapshot and state (null state before its first launch). */
    chain(id: string): { chain: ChainFile | null; state: ChainState | null; planLabel?: string; messages: { at: string; text: string }[] } | null {
      const t = find(id);
      if (!t || t.kind !== "chain") return null;
      let chain: ChainFile | null = null;
      try { chain = JSON.parse(readFileSync(join(chainDir(t), "chain.json"), "utf8")); } catch { /* none */ }
      const raw = chainState(t);
      // Each step's prompt stays on disk only: the page never shows it, and an old judge prompt held an 11 MB pack.
      const state = raw && { ...raw, steps: raw.steps.map(({ next: _, ...s }) => s) };
      // The plan of record is a step input (the Judge's spec, Task Coder's tasks), so the card names it.
      let messages: { at: string; text: string }[] = [];
      try {
        messages = readFileSync(join(chainDir(t), "messages.jsonl"), "utf8").split("\n")
          .flatMap((l) => { try { const m = JSON.parse(l); return typeof m?.text === "string" ? [{ at: String(m.at ?? ""), text: m.text }] : []; } catch { return []; } });
      } catch { /* none yet */ }
      return { chain, state, messages, ...(state?.planOfRecord ? { planLabel: planLabel(t.dir, state.planOfRecord) } : {}) };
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
      // A chain waiting at an Approval: the output before it (the newest one so far), else the carried-forward input.
      const t = find(id);
      if (t?.kind !== "chain") return null;
      const st = chainState(t);
      const out = st?.steps.slice(0, Math.max(0, st.step - 1)).map((s) => s?.output).filter((p): p is string => !!p && existsSync(p)).at(-1)
        ?? (t.continuesFrom && existsSync(t.continuesFrom) ? t.continuesFrom : undefined);
      return out ? readFileSync(out, "utf8") : null;
    },
    log(id: string): string {
      const t = find(id);
      if (!t?.job) return "";
      try { return readFileSync(join(jobsDir, `${t.job}.log`), "utf8").slice(-30_000); } catch { return ""; }
    },
    pause(on: boolean) { db.paused = on; save(); },
    tick,
  };
}
