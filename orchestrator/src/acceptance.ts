// Acceptance: after the last task, check the built product the way a user would, from the project's own
// acceptance.json (plan amendments 2026-12-07: the harness stays project-agnostic; not everything is a game).
//   web:      for web projects (a build script or an index.html): build, serve, run the generic probe
//             (acceptance/probe.cjs) with the project's declared steps and expects, then judge. Always applied: no
//             page or console errors, the page is not blank, every declared expect holds. Frame rate and "the
//             picture changes" are expects a project opts into (fps_min, changes), never defaults.
//   commands: for CLIs, APIs (a request command), libraries and services: each command runs in the project folder
//             with a timeout; exit code and output are matched.
// Nothing declared: a web project still gets the always-applied checks; anything else only has its test suite.
// The judge (orchestrator.ts) looks at the screenshots against the project's `visible` list. A failure
// becomes a fix task with the evidence.
import { existsSync, readFileSync, statSync, writeFileSync, mkdirSync } from "node:fs";
import { join, extname, resolve, sep } from "node:path";
import { runCommand, powershellScript, killTree } from "./gate";
import type { Graph, Task } from "./graph";
import type { Requirement } from "./planner";

// ------------------------------------------------------------------ acceptance.json
export interface WebExpect {
  ap?: string;
  selector?: string; text?: string;                         // a visible element (and its text), or text on the page
  harness?: string;                                         // a field of window.__harness
  op?: "==" | "!=" | ">" | ">=" | "<" | "<="; value?: string | number | boolean;
  at?: "end";                                               // must hold when the step ends (default: at any sample)
  changes?: boolean; min?: number;                          // opt-in: the picture changes during the step
  fps_min?: number;                                         // opt-in: frames per second during the step
}
// call: run window.__harness[call](...args) in the page before the keys, so the run can reach a state (a lap near its
// end, a full inventory) without debug keys in the product (run 9c shipped seven).
export interface WebStep { ap?: string; name?: string; call?: string; args?: unknown[]; click?: string; type?: string; press?: string[]; hold?: string[]; ms?: number; wait?: number; expect?: WebExpect[] }
export interface Visible { ap?: string; text: string }
export interface CommandCheck { ap?: string; run: string; exit?: number; stdout?: string; stderr?: string; timeout_ms?: number }
export interface AcceptanceSpec {
  web?: { start?: WebStep[]; started?: WebExpect; start_timeout_ms?: number; steps?: WebStep[]; visible?: (string | Visible)[] };
  commands?: CommandCheck[];
}

const AP = /^AP[0-9]{1,2}$/;
const OPS = ["==", "!=", ">", ">=", "<", "<="];
const EXPECT_KEYS = ["ap", "selector", "text", "harness", "op", "value", "at", "changes", "min", "fps_min"];
const STEP_KEYS = ["ap", "name", "call", "args", "click", "type", "press", "hold", "ms", "wait", "expect"];

function checkExpect(e: any, where: string, out: string[]) {
  if (!e || typeof e !== "object" || Array.isArray(e)) return void out.push(`${where}: an expect must be an object`);
  for (const k of Object.keys(e)) if (!EXPECT_KEYS.includes(k)) out.push(`${where}: unknown key "${k}"`);
  const kinds = [e.selector !== undefined || (e.text !== undefined && e.harness === undefined), e.harness !== undefined, !!e.changes, e.fps_min !== undefined].filter(Boolean).length;
  if (kinds !== 1) out.push(`${where}: an expect checks exactly one thing: selector (optionally with text or op/value), text, harness (with op/value), changes, or fps_min`);
  if (e.ap !== undefined && !AP.test(e.ap)) out.push(`${where}: ap must look like AP1`);
  if (e.op !== undefined && !OPS.includes(e.op)) out.push(`${where}: op must be one of ${OPS.join(" ")}`);
  if (e.op !== undefined && e.value === undefined) out.push(`${where}: op needs a value`);
  if (e.at !== undefined && e.at !== "end") out.push(`${where}: at can only be "end"`);
  if (e.fps_min !== undefined && !(typeof e.fps_min === "number" && e.fps_min > 0)) out.push(`${where}: fps_min must be a positive number`);
}

