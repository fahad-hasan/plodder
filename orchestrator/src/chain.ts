// The chain runner (plan 2026-12-12-agent-chains, Task 4), grown from the direct2.ts baseline runner.
//   bun run orchestrator/src/chain.ts <project>/.harness/chains/<task>/chain.json
// Runs one chain step by step: session steps as OpenCode sessions with the generated agent `<key>-<model>`, Planner
// steps through `cli.ts plan`, Approval as a wait. State goes to state.json beside chain.json after every change, so a
// kill at any moment resumes cleanly: finished steps never rerun, and an in-flight turn is waited for again, not resent.
// A wait (questions or approval) writes result "waiting" and returns; the queue sets `answers`, `approved` (+ `note`)
// or `stopped` in state.json and launches the runner again.
// Reads opencode/agents.json for labels and step caps; never opencode.json (it holds API keys) or a secrets folder.

import { appendFileSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { projectPlans, renameRetry } from "./chainfs";
import { changedFiles, pendingJobs, pendingJobInfo, countFindings, isWork, plannerMode, reportLines, turnDecision, type Effort, type Finding, type ModelKey, type ShotView, type Step, type WorkStep } from "./chainlogic";
import { OpencodeClient, type Backend, type Session, type Turn } from "./opencode";
import { GUIDES_DIR, declareKind, guidePart, projectKind } from "./guides";
import { repoMap } from "./repomap";
import { VIEWS_EXAMPLE, VIEWS_FILE } from "./shots";
import { isWebProject } from "./acceptance";
import { stackRaw } from "../../stack/paths";
import { checkHarness, harnessDiffers, realGit, snapHarness, type GitRun, type HarnessSnap } from "./harnessguard";

export interface ChainFile { task: string; dir: string; request: string; images: string[]; input?: string; steps: Step[] }
export interface StepState {
  status: "pending" | "running" | "waiting" | "done" | "skipped" | "failed"; sessions: string[]; output?: string; findings?: number;
  error?: string; minutes?: number; wait?: "questions" | "approval" | "model"; answers?: Record<string, string>[]; note?: string; sent?: boolean;
  turns?: number; idle?: number;
  reportAsked?: boolean;   // a review gave neither harness_report nor NOTES and was asked once (plan 2026-12-17-review-report-tool)
  capAsked?: boolean;   // the step hit its step cap and was asked once for its findings (plan 2026-12-16-step-cap-recovery)
  started?: number;     // ms: when this launch started the step, less the minutes earlier launches ran (live minutes = now - started)
  approved?: boolean;   // set by the queue on an Approval step (with an optional `note` for the next step)
  stopped?: boolean;    // set by the queue: ends the chain "stopped" (also accepted on ChainState)
  next?: string;        // the message the next turn sends (kept so a restart sends the same one)
  ended?: boolean;      // the current session's work ended "done"; only the bookkeeping is left
  task?: number;        // Task Coder: index of the plan task in progress
  // plan 2026-12-20-chain-job-wait / -chain-stall-alert: the background jobs the idle session is waiting on (Plodder's
  // stall alert reads it), the jobs the step was asked once to stop, and those still running when the step ended.
  waitingJobs?: { commands: string[]; since: number };
  jobsAsked?: string[];
  /** What the turn before that question said: the step's real report, which the short answer must not replace. */
  saidBeforeJobs?: string;
  leftJobs?: string[];
  // plan 2026-12-20-visual-review-take-shots: a Visual Review's screenshot requests served, whether a further one was
  // refused, the shot taker in flight (its own turn state), and every shot-taker session (kept for cost and display).
  shotReqs?: number;
  shotsRefused?: boolean;
  shotTaker?: TurnState & { n: number };
  shotSessions?: string[];
  // plan 2026-12-21-plodder-public-plan: the harness as it was before the turn in flight (saved with `sent`, so a
  // restart checks against it), and the harness files this session line's turns changed and had put back.
  harnessSnap?: HarnessSnap;
  harnessRestored?: string[];
}
/** What converse() keeps per session line: the step's own, or a shot taker's. */
export type TurnState = Pick<StepState, "sessions" | "sent" | "next" | "ended" | "turns" | "idle" | "capAsked" | "jobsAsked" | "saidBeforeJobs" | "waitingJobs" | "leftJobs" | "harnessSnap" | "harnessRestored">;
/** `step` is the 1-based number of the step in progress (the last one once the chain is done). */
/** `msgSeen`: how many lines of messages.jsonl (the operator's messages from Plodder) a step has been given. */
export interface ChainState { step: number; steps: StepState[]; result?: "done" | "failed" | "stopped" | "waiting"; planOfRecord?: string; stopped?: boolean; msgSeen?: number }
/** The model a chain's local steps run on at step i (0-based): the last Switch model step's before it (or at it), if it
 *  was not skipped; undefined: the job's own. The queue loads what this says, so a resumed job is on the right model. */
export function switchedTo(steps: Step[], st: ChainState | null, i: number): string | undefined {
  for (let j = Math.min(i, steps.length - 1); j >= 0; j--) {
    const s = steps[j];
    if (s.agent === "switch-model" && st?.steps?.[j]?.status !== "skipped") return s.model;
  }
  return undefined;
}
export interface Output { id: string; label: string; kind: string; task: string; step: number; agent: string; model: string; at: string; path: string }
export interface ChainDeps {
  backend: Backend; spawn: (argv: string[], cwd: string) => Promise<number>; now: () => number; sleep?: (ms: number) => Promise<void>;
  /** The local model's effort entries, "provider/model" per level; null when there are none. Default: local-effort.json. */
  effortModels?: () => Partial<Record<Effort, string>> | null;
  /** Whether a local model (stack.json id; none: the default model) can read pictures. Default: its `vision` there. */
  localSees?: (model?: string) => boolean;
  /** The product-type guides (opencode/guides); a test's own folder. */
  guidesDir?: string;
  /** The harness checkout to guard against agent edits (plan 2026-12-21-plodder-public-plan); off when not given. */
  harnessRoot?: string;
  git?: GitRun;
}

const HERE = import.meta.dir;
const AGENTS_FILE = join(HERE, "..", "..", "opencode", "agents.json");
// Written by opencode\apply-config.ps1 (keyless): {"low": "<provider>/<model>-effort-low", "high": ..., "xhigh": ...},
// the live local model with reasoning_effort set (plan 2026-12-15-coder-effort-dropdown).
// HARNESS_EFFORT_FILE: the dry run's own map.
const EFFORT_FILE = process.env.HARNESS_EFFORT_FILE ?? join(HERE, "..", "..", "opencode", "local-effort.json");
const effortFile = (): Partial<Record<Effort, string>> | null => { try { return JSON.parse(readFileSync(EFFORT_FILE, "utf8").replace(/^\uFEFF/, "")); } catch { return null; } };
const stackSees = (model?: string) => { const s = stackRaw(); return (s.models ?? []).find((m: any) => m.id === (model ?? s.defaultModel))?.vision !== false; };
const BLIND = "You cannot see pictures, so do not open screenshots: check what the product shows through its state, its page text and measured positions.";
const PACK_SCRIPT = join(HERE, "..", "..", "dashboard", "judge_pack.ps1");
// HARNESS_CHAIN_CLI: a stand-in `cli.ts` for the dry run (plan Task 8a); the real one otherwise.
const CLI = process.env.HARNESS_CHAIN_CLI ?? join(HERE, "cli.ts");
const MAX_TURNS = 60;
const TURN_TIMEOUT_MS = 8 * 3600_000;
const CARRY_ON = "Use your best judgement and carry on.";
/** How long an idle session may wait on background jobs it was not yet asked about (plan 2026-12-20-chain-job-wait). */
export const JOB_IDLE_MS = 3 * 60_000;    // was 20: a server left running cost all of it (plan 2026-12-22-model-setup-review)
const STOP_JOBS = (cmds: string[]) => `These background jobs you started are still running: ${cmds.map((c) => `\`${c || "(no command shown)"}\``).join(", ")}. `
  + "Stop the ones you no longer need, such as servers, and do not restart them. If one is a result you are waiting for, say so and leave it running.";
// At an agent's step cap OpenCode ends the request on an assistant message, which Claude models (and others) refuse
// (anomalyco/opencode#56250, open on 2.5.1). The step's work is in the session: one user message gets its answer.
const CAP_REFUSED = /prefill|must end with a user message|ending with a model turn/i;
const ASK_REPORT = "Call harness_report now with your findings, worst first (an empty list if there are none), then reply in the format your instructions ask for.";
// plan 2026-12-20-visual-review-take-shots
const MAX_SHOT_REQS = 3;
const SHOT_TAKER = "Take exactly these views: add or change them in .harness/shots.json (keep views that still work), run the command, open sheet.png and each picture, and fix a view's setup until its picture shows what its line asks. Change nothing else in the product, and never Plodder's own files (the runner the command uses): if the runner cannot take a view, say what it lacks in your report. End with the path of each picture.";
const NO_MORE_SHOTS = "No more screenshots in this review: judge from the pictures you have and report. A view that is still missing can now be a finding.";
const AT_CAP = "You have reached your step limit: no more tools. Write your answer now from what you have found so far, in the format your instructions ask for.";

/** The project's files as `path:size:mtimeMs` (direct2.ts). `.harness` is left out: the chain's own state lives there. */
export function tree(d: string, out: string[] = []): string[] {
  if (!existsSync(d)) return out;
  for (const n of readdirSync(d, { withFileTypes: true })) {
    if (["node_modules", ".git", ".harness"].includes(n.name)) continue;
    const p = join(d, n.name);
    if (n.isDirectory()) tree(p, out);
    else if (n.isFile()) { const s = statSync(p); out.push(`${p}:${s.size}:${s.mtimeMs}`); }
  }
  return out;
}

/** Writes through a temp file and a rename in the same folder, so the queue never reads a half-written file. The rename
 *  is tried again when Windows holds the file for a moment (renameRetry). */
function writeAtomic(f: string, text: string) {
  const tmp = `${f}.${process.pid}.tmp`;
  writeFileSync(tmp, text);
  renameRetry(tmp, f);
}

/** Code present: any project file (outside .harness, .git, node_modules) that is not markdown, text, an image or a
 *  dotfile (nor inside a dot folder). A folder with only a README, a request and reference pictures gets a project plan. */
export function hasCode(dir: string): boolean {
  return tree(dir).some((e) => {
    const p = e.slice(0, e.lastIndexOf(":", e.lastIndexOf(":") - 1));
    const rel = relative(dir, p).split(/[\\/]/);
    if (rel.some((x) => x.startsWith("."))) return false;
    return !/\.(md|txt|png|jpe?g|webp|gif)$/i.test(rel.at(-1)!);
  });
}

const isReview = (s?: Step) => s?.agent === "judge" || s?.agent === "quick-review" || s?.agent === "investigate" || s?.agent === "visual-review";
const readJson = (f: string) => JSON.parse(readFileSync(f, "utf8"));
const readText = (f: string) => readFileSync(f, "utf8");

/** The plan.json beside a plan: `<dir>/plan.md` -> `<dir>/plan.json`; a step output `<n>-planner.md` -> `<n>-planner/plan.json`. */
export function planJsonFor(p?: string): string | undefined {
  if (!p) return undefined;
  const a = join(dirname(p), "plan.json");
  if (basename(p) === "plan.md" && existsSync(a)) return a;
  const b = join(p.replace(/\.md$/, ""), "plan.json");
  return existsSync(b) ? b : undefined;
}

type Outcome = "next" | "wait" | { fail: string };

export async function runChain(file: string, deps: ChainDeps): Promise<ChainState> {
  const chain: ChainFile = readJson(file);
  const cdir = dirname(file);
  const dir = chain.dir;
  const stateF = join(cdir, "state.json");
  const outF = join(dir, ".harness", "outputs.json");
  const registry = readJson(AGENTS_FILE);
  const st: ChainState = existsSync(stateF) ? readJson(stateF) : { step: 1, steps: [] };
  chain.steps.forEach((_, i) => { st.steps[i] ??= { status: "pending", sessions: [] }; });

  // Minutes are what this process spent on the step, added to earlier runs' (a wait counts nothing).
  let timing: { s: StepState; base: number; t0: number } | undefined;
  const save = () => {
    // What the queue may have written while this process runs survives this write: a stop (chain or any step), an
    // approval with its note, and answers rounds this process does not have yet.
    try {
      const d: ChainState | undefined = existsSync(stateF) ? readJson(stateF) : undefined;
      if (d?.stopped || d?.steps?.some((x) => x?.stopped)) st.stopped = true;
      d?.steps?.forEach((x, i) => {
        const s = st.steps[i];
        if (!x || !s) return;
        if (x.approved && !s.approved) { s.approved = true; if (x.note !== undefined) s.note = x.note; }
        if ((x.answers?.length ?? 0) > (s.answers?.length ?? 0)) s.answers = x.answers;
      });
    } catch { /* unreadable: the next save looks again */ }
    if (timing) timing.s.minutes = Math.round((timing.base + (deps.now() - timing.t0) / 60_000) * 100) / 100;
    mkdirSync(cdir, { recursive: true });
    writeAtomic(stateF, JSON.stringify(st, null, 1));
  };
  // Local time, as queue_job.ps1 stamps its own lines in the same log (UTC here mixed the two: 2026-12-14).
  const say = (line: string) => console.log(`${new Date(deps.now()).toTimeString().slice(0, 8)} ${line}`);

  // ---- harness guard (plan 2026-12-21-plodder-public-plan): off without a root, and when the project is the harness ----
  const inside = (p: string, r: string) => { const a = resolve(p), b = resolve(r); const eq = process.platform === "win32" ? (x: string, y: string) => x.toLowerCase() === y.toLowerCase() : (x: string, y: string) => x === y; return eq(a, b) || eq(a.slice(0, b.length + 1), b + sep); };
  const guardRoot = deps.harnessRoot && !inside(dir, deps.harnessRoot) ? deps.harnessRoot : undefined;
  const gitRun = deps.git ?? realGit;
  const snapDir = join(cdir, "harness-snap");
  // A guard error is said, never fatal. A snapshot left by an earlier process is dropped: what changed while the
  // chain was down may be the operator's fix. The start line shows what differs instead.
  const guarded = <T>(what: string, f: () => T): T | undefined => { try { return f(); } catch (e: any) { say(`harness guard (${what}): ${String(e?.message ?? e)}`); return undefined; } };
  if (guardRoot) {
    for (const x of st.steps) { if (x) { delete x.harnessSnap; if (x.shotTaker) delete x.shotTaker.harnessSnap; } }
    const left = guarded("start", () => harnessDiffers(guardRoot, gitRun)) ?? [];
    if (left.length) say(`harness: files that differ from git at chain start (left by an earlier run, or the operator's): ${left.join(", ")}`);
  }

  // ---- registry ----
  const agentOf = (key: string) => {
    const a = registry.agents.find((x: any) => x.key === key);
    if (!a) throw new Error(`agents.json has no agent ${key}`);
    return a;
  };
  const capOf = (key: string, model: ModelKey): number | null => {
    const a = agentOf(key);
    const o = a.models?.[model];
    if (!o) throw new Error(`${a.label} has no ${model} model in agents.json`);
    return "steps" in o ? o.steps : a.steps;
  };
  const labelOf = (key: string) => agentOf(key).label as string;
  const modelLabel = (m: ModelKey) => (registry.models?.[m]?.label ?? m) as string;

  // ---- outputs.json ----
  const outputs = (): Output[] => (existsSync(outF) ? readJson(outF) : []);
  const upsertOutput = (o: Output) => {
    const list = outputs().filter((x) => x.id !== o.id);
    list.push(o);
    mkdirSync(dirname(outF), { recursive: true });
    writeAtomic(outF, JSON.stringify(list, null, 1));
  };
  const outputLabel = (j: number) => outputs().find((o) => o.id === `${chain.task}-${j + 1}`)?.label
    ?? `${isWork(chain.steps[j]) ? labelOf(chain.steps[j].agent) : "Approval"} output`;
  const labelOfPath = (p: string) => outputs().find((o) => resolve(o.path) === resolve(p))?.label ?? basename(p);

  // ---- plan of record: the newest plan made in this chain, else a carried-forward plan, else the project's latest ----
  /** The project's latest plan: the newest of the plans in outputs.json and the plans made outside chains
   *  (`.harness/plans/*` and the old Feature kinds' `.harness/runs/*` build plans, each with a plan.json). */
  const latestPlan = (): string | undefined => {
    const listed = outputs().filter((o) => (o.kind === "plan" || o.kind === "feature") && existsSync(o.path));
    const all = [...projectPlans(dir), ...listed].map((o, k) => ({ path: o.path, ms: Date.parse(o.at) || 0, k }));
    return all.sort((a, b) => a.ms - b.ms || a.k - b.k).at(-1)?.path;
  };
  if (!st.planOfRecord) {
    const carried = chain.input && existsSync(chain.input)
      && (planJsonFor(chain.input) || ["plan", "feature"].includes(outputs().find((o) => resolve(o.path) === resolve(chain.input!))?.kind ?? ""));
    st.planOfRecord = carried ? chain.input : latestPlan();
  }

  // ---- what a step gets ----
  const firstWork = chain.steps.findIndex(isWork);
  /** A chain that starts with a Judge, Quick Review or Investigate: the operator's text is their own findings (bug reports), not a spec. */
  // A Visual Review first compares with the reference: the request says what to match (plan 2026-12-14-art-review-agent).
  const opFindings = isReview(chain.steps[firstWork]) && chain.steps[firstWork].agent !== "visual-review";
  const requestText = () => {
    const r = chain.request.trim();
    return r && opFindings ? `Operator's findings (seen while using the product; treat them as real):\n${r}` : r;
  };
  /** Judge and Quick Review steps right before step i (Approvals and Switch model steps skipped over), oldest first. */
  const reviewsBefore = (i: number): number[] => {
    const out: number[] = [];
    for (let j = i - 1; j >= 0; j--) {
      if (!isWork(chain.steps[j])) continue;
      if (!isReview(chain.steps[j])) break;
      out.unshift(j);
    }
    return out;
  };
  type Block = { label: string; path: string; text: string };
  const blockOf = (j: number): Block[] => {
    const s = st.steps[j];
    if (s.status === "skipped") return inputBlocks(j);           // a skipped step passes its input on
    return s.output && existsSync(s.output) ? [{ label: outputLabel(j), path: s.output, text: readText(s.output) }] : [];
  };
  /** The previous output: all findings since the last Coder when reviews come right before, else the previous step's
   *  output, else the carried-forward input (step 1). */
  function inputBlocks(i: number): Block[] {
    const revs = reviewsBefore(i);
    if (revs.length) return revs.flatMap(blockOf);
    for (let j = i - 1; j >= 0; j--) if (isWork(chain.steps[j])) return blockOf(j);
    if (!chain.input) return [];
    if (!existsSync(chain.input)) throw new Error(`input file not found: ${chain.input}`);
    return [{ label: labelOfPath(chain.input), path: chain.input, text: readText(chain.input) }];
  }
  /** For a Coder that fixes review findings: the report of the Coder whose work was reviewed, so it need not work out
   *  again what was changed and why (fix rounds were 40 % of job time; Fable review 2026-12-25). */
  const reviewedReport = (i: number) => {
    const revs = isCoder(i) ? reviewsBefore(i) : [];
    if (!revs.length) return "";
    let j = revs[0] - 1;
    while (j >= 0 && !isWork(chain.steps[j])) j--;
    const b = j >= 0 && isCoder(j) ? blockOf(j) : [];
    return b.length ? `EARLIER CODER'S REPORT (what was done before the review and how it was checked; where a finding says otherwise, trust the finding):\n\n${blocksText(b)}` : "";
  };
  // The operator's notes (plan 2026-12-18-chain-messages): every earlier Approval's note and every message sent from
  // Plodder (messages.jsonl, appended by the queue) reach each later step; a step's input marks the messages seen.
  const msgF = join(cdir, "messages.jsonl");
  const readMessages = (): { at: string; text: string }[] => {
    if (!existsSync(msgF)) return [];
    return readText(msgF).split("\n").flatMap((l) => { try { const m = JSON.parse(l); return typeof m?.text === "string" && m.text.trim() ? [m] : []; } catch { return []; } });
  };
  const pendingMessages = () => readMessages().slice(st.msgSeen ?? 0);
  const deliverText = (ms: { text: string }[]) =>
    `Message from the operator (where it differs from the plan of record or the request, the message wins):\n\n${ms.map((m) => m.text.trim()).join("\n\n")}\n\nTake it into account and carry on.`;
  // The steps get a copy of each image inside the chain's folder: OpenCode refuses reads outside the project
  // ("external_directory"), and the queue keeps the originals in its own folder. A missing original keeps its path.
  const images = (chain.images ?? []).map((p) => {
    const copy = join(cdir, "images", basename(p));
    try { if (!existsSync(copy)) { mkdirSync(dirname(copy), { recursive: true }); copyFileSync(p, copy); } return copy; } catch { return p; }
  });
  const imagesText = () => (images.length ? `Images (the operator's screenshots):\n${images.map((p) => `- ${p}`).join("\n")}` : "");
  const noteText = (i: number) => {
    const approvals = chain.steps.slice(0, i).flatMap((x, j) => (x.agent === "approval" && st.steps[j]?.note ? [st.steps[j].note!] : []));
    const msgs = readMessages();
    st.msgSeen = Math.max(st.msgSeen ?? 0, msgs.length);
    if (!approvals.length && !msgs.length) return "";
    return ["Notes from the operator, oldest first. Where a note differs from the plan of record or the request, the note wins.",
      ...approvals.map((n) => `Note from the operator: ${n}`), ...msgs.map((m) => `Message from the operator: ${m.text.trim()}`)].join("\n\n");
  };
  const blocksText = (b: Block[]) => b.map((x) => `Input (${x.label}): ${x.path}\n${x.text.trim()}`).join("\n\n");
  /** A Coder whose next step is a Visual Review must leave it fresh screenshots to compare. Every other Coder on a web
   *  project is told how to see its work too (plan 2026-12-19-screenshot-gallery-and-tool): Coders wrote a new browser
   *  script for each look, and only the one before a Visual Review heard of the shots command. */
  const viewsHelp = (hasViews: boolean) => {
    const what = "It serves the project, runs each view on the GPU and saves <view>.png plus sheet.png (every view on one image: read that first). Add view names at the end to take only those.";
    return hasViews
      ? `${what} When a view no longer frames what it should, or one you will need again is missing, change ${VIEWS_FILE} and run it again; keep the views that still work.`
      : `${what} Write ${VIEWS_FILE} first, in this format:\n${VIEWS_EXAMPLE}\nThe file stays in the project, so later rounds and chains reuse it.`;
  };
  const shotsText = (i: number) => {
    if (!["coder", "task-coder"].includes(chain.steps[i].agent)) return "";
    const next = chain.steps.slice(i + 1).find(isWork);
    const review = next?.agent === "visual-review";
    const hasViews = existsSync(join(dir, VIEWS_FILE));
    if (!review && !hasViews && !isWebProject(dir)) return "";
    const blind = !(deps.localSees ?? stackSees)(switchedTo(chain.steps, st, i));
    if (blind && !review) return BLIND;
    // The views live in the project and the harness takes them (plan 2026-12-16-shots-runner): Coders used to write a
    // new screenshot script every round.
    const out = join(cdir, `${i + 1}-shots`), check = join(cdir, `${i + 1}-check`);
    const cmd = `bun "${CLI}" shots "${dir}" --out "${out}"`;
    const fileLine = viewsHelp(hasViews);
    const oneOff = `For a look the views file lacks, write one-off views to a JSON file (a list of views in the same format: name, setup, wait) and add --extra <that file>: they run with the file's prepare, several per page load, and ${VIEWS_FILE} is left as it is.${review ? ` Take those with --out "${check}" so they do not replace the review's pictures.` : ""}`;
    if (review) return [
      "A Visual Review follows this step and compares screenshots with the reference images. Before you finish, take fresh screenshots of the same kind of views as the references, and list their paths in your report.",
      `Take them with: ${cmd}`, fileLine, oneOff, ...(blind ? [BLIND] : []),
    ].join("\n");
    return [`To see your work while you build, take screenshots with: ${cmd}`, fileLine, oneOff].join("\n");
  };
  // ---- operator requests newer than the plan of record (plan 2026-12-15-judge-carried-request) ----
  // A plan this chain did not make (borrowed from the project, or carried forward) can be older than later requests:
  // mxoexgjevlgo judged a raid retune against the older balance plan and its Coder reverted it. Every step therefore
  // gets the requests of the chains its input came from (up to 5 hops) and of the chains that finished work after the
  // plan and before this chain, oldest first, marked as winning over the plan.
  const chainsDir = join(dir, ".harness", "chains");
  const chainOfPath = (p?: string): string | undefined => {
    if (!p) return undefined;
    const rel = relative(chainsDir, resolve(p)), t = rel.split(/[\\/]/)[0];
    return t && rel !== t && !rel.startsWith("..") && t !== chain.task ? t : undefined;
  };
  const chainJson = (t: string) => { try { return readJson(join(chainsDir, t, "chain.json")); } catch { return undefined; } };
  const mtime = (f: string) => { try { return statSync(f).mtimeMs; } catch { return 0; } };
  // Worked out again when the plan of record changes: a Planner step in this chain makes it the chain's own.
  let newerMemo: { plan?: string; list: { task: string; text: string }[] } | undefined;
  const newerRequests = (): { task: string; text: string }[] => {
    if (newerMemo && newerMemo.plan === st.planOfRecord) return newerMemo.list;
    newerMemo = { plan: st.planOfRecord, list: findNewer() };
    return newerMemo.list;
  };
  const findNewer = (): { task: string; text: string }[] => {
    const p = st.planOfRecord;
    if (p && resolve(p).startsWith(resolve(cdir) + sep)) return [];   // this chain's own Planner made the plan
    const picked = new Map<string, number>();
    for (let t = chainOfPath(chain.input), k = 0; t && k < 5 && !picked.has(t); k++) {
      const cj = chainJson(t);
      if (!cj) break;
      picked.set(t, mtime(join(chainsDir, t, "chain.json")));
      t = chainOfPath(cj.input);
    }
    if (p && existsSync(p) && existsSync(chainsDir)) {
      const since = mtime(p), until = mtime(file);
      for (const n of readdirSync(chainsDir)) {
        if (n === chain.task || picked.has(n)) continue;
        const ms = mtime(join(chainsDir, n, "chain.json"));
        if (!ms || ms <= since || ms >= until) continue;
        try { if (!readJson(join(chainsDir, n, "state.json")).steps?.some((x: any) => x?.status === "done")) continue; } catch { continue; }
        picked.set(n, ms);
      }
    }
    return [...picked].sort((a, b) => a[1] - b[1]).slice(-6)
      .map(([task]) => ({ task, text: String(chainJson(task)?.request ?? "").trim() })).filter((x) => x.text);
  };
  const newerText = () => {
    const list = newerRequests();
    if (!list.length) return "";
    const from = chainOfPath(chain.input), cut = (t: string) => (t.length > 4000 ? `${t.slice(0, 4000)} [...]` : t);
    return `Operator requests newer than the plan of record (oldest first). Where one differs from the plan, the request wins and its changes are intended: do not undo them to match the plan.\n\n${list
      .map((r) => `Chain ${r.task}${r.task === from ? " (the input came from this chain)" : ""}:\n${cut(r.text)}`).join("\n\n")}`;
  };
  // The project's guide (guides.ts): Coders get the Build part (plan 2026-12-16-coder-build-guide); a local Judge gets
  // the Check part (plan 2026-12-16-guides-for-all-agents). Investigate gets none: the Check part is a full play-test,
  // and an investigation stays on the reported bugs (operator 2026-12-16). The prompts' "read the guide" line was
  // mostly skipped.
  const guide = (part: "Build" | "Check") => guidePart(deps.guidesDir ?? GUIDES_DIR, projectKind(dir), part);
  const isCoder = (i: number) => chain.steps[i].agent === "coder" || chain.steps[i].agent === "task-coder";
  /** Where things are, so a Coder opens the right files first; read from disk when the session starts. */
  const mapText = () => {
    const m = repoMap(dir);
    return m && `REPO MAP (the source files and the main functions and classes in each, as this step starts):\n${m}`;
  };
  // A Planner opening a chain with no input is a fresh start: the project's latest plan and the chains after it are
  // not its work, and its prompt revises any plan it is given (mxpxvohcduhi re-planned two earlier bug chains;
  // operator 2026-12-16). A Planner after a Judge, or continuing another chain's output, still gets both.
  const freshPlanner = (i: number) => chain.steps[i].agent === "planner" && i === firstWork && !chain.input;
  const stepInput = (i: number) => [
    requestText(), blocksText(inputBlocks(i)), reviewedReport(i), freshPlanner(i) ? "" : newerText(),
    st.planOfRecord && !freshPlanner(i) ? `Plan of record: ${st.planOfRecord}` : "", noteText(i), imagesText(), shotsText(i),
    isCoder(i) ? mapText() : "", isCoder(i) ? guide("Build") : "",
  ].filter(Boolean).join("\n\n");
  const earlierFindings = (i: number) => {
    const b = reviewsBefore(i).flatMap(blockOf);
    return b.length ? `EARLIER FINDINGS (from the review steps before this one; report only new bugs):\n\n${blocksText(b)}` : "";
  };

  // ---- step bookkeeping ----
  const finish = (i: number, body: string, kind: string, label: string) => {
    const step = chain.steps[i] as WorkStep;
    const s = st.steps[i];
    const out = join(cdir, `${i + 1}-${step.agent}.md`);
    writeFileSync(out, body);
    s.output = out;
    upsertOutput({ id: `${chain.task}-${i + 1}`, label, kind, task: chain.task, step: i + 1, agent: step.agent, model: step.model, at: new Date(deps.now()).toISOString(), path: out });
    s.status = "done";
    delete s.wait;
  };
  const startTree = (i: number) => {
    const f = join(cdir, `${i + 1}-${chain.steps[i].agent}.start.json`);
    if (!existsSync(f)) writeFileSync(f, JSON.stringify(tree(dir)));
    return () => changedFiles(readJson(f), tree(dir)).map((p) => relative(dir, p));
  };

  /** After a turn: what it changed in the harness goes back; the agent's version is kept beside the chain. */
  function guardTurn(i: number, s: TurnState, tag: string, session: string) {
    let k = 1;
    const ev = (n: number) => join(cdir, `${i + 1}-${tag}-harness-edits-${n}`);
    while (existsSync(ev(k))) k++;
    const g = guarded("check", () => checkHarness(guardRoot!, gitRun, s.harnessSnap!, snapDir, ev(k)));
    delete s.harnessSnap;
    if (g && "error" in g) say(`step ${i + 1}: harness guard: ${g.error}`);
    else if (g && (g.restored.length || g.untracked.length || g.left.length || g.headMoved)) {
      const evidence = existsSync(ev(k)) ? ev(k) : undefined;
      appendFileSync(join(cdir, "turns.jsonl"), JSON.stringify({ at: new Date(deps.now()).toISOString(), step: i + 1, agent: tag, session, harnessRestored: g.restored, ...(g.untracked.length ? { harnessUntracked: g.untracked } : {}), ...(g.left.length ? { harnessLeft: g.left } : {}), ...(g.headMoved ? { harnessHeadMoved: g.headMoved } : {}), ...(evidence ? { evidence } : {}) }) + "\n");
      say(`step ${i + 1}: Plodder's own files changed during the ${tag}'s turn; put back: ${g.restored.join(", ") || "none"}${g.untracked.length ? `; new files left in place: ${g.untracked.join(", ")}` : ""}${g.left.length ? `; changed, left as they are: ${g.left.join(", ")}` : ""}${g.headMoved ? `; HEAD moved ${g.headMoved}` : ""}${evidence ? ` (the changed versions: ${evidence})` : ""}`);
      if (g.restored.length) s.harnessRestored = [...(s.harnessRestored ?? []), ...g.restored];
    }
    save();
  }

  /** One session's turns with direct2.ts's rules. A fresh session when nothing is in flight and no message is queued. */
  /** A session line converse() drives instead of the step's own: a shot taker (plan 2026-12-20-visual-review-take-shots).
   *  `snap` lists what counts as its work (tree() leaves out .harness, where the views file and pictures live). */
  interface Slot { state: TurnState; agent: string; model: ModelKey; effort?: Effort; title: string; tag: string; snap: () => string[] }
  type Said = { text: string; report?: Finding[]; shots?: ShotView[] };

  async function converse(i: number, first: () => Promise<string>, cap: number | null, slot?: Slot): Promise<Said | { fail: string }> {
    const step = chain.steps[i] as WorkStep;
    const own = !slot;
    const s: TurnState = slot?.state ?? st.steps[i];
    const who = slot ?? { agent: step.agent, model: step.model, effort: (step as { effort?: Effort }).effort, title: labelOf(step.agent), tag: step.agent, snap: () => tree(dir) };
    // A Visual Review's screenshot request ends its turn; one refused request later, requests are no longer answered.
    const wantsShots = (t: Turn) => own && step.agent === "visual-review" && !!t.shots && !st.steps[i].shotsRefused;
    const textOf = (t: Turn) => s.saidBeforeJobs ? `${s.saidBeforeJobs}\n\n${t.text}` : t.text;
    const said = (t: Turn, report = t.report): Said => ({ text: textOf(t), ...(report ? { report } : {}), ...(wantsShots(t) ? { shots: t.shots } : {}) });
    const b = deps.backend;
    if (s.ended) return said(await b.lastTurn({ id: s.sessions.at(-1)! }));
    if (!s.sent && s.next === undefined) {
      const effort = who.model === "local" ? who.effort : undefined;
      const { model: effortModel, fail } = effortEntry(effort);
      if (fail) return { fail };
      const text = await first();
      const ses = await b.createSession(dir, `${who.agent}-${who.model}`, `harness: chain ${chain.task} step ${i + 1} ${who.title} (${modelLabel(who.model)}${effort ? `, effort ${effort}` : ""})`, effortModel);
      s.sessions.push(ses.id);
      if (slot) (st.steps[i].shotSessions ??= []).push(ses.id);
      delete s.saidBeforeJobs;
      Object.assign(s, { turns: 0, idle: 0, next: text });
      save();
    }
    const ses: Session = { id: s.sessions.at(-1)! };
    const turnF = join(cdir, `${i + 1}-${who.tag}.turn.json`);
    let report: Finding[] | undefined;   // a harness_report call stays valid through the step's later "continue" turns
    while (true) {
      if (!s.sent) {
        writeFileSync(turnF, JSON.stringify(who.snap()));
        if (guardRoot) {
          const g = guarded("snapshot", () => snapHarness(guardRoot, gitRun, snapDir)) ?? null;
          if (g && !("error" in g)) s.harnessSnap = g;
          else { delete s.harnessSnap; if (g) say(`step ${i + 1}: harness guard off for this turn: ${g.error}`); }
        }
        await b.prompt(ses, s.next!);
        s.sent = true;
        save();
      }
      await b.wait(ses, TURN_TIMEOUT_MS);
      const asked = new Set(s.jobsAsked ?? []);
      const onWait = (w: { commands: string[]; since: number } | null) => {
        if (JSON.stringify(w) === JSON.stringify(s.waitingJobs ?? null)) return;
        if (w) s.waitingJobs = w; else delete s.waitingJobs;
        save();
      };
      const r = await settle(b, ses, deps.now() + TURN_TIMEOUT_MS, deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))), deps.now, () => own && pendingMessages().length > 0, asked, onWait);
      if (guardRoot && s.harnessSnap) guardTurn(i, s, who.tag, ses.id);
      if (r.ask?.length) {
        // Jobs still running 3 minutes after the turn ended: one turn asks the agent to stop the ones it does not need.
        const cmds = r.ask.map((j) => j.command);
        s.jobsAsked = [...asked, ...r.ask.map((j) => j.id)];
        const last = await b.lastTurn(ses), told = last.text.trim();
        if (last.report) report = last.report;
        if (told) s.saidBeforeJobs = [s.saidBeforeJobs, told].filter(Boolean).join("\n\n");
        appendFileSync(join(cdir, "turns.jsonl"), JSON.stringify({ at: new Date(deps.now()).toISOString(), step: i + 1, agent: who.tag, session: ses.id, jobsAsked: cmds }) + "\n");
        say(`step ${i + 1}: background jobs still running ${JOB_IDLE_MS / 60_000} min after the turn ended, asking the agent: ${cmds.join(", ")}`);
        Object.assign(s, { next: STOP_JOBS(cmds), sent: false });
        save();
        continue;
      }
      if (r.left?.length) {
        s.leftJobs = r.left.map((j) => j.command);
        appendFileSync(join(cdir, "turns.jsonl"), JSON.stringify({ at: new Date(deps.now()).toISOString(), step: i + 1, agent: who.tag, session: ses.id, leftRunning: s.leftJobs }) + "\n");
        say(`step ${i + 1}: stopped waiting at the turn deadline; left running: ${s.leftJobs.join(", ")}`);
        save();
      }
      // The operator's messages sent while the step ran go in at this turn boundary, before the step's decision. A shot
      // taker gets none; a Visual Review turn that asked for screenshots keeps them for the pictures message.
      const fresh = own ? pendingMessages() : [];
      if (fresh.length && !wantsShots(await b.lastTurn(ses))) {
        st.msgSeen = (st.msgSeen ?? 0) + fresh.length;
        Object.assign(s, { next: deliverText(fresh), sent: false });
        save();
        continue;
      }
      const turn = await b.lastTurn(ses);
      if (turn.report) report = turn.report;
      const steps = await stepCount(b, ses, cap);
      const before: string[] = existsSync(turnF) ? readJson(turnF) : who.snap();
      const changed = changedFiles(before, who.snap()).length > 0;
      s.turns = (s.turns ?? 0) + 1;
      const d = turnDecision({ steps, cap, text: turn.text, changed, idle: s.idle ?? 0, turns: s.turns, endedBare: turn.endedBare });
      s.idle = d.idle;
      s.sent = false;
      appendFileSync(join(cdir, "turns.jsonl"), JSON.stringify({ at: new Date(deps.now()).toISOString(), step: i + 1, agent: who.tag, session: ses.id, turn: s.turns, steps, input: turn.inputTokens, context: turn.contextTokens, ...(turn.compacted ? { compacted: true } : {}), out: turn.outputTokens, reasoning: turn.reasoningTokens, changed, decision: turn.error && !turn.overflow ? "error" : d.decision, ...(turn.error ? { error: turn.error } : {}), text: turn.text.slice(-400) }) + "\n");
      if (turn.error && !turn.overflow && cap !== null && steps >= cap && !s.capAsked && CAP_REFUSED.test(turn.error.message ?? "")) {
        s.capAsked = true;
        s.next = AT_CAP;
        save();
        continue;
      }
      if (turn.error && !turn.overflow) {
        // A wrong model id, a provider error (credits, 429) or a crashed local server: no amount of "continue" helps.
        save();
        return { fail: `model error: ${turn.error.message || turn.error.type || "unknown"}` };
      }
      if (wantsShots(turn)) { s.ended = true; save(); return said(turn, report); }
      if (d.decision === "done") {
        s.ended = true; save();
        const left = s.leftJobs?.length ? `\n\nStill running when the step ended: ${s.leftJobs.map((c) => `\`${c}\``).join(", ")}` : "";
        return { text: textOf(turn) + left, ...(report ? { report } : {}) };
      }
      if (d.decision === "stuck") { save(); return { fail: "stuck: 3 continue turns in a row changed no file" }; }
      if (s.turns >= MAX_TURNS) { save(); return { fail: `stopped at the ${MAX_TURNS}-turn cap` }; }
      s.next = d.decision === "continue" ? "continue" : CARRY_ON;
      save();
    }
  }

  // ---- step kinds ----
  /** A Coder after reviews that found nothing. */
  const nothingToFix = (i: number) => {
    const revs = chain.steps[i].agent === "coder" ? reviewsBefore(i) : [];
    // The reviews that open the chain come with the operator's own findings (the request): the Coder fixes those too.
    const opToFix = opFindings && revs[0] === firstWork && !!chain.request.trim();
    return revs.length > 0 && !opToFix && revs.reduce((a, j) => a + (st.steps[j].findings ?? 0), 0) === 0;
  };
  async function sessionStep(i: number): Promise<Outcome> {
    const step = chain.steps[i] as WorkStep;
    const s = st.steps[i];
    // Visual Review rounds end at a clean review: the next round would look at an unchanged product (no paid call).
    // Only after a clean Visual Review: a different review (a Judge after a Quick Review) still runs.
    const prev = chain.steps.slice(0, i).map((x, j) => j).reverse().find((j) => isWork(chain.steps[j]));
    if (step.agent === "visual-review" && prev !== undefined && chain.steps[prev].agent === "coder" && st.steps[prev].status === "skipped"
      && st.steps[prev].note === "nothing to fix" && reviewsBefore(prev).some((j) => chain.steps[j].agent === "visual-review")) {
      s.status = "skipped";
      s.note = "no change since a clean review";
      return "next";
    }
    if (nothingToFix(i)) {
      s.status = "skipped";
      s.note = "nothing to fix";
      return "next";
    }
    const cap = capOf(step.agent, step.model);
    const changes = startTree(i);
    const first = step.agent === "judge" ? () => judgeInput(i) : async () => stepInput(i);
    let r = await withShots(i, await converse(i, first, cap), first, cap);
    if ("fail" in r) return r;
    const label = labelOf(step.agent);
    if (isReview(step)) {
      // harness_report decides the count; the NOTES lines in the text are the fallback (plan 2026-12-17-review-report-tool).
      const count = (x: { text: string; report?: Finding[] }) => x.report ? x.report.filter((f) => f.severity !== "minor").length : countFindings(x.text);
      if (count(r) === null && !s.reportAsked) {
        Object.assign(s, { reportAsked: true, ended: false, next: ASK_REPORT });
        save();
        r = await withShots(i, await converse(i, first, cap), first, cap);
        if ("fail" in r) return r;
      }
      const n = count(r);
      if (n === null) return { fail: "the reply has no findings and no `none`" };
      s.findings = n;
      finish(i, r.report ? `${r.text}\n\nNOTES (harness_report)\n${reportLines(r.report)}` : r.text, "findings", `${label} findings`);
    } else if (step.agent === "coder") {
      finish(i, `${r.text}\n\nChanged files:\n${changes().map((p) => `- ${p}`).join("\n") || "(none)"}\n`, "changes", "Coder changes");
    } else {
      finish(i, r.text, "answer", "Answer");
    }
    return "next";
  }

  /** A Visual Review turn that called take_shots (plan 2026-12-20-visual-review-take-shots): a low-effort local Coder
   *  takes the views and the pictures go back into the same review session, with any operator message that came in.
   *  Up to MAX_SHOT_REQS requests; one more is refused, and after that requests are not answered (converse). */
  async function withShots(i: number, r: Said | { fail: string }, first: () => Promise<string>, cap: number | null): Promise<Said | { fail: string }> {
    const s = st.steps[i];
    while (!("fail" in r) && r.shots) {
      let next: string;
      if ((s.shotReqs ?? 0) >= MAX_SHOT_REQS) { next = NO_MORE_SHOTS; s.shotsRefused = true; }
      else { next = await takeShots(i, r.shots); s.shotReqs = (s.shotReqs ?? 0) + 1; }
      const fresh = pendingMessages();
      if (fresh.length) st.msgSeen = (st.msgSeen ?? 0) + fresh.length;
      // One save: the shot taker is done and the review's next message is set, so a restart sends it exactly once.
      Object.assign(s, { ended: false, sent: false, capAsked: false, next: fresh.length ? `${deliverText(fresh)}\n\n${next}` : next });
      delete s.shotTaker;
      save();
      r = await converse(i, first, cap);
    }
    return r;
  }

  /** Runs the shot taker for one request (resuming the one in flight) and returns the message for the review. */
  async function takeShots(i: number, views: ShotView[]): Promise<string> {
    const s = st.steps[i];
    const hasViews = existsSync(join(dir, VIEWS_FILE));
    if (!hasViews && !isWebProject(dir)) return "This project has no screenshot runner, so no pictures can be taken. Judge from what you have; a view that is missing can now be a finding.";
    // Numbered past every earlier shot taker of the step (a retry resets shotReqs), so old pictures are never new ones.
    if (!s.shotTaker) { s.shotTaker = { n: Math.max(s.shotReqs ?? 0, s.shotSessions?.length ?? 0) + 1, sessions: [] }; save(); }
    const out = join(cdir, `${i + 1}-shots-${s.shotTaker.n}`);
    const names = views.map((v) => v.name);
    const stamp = (f: string) => { try { const x = statSync(f); return [`${f}:${x.size}:${x.mtimeMs}`]; } catch { return []; } };
    const snap = () => [...tree(dir), ...[join(dir, VIEWS_FILE), ...(existsSync(out) ? readdirSync(out).map((x) => join(out, x)) : [])].flatMap(stamp)];
    const ask = async () => [
      "VIEWS (asked for by the Visual Review):", ...views.map((v) => `- ${v.name}: ${v.show}`), "",
      `Take them with: bun "${CLI}" shots "${dir}" --out "${out}" ${names.join(" ")}`, viewsHelp(hasViews), SHOT_TAKER,
    ].join("\n");
    const r = await converse(i, ask, capOf("coder", "local"), { state: s.shotTaker, agent: "coder", model: "local", effort: "low", title: "Shot taker", tag: "shot-taker", snap });
    if ("fail" in r) return `The screenshots could not be taken: ${r.fail}. Judge from what you have; a view that is still missing can now be a finding.`;
    const pic = (n: string) => join(out, `${n}.png`);
    const got = names.filter((n) => existsSync(pic(n)));
    return [
      got.length ? "The screenshots you asked for (open them with the read tool):" : "The shot taker wrote no pictures (its report below).",
      ...(existsSync(join(out, "sheet.png")) ? [`- all views on one sheet: ${join(out, "sheet.png")}`] : []),
      ...names.map((n) => `- ${n}: ${existsSync(pic(n)) ? pic(n) : "(no picture)"}`),
      ...(s.shotTaker?.harnessRestored?.length ? ["", `Note: the shot taker changed Plodder's own files (${s.shotTaker.harnessRestored.join(", ")}); those changes were undone, so these pictures may have been taken with changed Plodder files.`] : []),
      "", `The shot taker's report:\n${r.text.trim()}`, "",
      "Then finish your review: call harness_report with all your findings and reply in the format your instructions ask for.",
    ].join("\n");
  }

  /** The plan a Judge checks against (plan 2026-12-15-judge-own-request): the chain's own plan (made by a Planner
   *  in this chain, or carried forward), or a borrowed project plan only when the chain has no request of its own
   *  (it opens with the operator's findings, or has no text). Otherwise the request is the spec. */
  const judgePlan = (): string | undefined => {
    const p = st.planOfRecord;
    if (!p) return undefined;
    const own = resolve(p).startsWith(resolve(cdir) + sep) || (!!chain.input && resolve(p) === resolve(chain.input));
    return own || opFindings || !chain.request.trim() ? p : undefined;
  };

  /** Every Judge reads code only (the local one too, operator 2026-12-23): judge_pack.ps1 packs the spec, the builder's notes, the test run and the source,
   *  and the pack goes inline (OpencodeClient.prompt sends text only). */
  async function judgeInput(i: number): Promise<string> {
    const n = i + 1;
    const input = inputBlocks(i);
    // The request is the spec, unless the chain opens with this review: then it is the operator's findings, sent as such.
    let reqF: string | undefined;
    if (!opFindings) { reqF = join(cdir, "request.md"); writeFileSync(reqF, chain.request); }
    // Newer requests go first: they win over the plan (plan 2026-12-15-judge-carried-request).
    let newerF: string | undefined;
    if (newerRequests().length) { newerF = join(cdir, "newer-requests.md"); writeFileSync(newerF, newerText()); }
    const spec = [newerF, judgePlan(), reqF].filter((p): p is string => !!p);
    let notesF: string | undefined;
    if (input.length && !reviewsBefore(i).length) {
      notesF = join(cdir, `${n}-judge.notes.md`);
      writeFileSync(notesF, blocksText(input));
    }
    const packF = join(cdir, `${n}-judge.pack.txt`);
    const q = (p: string) => `'${p.replace(/'/g, "''")}'`;
    const cmd = `& ${q(PACK_SCRIPT)} -Project ${q(dir)} -Out ${q(packF)} -Spec @(${spec.map(q).join(",")})${notesF ? ` -Notes ${q(notesF)}` : ""}`;
    const code = await deps.spawn(["powershell.exe", "-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", cmd], dir);
    if (code !== 0) throw new Error(`judge_pack.ps1 exited ${code}`);
    if (!existsSync(packF)) throw new Error("judge_pack.ps1 wrote no pack");
    return [
      `Judge this build. The pack below holds the spec (${opFindings ? "the plan of record, if there is one" : "the request and the plan of record"}), the builder's notes, the project's test run and every project file.`,
      opFindings ? requestText() : "", newerText(), earlierFindings(i), noteText(i), imagesText(), `PACK:\n${readText(packF)}`,
    ].filter(Boolean).join("\n\n");
  }

  async function taskCoderStep(i: number): Promise<Outcome> {
    const s = st.steps[i];
    const pj = planJsonFor(st.planOfRecord);
    if (!pj) return { fail: "Task Coder needs a plan of record with a plan.json" };
    const tasks: { id: string; goal: string; done_when: string }[] = readJson(pj).tasks ?? [];
    if (!tasks.length) return { fail: `the plan of record has no tasks (${pj})` };
    const changes = startTree(i);
    const out = join(cdir, `${i + 1}-task-coder.md`);
    if (s.task === undefined) { s.task = 0; writeFileSync(out, ""); save(); }
    const msg = (k: number) => `TASK ${tasks[k].id} (${k + 1} of ${tasks.length}): ${tasks[k].goal}\nDone when: ${tasks[k].done_when}`;
    while (s.task! < tasks.length) {
      const k = s.task!;
      // A fresh session (first task, or a retry) gets the step's input with the task; later tasks only the task.
      const r = await converse(i, async () => `${stepInput(i)}\n\n${msg(k)}`, capOf("task-coder", "local"));
      if ("fail" in r) return { fail: `task ${tasks[k].id}: ${r.fail}` };
      appendFileSync(out, `## Task ${tasks[k].id}\n${r.text.trim()}\n\n`);
      Object.assign(s, { task: k + 1, ended: false, turns: 0, idle: 0, next: k + 1 < tasks.length ? msg(k + 1) : undefined });
      save();
    }
    finish(i, `${readText(out)}Changed files:\n${changes().map((p) => `- ${p}`).join("\n") || "(none)"}\n`, "changes", "Task Coder changes");
    return "next";
  }

  /** Through `cli.ts plan`: --ask (then --continue per answered round) when nothing automatic follows, else
   *  --accept-recommendations. A second question round waits again at the same step. */
  /** A local step's effort (plan 2026-12-15-coder-effort-dropdown): its session runs on that effort's entry of the live
   *  model; without its entry the step fails rather than run at another level. */
  function effortEntry(effort?: Effort): { model?: string; fail?: string } {
    const model = effort ? (deps.effortModels ?? effortFile)()?.[effort] : undefined;
    return effort && !model ? { fail: `effort ${effort}: the local model has no effort entry (run opencode\\apply-config.ps1)` } : { model };
  }
  async function plannerStep(i: number): Promise<Outcome> {
    const step = chain.steps[i] as WorkStep;
    const s = st.steps[i];
    const n = i + 1;
    const pdir = join(cdir, `${n}-planner`);
    mkdirSync(pdir, { recursive: true });
    const reqF = join(cdir, `${n}-planner.request.md`);
    const scopeF = join(pdir, "scope.json");
    const hasPlan = () => existsSync(join(pdir, "plan.json"));
    const round = () => (existsSync(scopeF) ? readJson(scopeF).round ?? 1 : 0);
    const collect = () => {
      for (const f of ["sessions.json", "scope.json", "meta.scope.json", "meta.followup.json", "meta.json"]) {
        const p = join(pdir, f);
        if (!existsSync(p)) continue;
        for (const id of readJson(p).sessions ?? []) if (!s.sessions.includes(id)) s.sessions.push(id);
      }
    };
    const { model, fail } = effortEntry(step.model === "local" ? step.effort : undefined);
    if (fail) throw new Error(fail);
    const plan = async (args: string[]) => {
      // The session is recorded while the command works, so Plodder can open it (a file half written is read next time).
      const live = setInterval(() => { const n = s.sessions.length; try { collect(); } catch { /* next time */ } if (s.sessions.length > n) save(); }, 1000);
      const code = await deps.spawn([process.execPath, "run", CLI, "plan", dir, ...args, "--agent", `planner-${step.model}`, ...(model ? ["--model", model] : [])], dir).finally(() => clearInterval(live));
      collect();
      save();
      if (code !== 0) throw new Error(`cli.ts plan exited ${code}`);
    };
    const request = () => { if (!existsSync(reqF)) writeFileSync(reqF, stepInput(i)); return reqF; };
    if (!hasPlan()) {
      if (plannerMode(chain.steps, i) === "auto") {
        await plan(["--request-file", request(), "--out", pdir, "--accept-recommendations"]);
      } else {
        if (!existsSync(scopeF)) await plan(["--request-file", request(), "--out", pdir, "--ask"]);
        while (!hasPlan()) {
          if (!existsSync(scopeF)) throw new Error("cli.ts plan --ask wrote no scope.json");
          const r = round();
          s.answers ??= [];
          // No questions in round 1: nothing to ask the operator, so the round is answered with the recommendations.
          if (r === 1 && !s.answers.length && !readJson(scopeF).scope?.questions?.length) s.answers.push({});
          if (s.answers.length < r) { s.wait = "questions"; return "wait"; }
          const af = join(cdir, `${n}-planner.answers-${r}.json`);
          writeFileSync(af, JSON.stringify(s.answers[r - 1]));
          await plan(["--continue", pdir, "--answers", af]);
          if (!hasPlan() && round() === r) throw new Error("cli.ts plan --continue wrote neither a plan nor more questions");
        }
      }
      if (!hasPlan()) throw new Error("cli.ts plan wrote no plan.json");
    }
    collect();                                               // sessions of a call a killed run never recorded
    // The planner's guide kind for a new project (plan 2026-12-16-guides-for-all-agents); the project's own file wins.
    try { if (existsSync(scopeF)) declareKind(dir, readJson(scopeF).scope?.kind, deps.guidesDir ?? GUIDES_DIR); } catch {}
    // A planner reads only, so the project as it is now is the project before the step: code present -> feature plan.
    const doc = readJson(join(pdir, "plan.json"));
    const feature = hasCode(dir);
    const id = `${chain.task}-${n}`;
    const title = String(doc.summary ?? "").split("\n")[0].trim().slice(0, 80) || chain.task;
    const label = feature ? `Feature plan: ${title}` : `Plan v${outputs().filter((o) => o.kind === "plan" && o.id !== id).length + 1}`;
    st.planOfRecord = join(pdir, "plan.md");
    finish(i, readText(join(pdir, "plan.md")), feature ? "feature" : "plan", label);
    return "next";
  }

  function approvalStep(i: number): Outcome {
    const s = st.steps[i];
    if (!s.approved) { s.wait = "approval"; return "wait"; }
    s.status = "done";
    delete s.wait;
    return "next";
  }

  /** Switch model (plan 2026-12-25-switch-model-step): ends this launch; the queue loads the model and starts the
   *  runner again, which finds the step waiting and goes on. Skipped when no local step before the next switch runs. */
  function switchStep(i: number): Outcome {
    const s = st.steps[i];
    if (s.wait === "model") { s.status = "done"; delete s.wait; return "next"; }
    const end = chain.steps.findIndex((x, j) => j > i && x.agent === "switch-model");
    const after = chain.steps.map((_, j) => j).slice(i + 1, end < 0 ? undefined : end).filter((j) => isWork(chain.steps[j]));
    // Only the Coder right after the switch is known to have nothing to fix: later reviews have not run yet.
    const runs = after.filter((j, k) => (chain.steps[j] as WorkStep).model === "local" && !(k === 0 && nothingToFix(j)));
    if (!runs.length) { s.status = "skipped"; s.note = "no local step needs it"; return "next"; }
    s.wait = "model";
    return "wait";
  }

  // ---- the run ----
  const stopped = () => { save(); return !!(st.stopped || st.steps.some((s) => s?.stopped)); };
  delete st.result;
  save();
  for (let i = 0; i < chain.steps.length; i++) {
    const s = st.steps[i];
    if (s.status === "done" || s.status === "skipped") continue;
    st.step = i + 1;
    if (stopped()) { st.stopped = true; st.result = "stopped"; save(); say(`stopped at step ${i + 1}`); return st; }
    if (s.status === "failed") {
      // Retry: the step runs again. A turn still in flight is waited for; otherwise a fresh session.
      delete s.error;
      // A Visual Review whose shot taker was at work keeps its finished turn: the shot taker resumes (its own state).
      if (!s.sent && !s.shotTaker) { delete s.next; delete s.shotsRefused; Object.assign(s, { ended: false, turns: 0, idle: 0, shotReqs: 0 }); }
    }
    const agent = chain.steps[i].agent;
    s.status = "running";
    timing = { s, base: s.minutes ?? 0, t0: deps.now() };
    s.started = timing.t0 - timing.base * 60_000;
    save();
    say(`step ${i + 1}: ${agent}`);
    let r: Outcome;
    try {
      r = agent === "approval" ? approvalStep(i)
        : agent === "switch-model" ? switchStep(i)
        : agent === "planner" ? await plannerStep(i)
        : agent === "task-coder" ? await taskCoderStep(i)
        : await sessionStep(i);
    } catch (e: any) {
      r = { fail: String(e?.message ?? e) };
    }
    if (r === "wait") { s.status = "waiting"; st.result = "waiting"; save(); timing = undefined; say(`step ${i + 1} waits for ${s.wait}`); return st; }
    if (typeof r === "object") { s.status = "failed"; s.error = r.fail; st.result = "failed"; save(); timing = undefined; say(`step ${i + 1} failed: ${r.fail}`); return st; }
    save();
    timing = undefined;
  }
  st.step = chain.steps.length;
  st.result = "done";
  save();
  say("chain done");
  return st;
}

