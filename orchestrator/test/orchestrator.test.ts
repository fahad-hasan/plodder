import { describe, expect, test, beforeEach, afterEach, setDefaultTimeout } from "bun:test";
setDefaultTimeout(120_000);   // each gate check starts PowerShell (~1 s on Windows)
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, readdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { validatePlanLenient } from "../src/planner";
import { Orchestrator, parseReport, parseReview, projectPath, turnNote, judgePrompt, isUnreachable, describeField, timelineBlock, reviewEvidence, settled } from "../src/orchestrator";
import { unifiedDiff } from "../src/gate";
import { setTasksNow, readWorkerTasks } from "../src/checks";
import { handover } from "../src/worker";
import type { Backend, Session, Turn, ToolCall } from "../src/opencode";
import { isOverflow } from "../src/opencode";
import type { Task } from "../src/graph";

// "Tests" here are text files; done_when passes when the implementation file contains IMPL-<id>.
const win = process.platform === "win32";
const check = (file: string, word: string) => win
  ? `if ((Test-Path '${file}') -and (Select-String -Quiet -SimpleMatch -Path '${file}' -Pattern '${word}')) { exit 0 } else { exit 1 }`
  : `grep -q '${word}' '${file}'`;
const card = (id: string, over: Partial<Task> = {}): Task => ({
  id, goal: `Implement feature ${id} completely.`, reads: [], writes: [`src/${id}.txt`], tests: [`tests/${id}.test.txt`],
  depends_on: [], done_when: check(`src/${id}.txt`, `IMPL-${id}`), ...over,
});

type Behaviour = (ctx: { agent: string; text: string; root: string; call: number; card?: Task }) => string | void;

// Planner v2 runs in two stages. The fake answers the scope stage itself and turns the graph a behaviour returns for
// the plan stage into a plan document (one requirement R1 that every task covers), so behaviours stay graph-shaped.
const SCOPE_REPLY = "```json\n" + JSON.stringify({
  goal: "Build the test project the request describes.", domain: "test project", domain_slug: "test-project",
  brief: "# Test projects\n\n" + "A test project has small features that are checked by text files. ".repeat(10),
  features: ["a", "b", "c", "d", "e"].map((name) => ({ name, priority: "must", reason: "in the request" })), questions: [],
}) + "\n```";
function asPlanDoc(reply: string): string {
  const m = reply.match(/```json\n([\s\S]*?)\n```/);
  if (!m) return reply;
  const g = JSON.parse(m[1]);
  if (!Array.isArray(g.tasks)) return reply;
  const doc = {
    summary: g.summary, test_command: g.test_command,
    requirements: [{ id: "R1", text: "Every feature file holds its marker.", priority: "must", check: "unit" }],
    assumptions: [], out_of_scope: [], risks: [], contracts: g.contracts ?? [],
    tasks: g.tasks.map((t: any) => ({ covers: ["R1"], ...t })),
  };
  return "```json\n" + JSON.stringify(doc) + "\n```";
}

class FakeBackend implements Backend {
  sessions = new Map<string, { agent: string; created: string; replies: string[]; plan?: boolean }>();
  calls: { agent: string; phase: string; task?: string; session?: string; text?: string }[] = [];
  context = 0;                      // contextTokens every turn reports
  emptyIsIdle = false;              // an empty reply made no tool call either (the model ended its turn having done nothing)
  tools: ToolCall[] = [];           // tool calls every turn reports
  stalls = 0;                       // with poll: polls that report "still busy" before the turn ends (the watchdog)
  designs: { session: string; text: string }[] = [];   // v3 Part A design turns (kept out of calls, so older tests stay as they were)
  writeDesign = true;               // false: the worker never writes .harness/design.md
  constructor(private root: string, private behave: Behaviour) {}
  async createSession(_dir: string, agent: string): Promise<Session> {
    const id = `s${this.sessions.size + 1}`;
    // Behaviours and calls see "planner" for both planner agents; `created` keeps the name the harness asked for.
    this.sessions.set(id, { agent: agent.startsWith("planner") ? "planner" : agent, created: agent, replies: [] });
    return { id };
  }
  async prompt(s: Session, text: string) {
    const sess = this.sessions.get(s.id)!;
    if (sess.agent === "planner" && /STAGE 1 OF 2|TURN 1 OF 2/.test(text)) { this.calls.push({ agent: "planner", phase: "scope" }); sess.replies.push(SCOPE_REPLY); return; }
    if (sess.agent === "planner" && /STAGE 2 OF 2|TURN 2 OF 2/.test(text)) sess.plan = true;
    if (sess.agent.startsWith("harness-worker") && (/^DESIGN TURN/.test(text) || /design\.md does not exist yet/.test(text))) {
      this.designs.push({ session: s.id, text });
      if (this.writeDesign) put(this.root, ".harness/design.md", "# Design\n\nOne module per milestone.\n");
      sess.replies.push(report(".harness/design.md"));
      return;
    }
    const m = text.match(/TASK CARD\n(\{[\s\S]*?\n\})\n/);
    const c = m && sess.agent.startsWith("harness-worker") ? (JSON.parse(m[1]) as Task) : undefined;   // reviewers see a card too, but are not workers
    const phase = /PHASE test/.test(text) ? "test" : /PHASE implement/.test(text) ? "implement" : sess.agent;
    this.calls.push({ agent: sess.agent, phase, task: c?.id, session: s.id, text });
    const reply = this.behave({ agent: sess.agent, text, root: this.root, call: this.calls.length, card: c }) ?? "";
    sess.replies.push(sess.plan ? asPlanDoc(reply) : reply);
  }
  async wait(_s?: Session, _timeoutMs?: number) {}
  async lastTurn(s: Session): Promise<Turn> {
    const text = this.sessions.get(s.id)!.replies.at(-1) ?? "";
    return { text, inputTokens: 100, outputTokens: 10, reasoningTokens: 0, toolCalls: text || !this.emptyIsIdle ? 1 : 0, contextTokens: this.context,
      lastContext: this.context, tools: this.tools };
  }
  async interrupt() { this.interrupts++; this.stalls = 0; }
  interrupts = 0;
}

/** The fake with a watched wait (continuous mode polls a running turn instead of blocking on it). */
class PollingFake extends FakeBackend {
  async poll(_s: Session, ms: number): Promise<boolean> {
    if (this.stalls > 0) { this.stalls--; await new Promise((r) => setTimeout(r, Math.min(ms, 20))); return false; }
    return true;
  }
}

const put = (root: string, p: string, s: string) => { mkdirSync(dirname(join(root, p)), { recursive: true }); writeFileSync(join(root, p), s); };
const report = (changed: string, notes = "none") => `REPORT\nstatus: done\nchanged: ${changed}\ncheck: x -> pass\nnotes: ${notes}`;
const planReply = (tasks: Task[]) => "```json\n" + JSON.stringify({ summary: "Test project.", test_command: win ? "exit 0" : "true", tasks }) + "\n```";

/** An honest worker: writes the test in the test phase and the implementation in the implement phase. */
const honest = (tasks: Task[]): Behaviour => ({ agent, text, root, card: c }) => {
  if (agent === "planner") return planReply(tasks);
  if (agent === "harness-reviewer") return "REVIEW\nverdict: approve\nproblems: none\nfix_goal: none";
  if (!c) return;
  // The marker its done_when checks for (a split renames t3 to t1.1 but keeps the card's files and check).
  const mark = c.done_when.match(/IMPL-[\w.]+/)?.[0] ?? `IMPL-${c.id}`;
  if (/PHASE test/.test(text)) { put(root, c.tests[0], `assert ${c.writes[0]} contains ${mark}\n`); return report(c.tests[0]); }
  put(root, c.writes[0], `${mark}\n`);
  return report(c.writes[0], `${c.id} wrote ${c.writes[0]}`);
};

let root: string;
let skills: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "orch-"));
  skills = mkdtempSync(join(tmpdir(), "skills-"));      // planner briefs land here, never in the real skills folder
  process.env.HARNESS_SKILLS_DIR = skills;
});
afterEach(() => { rmSync(root, { recursive: true, force: true }); rmSync(skills, { recursive: true, force: true }); });
const quiet = () => {};

describe("parseReport", () => {
  test("reads the fields of the last REPORT block", () => {
    const r = parseReport("blah\nREPORT\nstatus: done\nchanged: a.py, b.py\ncheck: pytest -> pass\nnotes: uses X\nand Y\n");
    expect(r).toEqual({ status: "done", changed: "a.py, b.py", check: "pytest -> pass", notes: "uses X\nand Y", needs: [] });
    expect(parseReport("no report")).toBeNull();
  });

  test("reads needs lines: path and reason, quotes and separators, none, at most 3", () => {
    const r = parseReport("REPORT\nstatus: blocked\nchanged: none\ncheck: x -> fail\nnotes: none\nneeds: `src/types.ts`: the Car type lives there\nneeds: src/a.ts - shared helper\nneeds: src\\b.ts\nneeds: c.ts\nneeds: d.ts");
    expect(r!.needs).toEqual([{ path: "src/types.ts", reason: "the Car type lives there" }, { path: "src/a.ts", reason: "shared helper" }, { path: "src\\b.ts", reason: "" }]);
    expect(r!.notes).toBe("none");
    expect(parseReport("REPORT\nstatus: done\nneeds: none")!.needs).toEqual([]);
  });

  test("projectPath keeps requests inside the project", () => {
    expect(projectPath("src/a.ts")).toBe(true);
    expect(projectPath(".\\src\\a.ts")).toBe(true);
    for (const bad of ["", "C:/x.ts", "/etc/passwd", "../other/a.ts", "src/../../a.ts", ".git/config", "node_modules/x/index.js", ".harness/runs/x"]) expect(projectPath(bad)).toBe(false);
  });
});