function checkStep(st: any, where: string, out: string[]) {
  if (!st || typeof st !== "object" || Array.isArray(st)) return void out.push(`${where}: a step must be an object`);
  for (const k of Object.keys(st)) if (!STEP_KEYS.includes(k)) out.push(`${where}: unknown key "${k}"`);
  if (st.ap !== undefined && !AP.test(st.ap)) out.push(`${where}: ap must look like AP1`);
  if (st.call !== undefined && !(typeof st.call === "string" && /^[A-Za-z_$][\w$]*$/.test(st.call))) out.push(`${where}: call must be the name of a function on window.__harness`);
  if (st.args !== undefined && (!Array.isArray(st.args) || st.call === undefined)) out.push(`${where}: args must be a list, and needs call`);
  for (const k of ["press", "hold"]) if (st[k] !== undefined && (!Array.isArray(st[k]) || st[k].some((x: any) => typeof x !== "string"))) out.push(`${where}: ${k} must be a list of key names`);
  for (const k of ["ms", "wait"]) if (st[k] !== undefined && !(typeof st[k] === "number" && st[k] >= 0 && st[k] <= 60_000)) out.push(`${where}: ${k} must be 0 to 60000 milliseconds`);
  if (st.expect !== undefined) { if (!Array.isArray(st.expect)) out.push(`${where}: expect must be a list`); else st.expect.forEach((e: any, i: number) => checkExpect(e, `${where} expect ${i + 1}`, out)); }
}

/** Problems with an acceptance.json; empty means it can be run. Messages are written for the worker to fix. */
export function validateAcceptance(x: any): string[] {
  const out: string[] = [];
  if (!x || typeof x !== "object" || Array.isArray(x)) return ["acceptance.json must be one JSON object with a web and/or a commands block"];
  for (const k of Object.keys(x)) if (!["web", "commands", "_note"].includes(k)) out.push(`unknown top-level key "${k}"`);
  if (x.web !== undefined) {
    const w = x.web;
    if (!w || typeof w !== "object" || Array.isArray(w)) out.push("web must be an object");
    else {
      for (const k of Object.keys(w)) if (!["start", "started", "start_timeout_ms", "steps", "visible"].includes(k)) out.push(`web: unknown key "${k}"`);
      for (const k of ["start", "steps"]) if (w[k] !== undefined) { if (!Array.isArray(w[k])) out.push(`web.${k} must be a list`); else w[k].forEach((st: any, i: number) => checkStep(st, `web.${k} ${i + 1}`, out)); }
      if (w.started !== undefined) checkExpect(w.started, "web.started", out);
      if (w.visible !== undefined && (!Array.isArray(w.visible) || w.visible.some((v: any) => typeof v !== "string" && (typeof v?.text !== "string" || (v.ap !== undefined && !AP.test(v.ap))))))
        out.push("web.visible must be a list of strings or {ap, text} objects");
    }
  }
  if (x.commands !== undefined) {
    if (!Array.isArray(x.commands)) out.push("commands must be a list");
    else x.commands.forEach((c: any, i: number) => {
      const w = `command ${i + 1}`;
      if (typeof c?.run !== "string" || !c.run.trim()) out.push(`${w}: run must be a command`);
      for (const k of Object.keys(c ?? {})) if (!["ap", "run", "exit", "stdout", "stderr", "timeout_ms"].includes(k)) out.push(`${w}: unknown key "${k}"`);
      if (c?.ap !== undefined && !AP.test(c.ap)) out.push(`${w}: ap must look like AP1`);
      if (c?.exit !== undefined && !Number.isInteger(c.exit)) out.push(`${w}: exit must be a whole number`);
    });
  }
  return out;
}

/** Every AP id the checks carry: steps, expects, the start condition, visible items and commands. */
export function apIds(spec: AcceptanceSpec): Set<string> {
  const ids = new Set<string>();
  const add = (v?: string) => { if (v) ids.add(v); };
  for (const st of [...(spec.web?.start ?? []), ...(spec.web?.steps ?? [])]) { add(st.ap); for (const e of st.expect ?? []) add(e.ap); }
  add(spec.web?.started?.ap);
  for (const v of spec.web?.visible ?? []) if (typeof v !== "string") add(v.ap);
  for (const c of spec.commands ?? []) add(c.ap);
  return ids;
}

