// v3 Part B: the safety net as tools. The tools, the run pointer, the MCP protocol, checkpoint rollback and the
// worker's own task graph, plus the governing-rule fixtures (single-file JS, Python CLI, form page, repo without tests).
import { describe, expect, test, beforeEach, afterEach, setDefaultTimeout } from "bun:test";
setDefaultTimeout(120_000);   // each check starts PowerShell (~1 s on Windows)
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, readdirSync, cpSync, utimesSync } from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { TOOLS, callTool } from "../src/tools";
import { handle } from "../src/toolserver";
import { writePointer, readPointer, checksNow, verifyCandidates, latestCheckpoint, readWorkerTasks, playtestNow, type RunPointer } from "../src/checks";
import { runCommand } from "../src/gate";
import { planCheck } from "../src/planner";
import { Orchestrator } from "../src/orchestrator";
import { taskMessage } from "../src/worker";
import type { Backend, Session, Turn, ToolCall } from "../src/opencode";
import type { Task } from "../src/graph";
import type { ProbeResult } from "../src/acceptance";

const win = process.platform === "win32";
const FIX = join(import.meta.dir, "fixtures");
const check = (file: string, word: string) => win
  ? `if ((Test-Path '${file}') -and (Select-String -Quiet -SimpleMatch -Path '${file}' -Pattern '${word}')) { exit 0 } else { exit 1 }`
  : `grep -q '${word}' '${file}'`;
const put = (root: string, p: string, s: string) => { mkdirSync(dirname(join(root, p)), { recursive: true }); writeFileSync(join(root, p), s); };

let root: string, state: string, pointerFile: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "tools-"));
  state = mkdtempSync(join(tmpdir(), "state-"));
  pointerFile = join(state, "current-run.json");
});
afterEach(() => { rmSync(root, { recursive: true, force: true }); rmSync(state, { recursive: true, force: true }); });