describe("orchestrator", () => {
  test("happy path: plans, runs each task test-first, passes notes on, saves state", async () => {
    const tasks = [card("t1"), card("t2", { depends_on: ["t1"] })];
    const fake = new FakeBackend(root, honest(tasks));
    const st = await new Orchestrator({ root, request: "build it", backend: fake, log: quiet }).run();
    expect(st.outcome).toBe("done");
    expect(fake.calls.map((c) => `${c.phase}:${c.task ?? ""}`)).toEqual([
      "scope:", "planner:", "test:t1", "harness-reviewer:", "implement:t1", "harness-reviewer:", "test:t2", "harness-reviewer:", "implement:t2", "harness-reviewer:"]);
    expect(st.tasks.t1.report?.notes).toBe("t1 wrote src/t1.txt");
    const runDir = join(root, ".harness", "runs", readdirSync(join(root, ".harness", "runs"))[0]);
    expect(JSON.parse(readFileSync(join(runDir, "state.json"), "utf8")).outcome).toBe("done");
    expect(readFileSync(join(runDir, "events.jsonl"), "utf8")).toContain("implement_phase");
  });

  test("a later task's message carries the earlier task's notes", async () => {
    const tasks = [card("t1"), card("t2", { depends_on: ["t1"] })];
    const seen: string[] = [];
    const base = honest(tasks);
    const fake = new FakeBackend(root, (ctx) => { if (ctx.card?.id === "t2") seen.push(ctx.text); return base(ctx); });
    await new Orchestrator({ root, request: "x", backend: fake, log: quiet }).run();
    expect(seen[0]).toContain("FROM EARLIER TASKS\n- t1: t1 wrote src/t1.txt");
  });

  test("the planner is asked again when its graph is invalid", async () => {
    const tasks = [card("t1")];
    let planCalls = 0;
    const base = honest(tasks);
    const fake = new FakeBackend(root, (ctx) => {
      if (ctx.agent === "planner") return ++planCalls === 1 ? planReply([{ ...card("t1"), tests: [] }]) : planReply(tasks);
      return base(ctx);
    });
    const st = await new Orchestrator({ root, request: "x", backend: fake, log: quiet }).run();
    expect(planCalls).toBe(2);
    expect(st.outcome).toBe("done");
  });

  test("test phase: touching a non-test file is rejected and undone", async () => {
    const tasks = [card("t1")];
    let testCalls = 0;
    const base = honest(tasks);
    const fake = new FakeBackend(root, (ctx) => {
      if (/PHASE test/.test(ctx.text) && ++testCalls === 1) { put(root, "src/t1.txt", "IMPL-t1 early\n"); put(root, "tests/t1.test.txt", "assert x\n"); return report("both"); }
      return base(ctx);
    });
    const st = await new Orchestrator({ root, request: "x", backend: fake, log: quiet }).run();
    expect(testCalls).toBe(2);
    expect(st.outcome).toBe("done");
    expect(readFileSync(join(root, "src/t1.txt"), "utf8")).toBe("IMPL-t1\n");
  });

  test("test phase: a test that already passes is rejected", async () => {
    put(root, "src/t1.txt", "IMPL-t1\n");    // behaviour already exists, so a 'new' test cannot fail
    const fake = new FakeBackend(root, honest([card("t1")]));
    const st = await new Orchestrator({ root, request: "x", backend: fake, log: quiet }).run();
    expect(st.tasks.t1?.state ?? "split").not.toBe("done");
    expect(JSON.stringify(st)).toContain("already passes");
  });

  test("implement phase: editing the test is rejected and undone, the retry succeeds", async () => {
    const tasks = [card("t1")];
    let implCalls = 0;
    const base = honest(tasks);
    const fake = new FakeBackend(root, (ctx) => {
      if (/PHASE implement/.test(ctx.text) && ++implCalls === 1) { put(root, "tests/t1.test.txt", "deleted the assertion\n"); put(root, "src/t1.txt", "IMPL-t1\n"); return report("x"); }
      return base(ctx);
    });
    const st = await new Orchestrator({ root, request: "x", backend: fake, log: quiet }).run();
    expect(implCalls).toBe(2);
    expect(st.outcome).toBe("done");
    expect(readFileSync(join(root, "tests/t1.test.txt"), "utf8")).toContain("assert");
  });

  test("a task that fails twice is split once, and its dependents wait for the new tasks", async () => {
    const tasks = [card("t1"), card("t2", { depends_on: ["t1"] })];
    const base = honest(tasks);
    let planner = 0;
    const fake = new FakeBackend(root, (ctx) => {
      if (ctx.agent === "planner") return ++planner === 1 ? planReply(tasks) : planReply([card("t3"), card("t4", { depends_on: ["t3"] })]);
      if (ctx.card?.id === "t1" && /PHASE implement/.test(ctx.text)) return report("none");   // never implements
      return base(ctx);
    });
    const st = await new Orchestrator({ root, request: "x", backend: fake, log: quiet }).run();
    expect(st.tasks.t1).toBeUndefined();
    // The replacements are named after the failed task (t1.1, t1.2), whatever ids the planner gave them.
    expect(st.graph!.tasks.find((t) => t.id === "t2")!.depends_on.sort()).toEqual(["t1.1", "t1.2"]);
    expect(st.graph!.tasks.find((t) => t.id === "t1.2")!.depends_on).toEqual(["t1.1"]);
    expect(st.tasks["t1.1"]!.splitFrom).toBe("t1");
    expect(st.outcome).toBe("done");
    const order = fake.calls.filter((c) => c.phase === "implement" && c.task !== "t1").map((c) => c.task);
    expect(order).toEqual(["t1.1", "t1.2", "t2"]);
  });

  test("a split reply that is invalid is sent back to the planner with the problems", async () => {
    // Racer run 2: both split replies were invalid (a task without tests, a dependency on a missing task)
    // and the harness gave up instead of asking again, as it does for the first plan.
    const tasks = [card("t1"), card("t2", { depends_on: ["t1"] })];
    const base = honest(tasks);
    let planner = 0, sawProblems = false;
    const fake = new FakeBackend(root, (ctx) => {
      if (ctx.agent === "planner") {
        planner++;
        if (planner === 1) return planReply(tasks);
        if (planner === 2) return planReply([card("t3", { tests: [] }), card("t4", { depends_on: ["t9"] })]);
        sawProblems ||= /tests must have|unknown task/.test(ctx.text);
        return planReply([card("t3"), card("t4", { depends_on: ["t3"] })]);
      }
      if (ctx.card?.id === "t1" && /PHASE implement/.test(ctx.text)) return report("none");   // never implements
      return base(ctx);
    });
    const st = await new Orchestrator({ root, request: "x", backend: fake, log: quiet }).run();
    expect(sawProblems).toBe(true);
    expect(st.tasks.t1).toBeUndefined();
    expect(st.outcome).toBe("done");
  });

  test("a turn that runs out of time is a failed attempt, not a failed task", async () => {
    // Racer run 2: one implement turn passed the 20-minute limit and the whole task failed with an error.
    const tasks = [card("t1")];
    let timedOut = 0, sawNote = false;
    class SlowOnce extends FakeBackend {
      async wait(s?: Session) {
        const last = this.calls.at(-1)!;
        if (last.phase === "implement" && timedOut === 0) { timedOut++; throw new Error(`session ${s?.id} did not finish within 1200 s`); }
      }
    }
    const base = honest(tasks);
    const fake = new SlowOnce(root, (ctx) => {
      if (/PHASE implement/.test(ctx.text)) sawNote ||= /ran out of time/.test(ctx.text);
      return base(ctx);
    });
    const st = await new Orchestrator({ root, request: "x", backend: fake, log: quiet }).run();
    expect(timedOut).toBe(1);
    expect(sawNote).toBe(true);
    expect(st.outcome).toBe("done");
  });

  test("a turn that fills the context is compacted by the harness and carries on", async () => {
    // OpenCode's automatic compaction is off (the harness decides when to compact): a full context ends the turn
    // with an overflow error, and the harness compacts the session and asks the worker to carry on.
    const tasks = [card("t1")];
    let sawCarryOn = false;
    class FullOnce extends FakeBackend {
      compacted = 0; overflowed = false;
      async lastTurn(s: Session): Promise<Turn> {
        const t = await super.lastTurn(s);
        if (this.calls.at(-1)!.phase === "implement" && !this.overflowed) {
          this.overflowed = true;
          return { ...t, text: "", finish: "error", overflow: true, error: { type: "provider.invalid-request", message: "the request exceeds the available context size" } };
        }
        return t;
      }
      async compact() { this.compacted++; }
    }
    const base = honest(tasks);
    const fake = new FullOnce(root, (ctx) => { sawCarryOn ||= /context filled up/.test(ctx.text); return base(ctx); });
    const st = await new Orchestrator({ root, request: "x", backend: fake, log: quiet }).run();
    expect(fake.compacted).toBe(1);
    expect(sawCarryOn).toBe(true);
    expect(st.outcome).toBe("done");
    expect(st.tasks.t1!.attempts).toBe(2);              // one test attempt, one implement attempt: no attempt lost
  });

  test("a turn the model could not be reached for waits, is sent again and carries on (run 10)", async () => {
    const tasks = [card("t1")];
    let sawCarryOn = false;
    class DownOnce extends FakeBackend {
      down = false;
      async lastTurn(s: Session): Promise<Turn> {
        const t = await super.lastTurn(s);
        if (this.calls.at(-1)!.phase === "implement" && !this.down) {
          this.down = true;
          return { ...t, text: "", finish: "error", outputTokens: 0, error: { type: "provider.transport", message: "ECONNREFUSED: Unable to connect. Is the computer able to access the url?" } };
        }
        return t;
      }
    }
    const base = honest(tasks);
    const fake = new DownOnce(root, (ctx) => { sawCarryOn ||= /model server stopped answering/.test(ctx.text); return base(ctx); });
    const st = await new Orchestrator({ root, request: "x", backend: fake, log: quiet, modelRetryWaitsMs: [0, 0] }).run();
    expect(sawCarryOn).toBe(true);
    expect(st.outcome).toBe("done");
  });

  test("only unreachable-model errors are waited for", () => {
    expect(isUnreachable({ type: "provider.transport", message: "ECONNREFUSED: Unable to connect." })).toBe(true);
    expect(isUnreachable({ type: "", message: "fetch failed" })).toBe(true);
    expect(isUnreachable({ type: "provider.invalid-request", message: "the request exceeds the available context size" })).toBe(false);
    expect(isUnreachable(undefined)).toBe(false);
  });

  test("overflow errors are recognised from OpenCode's error or llama.cpp's wording", () => {
    expect(isOverflow({ type: "provider.invalid-request", message: "the request exceeds the available context size, try increasing it" })).toBe(true);
    expect(isOverflow({ type: "provider.context-overflow", message: "" })).toBe(true);
    expect(isOverflow({ type: "aborted", message: "Step interrupted" })).toBe(false);
    expect(isOverflow(undefined)).toBe(false);
  });

  test("scratch files a worker leaves behind are deleted, not counted as a violation", async () => {
    // Racer run 2: every test attempt left probe.tmp.test.js behind and the task failed on it three times.
    const tasks = [card("t1")];
    const base = honest(tasks);
    const fake = new FakeBackend(root, (ctx) => {
      if (/PHASE test/.test(ctx.text) || /PHASE implement/.test(ctx.text)) put(root, "probe.tmp.test.js", "scratch\n");
      return base(ctx);
    });
    const st = await new Orchestrator({ root, request: "x", backend: fake, log: quiet }).run();
    expect(st.outcome).toBe("done");
    expect(existsSync(join(root, "probe.tmp.test.js"))).toBe(false);
  });

  test("a new source file in the test phase is still rejected (that is implementing early)", async () => {
    const tasks = [card("t1")];
    const base = honest(tasks);
    let first = true;
    const fake = new FakeBackend(root, (ctx) => {
      if (/PHASE test/.test(ctx.text) && first) { first = false; put(root, "src/t1.txt", "IMPL-t1\n"); }
      return base(ctx);
    });
    const st = await new Orchestrator({ root, request: "x", backend: fake, log: quiet }).run();
    expect(st.outcome).toBe("done");
    const ev = readFileSync(join(root, ".harness", "runs", readdirSync(join(root, ".harness", "runs"))[0], "events.jsonl"), "utf8");
    expect(ev).toContain("the test phase changed non-test files: src/t1.txt");
  });

  test("two slots run independent tasks side by side", async () => {
    const tasks = [card("t1"), card("t2"), card("t3", { depends_on: ["t1", "t2"] })];
    const fake = new FakeBackend(root, honest(tasks));
    const st = await new Orchestrator({ root, request: "x", backend: fake, slots: 2, log: quiet }).run();
    expect(st.outcome).toBe("done");
    expect(fake.calls[2].task).toBe("t1");   // after the planner's two stages
    expect(fake.calls[3].task).toBe("t2");   // t2 started before t1 finished
  });

  test("two slots: a task that finishes during another task's phase keeps its files", async () => {
    // Racer run 2026-12-06: t2 finished while t4's test phase was running, so t2's new files were blamed
    // on t4 and restored to t4's start snapshot, deleting t2's finished work.
    const tasks = [card("t1"), card("t2")];
    const base = honest(tasks);
    const runs = join(root, ".harness", "runs");
    const t2Done = () => existsSync(runs) && readdirSync(runs).some((d) => {
      const f = join(runs, d, "state.json");
      return existsSync(f) && JSON.parse(readFileSync(f, "utf8")).tasks?.t2?.state === "done";
    });
    class SlowT1 extends FakeBackend {
      held = false;
      async prompt(s: Session, text: string) {
        if (!this.held && /PHASE test/.test(text) && /"id":\s*"t1"/.test(text)) {
          this.held = true;   // t1's first test turn lasts until t2 has finished completely
          for (let i = 0; i < 1500 && !t2Done(); i++) await new Promise((r) => setTimeout(r, 20));
        }
        return super.prompt(s, text);
      }
    }
    const fake = new SlowT1(root, base);
    const st = await new Orchestrator({ root, request: "x", backend: fake, slots: 2, log: quiet }).run();
    expect(fake.held).toBe(true);
    expect(st.outcome).toBe("done");
    expect(readFileSync(join(root, "src/t2.txt"), "utf8")).toContain("IMPL-t2");
    expect(existsSync(join(root, "tests/t2.test.txt"))).toBe(true);
  });

  test("resume picks up the last unfinished run", async () => {
    const tasks = [card("t1"), card("t2", { depends_on: ["t1"] })];
    let stop = true;
    const base = honest(tasks);
    const fake = new FakeBackend(root, (ctx) => {
      if (stop && ctx.card?.id === "t2") throw new Error("power cut");
      return base(ctx);
    });
    const first = await new Orchestrator({ root, request: "x", backend: fake, log: quiet }).run();
    expect(first.tasks.t1.state).toBe("done");
    // Simulate a run killed mid-task: mark it unfinished with t2 still running.
    const runDir = join(root, ".harness", "runs", readdirSync(join(root, ".harness", "runs"))[0]);
    const saved = JSON.parse(readFileSync(join(runDir, "state.json"), "utf8"));
    delete saved.finished; delete saved.outcome; saved.tasks.t2 = { ...saved.tasks.t2, state: "running" };
    saved.split = ["t2"];
    writeFileSync(join(runDir, "state.json"), JSON.stringify(saved));
    stop = false;
    const second = await new Orchestrator({ root, resume: true, backend: fake, log: quiet }).run();
    expect(second.outcome).toBe("done");
    expect(existsSync(join(root, "src/t2.txt"))).toBe(true);
  });
});