/** The project's acceptance.json, if it has one: the spec, or the problems that stop it from running. */
export function readAcceptance(root: string): { spec?: AcceptanceSpec; problems: string[] } {
  const f = join(root, "acceptance.json");
  if (!existsSync(f)) return { problems: [] };
  let x: any;
  try { x = JSON.parse(readFileSync(f, "utf8").replace(/^\uFEFF/, "")); } catch (e: any) { return { problems: [`acceptance.json is not valid JSON: ${e.message}`] }; }
  const problems = validateAcceptance(x);
  return problems.length ? { problems } : { spec: x as AcceptanceSpec, problems: [] };
}

/** Steps given directly (the judge's try tool) in place of the project's acceptance.json: a step without a name gets
 *  "step N"; checked with the same rules. */
export function stepsSpec(steps: unknown): { spec?: AcceptanceSpec; problems: string[] } {
  if (!Array.isArray(steps) || !steps.length) return { problems: ["steps must be a non-empty list of steps"] };
  const named = steps.map((s: any, i) => (s && typeof s === "object" && !Array.isArray(s) && typeof s.name !== "string" ? { ...s, name: `step ${i + 1}` } : s));
  const x = { web: { steps: named } };
  const problems = validateAcceptance(x);
  return problems.length ? { problems } : { spec: x as AcceptanceSpec, problems: [] };
}

/** Matches a command's output: plain text must appear; "/.../" is a regular expression. */
export function outputMatches(out: string, want: string): boolean {
  const m = want.match(/^\/(.*)\/([a-z]*)$/s);
  if (m) { try { return new RegExp(m[1], m[2]).test(out); } catch { return false; } }
  return out.includes(want);
}

/** Runs the declared commands in order in the project folder. One check per command. */
export async function runCommands(root: string, cmds: CommandCheck[], signal?: AbortSignal): Promise<Check[]> {
  const checks: Check[] = [];
  for (const c of cmds) {
    if (signal?.aborted) break;
    const r = await runCommandSplit(c.run, root, c.timeout_ms ?? 60_000, signal);
    const want = c.exit ?? 0, problems: string[] = [];
    if (r.timedOut) problems.push(`timed out after ${Math.round((c.timeout_ms ?? 60_000) / 1000)} s`);
    else if (r.code !== want) problems.push(`exit code ${r.code}, expected ${want}`);
    if (c.stdout !== undefined && !outputMatches(r.stdout, c.stdout)) problems.push(`stdout does not contain ${JSON.stringify(c.stdout)}`);
    if (c.stderr !== undefined && !outputMatches(r.stderr, c.stderr)) problems.push(`stderr does not contain ${JSON.stringify(c.stderr)}`);
    checks.push({ name: `command${c.ap ? ` ${c.ap}` : ""}: ${c.run.slice(0, 80)}`, ok: !problems.length, ap: c.ap,
      detail: problems.length ? `${problems.join("; ")}\nstdout: ${r.stdout.slice(-400)}\nstderr: ${r.stderr.slice(-400)}` : `exit ${r.code} as expected${r.stdout.trim() ? `\nstdout: ${r.stdout.trim().slice(0, 300)}` : ""}` });
  }
  return checks;
}

/** Like runCommand, with stdout and stderr kept apart (a command check may match either). */
async function runCommandSplit(cmd: string, cwd: string, timeoutMs: number, signal?: AbortSignal): Promise<{ code: number; stdout: string; stderr: string; timedOut: boolean }> {
  const argv = process.platform === "win32"
    ? ["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", powershellScript(cmd)]
    : ["sh", "-c", `set -e\n${cmd}`];
  const proc = Bun.spawn(argv, { cwd, stdout: "pipe", stderr: "pipe", env: { ...process.env, CI: "1", NO_COLOR: "1" } });
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; proc.kill(); }, timeoutMs);
  const onAbort = () => killTree(proc);
  signal?.addEventListener("abort", onAbort, { once: true });
  const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  const code = await proc.exited;
  clearTimeout(timer);
  signal?.removeEventListener("abort", onAbort);
  const clean = (t: string) => t.replace(/\x1b\[[0-9;]*m/g, "").trim();
  return { code: timedOut ? 124 : code, stdout: clean(stdout), stderr: clean(stderr), timedOut };
}