/** Assistant messages in the turn that just ended: messages() comes newest first, so count back to the user message.
 *  A backend without messages() (or a step without a cap) never fires the cap rule. */
/** A turn is not over while background shell jobs it started are still running: OpenCode wakes the session with each
 *  result, and the agent works on. Wait for the results, then for the turn they wake, until none is left (plan
 *  2026-12-15-background-shell-step-end: a finished step's Coder ran on for 30 min beside the next steps). */
type Job = { id: string; command: string };
/** Waits while the session's background jobs run (plan 2026-12-15-background-shell-step-end). Returns early with `ask`:
 *  jobs not in `asked` that kept the idle session waiting for JOB_IDLE_MS (plan 2026-12-20-chain-job-wait); with
 *  `left`: jobs still running at the deadline. `onWait` reports what the idle session waits on (null: nothing). */
async function settle(b: Backend, s: Session, deadline: number, sleep: (ms: number) => Promise<void>, now: () => number, hasMessages: () => boolean = () => false,
  asked: Set<string> = new Set(), onWait: (w: { commands: string[]; since: number } | null) => void = () => {}): Promise<{ ask?: Job[]; left?: Job[] }> {
  if (!b.messages) return {};
  let waited = false, idleSince: number | undefined, jobs: Job[] = [];
  try {
    while (now() < deadline) {
      const msgs = await b.messages(s, 200);
      jobs = pendingJobInfo(msgs);
      if (jobs.length) {
        const idle = msgs[0]?.type === "idle";
        // An operator message goes in while the session only waits on its jobs (plan 2026-12-18-chain-messages).
        if (hasMessages() && idle) return {};
        if (idle) {
          idleSince ??= now();
          onWait({ commands: jobs.map((j) => j.command), since: idleSince });
          const fresh = jobs.filter((j) => !asked.has(j.id));
          if (fresh.length && now() - idleSince >= JOB_IDLE_MS) return { ask: fresh };
        } else { idleSince = undefined; onWait(null); }
        waited = true; await sleep(5_000); continue;
      }
      jobs = [];
      idleSince = undefined; onWait(null);
      if (!waited) return {};
      waited = false;
      await sleep(2_000);                                     // the result has landed: let the turn it wakes start
      await b.wait(s, Math.max(1_000, deadline - now()));     // and run to its end; it may start new jobs: look again
    }
    return jobs.length ? { left: jobs } : {};
  } finally { onWait(null); }
}

async function stepCount(b: Backend, s: Session, cap: number | null): Promise<number> {
  if (cap === null || !b.messages) return 0;
  const msgs = await b.messages(s, Math.max(200, cap + 20));
  let n = 0;
  for (const x of msgs) { if (x.type === "user") break; if (x.type === "assistant") n++; }
  return n;
}

async function main() {
  const file = process.argv[2];
  if (!file) { console.error("usage: chain.ts <project>/.harness/chains/<task>/chain.json"); process.exit(2); }
  const st = await runChain(resolve(file), {
    backend: new OpencodeClient(),
    spawn: (argv, cwd) => Bun.spawn(argv, { cwd, stdout: "inherit", stderr: "inherit" }).exited,
    now: () => Date.now(),
    harnessRoot: join(HERE, "..", ".."),
  });
  console.log(`chain ${st.result} at step ${st.step}`);
  process.exit(st.result === "failed" ? 1 : 0);
}

if (import.meta.main) main().catch((e) => { console.error(`chain: ${e.message}`); process.exit(1); });