describe("gate details", () => {
  test("normalize moves test files out of writes", async () => {
    const { normalize } = await import("../src/orchestrator");
    const g = normalize({ summary: "s", test_command: "t", tasks: [card("t1", { writes: ["src/a.ts", "./Test/A.test.ts"], tests: ["test/a.test.ts"] })] });
    expect(g.tasks[0].writes).toEqual(["src/a.ts"]);
  });
  test("removedLines allows additions and import edits, flags weakened assertions", async () => {
    const { removedLines } = await import("../src/gate");
    const old = 'import { A } from "./a";\n\ntest("x", () => {\n  expect(f(1)).toBe(2);\n});\n';
    expect(removedLines(old, 'import { A, B } from "./a";\n\ntest("x", () => {\n  expect(f(1)).toBe(2);\n});\ntest("y", () => {});\n')).toEqual([]);
    expect(removedLines(old, 'import { A } from "./a";\n\ntest("x", () => {\n  expect(f(1)).toBeDefined();\n});\n')).toEqual(["expect(f(1)).toBe(2);"]);
  });
  test("test phase: weakening an existing test in a shared file is rejected", async () => {
    put(root, "tests/t1.test.txt", "assert old behaviour stays\n");
    let testCalls = 0;
    const base = honest([card("t1")]);
    const fake = new FakeBackend(root, (ctx) => {
      if (/PHASE test/.test(ctx.text) && ++testCalls === 1) { put(root, "tests/t1.test.txt", "assert src/t1.txt contains IMPL-t1\n"); return report("x"); }
      if (/PHASE test/.test(ctx.text)) { put(root, "tests/t1.test.txt", "assert old behaviour stays\nassert src/t1.txt contains IMPL-t1\n"); return report("x"); }
      return base(ctx);
    });
    const st = await new Orchestrator({ root, request: "x", backend: fake, log: quiet }).run();
    expect(testCalls).toBe(2);
    expect(st.outcome).toBe("done");
  });
});

const FIX = (p: string) => `REVIEW\nverdict: fix\nproblems: ${p}\nfix_goal: change it`;
const OK = "REVIEW\nverdict: approve\nproblems: none\nfix_goal: none";

describe("reviews", () => {
  test("parseReview and unifiedDiff", () => {
    expect(parseReview(FIX("bad order"))).toEqual({ verdict: "fix", problems: "bad order", fix_goal: "change it" });
    expect(parseReview(OK)).toEqual({ verdict: "approve", problems: "", fix_goal: "" });
    expect(parseReview("garbage").verdict).toBe("approve");
    const d = unifiedDiff("a.ts", "1\n2\n3\n4\n5\n6\n7", "1\n2\n3\nX\n5\n6\n7");
    expect(d).toContain("-4\n+X");
    expect(d.startsWith("--- a.ts")).toBe(true);
  });

  test("a rejected test is kept and fixed in the same session, before any code", async () => {
    const tasks = [card("t1")];
    const base = honest(tasks);
    let reviews = 0, keptForFix = false, sawFixNote = false;
    const fake = new FakeBackend(root, (ctx) => {
      if (ctx.agent === "harness-reviewer") return /TEST REVIEW/.test(ctx.text) && ++reviews === 1 ? FIX("tests.txt: wrong expected value") : OK;
      if (/PHASE test/.test(ctx.text) && reviews === 1) {
        keptForFix = existsSync(join(root, "tests/t1.test.txt"));
        sawFixNote = /fix them in place/.test(ctx.text) && /wrong expected value/.test(ctx.text);
        put(root, "tests/t1.test.txt", readFileSync(join(root, "tests/t1.test.txt"), "utf8") + "assert the fixed value\n");   // edits its own new lines
        return report("tests/t1.test.txt");
      }
      return base(ctx);
    });
    const st = await new Orchestrator({ root, request: "x", backend: fake, log: quiet }).run();
    expect(st.outcome).toBe("done");
    expect(keptForFix).toBe(true);
    expect(sawFixNote).toBe(true);
    const testCalls = fake.calls.filter((c) => c.phase === "test");
    expect(testCalls.length).toBe(2);
    expect(testCalls[1].session).toBe(testCalls[0].session);
  });

  test("a test the reviewer keeps rejecting is put back after three attempts", async () => {
    const tasks = [card("t1")];
    const base = honest(tasks);
    const fake = new FakeBackend(root, (ctx) => {
      if (ctx.agent === "harness-reviewer") return /TEST REVIEW/.test(ctx.text) ? FIX("never good enough") : OK;
      return base(ctx);
    });
    const st = await new Orchestrator({ root, request: "x", backend: fake, log: quiet }).run();
    expect(st.tasks.t1.state).toBe("failed");
    expect(existsSync(join(root, "tests/t1.test.txt"))).toBe(false);
    const sessions = fake.calls.filter((c) => c.phase === "test" && c.task === "t1").map((c) => c.session);
    expect(sessions.length).toBe(3);
    expect(sessions[1]).toBe(sessions[0]);       // attempt 2 continues
    expect(sessions[2]).not.toBe(sessions[0]);   // attempt 3 is a fresh look
  });

  test("implementer says the test is wrong, the reviewer agrees: tests are rewritten", async () => {
    const tasks = [card("t1")];
    const base = honest(tasks);
    let impl = 0, sawCarry = false;
    const fake = new FakeBackend(root, (ctx) => {
      if (ctx.agent === "harness-reviewer") return /refused to implement/.test(ctx.text) ? FIX("assertion contradicts goal") : OK;
      if (/PHASE implement/.test(ctx.text) && ++impl === 1) return "REPORT\nstatus: blocked\nchanged: none\ncheck: x -> fail\nnotes: test wrong: expects the reverse order";
      if (/PHASE test/.test(ctx.text) && /previous test for this task was wrong/.test(ctx.text)) sawCarry = true;
      return base(ctx);
    });
    const st = await new Orchestrator({ root, request: "x", backend: fake, log: quiet }).run();
    expect(st.outcome).toBe("done");
    expect(sawCarry).toBe(true);
    expect(fake.calls.filter((c) => c.phase === "test").length).toBe(2);
  });

  test("implementer says the test is wrong, the reviewer disagrees: implement again", async () => {
    const tasks = [card("t1")];
    const base = honest(tasks);
    let impl = 0;
    const fake = new FakeBackend(root, (ctx) => {
      if (ctx.agent === "harness-reviewer") return OK;
      if (/PHASE implement/.test(ctx.text) && ++impl === 1) return "REPORT\nstatus: blocked\nchanged: none\ncheck: x -> fail\nnotes: test wrong: I do not like it";
      return base(ctx);
    });
    const st = await new Orchestrator({ root, request: "x", backend: fake, log: quiet }).run();
    expect(st.outcome).toBe("done");
    expect(impl).toBe(2);
    expect(fake.calls.filter((c) => c.phase === "test").length).toBe(1);
  });

  test("a code review asking for changes sends the task back to implement, with the diff", async () => {
    const tasks = [card("t1")];
    const base = honest(tasks);
    let codeReviews = 0, sawDiff = false, sawProblem = false;
    const fake = new FakeBackend(root, (ctx) => {
      if (ctx.agent === "harness-reviewer" && /CODE REVIEW/.test(ctx.text)) { sawDiff ||= /\+IMPL-t1/.test(ctx.text); return ++codeReviews === 1 ? FIX("src/t1.txt: fudge factor") : OK; }
      if (ctx.agent === "harness-reviewer") return OK;
      if (/PHASE implement/.test(ctx.text) && /code review found: src\/t1.txt: fudge factor/.test(ctx.text)) sawProblem = true;
      return base(ctx);
    });
    const st = await new Orchestrator({ root, request: "x", backend: fake, log: quiet }).run();
    expect(st.outcome).toBe("done");
    expect(codeReviews).toBe(2);
    expect(sawDiff).toBe(true);
    expect(sawProblem).toBe(true);
  });
});

describe("retries continue the session", () => {
  test("code review fixes: attempt 2 in the same session, attempt 3 fresh, then accepted with notes", async () => {
    const tasks = [card("t1")];
    const base = honest(tasks);
    const msgs: string[] = [];
    const fake = new FakeBackend(root, (ctx) => {
      if (ctx.agent === "harness-reviewer") return /CODE REVIEW/.test(ctx.text) ? FIX("src/t1.txt: magic number") : OK;
      if (/PHASE implement/.test(ctx.text)) msgs.push(ctx.text);
      return base(ctx);
    });
    const st = await new Orchestrator({ root, request: "x", backend: fake, log: quiet }).run();
    expect(st.outcome).toBe("done");
    const s = fake.calls.filter((c) => c.phase === "implement").map((c) => c.session);
    expect(s.length).toBe(3);
    expect(s[1]).toBe(s[0]);
    expect(s[2]).not.toBe(s[0]);
    expect(msgs[1]).toContain("fix them in place");
    expect(msgs[1]).not.toContain("FILES (current contents)");   // a continued session already has the files
    expect(msgs[2]).toContain("FILES (current contents)");
    expect(st.tasks.t1.report?.notes).toContain("review (unresolved): src/t1.txt: magic number");
  });

  test("a session whose context grew large is not continued", async () => {
    const tasks = [card("t1")];
    const base = honest(tasks);
    let codeReviews = 0;
    const fake = new FakeBackend(root, (ctx) => {
      if (ctx.agent === "harness-reviewer") return /CODE REVIEW/.test(ctx.text) && ++codeReviews === 1 ? FIX("src/t1.txt: unclear") : OK;
      return base(ctx);
    });
    fake.context = 40_000;
    const st = await new Orchestrator({ root, request: "x", backend: fake, log: quiet }).run();
    expect(st.outcome).toBe("done");
    const s = fake.calls.filter((c) => c.phase === "implement").map((c) => c.session);
    expect(s.length).toBe(2);
    expect(s[1]).not.toBe(s[0]);
  });
});

const NEED = (...lines: string[]) => `REPORT\nstatus: blocked\nchanged: none\ncheck: x -> fail\nnotes: none\n${lines.map((l) => `needs: ${l}`).join("\n")}`;
const events = (root: string) => readFileSync(join(root, ".harness", "runs", readdirSync(join(root, ".harness", "runs"))[0], "events.jsonl"), "utf8");