/** One sample of the state a page publishes on window.__harness (probe.cjs stateSnap): seconds into the step, flat fields. */
export interface StateSample { t: number; s: Record<string, number | string | boolean | null> }
/** What a step did and the page's published state while it ran (plan 2026-12-09-judge-motion). */
export interface StepTimeline { inputs: string; samples: StateSample[] }
export interface Frame {
  name: string; file: string; mean: number; spread: number; change: number | null; fps?: number | null;
  strip?: string;          // a 2x2 sheet of four moments of the step (probe.cjs composeStrip), when the step was long enough
  timeline?: StepTimeline; // the page's published state during the step, when it publishes any
  stall_ms?: number;       // the longest pause one strip capture caused
  strip_error?: string;    // the harness could not build the strip (not the project's error)
  motion?: number;         // how much the picture still changed during the step (grey grid); a strip is kept from 1.5
}
export interface ExpectResult { step: string; ap?: string; kind: "dom" | "changes" | "fps"; expect: string; ok: boolean; actual: string }
export interface ProbeResult {
  ok: boolean;
  mode?: "declared" | "fallback";
  errors: string[];
  fps?: number;
  renderer?: string;
  shots?: Record<string, string>;
  frames?: Frame[];
  started?: { ok: boolean; condition: string; actual: string; ap?: string } | null;
  expects?: ExpectResult[];
  harness?: { functions: string[]; fields: string[] } | null;   // what window.__harness publishes after load
}
export interface Check { name: string; ok: boolean; detail: string; advisory?: boolean; ap?: string }
export interface AcceptanceResult { applies: boolean; ok: boolean; checks: Check[]; probe?: ProbeResult; buildOutput?: string; spec?: AcceptanceSpec }

// "Not blank": the spread of the probe's 64 x 36 grey grid (0..255) over every screenshot. Measured 2026-12-07 on the
// PC (test/fixtures): an empty white page 0, a light dashboard 4.2, a plain sign-up form 5.3, the racer 19-58.
// A light, low-detail page must not count as blank, so the bar sits just above an empty page.
export const MIN_SPREAD = 1;

/** A renderer that is a real GPU (frame rates and fine visual detail mean little under software rendering). */
export const isGpu = (renderer?: string) => !!renderer && !/swiftshader|software|llvmpipe|no webgl|unknown/i.test(renderer);

/** A web project the probe can open: a build script, or a plain index.html. */
export function isWebProject(root: string): boolean {
  if (existsSync(join(root, "index.html"))) return true;
  return buildCommand(root) !== null;
}

/** How to build: only what the project declares (its package.json build script). No guessed tools: the harness used to
 *  fall back to `npx vite build`, which assumed a stack (governing rule 2026-12-07). Nothing declared: served as is. */
export function buildCommand(root: string): string | null {
  let pkg: any;
  try { pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8").replace(/^\uFEFF/, "")); } catch { return null; }
  return pkg.scripts?.build ? "npm run build" : null;
}

/** Judges a probe run: the always-applied checks plus every expect the project declared. Frame-rate expects are
 *  advisory without a GPU. */
export function judge(p: ProbeResult): Check[] {
  if (!p.ok) return [{ name: "opens", ok: false, detail: `the page could not be driven: ${p.errors.at(-1) ?? "unknown error"}` }];
  const checks: Check[] = [];
  checks.push({ name: "no errors", ok: p.errors.length === 0, detail: p.errors.length ? p.errors.slice(0, 5).join("\n") : "no page errors, console errors or failed requests" });
  const drawn = Math.max(0, ...(p.frames ?? []).map((f) => f.spread));
  checks.push({ name: "not blank", ok: drawn >= MIN_SPREAD, detail: `picture detail ${drawn} (an empty page is under ${MIN_SPREAD})` });
  if (p.started) checks.push({ name: "starts", ok: p.started.ok, ap: p.started.ap, detail: p.started.ok ? `${p.started.condition}: holds` : `never started: ${p.started.condition} did not hold within the start timeout (saw ${p.started.actual || "nothing"})` });
  const gpu = isGpu(p.renderer);
  for (const e of p.expects ?? []) {
    const advisory = e.kind === "fps" && !gpu;
    checks.push({ name: `expect${e.ap ? ` ${e.ap}` : ""} (${e.step}): ${e.expect}`, ok: e.ok, ap: e.ap, ...(advisory ? { advisory: true } : {}),
      detail: `${e.ok ? "holds" : "does not hold"}; saw ${e.actual || "nothing"}${advisory ? `; renderer ${p.renderer ?? "unknown"}: frame rate not judged without a GPU` : ""}` });
  }
  return checks;
}

const TYPES: Record<string, string> = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".mjs": "text/javascript", ".css": "text/css", ".json": "application/json", ".png": "image/png", ".jpg": "image/jpeg", ".svg": "image/svg+xml", ".wasm": "application/wasm", ".glb": "model/gltf-binary", ".ico": "image/x-icon" };