/** A run pointer as the orchestrator writes it, for a milestone turn on t1. */
function run(over: Partial<RunPointer> = {}): RunPointer {
  const runDir = join(root, ".harness", "runs", "r1");
  mkdirSync(runDir, { recursive: true });
  const now = Date.now();
  const p: RunPointer = { version: 1, root, runDir, mode: "continuous", pid: process.pid, started: new Date(now).toISOString(), updated: new Date(now).toISOString(), finished: null,
    testCommand: "none", verify: [], milestones: ["t1", "t2"], budget: 5, turnsUsed: 2, watchdogMin: 10, runDeadline: new Date(now + 30 * 60_000).toISOString(), openFindings: [],
    turn: { task: "t1", kind: "work", session: "ses_1", started: new Date(now - 5 * 60_000).toISOString(), deadline: new Date(now + 15 * 60_000).toISOString() }, ...over };
  writePointer(pointerFile, p);
  return p;
}
const ctx = (over: Record<string, unknown> = {}) => ({ pointerFile, ...over });
const events = (p: RunPointer) => existsSync(join(p.runDir, "events.jsonl")) ? readFileSync(join(p.runDir, "events.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l)) : [];
const goodProbe = (frames = 2) => async (_url: string, outDir: string): Promise<ProbeResult> =>
  ({ ok: true, errors: [], renderer: "ANGLE (AMD Radeon)", frames: Array.from({ length: frames }, (_, i) => ({ name: `step${i}`, file: `step${i}.png`, mean: 90, spread: 6, change: null })) });

describe("the tool list", () => {
  test("ten tools with short schemas (prompt cost on every turn: under 1.9k tokens for all)", () => {
    expect(TOOLS.map((t) => t.name)).toEqual(["verify_plan", "run_checks", "playtest", "try", "checkpoint", "status", "set_tasks", "task_done", "report", "take_shots"]);
    expect(JSON.stringify(TOOLS).length / 4).toBeLessThan(1900);
    for (const t of TOOLS) expect(t.description.length).toBeLessThan(t.name === "playtest" ? 1200 : t.name === "try" ? 420 : 220);   // playtest carries the acceptance.json example (C1); try the step format
  });
});

// Plan 2026-12-20-visual-review-take-shots: a Visual Review asks for screenshots; checked, not stored.
describe("take_shots: views a Visual Review needs", () => {
  test("take_shots checks its views and says to end the turn", async () => {
    const r = await callTool("take_shots", { views: [{ name: "coast-start", show: "chase view at the start gantry" }] }, ctx());
    expect(r.ok).toBe(true);
    expect(r.text).toContain("1 view");
    expect(r.text.toLowerCase()).toContain("end your turn");
  });
  test("bad views are refused with the field named", async () => {
    const v = (name: string, show?: string) => ({ name, ...(show === undefined ? {} : { show }) });
    for (const [args, word] of [
      [{ views: [] }, "views"],
      [{ views: Array.from({ length: 13 }, (_, k) => v(`v${k}`, "x")) }, "12"],
      [{ views: [v("Coast Start", "x")] }, "name"],
      [{ views: [v("coast-start")] }, "show"],
    ] as [unknown, string][]) {
      const r = await callTool("take_shots", args, ctx());
      expect(r.ok).toBe(false);
      expect(r.text).toContain(word);
    }
  });
});

// Plan 2026-12-17-review-report-tool: a review's findings, checked against the schema; nothing is stored.
describe("report: a review's findings", () => {
  test("records good findings and an empty list", async () => {
    let r = await callTool("report", { findings: [{ severity: "major", title: "The jump does nothing", where: "src/input.js:12" }, { severity: "minor", title: "Typo" }] }, ctx());
    expect(r.ok).toBe(true);
    expect(r.text).toMatch(/Recorded 2 finding\(s\): 0 critical, 1 major, 1 minor/);
    r = await callTool("report", { findings: [] }, ctx());
    expect(r.ok).toBe(true);
    expect(r.text).toMatch(/Recorded: no findings/);
  });
  test("names what to fix", async () => {
    const r = await callTool("report", { findings: [{ severity: "high", title: "x" }] }, ctx());
    expect(r.ok).toBe(false);
    expect(r.text).toMatch(/Not recorded.*severity/s);
  });
});

describe("verify_plan: the planner's own check", () => {
  const plan = (n: number) => ({ summary: "A thing.", requirements: [{ id: "R1", text: "The user can do the thing.", priority: "must", check: "ui" }],
    tasks: Array.from({ length: n }, (_, i) => ({ id: `t${i + 1}`, goal: `Milestone ${i + 1}`, outcome: "done when the user can play", covers: ["R1"], depends_on: i ? [`t${i}`] : [] })) });

  test("valid plan, plan sent as text, problems, and the size note above MILESTONE_HINT", async () => {
    run();                                                         // a continuous run whose turn this is
    let r = await callTool("verify_plan", { plan: plan(3) }, ctx());
    expect(r.ok).toBe(true);
    expect(r.text).toContain("VALID");
    r = await callTool("verify_plan", { plan: "```json\n" + JSON.stringify(plan(2)) + "\n```" }, ctx());
    expect(r.ok).toBe(true);
    r = await callTool("verify_plan", { plan: { tasks: [{ id: "a", goal: "x", depends_on: ["b"] }] } }, ctx());
    expect(r.ok).toBe(false);
    expect(r.text).toContain("task a: depends on unknown task b");
    r = await callTool("verify_plan", { plan: plan(7) }, ctx());
    expect(r.ok).toBe(true);
    expect(r.text).toContain("SIZE NOTE");
    expect(r.text).toContain("Your plan has 7 tasks");
    expect(r.text).not.toContain("Reply with");
    r = await callTool("verify_plan", { plan: "not json at all" }, ctx());
    expect(r.ok).toBe(false);
  });

  test("the tool answers exactly what the harness judges: same function, phased run uses the strict validator", async () => {
    const p = plan(2);
    expect(planCheck(structuredClone(p), true).problems).toEqual([]);
    const strict = planCheck(structuredClone(p), false).problems;
    expect(strict.length).toBeGreaterThan(0);                  // phased plans need writes, tests, done_when
    run({ mode: "phased" });
    const r = await callTool("verify_plan", { plan: p }, ctx());
    expect(r.ok).toBe(false);
    expect(r.text).toContain(strict[0]);
    expect(events(readPointer(pointerFile)!).filter((e) => e.type === "tool" && e.name === "verify_plan").length).toBe(1);
  });
});

describe("project checks found at check time (run 9c: tests written after the start never ran)", () => {
  test("with no test command from the plan, a package.json test script added later is a check", () => {
    const d = mkdtempSync(join(tmpdir(), "vc-"));
    expect(verifyCandidates("none", d)).toEqual([]);
    writeFileSync(join(d, "package.json"), JSON.stringify({ scripts: { test: "node --test test/" } }));
    expect(verifyCandidates("none", d)).toEqual(["npm test --silent"]);
    expect(verifyCandidates(undefined, d)).toEqual(["npm test --silent"]);
    expect(verifyCandidates("node t.js", d)).toEqual(["node t.js"]);
  });
});

describe("the playtest tool's acceptance.json example", () => {
  test("is a valid acceptance.json and shows the call step", async () => {
    const { ACCEPTANCE_EXAMPLE } = await import("../src/tools");
    const { validateAcceptance } = await import("../src/acceptance");
    expect(validateAcceptance(ACCEPTANCE_EXAMPLE)).toEqual([]);
    expect(JSON.stringify(ACCEPTANCE_EXAMPLE)).toContain('"call":"loadSample"');
    expect(validateAcceptance({ web: { steps: [{ call: "not a name()" }] } }).join(" ")).toContain("call must be the name of a function");
    expect(validateAcceptance({ web: { steps: [{ args: [1] }] } }).join(" ")).toContain("args must be a list, and needs call");
  });
});

describe("run_checks, checkpoint, status", () => {
  test("run_checks reports what passed before and what broke, with the same result as the enforced path", async () => {
    put(root, "src/base.txt", "BASE\n");
    const tc = check("src/base.txt", "BASE");
    const p = run({ testCommand: tc, verify: [tc] });
    let r = await callTool("run_checks", {}, ctx());
    expect(r.ok).toBe(true);
    expect(r.text).toContain("PASS");
    expect(r.text).toContain("must keep passing");
    put(root, "src/base.txt", "broken\n");
    r = await callTool("run_checks", { dir: root }, ctx());
    expect(r.ok).toBe(false);
    expect(r.text).toContain("BROKEN");
    const enforced = await checksNow(root, verifyCandidates(tc, root), [tc]);
    expect(enforced.ok).toBe(r.ok);
    const ev = events(p).filter((e) => e.type === "tool");
    expect(ev.length).toBe(2);
    for (const e of ev) {
      expect(Object.keys(e).sort()).toEqual(["at", "ms", "name", "note", "ok", "session", "task", "type"]);
      expect(e.task).toBe("t1");
      expect(e.session).toBe("ses_1");
      expect(typeof e.ms).toBe("number");
    }
    expect(ev.map((e) => e.ok)).toEqual([true, false]);
  });

  test("tools refuse with no run, a finished run, a stopped run, or another folder", async () => {
    let r = await callTool("run_checks", {}, ctx());
    expect(r.isError).toBe(true);
    expect(r.text).toContain("no harness run");
    const p = run();
    r = await callTool("status", { dir: join(root, "elsewhere") }, ctx());
    expect(r.isError).toBe(true);
    expect(r.text).toContain("not ");
    r = await callTool("status", { dir: root.toUpperCase() + (win ? "\\" : "") }, ctx());
    if (win) expect(r.ok).toBe(true);                        // the same folder, spelled differently
    put(p.runDir, "heartbeat", "x");
    const old = (Date.now() - 10 * 60_000) / 1000;
    utimesSync(join(p.runDir, "heartbeat"), old, old);
    r = await callTool("status", {}, ctx());
    expect(r.text).toContain("stopped");
    run({ finished: new Date().toISOString() });
    r = await callTool("status", {}, ctx());
    expect(r.text).toContain("finished");
  });

  test("checkpoint saves only when the checks pass, and not in a plan or design turn", async () => {
    put(root, "src/base.txt", "BASE\n");
    const tc = check("src/base.txt", "BASE");
    const p = run({ testCommand: tc, verify: [tc] });
    let r = await callTool("checkpoint", { note: "base works" }, ctx());
    expect(r.ok).toBe(true);
    expect(r.text).toContain("t1-cp1");
    expect(existsSync(join(p.runDir, "snap", "t1-cp1", "manifest.json"))).toBe(true);
    put(root, "src/base.txt", "broken\n");
    r = await callTool("checkpoint", { note: "broken" }, ctx());
    expect(r.ok).toBe(false);
    expect(r.text).toContain("NOT SAVED");
    expect(latestCheckpoint(p.runDir, "t1")!.label).toBe("t1-cp1");
    run({ turn: { task: null, kind: "design", session: "s", started: new Date().toISOString(), deadline: new Date(Date.now() + 60_000).toISOString() } });
    r = await callTool("checkpoint", { note: "x" }, ctx());
    expect(r.isError).toBe(true);
  });

  test("status gives time left, turns, tasks, the latest checkpoint and findings", async () => {
    run({ openFindings: ["acceptance: no errors: TypeError"] });
    await callTool("set_tasks", { tasks: [{ id: "a", goal: "road" }] }, ctx());
    await callTool("checkpoint", { note: "road drawn" }, ctx());
    const r = await callTool("status", {}, ctx());
    expect(r.ok).toBe(true);
    for (const s of ["15 min left of 20 min", "Turns on t1: 2 of 5", "Run deadline: 30 min left", "a open", "t1-cp1", "TypeError", "no tool call for 10 min"]) expect(r.text).toContain(s);
  });
});

describe("the worker's task graph: set_tasks and task_done", () => {
  test("set_tasks validates like the planner's milestones and records the list and an event", async () => {
    const p = run();
    let r = await callTool("set_tasks", { tasks: [{ id: "a", goal: "road" }, { id: "b", goal: "car", depends_on: ["a"] }] }, ctx());
    expect(r.ok).toBe(true);
    expect(readWorkerTasks(p.runDir)!.t1.tasks.map((t) => [t.id, t.state])).toEqual([["a", "open"], ["b", "open"]]);
    const wt = events(p).filter((e) => e.type === "worker_tasks");
    expect(wt).toEqual([{ type: "worker_tasks", at: wt[0].at, milestone: "t1", tasks: [{ id: "a", goal: "road", depends_on: [] }, { id: "b", goal: "car", depends_on: ["a"] }] }]);
    for (const [bad, want] of [
      [[{ id: "a", goal: "x" }, { id: "a", goal: "y" }], "unique id"],
      [[{ id: "a", goal: "" }], "needs a goal"],
      [[{ id: "a", goal: "x", depends_on: ["z"] }], "unknown task z"],
      [[{ id: "a", goal: "x", depends_on: ["b"] }, { id: "b", goal: "y", depends_on: ["a"] }], "cycle"],
      [[], "at least one"],
    ] as const) {
      r = await callTool("set_tasks", { tasks: bad }, ctx());
      expect(r.ok).toBe(false);
      expect(r.text).toContain(want);
    }
    r = await callTool("set_tasks", { milestone: "t9", tasks: [{ id: "a", goal: "x" }] }, ctx());
    expect(r.ok).toBe(false);
    r = await callTool("set_tasks", { milestone: "t2", tasks: [{ id: "x", goal: "later" }] }, ctx());
    expect(r.ok).toBe(true);
    expect(Object.keys(readWorkerTasks(p.runDir)!)).toEqual(["t1", "t2"]);
  });

  test("task_done passes: checks pass, a checkpoint is saved, the task is done; a revision keeps it done", async () => {
    put(root, "src/base.txt", "BASE\n");
    const tc = check("src/base.txt", "BASE");
    const p = run({ testCommand: tc, verify: [tc] });
    await callTool("set_tasks", { tasks: [{ id: "a", goal: "road" }, { id: "b", goal: "car" }] }, ctx());
    const r = await callTool("task_done", { id: "a", note: "road drawn" }, ctx());
    expect(r.ok).toBe(true);
    expect(r.text).toContain("t1-cp1");
    const a = readWorkerTasks(p.runDir)!.t1.tasks[0];
    expect(a).toMatchObject({ id: "a", state: "done", note: "road drawn", checkpoint: "t1-cp1" });
    expect(latestCheckpoint(p.runDir, "t1")).toMatchObject({ label: "t1-cp1", workerTask: "a" });
    await callTool("set_tasks", { tasks: [{ id: "a", goal: "road" }, { id: "c", goal: "track" }] }, ctx());
    expect(readWorkerTasks(p.runDir)!.t1.tasks.map((t) => [t.id, t.state])).toEqual([["a", "done"], ["c", "open"]]);
    const done = events(p).filter((e) => e.type === "worker_task_done");
    expect(done).toEqual([{ type: "worker_task_done", at: done[0].at, milestone: "t1", id: "a", ok: true, note: "road drawn" }]);
  });

  test("task_done fails: it says what broke and the task stays open, no checkpoint; an unknown id is refused", async () => {
    put(root, "src/base.txt", "BASE\n");
    const tc = check("src/base.txt", "BASE");
    const p = run({ testCommand: tc, verify: [tc] });
    let r = await callTool("task_done", { id: "a" }, ctx());
    expect(r.ok).toBe(false);
    expect(r.text).toContain("call set_tasks first");
    await callTool("set_tasks", { tasks: [{ id: "a", goal: "road" }] }, ctx());
    put(root, "src/base.txt", "broken\n");
    r = await callTool("task_done", { id: "a", note: "done?" }, ctx());
    expect(r.ok).toBe(false);
    expect(r.text).toContain("stays open");
    expect(r.text).toContain("BROKEN");
    expect(readWorkerTasks(p.runDir)!.t1.tasks[0].state).toBe("open");
    expect(latestCheckpoint(p.runDir, "t1")).toBeNull();
    expect(events(p).filter((e) => e.type === "worker_task_done").map((e) => e.ok)).toEqual([false]);
  });
});

describe("the MCP protocol (hand-written stdio JSON-RPC)", () => {
  test("handle(): discover falls back, initialize, tools/list, notifications, unknown tool", async () => {
    const c = { pointerFile };
    expect(await handle({ jsonrpc: "2.0", id: 1, method: "server/discover", params: {} }, c)).toMatchObject({ error: { code: -32601 } });
    expect(await handle({ jsonrpc: "2.0", id: 2, method: "initialize", params: { protocolVersion: "2025-11-25" } }, c)).toMatchObject({ result: { protocolVersion: "2025-11-25", capabilities: { tools: {} }, serverInfo: { name: "harness" } } });
    expect(await handle({ jsonrpc: "2.0", method: "notifications/initialized" }, c)).toBeNull();
    const list: any = await handle({ jsonrpc: "2.0", id: 3, method: "tools/list" }, c);
    expect(list.result.tools.length).toBe(10);
    expect(await handle({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "nope", arguments: {} } }, c)).toMatchObject({ error: { code: -32602 } });
    expect(await handle({ jsonrpc: "2.0", id: 5, method: "ping" }, c)).toEqual({ jsonrpc: "2.0", id: 5, result: {} });
  });

  test("spawned server: initialize, tools/list and one call of each tool on a fixture, session from _meta", async () => {
    cpSync(join(FIX, "cli-tool"), root, { recursive: true });
    const p0 = run({ testCommand: "node greet.js Ada", verify: ["node greet.js Ada"] });
    const p = run({ ...p0, turn: { ...p0.turn!, session: "ses_meta" } });
    const proc = Bun.spawn([process.execPath, join(import.meta.dir, "..", "src", "toolserver.ts")], { stdin: "pipe", stdout: "pipe", stderr: "pipe", env: { ...process.env, HARNESS_POINTER: pointerFile, BUN_BE_BUN: "1" } });
    const calls: [string, any][] = [
      ["verify_plan", { plan: { tasks: [{ id: "t1", goal: "greet" }] } }], ["run_checks", {}], ["playtest", {}], ["checkpoint", { note: "greets" }],
      ["status", {}], ["set_tasks", { tasks: [{ id: "a", goal: "greet" }] }], ["task_done", { id: "a", note: "greets" }], ["report", { findings: [] }],
      ["take_shots", { views: [{ name: "greet", show: "the greeting" }] }],
    ];
    const msgs = [
      { jsonrpc: "2.0", id: 1, method: "server/discover", params: {} },
      { jsonrpc: "2.0", id: 2, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "test", version: "0" } } },
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { jsonrpc: "2.0", id: 3, method: "tools/list" },
      ...calls.map(([name, args], i) => ({ jsonrpc: "2.0", id: 10 + i, method: "tools/call", params: { name, arguments: args, _meta: { "ai.opencode/sessionID": "ses_meta" } } })),
    ];
    proc.stdin.write(msgs.map((m) => JSON.stringify(m)).join("\n") + "\n");
    proc.stdin.end();
    const out = await new Response(proc.stdout).text();
    await proc.exited;
    const replies = out.trim().split("\n").map((l) => JSON.parse(l));
    const by = new Map(replies.map((r) => [r.id, r]));
    expect(by.get(1).error.code).toBe(-32601);
    expect(by.get(2).result.serverInfo.name).toBe("harness");
    expect(by.get(3).result.tools.length).toBe(10);
    calls.forEach(([name], i) => {
      const r = by.get(10 + i);
      expect(r.result.isError).toBe(false);
      expect(r.result.content[0].type).toBe("text");
      expect(r.result.content[0].text.length).toBeGreaterThan(5);
      if (name === "playtest") expect(r.result.content[0].text).toContain("PASS command AP1");
    });
    const tools = events(p).filter((e) => e.type === "tool");
    expect(tools.map((e) => e.name)).toEqual(calls.map(([n]) => n));
    expect(tools.every((e) => e.session === "ses_meta" && e.ok === true)).toBe(true);
  });
});