describe("file requests", () => {
  test("a new file nobody owns is granted; the worker carries on in the same session; the reviewer is told", async () => {
    const tasks = [card("t1")];
    const base = honest(tasks);
    let asked = false, reviewSaw = false;
    const fake = new FakeBackend(root, (ctx) => {
      if (ctx.agent === "harness-reviewer") { if (/CODE REVIEW/.test(ctx.text)) reviewSaw = /ON THE WORKER'S REQUEST[\s\S]*src\/helper\.txt: shared helper/.test(ctx.text); return OK; }
      if (/PHASE implement/.test(ctx.text) && !asked) { asked = true; return NEED("src/helper.txt - shared helper"); }
      if (/GRANTED: you may now also change src\/helper.txt/.test(ctx.text)) { put(root, "src/helper.txt", "help\n"); put(root, "src/t1.txt", "IMPL-t1\n"); return report("src/t1.txt, src/helper.txt"); }
      return base(ctx);
    });
    const st = await new Orchestrator({ root, request: "x", backend: fake, log: quiet }).run();
    expect(st.outcome).toBe("done");
    expect(st.graph!.tasks[0].writes).toContain("src/helper.txt");
    expect(st.tasks.t1.granted).toEqual([{ path: "src/helper.txt", reason: "shared helper" }]);
    expect(st.tasks.t1.attempts).toBe(2);        // one test attempt, one implement attempt: a grant is not an attempt
    const s = fake.calls.filter((c) => c.phase === "implement").map((c) => c.session);
    expect(new Set(s).size).toBe(1);
    expect(reviewSaw).toBe(true);
    expect(events(root)).toContain('"kind":"file_request"');
  });

  test("a finished task's file is granted", async () => {
    const tasks = [card("t1"), card("t2", { depends_on: ["t1"] })];
    const base = honest(tasks);
    let asked = false;
    const fake = new FakeBackend(root, (ctx) => {
      if (ctx.card?.id === "t2" && /PHASE implement/.test(ctx.text) && !asked) { asked = true; return NEED("src/t1.txt - add an export"); }
      if (ctx.card?.id === "t2" && /GRANTED/.test(ctx.text)) { put(root, "src/t1.txt", "IMPL-t1\nexport\n"); put(root, "src/t2.txt", "IMPL-t2\n"); return report("src/t1.txt, src/t2.txt"); }
      return base(ctx);
    });
    const st = await new Orchestrator({ root, request: "x", backend: fake, log: quiet }).run();
    expect(st.outcome).toBe("done");
    expect(readFileSync(join(root, "src/t1.txt"), "utf8")).toContain("export");
  });

  test("test files are refused; the refusal is an attempt and the worker is told why", async () => {
    const tasks = [card("t1")];
    const base = honest(tasks);
    let asked = false, toldWhy = false;
    const fake = new FakeBackend(root, (ctx) => {
      if (/PHASE implement/.test(ctx.text) && !asked) { asked = true; return NEED("tests/t1.test.txt - the test is too strict"); }
      if (/PHASE implement/.test(ctx.text)) toldWhy ||= /request was refused: tests\/t1.test.txt: test files are protected/.test(ctx.text);
      return base(ctx);
    });
    const st = await new Orchestrator({ root, request: "x", backend: fake, log: quiet }).run();
    expect(st.outcome).toBe("done");
    expect(toldWhy).toBe(true);
    expect(st.graph!.tasks[0].writes).not.toContain("tests/t1.test.txt");
  });

  test("a file a pending task will write: the task waits for it and starts again", async () => {
    const tasks = [card("t1"), card("t2")];      // independent: t1 runs first
    const base = honest(tasks);
    let asks = 0;
    const fake = new FakeBackend(root, (ctx) => {
      if (ctx.card?.id === "t1" && /PHASE implement/.test(ctx.text) && !/GRANTED/.test(ctx.text) && asks < 2) { asks++; return NEED("src/t2.txt - uses its output"); }
      if (ctx.card?.id === "t1" && /GRANTED/.test(ctx.text)) { put(root, "src/t2.txt", "IMPL-t2\nused\n"); put(root, "src/t1.txt", "IMPL-t1\n"); return report("src/t1.txt, src/t2.txt"); }
      return base(ctx);
    });
    const st = await new Orchestrator({ root, request: "x", backend: fake, log: quiet }).run();
    expect(st.outcome).toBe("done");
    expect(st.graph!.tasks.find((t) => t.id === "t1")!.depends_on).toContain("t2");
    expect(st.tasks.t1.deferredOn).toEqual(["t2"]);
    const order = fake.calls.filter((c) => c.phase === "test").map((c) => c.task);
    expect(order).toEqual(["t1", "t2", "t1"]);   // t1 put back, t2 built, t1 again (then granted: t2 is done)
    expect(events(root)).toContain('"kind":"deferred"');
  });

  test("a file of a task that builds on this one is refused (waiting would deadlock)", async () => {
    const tasks = [card("t1"), card("t2", { depends_on: ["t1"] })];
    const base = honest(tasks);
    let asked = false, refused = false;
    const fake = new FakeBackend(root, (ctx) => {
      if (ctx.card?.id === "t1" && /PHASE implement/.test(ctx.text) && !asked) { asked = true; return NEED("src/t2.txt - wants to do t2 early"); }
      if (ctx.card?.id === "t1" && /PHASE implement/.test(ctx.text)) refused ||= /belongs to t2, which builds on this task/.test(ctx.text);
      return base(ctx);
    });
    const st = await new Orchestrator({ root, request: "x", backend: fake, log: quiet }).run();
    expect(st.outcome).toBe("done");
    expect(refused).toBe(true);
  });

  test("changing a file outside writes without asking is undone, and the worker is told it can ask", async () => {
    const tasks = [card("t1")];
    const base = honest(tasks);
    let first = true, toldToAsk = false;
    const fake = new FakeBackend(root, (ctx) => {
      if (/PHASE implement/.test(ctx.text) && first) { first = false; put(root, "src/other.txt", "x\n"); put(root, "src/t1.txt", "IMPL-t1\n"); return report("src/t1.txt, src/other.txt"); }
      if (/PHASE implement/.test(ctx.text)) toldToAsk ||= /ask with status: blocked and a needs: line/.test(ctx.text);
      return base(ctx);
    });
    put(root, "src/other.txt", "original\n");   // an existing file (a new unowned one is scratch, deleted before the gate)
    const st = await new Orchestrator({ root, request: "x", backend: fake, log: quiet }).run();
    expect(st.outcome).toBe("done");
    expect(toldToAsk).toBe(true);
    expect(readFileSync(join(root, "src/other.txt"), "utf8")).toBe("original\n");
  });
});

describe("lockfiles", () => {
  test("a lockfile changed during implement is not counted against the task", async () => {
    const tasks = [card("t1")];
    const base = honest(tasks);
    const fake = new FakeBackend(root, (ctx) => {
      if (/PHASE implement/.test(ctx.text)) put(root, "package-lock.json", `{"v": ${Math.random()}}`);
      return base(ctx);
    });
    const st = await new Orchestrator({ root, request: "x", backend: fake, log: quiet }).run();
    expect(st.outcome).toBe("done");
    expect(fake.calls.filter((c) => c.phase === "implement").length).toBe(1);
  });
});

describe("planner v2 in the build, and recovery", () => {
  const writePlan = (dir: string, tasks: Task[], contracts: any[] = []) => {
    mkdirSync(dir, { recursive: true });
    const doc = {
      summary: "Approved project.", test_command: win ? "exit 0" : "true",
      requirements: [{ id: "R1", text: "Feature one shows IMPL-t1.", priority: "must", check: "unit" },
                     { id: "R2", text: "Feature two shows IMPL-t2.", priority: "must", check: "playtest" }],
      assumptions: ["a"], out_of_scope: [], risks: [], contracts, tasks,
    };
    writeFileSync(join(dir, "plan.json"), JSON.stringify(doc));
    writeFileSync(join(dir, "plan.md"), "# Plan: approved\n");
  };

  // plan 2026-12-16-guides-for-all-agents
  test("an approved plan's scope kind becomes the project's project.json; the project's own file wins", async () => {
    put(root, "guides-src/game.md", "# Guide: game\n\n## Build (worker)\n\n- Time.\n");
    put(root, "guides-src/web.md", "# Guide: web\n\n## Build (worker)\n\n- Forms.\n");
    const pd = join(root, "approved");
    const tasks = [{ ...card("t1"), covers: ["R1"] }, { ...card("t2", { depends_on: ["t1"] }), covers: ["R2"] }];
    writePlan(pd, tasks);
    writeFileSync(join(pd, "scope.json"), JSON.stringify({ request: "x", scope: { goal: "g", domain: "d", domain_slug: "d", kind: "game", features: [], questions: [] } }));
    await new Orchestrator({ root, request: "x", backend: new FakeBackend(root, honest(tasks)), log: quiet, planDir: pd, guidesDir: join(root, "guides-src") }).run();
    expect(JSON.parse(readFileSync(join(root, ".harness", "project.json"), "utf8"))).toEqual({ kind: "game" });
    writeFileSync(join(pd, "scope.json"), JSON.stringify({ request: "x", scope: { goal: "g", domain: "d", domain_slug: "d", kind: "web", features: [], questions: [] } }));
    rmSync(join(root, ".harness", "runs"), { recursive: true, force: true });
    await new Orchestrator({ root, request: "x", backend: new FakeBackend(root, honest(tasks)), log: quiet, planDir: pd, guidesDir: join(root, "guides-src") }).run();
    expect(JSON.parse(readFileSync(join(root, ".harness", "project.json"), "utf8"))).toEqual({ kind: "game" });
  });

  test("a scope kind with no guide (or none) writes no project.json", async () => {
    put(root, "guides-src/game.md", "# Guide: game\n\n## Build (worker)\n\n- Time.\n");
    const pd = join(root, "approved");
    const tasks = [{ ...card("t1"), covers: ["R1"] }, { ...card("t2", { depends_on: ["t1"] }), covers: ["R2"] }];
    writePlan(pd, tasks);
    writeFileSync(join(pd, "scope.json"), JSON.stringify({ request: "x", scope: { goal: "g", domain: "d", domain_slug: "d", kind: "none", features: [], questions: [] } }));
    const st = await new Orchestrator({ root, request: "x", backend: new FakeBackend(root, honest(tasks)), log: quiet, planDir: pd, guidesDir: join(root, "guides-src") }).run();
    expect(st.outcome).toBe("done");
    expect(existsSync(join(root, ".harness", "project.json"))).toBe(false);
  });

  test("an approved plan is built as is: no planner call; cards carry their requirements and contracts", async () => {
    const pd = join(root, "approved");
    const tasks = [{ ...card("t1"), covers: ["R1"] }, { ...card("t2", { depends_on: ["t1"] }), covers: ["R2"] }];
    writePlan(pd, tasks, [{ name: "marker format", owner: "t1", users: ["t2"], text: "IMPL-<id> on its own line" }]);
    const seen: Record<string, string> = {};
    const base = honest(tasks);
    const fake = new FakeBackend(root, (ctx) => { if (ctx.card && /PHASE test/.test(ctx.text)) seen[ctx.card.id] = ctx.text; return base(ctx); });
    const st = await new Orchestrator({ root, request: "x", backend: fake, log: quiet, planDir: pd }).run();
    expect(st.outcome).toBe("done");
    expect(fake.calls.some((c) => c.agent === "planner")).toBe(false);
    expect(seen.t1).toContain("REQUIREMENTS THIS TASK DELIVERS");
    expect(seen.t1).toContain("- R1 (must, checked by unit): Feature one shows IMPL-t1.");
    expect(seen.t1).not.toContain("R2 (must");
    expect(seen.t1).toContain("- marker format: YOU MAKE THIS.");
    expect(seen.t2).toContain("- marker format: made by t1, you use it.");
    expect(st.plan!.requirements.map((r) => r.id)).toEqual(["R1", "R2"]);
    const runDir = join(root, ".harness", "runs", readdirSync(join(root, ".harness", "runs"))[0]);
    expect(readFileSync(join(runDir, "plan.md"), "utf8")).toContain("approved");
  });

  test("an invalid approved plan stops before any work", async () => {
    const pd = join(root, "approved");
    writePlan(pd, [{ ...card("t1"), covers: ["R1"] }]);     // R2 is a must and nothing covers it
    const fake = new FakeBackend(root, honest([card("t1")]));
    await expect(new Orchestrator({ root, request: "x", backend: fake, log: quiet, planDir: pd }).run()).rejects.toThrow("R2 is a must");
    expect(fake.calls.length).toBe(0);
  });

  test("planning in one go writes plan.md and keeps the requirements in the run state", async () => {
    const tasks = [card("t1")];
    const st = await new Orchestrator({ root, request: "x", backend: new FakeBackend(root, honest(tasks)), log: quiet }).run();
    expect(st.plan!.requirements[0].id).toBe("R1");
    const runDir = join(root, ".harness", "runs", readdirSync(join(root, ".harness", "runs"))[0]);
    expect(existsSync(join(runDir, "plan.md"))).toBe(true);
    expect(existsSync(join(skills, "domains", "test-project.draft.md"))).toBe(true);
  });

  test("a failed task puts its files back; --retry-failed runs it again in the finished run", async () => {
    const tasks = [card("t1")];
    let broken = true;
    const base = honest(tasks);
    const fake = new FakeBackend(root, (ctx) => {
      if (ctx.agent === "planner" && /failed twice/.test(ctx.text)) return "no split today";
      if (broken && /PHASE implement/.test(ctx.text)) { put(root, "src/t1.txt", "half done\n"); return report("src/t1.txt"); }
      return base(ctx);
    });
    const st = await new Orchestrator({ root, request: "x", backend: fake, log: quiet }).run();
    expect(st.outcome).toBe("failed");
    expect(existsSync(join(root, "src/t1.txt"))).toBe(false);          // the half-done file is gone
    expect(existsSync(join(root, "tests/t1.test.txt"))).toBe(false);   // and so is its test
    await expect(new Orchestrator({ root, backend: fake, log: quiet, resume: true }).run()).rejects.toThrow("--retry-failed");
    broken = false;
    const again = await new Orchestrator({ root, backend: fake, log: quiet, resume: true, retryFailed: true }).run();
    expect(again.outcome).toBe("done");
  });

  test("a split may take the graph past 12 tasks, and inherits the failed task's requirements", async () => {
    const tasks = Array.from({ length: 12 }, (_, i) => card(`t${i + 1}`));
    const base = honest(tasks);
    const fake = new FakeBackend(root, (ctx) => {
      if (ctx.agent === "planner" && /failed twice/.test(ctx.text)) return planReply([card("t13"), card("t14", { depends_on: ["t13"] })]);
      if (ctx.card?.id === "t12" && /PHASE implement/.test(ctx.text)) return report("none");
      return base(ctx);
    });
    const st = await new Orchestrator({ root, request: "x", backend: fake, log: quiet }).run();
    expect(st.graph!.tasks.length).toBe(13);
    expect(st.graph!.tasks.find((t) => t.id === "t12.2")!.covers).toEqual(["R1"]);
    expect(st.outcome).toBe("done");
  });
});

describe("acceptance in the run", () => {
  test("a web project that passes in the browser finishes done, with the result in the state", async () => {
    put(root, "index.html", "<canvas></canvas>");
    const st = await new Orchestrator({ root, request: "x", backend: new FakeBackend(root, honest([card("t1")])), log: quiet,
      probe: async () => ({ ok: true, errors: [], fps: 60, renderer: "ANGLE (AMD Radeon)", frames: [{ name: "loaded", file: "a.png", mean: 9, spread: 7, change: null }] }) }).run();
    expect(st.outcome).toBe("done");
    expect(st.acceptance!.ok).toBe(true);
  });
  test("a failure becomes a fix task carrying the evidence; a run whose acceptance still fails is not done", async () => {
    put(root, "index.html", "<canvas></canvas>");
    const fake = new FakeBackend(root, (ctx) => (ctx.agent === "planner" && /failed twice/.test(ctx.text) ? "no split" : honest([card("t1")])(ctx)));
    const st = await new Orchestrator({ root, request: "x", backend: fake, log: quiet,
      probe: async () => ({ ok: true, errors: ["page error: ReferenceError: THREE is not defined at src/t1.txt:1"], fps: 60, renderer: "ANGLE (AMD Radeon)", frames: [{ name: "loaded", file: "a.png", mean: 9, spread: 7, change: null }] }) }).run();
    const fix = st.graph!.tasks.find((t) => t.id === "t2")!;
    expect(fix.goal).toContain("THREE is not defined");
    expect(fix.depends_on).toEqual(["t1"]);
    expect(st.acceptance!.rounds).toBe(1);
    expect(st.outcome).toBe("failed");
  });
});

describe("parseReview: a missing verdict is never a silent approve (plan step 3)", () => {
  test("markdown verdicts are read; the last one wins", () => {
    expect(parseReview("**Verdict:** fix\nproblems: a\nfix_goal: b").verdict).toBe("fix");
    expect(parseReview("REVIEW\nverdict: fix\nproblems: x\nfix_goal: y\n\nOn reflection:\nREVIEW\n- verdict: approve\nproblems: none\nfix_goal: none")).toEqual({ verdict: "approve", problems: "", fix_goal: "" });
  });
  test("empty, cut off, an echoed template and 'needs changes' are missing", () => {
    for (const t of ["", "I looked at the diff and", "REVIEW\nverdict: approve | fix\nproblems: <...>", "REVIEW\nverdict: needs changes"]) {
      const r = parseReview(t);
      expect(r.verdict).toBe("approve");
      expect(r.missing).toBe(true);
    }
  });
  test("a phased run's planner does not get the continuous planning note", async () => {
    const fake = new FakeBackend(root, honest([card("t1")]));
    await new Orchestrator({ root, request: "x", backend: fake, log: quiet, acceptance: false }).run();
    expect(fake.calls.some((c) => /TURN [12] OF 2/.test(c.text ?? ""))).toBe(false);
    expect([...fake.sessions.values()].filter((x) => x.agent === "planner").every((x) => x.created === "planner-local")).toBe(true);
  });
  test("a phased run logs review_missing and counts it on the task", async () => {
    const tasks = [card("t1")];
    const base = honest(tasks);
    const fake = new FakeBackend(root, (ctx) => (ctx.agent === "harness-reviewer" ? "" : base(ctx)));
    const st = await new Orchestrator({ root, request: "x", backend: fake, log: quiet }).run();
    expect(st.outcome).toBe("done");
    expect(st.tasks.t1.reviewMissing).toBe(2);
    expect(fake.calls.filter((c) => c.agent === "harness-reviewer").length).toBe(4);   // each review retried once
    const runDir = join(root, ".harness", "runs", readdirSync(join(root, ".harness", "runs"))[0]);
    const ev = readFileSync(join(runDir, "events.jsonl"), "utf8");
    expect(ev).toContain('"kind":"review_missing"');
    expect(ev).toContain('"kind":"review_retry"');
  });
  test("a retried review that gives a verdict counts: fix is acted on, nothing is missing", async () => {
    const tasks = [card("t1")];
    const base = honest(tasks);
    let reviews = 0;
    const fake = new FakeBackend(root, (ctx) => (ctx.agent === "harness-reviewer" && ++reviews === 1 ? "I looked and" : base(ctx)));
    const st = await new Orchestrator({ root, request: "x", backend: fake, log: quiet, acceptance: false }).run();
    expect(st.outcome).toBe("done");
    expect(st.tasks.t1.reviewMissing ?? 0).toBe(0);
  });
});

describe("continuous worker (plan v2): a safety net, guidance in the prompt", () => {
  const runDir = () => join(root, ".harness", "runs", readdirSync(join(root, ".harness", "runs"))[0]);
  const events = () => readFileSync(join(runDir(), "events.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  const v2 = (backend: Backend, over: Record<string, unknown> = {}) =>
    new Orchestrator({ root, request: "build it", backend, log: quiet, worker: "continuous", acceptance: false, finalReview: false, milestoneReview: false, pollMs: 10, tools: false, ...over });
  const workerCalls = (f: FakeBackend) => f.calls.filter((c) => c.agent === "harness-worker");

  test("a milestone whose turn still errors after the waits fails; it never passes as done (run 10 t6)", async () => {
    const tasks = [card("t1")];
    class Down extends PollingFake {
      async lastTurn(s: Session): Promise<Turn> {
        const t = await super.lastTurn(s);
        if (this.calls.at(-1)!.agent === "harness-worker" && this.calls.at(-1)!.phase !== "design") return { ...t, text: "", finish: "error", error: { type: "provider.transport", message: "ECONNREFUSED" } };
        return t;
      }
    }
    const fake = new Down(root, honest(tasks));
    const st = await v2(fake, { modelRetryWaitsMs: [0] }).run();
    expect(st.tasks.t1.state).toBe("failed");
    expect(st.outcome).toBe("failed");
    expect(events().some((e) => e.kind === "model_unreachable")).toBe(true);
  });

  // plan 2026-12-16-guides-for-all-agents
  test("the design turn gets the Build part and the judge the Check part of the project's guide", async () => {
    const guides = join(root, "guides-src");
    put(root, "guides-src/game.md", "# Guide: game\n\n## Build (worker)\n\n- Time: scale by frame time.\n\n## Check (judge)\n\n- Play it.\n");
    put(root, ".harness/project.json", JSON.stringify({ kind: "game" }));
    put(root, "index.html", "<h1>hi</h1>");
    const tasks = [card("t1")];
    const base = honest(tasks);
    const judged: string[] = [];
    const fake = new PollingFake(root, (ctx) => {
      if (ctx.agent === "harness-judge") { judged.push(ctx.text); return "NOTES\nnone"; }
      if (ctx.agent === "harness-reviewer") return OK;
      return base(ctx);
    });
    await v2(fake, { guidesDir: guides, acceptance: true, judge: true, probe: async () => ({ ok: true, errors: [], renderer: "ANGLE (AMD Radeon)", frames: [{ name: "started", file: "s.png", mean: 50, spread: 20, change: null }] }) }).run();
    expect(fake.designs[0].text).toContain("BUILD GUIDE (opencode/guides/game.md, Build part; follow it):\n- Time: scale by frame time.");
    expect(fake.designs[0].text).not.toContain("Play it.");
    expect(judged.length).toBe(1);
    expect(judged[0]).toContain("CHECK GUIDE (opencode/guides/game.md, Check part; follow it):\n- Play it.");
    expect(judged[0]).not.toContain("scale by frame time");
  });

  test("without a declared kind the design turn and judge get no guide", async () => {
    put(root, "guides-src/game.md", "# Guide: game\n\n## Build (worker)\n\n- Time.\n\n## Check (judge)\n\n- Play it.\n");
    const fake = new PollingFake(root, honest([card("t1")]));
    await v2(fake, { guidesDir: join(root, "guides-src") }).run();
    expect(fake.designs[0].text).not.toContain("GUIDE (opencode/guides");
  });

  test("two tasks share one worker session; turn events are well formed; state says continuous", async () => {
    const tasks = [card("t1"), card("t2", { depends_on: ["t1"] })];
    const fake = new PollingFake(root, honest(tasks));
    const st = await v2(fake).run();
    expect(st.outcome).toBe("done");
    expect(st.mode).toBe("continuous");
    expect(st.worker).toBe("continuous");
    expect(new Set(workerCalls(fake).map((c) => c.session)).size).toBe(1);
    // v3 Part A: the design turn opens the session, so the first task continues it (no handover needed).
    expect(fake.designs.length).toBe(1);
    expect(fake.designs[0].session).toBe(workerCalls(fake)[0].session!);
    expect(workerCalls(fake)[0].text).not.toContain("HANDOVER");
    expect(workerCalls(fake)[0].text).toContain("YOUR DESIGN: .harness/design.md");
    expect(workerCalls(fake)[0].text).toContain("STEP LIST");
    const turns = events().filter((e) => e.type === "turn");
    const starts = turns.filter((e) => e.edge === "start"), ends = turns.filter((e) => e.edge === "end");
    expect(starts.length).toBe(ends.length);
    for (const e of turns) {
      expect(typeof e.at).toBe("string");
      expect(["plan", "design", "work", "fix", "review", "acceptance"]).toContain(e.kind);
      expect(e.session).toMatch(/^s\d+$/);
      expect(e.attempt).toBeGreaterThanOrEqual(1);
    }
    for (const e of ends) { expect(e.outcome).toBe("done"); expect(e.tokens).toEqual({ output: 10, reasoning: 0, input: 100 }); }
    expect(ends.filter((e) => e.kind === "work").map((e) => e.task)).toEqual(["t1", "t2"]);
    const design = ends.filter((e) => e.kind === "design");
    expect(design.length).toBe(1);
    expect(design[0].task).toBeNull();
    expect(turns.findIndex((e) => e.kind === "design")).toBeLessThan(turns.findIndex((e) => e.kind === "work"));
    expect(st.design).toBe(".harness/design.md");
    expect(events().some((e) => e.kind === "design" && e.chars > 0)).toBe(true);
  });

  test("v3 Part A: no design.md gets one note back, then the milestones go ahead without it", async () => {
    const fake = new PollingFake(root, honest([card("t1")]));
    fake.writeDesign = false;
    const st = await v2(fake).run();
    expect(st.outcome).toBe("done");
    expect(fake.designs.length).toBe(2);
    expect(fake.designs[1].text).toContain("does not exist yet");
    expect(st.design).toBeUndefined();
    expect(st.designTried).toBe(true);
    expect(events().filter((e) => e.kind === "design_missing").length).toBe(2);
    expect(workerCalls(fake)[0].text).not.toContain("YOUR DESIGN");
  });

  test("v3 Part A: a fresh session's handover carries the design", () => {
    // Fresh sessions now come only after a rollback (no size reset), so the handover is checked directly.
    const h = handover({ summary: "Test project.", done: [{ id: "t1", goal: "g", notes: "t1 wrote src/t1.txt" }], repoMap: "", design: "# Design\n\nOne module per milestone.\n" });
    expect(h).toContain("HANDOVER");
    expect(h).toContain("THE DESIGN");
    expect(h).toContain("One module per milestone.");
  });

  test("v3 Part A: the design turn is not watched and gets the planner's long limit", async () => {
    const fake = new PollingFake(root, honest([card("t1")]));
    fake.stalls = 3;                  // a design turn that polls busy for a while is left alone (no watchdog)
    const st = await v2(fake, { watchdogMin: 0.0001 }).run();
    expect(fake.designs.length).toBe(1);
    expect(events().filter((e) => e.kind === "watchdog" && e.task == null).length).toBe(0);
    expect(st.design).toBe(".harness/design.md");
  });

  test("the design turn's first wait really gets the long limit, not the worker's 20 min (Fable review)", async () => {
    class WaitSpy extends PollingFake { waits: number[] = []; async wait(sess: Session, ms: number) { this.waits.push(ms); return super.wait(sess, ms); } }
    const fake = new WaitSpy(root, honest([card("t1")]));
    await v2(fake).run();
    expect(Math.max(...fake.waits)).toBeGreaterThan(30 * 60_000);
  });

  test("the session carries across task boundaries however large its context (no size reset, operator 2026-12-08)", async () => {
    const tasks = [card("t1"), card("t2", { depends_on: ["t1"] })];
    const fake = new PollingFake(root, honest(tasks));
    fake.context = 150_000;           // OpenCode's compaction looks after the size
    await v2(fake).run();
    const w = workerCalls(fake);
    expect(w[0].session).toBe(w[1].session);
    expect(w[1].text).not.toContain("HANDOVER");
    expect(events().filter((e) => e.kind === "session_new").length).toBe(1);
  });

  test("a check that passed before the task and fails after it is sent back once; fixed, the task is done", async () => {
    put(root, "src/base.txt", "BASE\n");
    const tasks = [card("t1")];
    const g = planReply(tasks).replace(/"test_command":"[^"]*"/, `"test_command":${JSON.stringify(check("src/base.txt", "BASE"))}`);
    let n = 0;
    const fake = new PollingFake(root, (ctx) => {
      if (ctx.agent === "planner") return g;
      if (!ctx.card && ctx.agent !== "harness-worker") return;
      n++;
      if (n === 1) { put(root, "src/t1.txt", "IMPL-t1\n"); put(root, "src/base.txt", "broken\n"); return report("src/t1.txt"); }
      expect(ctx.text).toContain("REGRESSION");
      put(root, "src/base.txt", "BASE\n");
      return report("src/base.txt");
    });
    const st = await v2(fake).run();
    expect(st.outcome).toBe("done");
    expect(n).toBe(2);
    expect(events().filter((e) => e.type === "regression").length).toBe(1);
  });

  test("a regression left unfixed rolls the task back from its snapshot and stops the run (fail fast, no split)", async () => {
    put(root, "src/base.txt", "BASE\n");
    const tasks = [card("t1"), card("t2", { depends_on: [] })];
    const g = planReply(tasks).replace(/"test_command":"[^"]*"/, `"test_command":${JSON.stringify(check("src/base.txt", "BASE"))}`);
    const fake = new PollingFake(root, (ctx) => {
      if (ctx.agent === "planner") return g;
      if (ctx.agent !== "harness-worker") return;
      put(root, "src/t1.txt", "IMPL-t1\n"); put(root, "src/base.txt", "broken\n"); put(root, "src/extra.txt", "new\n");
      return report("src/t1.txt");
    });
    const st = await v2(fake).run();
    expect(st.outcome).toBe("failed");
    expect(st.tasks.t1.state).toBe("failed");
    expect(st.tasks.t2.state).toBe("pending");
    expect(readFileSync(join(root, "src/base.txt"), "utf8")).toBe("BASE\n");
    expect(existsSync(join(root, "src/t1.txt"))).toBe(false);
    expect(existsSync(join(root, "src/extra.txt"))).toBe(false);
    expect(fake.calls.some((c) => c.agent === "planner" && /failed twice/.test(c.text ?? ""))).toBe(false);
    const rb = events().filter((e) => e.type === "rollback");
    expect(rb.length).toBe(1);
    expect(rb[0].task).toBe("t1");
  });

  test("a turn with no new tool call is interrupted by the watchdog and nudged in the same session", async () => {
    const tasks = [card("t1")];
    const base = honest(tasks);
    let first = true;
    const fake = new PollingFake(root, (ctx) => {
      if (ctx.agent === "harness-worker" && first) { first = false; fake.stalls = 1000; return ""; }   // thinks and never acts
      if (ctx.agent === "harness-worker") { put(root, "src/t1.txt", "IMPL-t1\n"); return report("src/t1.txt"); }      // the nudge works
      return base(ctx);
    });
    const st = await v2(fake, { watchdogMin: 0.001 }).run();
    expect(st.outcome).toBe("done");
    const w = workerCalls(fake);
    expect(w.length).toBe(2);
    expect(w[1].session).toBe(w[0].session);
    expect(w[1].text).toContain("without acting");
    expect(fake.interrupts).toBe(1);
    expect(events().filter((e) => e.type === "watchdog").length).toBe(1);
    expect(events().filter((e) => e.type === "turn" && e.edge === "end").map((e) => e.outcome)).toContain("watchdog");
    expect(st.tasks.t1.turns).toBe(2);
  });

  test("a turn that ends with no reply and no tool call is not done: carry on in the same session (plan 2026-12-09-empty-turn)", async () => {
    const tasks = [card("t1")];
    const base = honest(tasks);
    let first = true;
    const fake = new PollingFake(root, (ctx) => {
      if (ctx.agent === "harness-worker" && first) { first = false; return ""; }                               // thinks, then ends the turn
      if (ctx.agent === "harness-worker") { put(root, "src/t1.txt", "IMPL-t1\n"); return report("src/t1.txt"); }
      return base(ctx);
    });
    fake.emptyIsIdle = true;
    const st = await v2(fake).run();
    expect(st.outcome).toBe("done");
    const w = workerCalls(fake);
    expect(w.length).toBe(2);
    expect(w[1].session).toBe(w[0].session);
    expect(w[1].text).toContain("ended without a reply or any action");
    expect(events().filter((e) => e.kind === "empty_turn" || e.type === "empty_turn").length).toBe(1);
    expect(st.tasks.t1.report?.changed).toContain("src/t1.txt");
  });

  test("the turn budget bounds a task: endless spirals fail it after `budget` turns, rolled back", async () => {
    const tasks = [card("t1")];
    const fake = new PollingFake(root, (ctx) => {
      if (ctx.agent === "planner") return planReply(tasks);
      if (ctx.agent === "harness-worker") { put(root, "src/t1.txt", "half\n"); fake.stalls = 1000; }
      return "";
    });
    const st = await v2(fake, { watchdogMin: 0.001, budget: 3 }).run();
    expect(st.tasks.t1.state).toBe("failed");
    expect(st.tasks.t1.problem).toContain("used its 3 worker turns");
    expect(workerCalls(fake).length).toBe(3);
    expect(existsSync(join(root, "src/t1.txt"))).toBe(false);
  });

  test("a worker turn is not cut on a timer: one longer than the old turn limit runs to its end (operator 2026-12-08)", async () => {
    const tasks = [card("t1")];
    const fake = new PollingFake(root, honest(tasks));
    let first = true;
    const orig = fake.prompt.bind(fake);
    fake.prompt = async (sess: Session, text: string) => { if (first && /Implement feature t1/.test(text)) { first = false; fake.stalls = 6; } return orig(sess, text); };
    const st = await v2(fake, { taskTimeoutMs: 30, watchdogMin: 10 }).run();   // 6 busy polls of 20 ms outlast 30 ms
    expect(st.outcome).toBe("done");
    expect(workerCalls(fake).length).toBe(1);
    expect(events().filter((e) => e.kind === "turn_timeout").length).toBe(0);
  });

  test("a step list is reminded once per session when the worker edits before writing one", async () => {
    const tasks = [card("t1"), card("t2", { depends_on: ["t1"] })];
    const fake = new PollingFake(root, honest(tasks));
    fake.tools = [{ name: "edit", path: "src/t1.txt" }];
    await v2(fake).run();
    const w = workerCalls(fake);
    expect(w[0].text).not.toContain("REMINDER");
    expect(w[1].text).toContain("REMINDER: keep your step list");
    expect(events().filter((e) => e.kind === "steps_reminder").length).toBe(1);
  });

  test("old worker id resumes as harness-worker", async () => {
    const tasks = [card("t1"), card("t2", { depends_on: ["t1"] })];
    await v2(new PollingFake(root, honest(tasks))).run();
    const sf = join(runDir(), "state.json");
    const st0 = JSON.parse(readFileSync(sf, "utf8"));
    st0.tasks.t2.state = "running"; delete st0.finished; delete st0.outcome; st0.workerAgent = "worker";   // a run from before the rename
    writeFileSync(sf, JSON.stringify(st0));
    const fake = new PollingFake(root, honest(tasks));
    const st = await new Orchestrator({ root, resume: true, backend: fake, log: quiet, acceptance: false, finalReview: false, pollMs: 10 }).run();
    expect(st.workerAgent).toBe("harness-worker");
    const created = [...fake.sessions.values()].map((x) => x.created);
    expect(created).toContain("harness-worker");
    expect(created).not.toContain("worker");
  });

  test("resume keeps the mode and rolls a task left running back from its durable snapshot", async () => {
    const tasks = [card("t1"), card("t2", { depends_on: ["t1"] })];
    await v2(new PollingFake(root, honest(tasks))).run();
    const sf = join(runDir(), "state.json");
    const st0 = JSON.parse(readFileSync(sf, "utf8"));
    st0.tasks.t2.state = "running"; delete st0.finished; delete st0.outcome;
    writeFileSync(sf, JSON.stringify(st0));
    put(root, "src/t2.txt", "half-done\n");                        // what the stopped turn left behind
    const seen: string[] = [];
    const fake = new PollingFake(root, (ctx) => { if (ctx.card) seen.push(existsSync(join(root, "src/t2.txt")) ? readFileSync(join(root, "src/t2.txt"), "utf8").trim() : "(rolled back)"); return honest(tasks)(ctx); });
    const st = await new Orchestrator({ root, resume: true, backend: fake, log: quiet, acceptance: false, finalReview: false, pollMs: 10 }).run();
    expect(st.worker).toBe("continuous");
    expect(st.outcome).toBe("done");
    expect(workerCalls(fake).length).toBe(1);
    expect(seen[0]).toBe("(rolled back)");   // t2's snapshot is from when it first started, before src/t2.txt existed
  });

  test("end checks: acceptance findings go to the worker as a fix task in the same session while its context allows; only runtime errors fail the run", async () => {
    put(root, "index.html", "<h1>hi</h1>");
    const tasks = [card("t1")];
    const base = honest(tasks);
    let probes = 0;
    const fake = new PollingFake(root, (ctx) => {
      if (ctx.agent === "harness-worker" && /FINDINGS/.test(ctx.text)) { expect(ctx.text).toContain("acceptance: no errors"); return report("index.html"); }
      if (ctx.agent === "harness-judge") return "NOTES\n- [text] started: the score shows a raw float";
      return base(ctx);
    });
    const st = await v2(fake, { acceptance: true, judge: true, fixRounds: 1, probe: async () => {
      probes++;
      return { ok: true, errors: probes === 1 ? ["page error: TypeError: x is undefined"] : [], renderer: "ANGLE (AMD Radeon)", frames: [{ name: "started", file: "s.png", mean: 50, spread: 20, change: null }] };
    } }).run();
    expect(probes).toBe(2);
    expect(st.findings![0].items.some((f) => f.startsWith("acceptance: no errors"))).toBe(true);
    expect(st.findings![0].items).toContain("judge: [text] started: the score shows a raw float");
    expect(st.openFindings ?? []).toEqual([]);                     // after the last fix only the playtest runs
    expect(st.uncheckedFixes).toContain("judge: [text] started: the score shows a raw float");
    expect(st.outcome).toBe("done");                                // judge notes are findings, not verdicts
    const sessions = workerCalls(fake).map((c) => c.session);
    expect(sessions[1]).toBe(sessions[0]);
    expect(events().filter((e) => e.type === "finding").map((e) => e.source)).toEqual(["acceptance", "judge"]);
  });

  test("a done report with the worker's own tasks still open is sent back once (run 9c t4)", async () => {
    const tasks = [card("t1")];
    const base = honest(tasks);
    const texts: string[] = [];
    const fake = new PollingFake(root, (ctx) => {
      if (ctx.agent !== "harness-worker") return base(ctx);
      texts.push(ctx.text);
      if (texts.length === 1) {
        expect(setTasksNow(runDir(), "t1", [{ id: "t1a", goal: "rules", depends_on: [] }, { id: "t1b", goal: "visuals", depends_on: ["t1a"] }]).ok).toBe(true);
        return base(ctx);                                            // reports done with both open
      }
      const wt = readWorkerTasks(runDir())!;                        // finishes them
      for (const x of wt.t1.tasks) x.state = "done";
      writeFileSync(join(runDir(), "worker-tasks.json"), JSON.stringify(wt));
      return base(ctx);
    });
    const st = await v2(fake).run();
    expect(st.outcome).toBe("done");
    expect(texts.length).toBe(2);
    expect(texts[1]).toContain("YOUR TASK LIST FOR t1 STILL HAS OPEN TASKS: t1a (rules); t1b (visuals)");
    expect(events().filter((e) => e.kind === "open_tasks").length).toBe(1);
  });

  test("open tasks are sent back only once: a second done report is accepted", async () => {
    const tasks = [card("t1")];
    const base = honest(tasks);
    let n = 0;
    const fake = new PollingFake(root, (ctx) => {
      if (ctx.agent === "harness-worker" && ++n === 1) setTasksNow(runDir(), "t1", [{ id: "t1a", goal: "rules", depends_on: [] }]);
      return base(ctx);
    });
    const st = await v2(fake).run();
    expect(st.outcome).toBe("done");
    expect(n).toBe(2);
  });

  test("milestone review: a quick review after each milestone but the last; its problems open the next milestone", async () => {
    const tasks = [card("t1"), card("t2", { depends_on: ["t1"] }), card("t3", { depends_on: ["t2"] })];
    const base = honest(tasks);
    const quick: string[] = [];
    const fake = new PollingFake(root, (ctx) => {
      if (ctx.agent === "harness-reviewer-quick") { quick.push(ctx.text); return quick.length === 1 ? FIX("src/t1.txt: off by one") : "REVIEW\nverdict: approve\nproblems: none\nfix_goal: none"; }
      return base(ctx);
    });
    const st = await v2(fake, { milestoneReview: true }).run();
    expect(st.outcome).toBe("done");
    expect(quick.length).toBe(2);                                  // after t1 and t2, not after the last
    expect(quick[0]).toContain("MILESTONE REVIEW");
    expect(quick[0]).toContain("src/t1.txt");
    expect(quick[1]).not.toContain("src/t1.txt");                   // each review sees its own milestone's diff
    const w = workerCalls(fake).map((c) => c.text ?? "");
    expect(w.filter((x) => x.includes("REVIEW OF t1")).length).toBe(1);
    expect(w.find((x) => x.includes("REVIEW OF t1"))).toContain("src/t1.txt: off by one");
    expect(w.some((x) => x.includes("REVIEW OF t2"))).toBe(false);  // an approve hands nothing on
    expect(events().filter((e) => e.kind === "milestone_review").map((e) => [e.task, e.verdict])).toEqual([["t1", "fix"], ["t2", "approve"]]);
  });

  test("milestone review: an error is logged and the build goes on", async () => {
    const tasks = [card("t1"), card("t2", { depends_on: ["t1"] })];
    const base = honest(tasks);
    const fake = new PollingFake(root, (ctx) => {
      if (ctx.agent === "harness-reviewer-quick") throw new Error("model gone");
      return base(ctx);
    });
    const st = await v2(fake, { milestoneReview: true }).run();
    expect(st.outcome).toBe("done");
    expect(workerCalls(fake).some((c) => (c.text ?? "").includes("REVIEW OF"))).toBe(false);
    expect(events().filter((e) => e.kind === "milestone_review")[0].error).toContain("model gone");
  });

  test("a milestone that runs past its wall-clock limit fails and says so", async () => {
    const tasks = [card("t1")];
    const base = honest(tasks);
    let fake: PollingFake;
    fake = new PollingFake(root, (ctx) => { if (ctx.agent === "harness-worker") { fake.stalls = 1000; return ""; } return base(ctx); });
    const st = await v2(fake, { milestoneMaxMs: 60, watchdogMin: 10 }).run();
    expect(st.outcome).not.toBe("done");
    expect(st.tasks.t1.state).toBe("failed");
    expect(st.tasks.t1.problem).toContain("limit for one milestone");
    expect(workerCalls(fake).length).toBe(1);
  });

  test("end checks: judge, fix, judge again, fix, complete by default; the second round re-checks, the last playtest only checks", async () => {
    put(root, "index.html", "<h1>hi</h1>");
    const tasks = [card("t1")];
    const base = honest(tasks);
    const judged: string[] = [], reviewed: string[] = [];
    const fake = new PollingFake(root, (ctx) => {
      if (ctx.agent === "harness-worker" && /FINDINGS/.test(ctx.text)) { put(root, "src/fix.txt", "FIXED\n"); return report("src/fix.txt"); }
      if (ctx.agent === "harness-judge") { judged.push(ctx.text); return "NOTES\n- [broken] started: the banner covers the score"; }
      if (ctx.agent === "harness-reviewer") { reviewed.push(ctx.text); return FIX("src/t1.txt: wrong unit"); }
      return base(ctx);
    });
    let probes = 0;
    const st = await v2(fake, { acceptance: true, finalReview: true, probe: async () => {
      probes++;
      return { ok: true, errors: [], renderer: "ANGLE (AMD Radeon)", frames: [{ name: "started", file: "s.png", mean: 50, spread: 20, change: null }] };
    } }).run();
    expect(probes).toBe(3);                                         // checks, checks again, then the last playtest
    expect(st.findings!.length).toBe(3);
    expect(st.findings![2].items).toEqual([]);
    expect(workerCalls(fake).filter((c) => /FINDINGS/.test(c.text ?? "")).length).toBe(2);
    expect(judged.length).toBe(2);
    expect(judged[0]).not.toContain("RE-CHECK");
    expect(judged[1]).toContain("RE-CHECK. The worker was asked to fix these bugs:\n- [broken] started: the banner covers the score");
    expect(judged[1]).toContain("report any new critical or major bug you come across");
    expect(reviewed.length).toBe(2);
    expect(reviewed[1]).toContain("FINAL REVIEW (RE-CHECK)");
    expect(reviewed[1]).toContain("src/fix.txt");                  // the re-check diff starts where the fix started
    expect(reviewed[1]).not.toContain("IMPL-t1");
    expect(st.openFindings ?? []).toEqual([]);
    expect(st.uncheckedFixes).toEqual(["judge: [broken] started: the banner covers the score", "review: src/t1.txt: wrong unit (suggested: change it)"]);
    const kinds = new Set(events().filter((e) => e.type === "turn").map((e) => e.kind));
    expect(kinds.has("judge")).toBe(true);
    expect(kinds.has("acceptance")).toBe(false);
    expect(events().filter((e) => e.kind === "acceptance").every((e) => typeof e.seconds === "number")).toBe(true);
    expect(events().filter((e) => e.kind === "final_review").map((e) => e.recheck)).toEqual([false, true]);
  });

  test("end checks: a re-check drops [fixed] lines and keeps [still] ones, whatever their wording (run 9c)", async () => {
    put(root, "index.html", "<h1>hi</h1>");
    const base = honest([card("t1")]);
    let judged = 0;
    const fake = new PollingFake(root, (ctx) => {
      if (ctx.agent === "harness-worker" && /FINDINGS/.test(ctx.text)) return report("index.html");
      if (ctx.agent === "harness-judge") return ++judged === 1 ? "NOTES\n- [broken] s: the camera clips into the car\n- [missing] s: the asphalt road is not visible (R9)" : "NOTES\n- [fixed] s: the camera clipping is not present\n- [still] s: the asphalt road is not visible (R9)";
      return base(ctx);
    });
    const st = await v2(fake, { acceptance: true, judge: true, probe: async () => ({ ok: true, errors: [], renderer: "ANGLE (AMD Radeon)", frames: [{ name: "s", file: "s.png", mean: 50, spread: 20, change: null }] }) }).run();
    expect(judged).toBe(2);
    expect(st.findings![1].items).toEqual(["judge: [still] s: the asphalt road is not visible (R9)"]);   // "not visible" is kept; [fixed] is dropped
    expect(st.uncheckedFixes).toEqual(["judge: [still] s: the asphalt road is not visible (R9)"]);
  });

  test("end checks: the judge runs by default; judge: false (--no-judge) turns it off", async () => {
    put(root, "index.html", "<h1>hi</h1>");
    const base = honest([card("t1")]);
    let judged = 0;
    const fake = new PollingFake(root, (ctx) => {
      if (ctx.agent === "harness-judge") { judged++; return "NOTES\n- [critical] s: broken"; }
      return base(ctx);
    });
    const probe = async () => ({ ok: true, errors: [], renderer: "ANGLE (AMD Radeon)", frames: [{ name: "s", file: "s.png", mean: 50, spread: 20, change: null }] });
    const st = await v2(fake, { acceptance: true, judge: false, probe }).run();
    expect(judged).toBe(0);
    expect(st.openFindings ?? []).toEqual([]);
  });

  test("end checks: the re-check skips the judge and the review when they found nothing in the first round", async () => {
    put(root, "index.html", "<h1>hi</h1>");
    const tasks = [card("t1")];
    const base = honest(tasks);
    let judged = 0, reviewed = 0, probes = 0;
    const fake = new PollingFake(root, (ctx) => {
      if (ctx.agent === "harness-worker" && /FINDINGS/.test(ctx.text)) return report("index.html");
      if (ctx.agent === "harness-judge") { judged++; return "NOTES\nnone"; }
      if (ctx.agent === "harness-reviewer") { reviewed++; return OK; }
      return base(ctx);
    });
    const st = await v2(fake, { acceptance: true, judge: true, finalReview: true, probe: async () => {
      probes++;
      return { ok: true, errors: probes === 1 ? ["page error: TypeError: x is undefined"] : [], renderer: "ANGLE (AMD Radeon)", frames: [{ name: "started", file: "s.png", mean: 50, spread: 20, change: null }] };
    } }).run();
    expect(probes).toBe(2);
    expect(judged).toBe(1);
    expect(reviewed).toBe(1);
    expect(st.findings![0].items.every((f) => f.startsWith("acceptance: "))).toBe(true);   // "none" is not a note
    expect(st.openFindings ?? []).toEqual([]);
  });

  test("continuous plans are checked only for ids, goals and order; tasks may have no tests and no check", async () => {
    const tasks = [{ id: "a", goal: "Write the readme.", depends_on: [] } as any, card("t2", { depends_on: ["a"] })];
    const fake = new PollingFake(root, (ctx) => (ctx.agent === "planner" ? planReply(tasks) : ctx.card?.id === "a" ? report("README.md") : honest([card("t2")])(ctx)));
    const st = await v2(fake).run();
    expect(st.outcome).toBe("done");
    expect(st.graph!.tasks[0].done_when).toBe("none");
    expect(events().some((e) => e.kind === "plan_warnings")).toBe(true);
    expect(fake.calls.some((c) => c.agent === "planner" && (c.text ?? "").includes("TURN 2 OF 2: THE PLAN."))).toBe(true);
    expect([...fake.sessions.values()].some((x) => x.created === "planner-local")).toBe(true);
  });

  test("a plan without ids, goals or a valid order is still sent back in continuous mode", () => {
    expect(validatePlanLenient({ tasks: [{ id: "a", goal: "x", depends_on: ["b"] }] }).problems).toEqual(["task a: depends on unknown task b"]);
    expect(validatePlanLenient({ tasks: [{ id: "a", goal: "" }, { id: "a", goal: "y" }] }).problems).toEqual(["task a: needs a goal", "task a: needs a unique id"]);
    expect(validatePlanLenient({ tasks: [{ id: "a", goal: "x", depends_on: ["b"] }, { id: "b", goal: "y", depends_on: ["a"] }] }).problems[0]).toContain("cycle");
  });

  test("turn notes: done / changed / next are read from the reply", () => {
    expect(turnNote("REPORT\nstatus: done\ndone: wrote the parser\nchanged: src/p.ts\nnext: wire it")).toEqual({ done: "wrote the parser", changed: "src/p.ts", next: "wire it" });
    expect(turnNote("nothing here")).toBeNull();
  });
});

describe("judge prompt (plan 2026-12-09-judge-hands: the spec, find bugs, criticals and majors)", () => {
  const reqs: any[] = [{ id: "R1", text: "The user can start a session", priority: "must" }, { id: "R2", text: "Results are shown", priority: "should" }];
  test("gives the agreed spec and asks it to test with try and read code; short", () => {
    const m = judgePrompt({ requirements: reqs, request: "the request" });
    expect(m).toContain("SPEC:\n- R1 (must): The user can start a session\n- R2 (should): Results are shown");
    expect(m).toStartWith("FIND BUGS in the built product against the spec below. Cover every must requirement.");   // the how-to lives in judge.md
    expect(m).not.toMatch(/at most \d/);   // no cap on findings (operator 2026-12-09)
    expect(m).toContain("[critical|major]");
    expect(m).toContain("breaks the user's experience of what the product is for, even if the spec does not name it");
    expect(m).not.toMatch(/style|polish/i);   // operator 2026-12-09: a style problem can break the experience too
    expect(m).not.toContain("the request");
    expect(m).not.toContain("undefined");
    expect(m).not.toContain("\u2014");
    expect(m.length).toBeLessThan(1500);
  });
  test("falls back to the request when there is no plan", () => {
    expect(judgePrompt({ request: "the request" })).toContain("SPEC (the request):\nthe request");
  });
  test("a re-check lists the last round's bugs and asks to re-test them", () => {
    const m = judgePrompt({ requirements: reqs, request: "x", previous: ["[major] the banner covers the score (R2)"] });
    expect(m).toContain("RE-CHECK. The worker was asked to fix these bugs:\n- [major] the banner covers the score (R2)");
    expect(m).toContain("[still|fixed|new]");
    expect(m).not.toContain("FIND BUGS");
  });
});

describe("motion evidence for the judge (plan 2026-12-09-judge-motion)", () => {
  const pts = (vs: (number | string | boolean)[], dt = 0.25) => vs.map((v, i) => ({ t: i * dt, v }));
  test("field words: unchanged, rising, falling, flat after, changed N times, and text runs", () => {
    expect(describeField(pts([3, 3, 3, 3]), 0.75)).toEqual({ text: "3 (unchanged)", flat: false, changed: false });
    expect(describeField(pts([0, 1, 2, 3, 4, 5, 6, 7, 8]), 2).text).toContain("(rising)");
    expect(describeField(pts([60, 59, 58, 57, 56, 55, 54, 53, 52]), 2).text).toContain("(falling)");
    const stuck = describeField(pts([0, 0.3, 0.4, 0.4, 0.4, 0.4, 0.4, 0.4, 0.4, 0.4, 0.4, 0.4, 0.4]), 3);
    expect(stuck.text).toContain("flat after +0.5 s");
    expect(stuck.flat).toBe(true);
    expect(describeField(pts([1, 5, 2, 6, 1, 7, 3, 8, 2]), 2).text).toContain("changed 8 times, min 1, max 8");
    expect(describeField(pts(["menu", "menu", "race", "race", "results"]), 1).text).toBe('"menu" -> "race" at +0.5 s -> "results" at +1.0 s');
  });
  const tl = (inputs: string, rows: Record<string, number | string | boolean>[]) => ({ inputs, samples: rows.map((s, i) => ({ t: i * 0.25, s })) });
  test("the block names the step and its inputs, lists moving fields and the unchanged ones, in run order", () => {
    const frames = [
      { name: "loaded" },
      { name: "hold throttle", timeline: tl("hold ArrowUp 3000 ms", Array.from({ length: 13 }, (_, i) => ({ speed: i < 2 ? i * 0.2 : 0.4, timeLeft: 60 + i * 0.25, mode: "race" }))) },
      { name: "wait", timeline: tl("wait 500 ms", [{ speed: 0.4, timeLeft: 63 }, { speed: 0.4, timeLeft: 63.25 }, { speed: 0.4, timeLeft: 63.5 }]) },
    ];
    const b = timelineBlock(frames);
    expect(b).toStartWith("TIMELINE (the page's own published state, read before each step");
    expect(b).toContain('step "hold throttle" (inputs: hold ArrowUp 3000 ms; 3.0 s, 13 samples):');
    expect(b).toContain("  speed: 0 -> 0.4 (flat after +0.5 s)");
    expect(b).toContain("  timeLeft: 60 -> 60.75 -> 61.5 -> 62.25 -> 63 (rising)");
    expect(b).toContain('  unchanged: mode="race"');
    expect(b.indexOf("hold throttle")).toBeLessThan(b.indexOf('step "wait"'));
    expect(timelineBlock([{ name: "x" }])).toBe("");
  });
  test("the cap keeps the steps where input met a field that stopped moving, and says how many were left out", () => {
    const busy = (k: number) => ({ name: `busy ${k}`, timeline: tl("wait 1000 ms", Array.from({ length: 5 }, (_, i) => Object.fromEntries(Array.from({ length: 8 }, (_, j) => [`f${j}`, i * (j + 1) + k])))) });
    const stuck = { name: "pinned", timeline: tl("hold ArrowUp 2000 ms", Array.from({ length: 9 }, (_, i) => ({ speed: i ? 0.4 : 0, x: 5 }))) };
    const frames = [busy(1), busy(2), stuck, busy(3), busy(4)];
    const b = timelineBlock(frames, 700);
    expect(b).toContain('step "pinned"');
    expect(b).toMatch(/\(\d+ more steps with a timeline left out for length\)/);
  });
});

describe("final review evidence (plan 2026-12-09-judge-motion)", () => {
  test("the reviewer gets the declared commands with their output and the timeline; nothing when the playtest did not run", () => {
    const acc: any = { applies: true, ok: true, probe: { frames: [{ name: "drive", timeline: { inputs: "hold ArrowUp 1000 ms", samples: [{ t: 0, s: { lap: 1 } }, { t: 1, s: { lap: 2 } }] } }] },
      checks: [{ name: "builds", ok: true, detail: "ok" }, { name: "command: node cli.js --help", ok: true, detail: "exit 0 as expected\nstdout: usage: cli <file>" }] };
    const e = reviewEvidence(acc);
    expect(e).toContain("PLAYTEST COMMANDS");
    expect(e).toContain("- pass command: node cli.js --help\n  exit 0 as expected\n  stdout: usage: cli <file>");
    expect(e).not.toContain("builds");
    expect(e).toContain('step "drive" (inputs: hold ArrowUp 1000 ms; 1.0 s, 2 samples):');
    expect(reviewEvidence(undefined)).toBe("");
    expect(reviewEvidence({ applies: false, ok: true, checks: [] } as any)).toBe("");
  });
});

describe("stuck steps reach the judge (plan 2026-12-09-judge-motion)", () => {
  const tl = (inputs: string, vals: number[]) => ({ inputs, samples: vals.map((v, i) => ({ t: i * 0.25, s: { speed: v, lap: 1 } })) });
  test("settled: input applied, a field moved then stopped; not a wait, not a field that never moved", () => {
    expect(settled(tl("hold ArrowUp 2000 ms", [0, 0.3, 0.4, 0.4, 0.4, 0.4, 0.4, 0.4, 0.4]))).toBe(true);
    expect(settled(tl("wait 2000 ms", [0, 0.3, 0.4, 0.4, 0.4, 0.4, 0.4, 0.4, 0.4]))).toBe(false);
    expect(settled(tl("hold ArrowUp 2000 ms", [0, 2, 4, 6, 8, 10, 12, 14, 16]))).toBe(false);
    expect(settled(undefined)).toBe(false);
  });
});

describe("timeline jitter (plan 2026-12-09-judge-motion, racer-run15 replay)", () => {
  test("decimals moving within 1% of their value are listed with their range and do not make a step settled", () => {
    const pts = (vs: number[]) => vs.map((v, i) => ({ t: i * 0.25, v }));
    expect(describeField(pts([60.01, 60, 60, 60, 60]), 1)).toEqual({ text: "60..60.01", flat: false, changed: false, small: true });
    expect(describeField(pts([57.73, 57.73, 57.66, 57.66, 57.65]), 1).small).toBe(true);
    expect(describeField(pts([0.04, 0.37, 0.37, 0.37, 0.37]), 1).changed).toBe(true);
    const tl = { inputs: "hold ArrowUp 1000 ms", samples: [60.01, 60, 60, 60, 60].map((f, i) => ({ t: i * 0.25, s: { fps: f, x: 10 + i * 5 } })) };
    expect(settled(tl)).toBe(false);
  });
});

describe("timeline across project types (Fable review 2026-12-09)", () => {
  const pts = (vs: any[]) => vs.map((v, i) => ({ t: i * 0.25, v }));
  test("whole numbers are exact: a count, an id, a timestamp always show their change", () => {
    expect(describeField(pts([100, 100, 101, 101, 101, 101, 101]), 1.5)).toMatchObject({ changed: true });
    expect(describeField(pts([1001, 1002]), 0.25).text).toBe("1001 -> 1002 (rising)");
    expect(describeField(pts([1765300000000, 1765300000250, 1765300000500]), 0.5).changed).toBe(true);
  });
  test("a cart total moving under 1% is still shown with both numbers", () => {
    const d = describeField(pts([199.99, 199.99, 201.49, 201.49]), 0.75);
    expect(d.text).toBe("199.99..201.49");
  });
  test("empty to a value, and a value that appears, are changes", () => {
    expect(describeField(pts([null, null, "Invalid email", "Invalid email"]), 0.75).text).toBe('null -> "Invalid email" at +0.5 s');
    const tl: any = { inputs: "click #save", samples: [{ t: 0, s: { status: "idle" } }, { t: 0.25, s: { status: "saved", savedId: 7 } }] };
    const b = timelineBlock([{ name: "save", timeline: tl }]);
    expect(b).toContain('  savedId: "(absent)" -> 7 at +0.3 s');
    expect(b).toContain('  status: "idle" -> "saved" at +0.3 s');
  });
  test("a brief spike that returns shows its range", () => {
    expect(describeField(pts([0, 1, 0, 0, 0, 0, 0, 0, 0]), 2).text).toBe("0 (flat after +0.5 s, min 0, max 1)");
  });
  test("a click that changes no field is kept ahead of busy waits when the block is cut", () => {
    const busy = (k: number) => ({ name: `busy ${k}`, timeline: { inputs: "wait 1000 ms", samples: Array.from({ length: 5 }, (_, i) => ({ t: i * 0.25, s: Object.fromEntries(Array.from({ length: 8 }, (_, j) => [`f${j}`, i * (j + 1) + k])) })) } });
    const dead = { name: "dead button", timeline: { inputs: "click #export", samples: [{ t: 0, s: { rows: 3 } }, { t: 0.25, s: { rows: 3 } }] } };
    const b = timelineBlock([busy(1), busy(2), dead, busy(3)], 500);
    expect(b).toContain('step "dead button"');
  });
  test("a step with only a wait is never settled", () => {
    expect(settled({ inputs: "wait 2000 ms", samples: [0, 1, 1, 1, 1, 1, 1, 1, 1].map((v, i) => ({ t: i * 0.25, s: { n: v } })) })).toBe(false);
  });
});