/** Serves a folder on 127.0.0.1 (a free port) for the probe; index.html for folders. */
export function serveStatic(dir: string): { url: string; stop: () => void } {
  const base = resolve(dir);
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch(req) {
      let p = decodeURIComponent(new URL(req.url).pathname);
      let file = resolve(base, "." + p);
      if (!file.startsWith(base + sep) && file !== base) return new Response("forbidden", { status: 403 });
      if (existsSync(file) && statSync(file).isDirectory()) file = join(file, "index.html");
      if (!existsSync(file)) return new Response("not found", { status: 404 });
      return new Response(Bun.file(file), { headers: { "content-type": TYPES[extname(file).toLowerCase()] ?? "application/octet-stream" } });
    },
  });
  return { url: `http://127.0.0.1:${server.port}/`, stop: () => server.stop(true) };
}

/** Builds a web project the way it declares (if it does) and names the folder to serve: the project itself, or the
 *  build's dist/, build/ or out/. `problem` says why there is nothing to serve. */
export async function buildForServe(root: string, signal?: AbortSignal): Promise<{ dir?: string; problem?: string; build: string | null; output?: string }> {
  const build = buildCommand(root);
  if (!build) return { dir: root, build };
  const b = await runCommand(build, root, 300_000, 3000, signal);
  const output = b.out.slice(-2000);
  const out = ["dist", "build", "out"].map((d) => join(root, d)).find((d) => existsSync(join(d, "index.html")));
  if (b.code !== 0) return { problem: `${build} failed:\n${b.out.slice(-1200)}`, build, output };
  if (!out) return { problem: "the build finished but no dist/, build/ or out/ folder with an index.html exists", build, output };
  return { dir: out, build, output };
}

export type Probe = (url: string, outDir: string, acceptanceFile?: string, signal?: AbortSignal) => Promise<ProbeResult>;

/** Reads acceptance.json, then: a web project is built, served and probed (always-applied checks plus its declared
 *  expects); declared commands are run. `probe` is injectable for tests. Applies when either part does. */
export async function runAcceptance(o: { root: string; outDir: string; probe?: Probe; web?: boolean; signal?: AbortSignal; steps?: unknown }): Promise<AcceptanceResult> {
  const acc = o.steps !== undefined ? stepsSpec(o.steps) : readAcceptance(o.root);
  const web = o.web ?? isWebProject(o.root);
  const cmds = o.steps !== undefined ? [] : acc.spec?.commands ?? [];
  if (acc.problems.length) { const what = o.steps !== undefined ? "the steps" : "acceptance.json"; return { applies: true, ok: false, checks: [{ name: what, ok: false, detail: `${what} cannot be run:\n- ${acc.problems.join("\n- ")}` }] }; }
  if (!web && !cmds.length) return { applies: false, ok: true, checks: [] };
  const checks: Check[] = [];
  let probe: ProbeResult | undefined, buildOutput: string | undefined;
  if (web) {
    const b = await buildForServe(o.root, o.signal);
    const build = b.build;
    buildOutput = b.output;
    if (b.problem) checks.push({ name: "builds", ok: false, detail: b.problem });
    if (b.dir && !o.signal?.aborted) {
      const srv = serveStatic(b.dir);
      try {
        let file = acc.spec?.web ? join(o.root, "acceptance.json") : undefined;
        if (o.steps !== undefined) { mkdirSync(o.outDir, { recursive: true }); file = join(o.outDir, "try-steps.json"); writeFileSync(file, JSON.stringify(acc.spec)); }
        probe = await (o.probe ?? nodeProbe)(srv.url, o.outDir, file, o.signal);
        checks.push({ name: "builds", ok: true, detail: build ? `${build} passed` : "no build step (plain index.html)" }, ...judge(probe));
      } finally { srv.stop(); }
    }
  }
  if (cmds.length && !o.signal?.aborted) checks.push(...(await runCommands(o.root, cmds, o.signal)));
  return { applies: true, ok: checks.every((c) => c.ok || c.advisory), checks, probe, buildOutput, spec: acc.spec };
}