// ------------------------------------------------------------------ the orchestrator side
type Behaviour = (ctx: { agent: string; text: string; call: number }) => string | void | Promise<string>;
class Fake implements Backend {
  sessions = new Map<string, { agent: string; replies: string[]; plan?: boolean }>();
  calls: { agent: string; text: string; session: string }[] = [];
  tools: ToolCall[] = [];
  constructor(private behave: Behaviour) {}
  async createSession(_d: string, agent: string): Promise<Session> { const id = `s${this.sessions.size + 1}`; this.sessions.set(id, { agent, replies: [] }); return { id }; }
  async prompt(s: Session, text: string) {
    const sess = this.sessions.get(s.id)!;
    if (sess.agent.startsWith("planner") && /STAGE 1 OF 2|TURN 1 OF 2/.test(text)) { sess.replies.push("```json\n" + JSON.stringify({ goal: "Build the test project the request describes.", domain: "test project", domain_slug: "test-project", brief: "# Test projects\n\n" + "A test project has small features that are checked by text files. ".repeat(10), features: ["a", "b", "c", "d", "e"].map((name) => ({ name, priority: "must", reason: "in the request" })), questions: [] }) + "\n```"); return; }
    if (sess.agent.startsWith("harness-worker") && /^DESIGN TURN/.test(text)) { put(root, ".harness/design.md", "# Design\n"); sess.replies.push("REPORT\nstatus: done\nchanged: .harness/design.md"); return; }
    this.calls.push({ agent: sess.agent, text, session: s.id });
    sess.replies.push((await this.behave({ agent: sess.agent, text, call: this.calls.length })) ?? "");
  }
  async wait() {}
  async poll() { return true; }
  async lastTurn(s: Session): Promise<Turn> { return { text: this.sessions.get(s.id)!.replies.at(-1) ?? "", inputTokens: 100, outputTokens: 10, reasoningTokens: 0, toolCalls: 1, contextTokens: 0, lastContext: 0, tools: this.tools }; }
  async interrupt() {}
}
const planDoc = (testCommand: string, n = 1) => "```json\n" + JSON.stringify({ summary: "Test project.", test_command: testCommand, requirements: [{ id: "R1", text: "The user sees the base.", priority: "must", check: "unit" }], assumptions: [], out_of_scope: [], risks: [],
  tasks: Array.from({ length: n }, (_, i) => ({ id: `t${i + 1}`, goal: `Milestone ${i + 1}.`, outcome: "done when the user can see it", covers: ["R1"], depends_on: i ? [`t${i}`] : [] })) }) + "\n```";
const report = (changed: string) => `REPORT\nstatus: done\ndone: x\nchanged: ${changed}\nnext: none\ncheck: x -> pass\nnotes: none`;
const orch = (backend: Backend, over: Record<string, unknown> = {}) => new Orchestrator({ root, request: "build it", backend, log: () => {}, worker: "continuous", acceptance: false, finalReview: false, pollMs: 10, pointerFile, skillsDir: state, ...over });
const runDirOf = () => join(root, ".harness", "runs", readdirSync(join(root, ".harness", "runs"))[0]);

describe("the run pointer (step 2)", () => {
  test("written at start, updated at each turn start (session, kind, deadline, checks), finished at the end", async () => {
    put(root, "src/base.txt", "BASE\n");
    const tc = check("src/base.txt", "BASE");
    const seen: (RunPointer | null)[] = [];
    const fake = new Fake(({ agent }) => {
      seen.push(readPointer(pointerFile));
      if (agent.startsWith("planner")) return planDoc(tc);
      put(root, "src/t1.txt", "IMPL\n");
      return report("src/t1.txt");
    });
    const st = await orch(fake, { budget: 4, watchdogMin: 7, deadlineMin: 50 }).run();
    expect(st.outcome).toBe("done");
    const plan = seen[0]!, work = seen.at(-1)!;
    expect(plan.turn!.kind).toBe("plan");
    expect(plan.mode).toBe("continuous");
    expect(Date.parse(plan.turn!.deadline) - Date.parse(plan.turn!.started)).toBeGreaterThan(40 * 60_000);   // the planner's long limit
    expect(work.turn).toMatchObject({ task: "t1", kind: "work", session: fake.calls.at(-1)!.session });
    expect(work).toMatchObject({ root, runDir: runDirOf(), testCommand: tc, verify: [tc], milestones: ["t1"], budget: 4, turnsUsed: 1, watchdogMin: 7 });
    expect(Date.parse(work.runDeadline!) - Date.parse(st.created)).toBe(50 * 60_000);
    const end = readPointer(pointerFile)!;
    expect(end.finished).toBe(st.finished);
    expect(end.turn).toBeNull();
  });
  test("no run deadline by default (operator 2026-12-07): the pointer says none and every milestone runs", async () => {
    put(root, "src/base.txt", "BASE\n");
    const tc = check("src/base.txt", "BASE");
    const seen: (RunPointer | null)[] = [];
    let n = 0;
    const fake = new Fake(({ agent }) => {
      seen.push(readPointer(pointerFile));
      if (agent.startsWith("planner")) return planDoc(tc, 3);
      put(root, `src/m${++n}.txt`, "IMPL\n");
      return report(`src/m${n}.txt`);
    });
    const st = await orch(fake).run();
    expect(st.outcome).toBe("done");
    expect(seen.at(-1)!.runDeadline ?? null).toBeNull();
    expect(st.deadlineHit).toBeFalsy();
    expect(Object.values(st.tasks).every((r) => r.state === "done")).toBe(true);
  });

  test("no pointer file is written unless the option names one (tests and phased runs without it are unchanged)", async () => {
    const fake = new Fake(({ agent }) => agent.startsWith("planner") ? planDoc("none") : report("none"));
    await orch(fake, { pointerFile: undefined }).run();
    expect(existsSync(pointerFile)).toBe(false);
  });
});