/** The real probe: Node runs acceptance/probe.cjs with the harness's Playwright browsers. */
export async function nodeProbe(url: string, outDir: string, acceptanceFile?: string, signal?: AbortSignal): Promise<ProbeResult> {
  const dir = process.env.HARNESS_ACCEPTANCE_DIR ?? join(import.meta.dir, "..", "..", "acceptance");
  const node = Bun.which("node");
  if (!node) return { ok: false, errors: ["probe: node is not on PATH"] };
  if (!existsSync(join(dir, "probe.cjs"))) return { ok: false, errors: [`probe: ${join(dir, "probe.cjs")} is missing`] };
  const proc = Bun.spawn([node, join(dir, "probe.cjs"), url, outDir, ...(acceptanceFile ? [acceptanceFile] : [])], {
    cwd: dir, stdout: "pipe", stderr: "pipe",
    env: { ...process.env, PLAYWRIGHT_BROWSERS_PATH: process.env.PLAYWRIGHT_BROWSERS_PATH ?? join(dir, "browsers") },
  });
  const timer = setTimeout(() => proc.kill(), 180_000);
  const onAbort = () => killTree(proc);
  signal?.addEventListener("abort", onAbort, { once: true });
  const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  await proc.exited;
  clearTimeout(timer);
  signal?.removeEventListener("abort", onAbort);
  const line = out.trim().split("\n").filter((l) => l.startsWith("{")).at(-1);
  if (!line) return { ok: false, errors: [`probe produced no result: ${(err || out).slice(-400)}`] };
  return JSON.parse(line) as ProbeResult;
}

/** Requirement checks a user-level check proves: `ui` (named `playtest` in older plans) and `screenshot`. */
export const isUiCheck = (c: string) => c === "ui" || c === "playtest" || c === "screenshot";

/** A task that fixes what acceptance found (phased mode). Its files: source files named in the errors, plus the wiring task's. */
export function fixTask(g: Graph, r: AcceptanceResult, round: number, reqs: Requirement[] = []): Task & { covers: string[] } {
  const ids = g.tasks.map((t) => parseInt(t.id.slice(1), 10)).filter((n) => !isNaN(n));   // t9.2 counts as 9
  const id = `t${Math.max(0, ...ids) + 1}`;
  const failed = r.checks.filter((c) => !c.ok && !c.advisory);
  const named = [...new Set(failed.flatMap((c) => [...c.detail.matchAll(/\b((?:src|public|app|lib)\/[\w./-]+\.(?:js|ts|jsx|tsx|mjs|css|html))/g)].map((m) => m[1])))];
  const last = g.tasks.at(-1)!;
  const writes = [...new Set([...named, ...last.writes])].slice(0, 5);
  // The test goes next to the others, with the same extension; done_when is a task's own command with its path swapped.
  const sample = g.tasks.find((t) => t.tests.length && t.done_when.includes(t.tests[0])) ?? last;
  const ext = sample.tests[0]?.match(/(\.test|\.spec|_test)?\.\w+$/)?.[0] ?? ".test.js";
  const dir = sample.tests[0]?.includes("/") ? sample.tests[0].slice(0, sample.tests[0].lastIndexOf("/") + 1) : "tests/";
  const test = `${dir}acceptance-fix-${round}${ext}`;
  const done_when = sample.tests[0] && sample.done_when.includes(sample.tests[0]) ? sample.done_when.replace(sample.tests[0], test) : `${g.test_command} ${test}`;
  const ui = reqs.filter((q) => isUiCheck(q.check)).map((q) => q.id);
  return {
    id, covers: ui.length ? ui : reqs.slice(0, 1).map((q) => q.id),
    goal: `Fix what the acceptance check found in the built product: ${failed.map((c) => `${c.name}: ${c.detail.split("\n")[0]}`).join("; ")}. Write a test that reproduces the problem first, then fix the cause.`,
    reads: g.tasks.flatMap((t) => t.writes).filter((w) => !writes.includes(w)).slice(0, 8),
    writes, tests: [test], depends_on: g.tasks.map((t) => t.id), done_when,
  };
}