describe("rollback to the latest checkpoint (step 5)", () => {
  test("an unfixed regression rolls back to the task's latest passing checkpoint, and the send-back names it", async () => {
    put(root, "src/base.txt", "BASE\n");
    const tc = check("src/base.txt", "BASE");
    const texts: string[] = [];
    const fake = new Fake(({ agent, text }) => {
      if (agent.startsWith("planner")) return planDoc(tc);
      texts.push(text);
      if (texts.length === 1) {
        put(root, "src/road.txt", "ROAD\n");                    // works: the worker saves a checkpoint (as the tool would)
        return callTool("checkpoint", { note: "road works" }, { pointerFile }).then(() => { put(root, "src/car.txt", "half\n"); put(root, "src/base.txt", "broken\n"); return report("src/road.txt"); });
      }
      return report("none");                                    // the send-back does not fix it
    });
    const st = await orch(fake).run();
    expect(st.tasks.t1.state).toBe("failed");
    expect(texts[1]).toContain("rolled back to your checkpoint t1-cp1 (\"road works\")");
    expect(readFileSync(join(root, "src/road.txt"), "utf8")).toBe("ROAD\n");     // kept: it was in the checkpoint
    expect(existsSync(join(root, "src/car.txt"))).toBe(false);                   // after the checkpoint: gone
    expect(readFileSync(join(root, "src/base.txt"), "utf8")).toBe("BASE\n");
    const ev = readFileSync(join(runDirOf(), "events.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(ev.find((e) => e.type === "rollback")).toMatchObject({ task: "t1", to: "t1-cp1" });
  });

  test("without a checkpoint the rollback goes to the task start, as before, and the send-back says so", async () => {
    put(root, "src/base.txt", "BASE\n");
    const tc = check("src/base.txt", "BASE");
    const texts: string[] = [];
    const fake = new Fake(({ agent, text }) => {
      if (agent.startsWith("planner")) return planDoc(tc);
      texts.push(text);
      put(root, "src/road.txt", "ROAD\n"); put(root, "src/base.txt", "broken\n");
      return report("src/road.txt");
    });
    const st = await orch(fake).run();
    expect(st.tasks.t1.state).toBe("failed");
    expect(texts[1]).toContain("rolled back to where it started");
    expect(existsSync(join(root, "src/road.txt"))).toBe(false);
    const ev = readFileSync(join(runDirOf(), "events.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(ev.find((e) => e.type === "rollback")).toMatchObject({ task: "t1", to: "task start" });
  });
});

describe("the worker with tools", () => {
  test("task messages ask for harness_set_tasks instead of a step file; the worker's tasks land in state", async () => {
    const fake = new Fake(({ agent }) => {
      if (agent.startsWith("planner")) return planDoc("none", 2);
      return callTool("set_tasks", { tasks: [{ id: "a", goal: "do it" }] }, { pointerFile }).then(() => report("none"));
    });
    fake.tools = [{ name: "harness_set_tasks" }, { name: "edit", path: "src/x.txt" }];
    const st = await orch(fake, { workerAgent: "harness-worker", tools: true }).run();
    expect(st.outcome).toBe("done");
    const w = fake.calls.filter((c) => c.agent === "harness-worker");
    expect(w.length).toBe(4);                                       // each milestone's done report with an open task is sent back once
    expect(w[1].text).toContain("YOUR TASK LIST FOR t1 STILL HAS OPEN TASKS: a (do it)");
    expect(w[0].text).toContain("harness_set_tasks");
    expect(w[0].text).not.toContain("STEP LIST");
    expect(w.some((c) => c.text.includes("REMINDER"))).toBe(false);     // set_tasks before the edit counts as a step list
    expect(Object.keys(st.workerTasks!)).toEqual(["t1", "t2"]);
    expect(st.workerTasks!.t1.tasks[0]).toMatchObject({ id: "a", state: "open" });
  });

  test("without tools the message is the v2 one (phased runs and runs from before the tools unchanged)", () => {
    const t: Task = { id: "t1", goal: "Goal.", reads: [], writes: [], tests: [], depends_on: [], done_when: "none" };
    const v2 = taskMessage({ task: t, planContext: "", testCommand: "none", verify: ["npm test"], earlier: "", files: "", stepsFile: "x.json" });
    const v3 = taskMessage({ task: t, planContext: "", testCommand: "none", verify: ["npm test"], earlier: "", files: "", stepsFile: "x.json", tools: true });
    expect(v2).toContain("STEP LIST");
    expect(v2).not.toContain("harness_");
    expect(v3).toContain("harness_set_tasks");
    expect(v3).toContain("harness_run_checks runs exactly these");
  });
  test("plain mode (harness tools off, plan 2026-12-09-bare-worker-judge-shell): the milestone message names no tool", () => {
    const t: Task = { id: "t1", goal: "Goal.", reads: [], writes: [], tests: [], depends_on: [], done_when: "none", outcome: "done when the user can play" } as any;
    const m = taskMessage({ task: t, planContext: "", testCommand: "none", verify: ["npm test"], earlier: "", files: "", tools: true, harnessTools: false });
    expect(m).toContain("MILESTONE t1");
    expect(m).not.toContain("harness_");
    expect(m).toContain("use the product the way its user would");
    expect(m).toContain("must still pass: npm test.");
  });
});

// ------------------------------------------------------------------ the governing-rule fixtures
describe("every tool on the governing-rule fixtures: nothing assumes npm, a browser or tests", () => {
  async function allTools(probe?: any) {
    const out: Record<string, { ok: boolean; text: string }> = {};
    for (const [name, args] of [["run_checks", {}], ["playtest", {}], ["checkpoint", { note: "works" }], ["status", {}], ["set_tasks", { tasks: [{ id: "a", goal: "x" }] }], ["task_done", { id: "a", note: "x" }]] as const) {
      const r = await callTool(name, args, ctx({ probe }));
      out[name] = { ok: r.ok, text: r.text };
      expect(r.isError ?? false).toBe(false);
    }
    return out;
  }

  test("single-file JS: its own check is a node command; nothing to playtest", async () => {
    put(root, "app.js", "const add = (a, b) => a + b;\nif (add(2, 2) !== 4) process.exit(1);\nconsole.log('ok');\n");
    run({ testCommand: "node app.js", verify: ["node app.js"] });
    const r = await allTools();
    expect(r.run_checks.text).toContain("PASS node app.js");
    expect(r.playtest.text).toContain("Nothing to playtest");
    expect(r.playtest.ok).toBe(true);
    for (const k of ["checkpoint", "task_done", "set_tasks", "status"]) expect(r[k].ok).toBe(true);
    expect(r.run_checks.text).not.toMatch(/npm/);
  });

  test("Python CLI: playtest runs the declared commands; no browser", async () => {
    put(root, "cli.py", "import sys\nif len(sys.argv) < 2:\n    print('usage: python cli.py <name>', file=sys.stderr)\n    sys.exit(2)\nprint(f'Hello, {sys.argv[1]}!')\n");
    put(root, "acceptance.json", JSON.stringify({ commands: [{ ap: "AP1", run: "python cli.py Ada", exit: 0, stdout: "Hello, Ada!" }, { ap: "AP2", run: "python cli.py", exit: 2, stderr: "usage" }] }));
    run({ testCommand: "python -m py_compile cli.py", verify: ["python -m py_compile cli.py"] });
    let probed = false;
    const r = await allTools(async () => { probed = true; return { ok: true, errors: [] }; });
    expect(probed).toBe(false);
    expect(r.playtest.ok).toBe(true);
    expect(r.playtest.text).toContain("PASS command AP1");
    expect(r.playtest.text).toContain("PASS command AP2");
    expect(r.run_checks.text).toContain("PASS python -m py_compile cli.py");
    expect(r.task_done.ok).toBe(true);
  });

  test("form page: playtest serves the page, runs its declared steps and lists the screenshots", async () => {
    cpSync(join(FIX, "form-site"), root, { recursive: true });
    const p = run();
    let saw: string | undefined;
    const r = await allTools(async (url: string, outDir: string, acc?: string) => { saw = acc; return goodProbe(2)(url, outDir); });
    expect(saw).toBe(join(root, "acceptance.json"));
    expect(r.playtest.ok).toBe(true);
    expect(r.playtest.text).toContain("PLAYTEST PASSED");
    expect(r.playtest.text).toContain(join(p.runDir, "playtest", "1", "step0.png"));
    expect(r.run_checks.text).toContain("declares no checks");
    const failing = await callTool("playtest", {}, ctx({ probe: async () => ({ ok: true, errors: ["page error: TypeError: x"], frames: [{ name: "s", file: "s.png", mean: 1, spread: 5, change: null }] }) }));
    expect(failing.ok).toBe(false);
    expect(failing.text).toContain("FAIL no errors");
    expect(failing.text).toContain(join(p.runDir, "playtest", "2", "s.png"));
  });

  test("try (the judge's hands): runs the given steps, not acceptance.json; lists screenshots, errors and what the page publishes", async () => {
    cpSync(join(FIX, "form-site"), root, { recursive: true });
    const p = run();
    let given = "";
    const probe = async (url: string, outDir: string, acc?: string) => {
      given = readFileSync(acc!, "utf8");
      return { ok: true, errors: ["page error: TypeError: y"], renderer: "ANGLE (AMD Radeon)", harness: { functions: ["reset"], fields: ["count"] },
        frames: [{ name: "loaded", file: "a-0.png", mean: 90, spread: 6, change: null }, { name: "step 1", file: "a-1.png", strip: "a-1.strip.png", mean: 90, spread: 6, change: 3, timeline: { inputs: "click #add", samples: [{ t: 0, s: { count: 0 } }, { t: 0.25, s: { count: 1 } }] } }],
        expects: [{ step: "step 1", kind: "dom", expect: "#list li exists", ok: false, actual: "missing" }] };
    };
    const r = await callTool("try", { steps: [{ click: "#add", expect: [{ selector: "#list li" }] }] }, ctx({ probe }));
    expect(r.ok).toBe(true);
    expect(JSON.parse(given)).toEqual({ web: { steps: [{ click: "#add", expect: [{ selector: "#list li" }], name: "step 1" }] } });
    expect(r.text).toContain(`- step 1: ${join(p.runDir, "try", "1", "a-1.strip.png")} (strip: four moments of the step)`);
    expect(r.text).toContain("FAIL #list li exists (actual missing)");
    expect(r.text).toContain("PAGE ERRORS: \n- page error: TypeError: y");
    expect(r.text).toContain("window.__harness publishes: functions reset; fields count");
    expect(r.text).toContain('step "step 1" (inputs: click #add');
    const bad = await callTool("try", { steps: [{ click: "#add", jump: 1 }] }, ctx({ probe }));
    expect(bad.ok).toBe(false);
    expect(bad.text).toContain('unknown key "jump"');
    const none = await callTool("try", {}, ctx({ probe }));
    expect(none.text).toContain("steps must be a non-empty list");
  });

  test("try without a harness run: needs dir, then works on that folder (the judge called by hand)", async () => {
    cpSync(join(FIX, "form-site"), root, { recursive: true });
    writeFileSync(pointerFile, JSON.stringify({ version: 1, root, runDir: join(root, ".harness", "runs", "old"), finished: new Date().toISOString() }));
    const probe = async () => ({ ok: true, errors: [], renderer: "ANGLE (AMD Radeon)", frames: [{ name: "step 1", file: "a-1.png", mean: 90, spread: 6, change: null }] });
    const none = await callTool("try", { steps: [{ wait: 10 }] }, ctx({ probe }));
    expect(none.ok).toBe(false);
    expect(none.text).toContain("Pass the project folder as dir.");
    const r = await callTool("try", { steps: [{ wait: 10 }], dir: root }, ctx({ probe }));
    expect(r.ok).toBe(true);
    expect(r.text).toContain(join(root, ".harness", "judge", "try", "1", "a-1.png"));
    const missing = await callTool("try", { steps: [{ wait: 10 }], dir: join(root, "nope") }, ctx({ probe }));
    expect(missing.text).toContain("No such folder");
  });

  test("repo without tests: no checks declared, checkpoints and tasks still work", async () => {
    put(root, "README.md", "# Notes\n");
    const p = run();
    const r = await allTools();
    expect(r.run_checks.ok).toBe(true);
    expect(r.run_checks.text).toContain("declares no checks");
    expect(r.playtest.text).toContain("Nothing to playtest");
    expect(r.checkpoint.text).toContain("t1-cp1");
    expect(r.task_done.text).toContain("t1-cp2");
    expect(readWorkerTasks(p.runDir)!.t1.tasks[0].state).toBe("done");
  });
});

// ------------------------------------------------------------------ review fixes (independent review of Part B)
describe("review fixes", () => {
  // A check command that edits a project file while it runs: what a parallel edit tool call does to a checkpoint.
  const editing = win ? `Add-Content -Path 'src/edit.txt' -Value 'x'; exit 0` : `echo x >> src/edit.txt`;
  const slow = (s: number) => win ? `Start-Sleep -Seconds ${s}; exit 0` : `sleep ${s}`;

  test("1: a checkpoint or task_done refuses when files changed during the checks", async () => {
    put(root, "src/edit.txt", "start\n");
    const p = run({ testCommand: editing, verify: [editing] });
    let r = await callTool("checkpoint", { note: "x" }, ctx());
    expect(r.ok).toBe(false);
    expect(r.text).toContain("files changed during the checks");
    expect(r.text).toContain("src/edit.txt");
    await callTool("set_tasks", { tasks: [{ id: "a", goal: "x" }] }, ctx());
    r = await callTool("task_done", { id: "a" }, ctx());
    expect(r.ok).toBe(false);
    expect(r.text).toContain("files changed during the checks");
    expect(readWorkerTasks(p.runDir)!.t1.tasks[0].state).toBe("open");
    expect(latestCheckpoint(p.runDir, "t1")).toBeNull();
  });

  test("1: a cancelled checkpoint stops its commands and saves nothing; the total check time is capped", async () => {
    const p = run({ testCommand: slow(20), verify: [slow(20)] });
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 500);
    let t0 = Date.now();
    let r = await callTool("checkpoint", { note: "x" }, ctx({ signal: ac.signal }));
    expect(Date.now() - t0).toBeLessThan(8_000);
    expect(r.ok).toBe(false);
    expect(r.text).toContain("cancelled");
    expect(latestCheckpoint(p.runDir, "t1")).toBeNull();
    t0 = Date.now();
    r = await callTool("run_checks", {}, ctx({ checksCapMs: 1_500 }));
    expect(Date.now() - t0).toBeLessThan(8_000);
    expect(r.ok).toBe(false);
    expect(r.text).toContain("time limit");
  });

  test("1: the server honours notifications/cancelled (no reply to the cancelled call, the next call still answers)", async () => {
    const p0 = run({ testCommand: slow(20), verify: [slow(20)] });
    run({ ...p0, turn: { ...p0.turn!, session: "ses_c" } });
    const proc = Bun.spawn([process.execPath, join(import.meta.dir, "..", "src", "toolserver.ts")], { stdin: "pipe", stdout: "pipe", stderr: "pipe", env: { ...process.env, HARNESS_POINTER: pointerFile, BUN_BE_BUN: "1" } });
    const t0 = Date.now();
    proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "checkpoint", arguments: { note: "x" }, _meta: { "ai.opencode/sessionID": "ses_c" } } }) + "\n");
    proc.stdin.flush();
    await new Promise((r) => setTimeout(r, 1_500));
    proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 7, reason: "user" } }) + "\n" + JSON.stringify({ jsonrpc: "2.0", id: 8, method: "ping" }) + "\n");
    proc.stdin.end();
    const out = await new Response(proc.stdout).text();
    await proc.exited;
    const replies = out.trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
    expect(replies.map((r) => r.id)).toEqual([8]);
    expect(Date.now() - t0).toBeLessThan(15_000);
    expect(latestCheckpoint(p0.runDir, "t1")).toBeNull();
  });

  test("2: the playtest cap kills the probe and waits for it; a cancelled command is killed with its children", async () => {
    let aborted = false;
    put(root, "index.html", "<h1>x</h1>");
    const t0 = Date.now();
    const r = await playtestNow({ root, outDir: join(state, "pt"), capMs: 300, probe: (_u, _o, _a, signal) => new Promise((resolve) => {
      signal?.addEventListener("abort", () => { aborted = true; resolve({ ok: false, errors: ["killed"] }); });
    }) });
    expect(r.timedOut).toBe(true);
    expect(aborted).toBe(true);
    expect(Date.now() - t0).toBeLessThan(5_000);
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 300);
    const t1 = Date.now();
    const c = await runCommand(slow(20), root, 60_000, 3000, ac.signal);
    expect(c.code).not.toBe(0);
    expect(Date.now() - t1).toBeLessThan(8_000);
  });

  test("3: project tools refuse a session that is not the run's current turn; verify_plan then uses the plan's own shape", async () => {
    const p = run();
    let r = await callTool("status", {}, ctx({ session: "ses_other_run" }));
    expect(r.isError).toBe(true);
    expect(r.text).toContain("not the one the harness run is working in");
    expect(events(p).filter((e) => e.type === "tool").length).toBe(0);       // the other run gets no event either
    const plan = { tasks: [{ id: "t1", goal: "greet", outcome: "done when the user can be greeted", depends_on: [] }] };
    r = await callTool("verify_plan", { plan }, ctx({ session: "ses_other_run" }));
    expect(r.text).toContain("VALID: the harness will accept this plan.");
    expect(r.text).not.toContain("PROBLEMS");                                 // milestones are never shown the phased checks
    expect(r.ok).toBe(true);
    const cards = { tasks: [{ id: "t1", goal: "greet", depends_on: [] }] };   // no outcome: a phased task card
    const rc = await callTool("verify_plan", { plan: cards }, ctx({ session: "ses_other_run" }));
    expect(rc.text).toContain("PROBLEMS");
    rmSync(pointerFile);
    r = await callTool("verify_plan", { plan }, ctx());
    expect(r.text).toContain("VALID: the harness will accept this plan.");
    r = await callTool("status", {}, ctx({ session: "ses_1" }));
    expect(r.isError).toBe(true);                                             // no run at all
  });

  test("4: the worker agent is stored in the run; a resumed run that predates v3 is the worker without tools", async () => {
    const fake = new Fake(({ agent }) => agent.startsWith("planner") ? planDoc("none", 2) : report("none"));
    let st = await orch(fake, { workerAgent: "harness-worker", tools: true }).run();
    expect(st.workerAgent).toBe("harness-worker");
    const sf = join(runDirOf(), "state.json");
    const st0 = JSON.parse(readFileSync(sf, "utf8"));
    st0.tasks.t2.state = "running"; delete st0.finished; delete st0.outcome; delete st0.workerAgent;   // as a pre-v3 run
    writeFileSync(sf, JSON.stringify(st0));
    const again = new Fake(({ agent }) => agent.startsWith("planner") ? planDoc("none", 2) : report("none"));
    st = await new Orchestrator({ root, resume: true, backend: again, log: () => {}, acceptance: false, finalReview: false, pollMs: 10, workerAgent: "harness-worker", tools: true, skillsDir: state }).run();
    expect(st.workerAgent).toBe("harness-worker");
    expect(st.noTools).toBe(true);
    const w = again.calls.filter((c) => c.agent.startsWith("harness-worker"));
    expect(w.map((c) => c.agent)).toEqual(["harness-worker"]);
    expect(w[0].text).toContain("STEP LIST");
    expect(w[0].text).not.toContain("harness_set_tasks");
  });

  test("4: a run that stored worker-v3 resumes as the worker, with its tools (plan 2026-12-09-agent-names)", async () => {
    const fake = new Fake(({ agent }) => agent.startsWith("planner") ? planDoc("none", 2) : report("none"));
    await orch(fake, { workerAgent: "harness-worker", tools: true }).run();
    const sf = join(runDirOf(), "state.json");
    const st0 = JSON.parse(readFileSync(sf, "utf8"));
    st0.tasks.t2.state = "running"; delete st0.finished; delete st0.outcome; st0.workerAgent = "worker-v3";   // its old name
    writeFileSync(sf, JSON.stringify(st0));
    const again = new Fake(() => report("none"));
    const st = await new Orchestrator({ root, resume: true, backend: again, log: () => {}, acceptance: false, finalReview: false, pollMs: 10, skillsDir: state }).run();
    expect(st.workerAgent).toBe("harness-worker");
    const w = again.calls.filter((c) => c.agent.startsWith("harness-worker"));
    expect(w.map((c) => c.agent)).toEqual(["harness-worker"]);
    expect(w[0].text).toContain("harness_set_tasks");
  });
});

describe("playtest tool text (plan 2026-12-09-judge-motion)", () => {
  test("says the end check samples window.__harness during each step", () => {
    const d = TOOLS.find((t) => t.name === "playtest")!.description;
    expect(d).toContain("samples the plain fields of window.__harness");
    expect(d).toContain("window.__harness.state()");
  });
});
