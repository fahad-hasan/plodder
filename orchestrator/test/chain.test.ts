import { describe, expect, test, beforeEach, afterEach } from "bun:test";
import { resumable } from "../../dashboard/chainq";
import { appendFileSync, mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, utimesSync } from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { runChain, type ChainFile, type ChainState } from "../src/chain";
import type { Finding, ShotView, Step } from "../src/chainlogic";
import type { Backend, Session, Turn } from "../src/opencode";
import { realGit } from "../src/harnessguard";

type Behaviour = (ctx: { agent: string; text: string; root: string; session: string }) => string;

/** Modelled on orchestrator.test.ts's FakeBackend: a scripted reply per agent id, every call recorded. */
class FakeBackend implements Backend {
  sessions = new Map<string, { agent: string; title: string; replies: string[] }>();
  calls: { op: "create" | "prompt" | "wait"; session: string; agent?: string; text?: string }[] = [];
  turnSteps: number[] = [];         // assistant messages per turn, by prompt number (default 1), through messages()
  compactedTurns = new Set<number>();
  bareTurns = new Set<number>();    // prompt numbers (1-based) whose turn ends in reasoning only (Turn.endedBare)
  reports = new Map<number, Finding[]>();   // prompt numbers (1-based) whose turn called harness_report (Turn.report)
  shots = new Map<number, ShotView[]>();    // a Visual Review's own prompt numbers whose turn called harness_take_shots (Turn.shots)
  constructor(private root: string, private behave: Behaviour) {}
  models: (string | undefined)[] = [];   // the model each createSession asked for (plan 2026-12-15-coder-effort-dropdown)
  async createSession(_dir: string, agent: string, title: string, model?: string): Promise<Session> {
    const id = `s${this.sessions.size + 1}`;
    this.sessions.set(id, { agent, title, replies: [] });
    this.models.push(model);
    this.calls.push({ op: "create", session: id, agent, text: title });
    return { id };
  }
  async prompt(s: Session, text: string) {
    const sess = this.sessions.get(s.id)!;
    this.calls.push({ op: "prompt", session: s.id, agent: sess.agent, text });
    sess.replies.push(this.behave({ agent: sess.agent, text, root: this.root, session: s.id }));
  }
  async wait(s: Session) { this.calls.push({ op: "wait", session: s.id }); }
  async lastTurn(s: Session): Promise<Turn> {
    const text = this.sessions.get(s.id)?.replies.at(-1) ?? "";
    return { text, inputTokens: 100, outputTokens: 10, reasoningTokens: 0, toolCalls: 1, contextTokens: 90, ...(this.compactedTurns.has(this.prompts().length) ? { compacted: true } : {}), ...(this.bareTurns.has(this.prompts().length) ? { endedBare: true } : {}),
      ...(this.reports.has(this.prompts().length) ? { report: this.reports.get(this.prompts().length) } : {}),
      ...(this.shotsFor(s) ? { shots: this.shotsFor(s) } : {}) };
  }
  private shotsFor(s: Session): ShotView[] | undefined {
    const agent = this.sessions.get(s.id)?.agent ?? "";
    return agent.startsWith("visual-review") ? this.shots.get(this.prompts(agent).length) : undefined;
  }
  async messages(_s: Session, _limit: number): Promise<any[]> {
    const n = this.turnSteps[this.prompts().length - 1] ?? 1;
    return [...Array.from({ length: n }, () => ({ type: "assistant" })), { type: "user" }];
  }
  async interrupt() {}
  prompts(agent?: string) { return this.calls.filter((c) => c.op === "prompt" && (!agent || c.agent === agent)); }
}

const put = (root: string, p: string, s: string) => { mkdirSync(dirname(join(root, p)), { recursive: true }); writeFileSync(join(root, p), s); };
const coder: Step = { agent: "coder", model: "local" };
const approval: Step = { agent: "approval" };

let root: string;
let spawns: string[][];
let onSpawn: (argv: string[]) => number;
/** The fake judge_pack.ps1: writes its pack where -Out says. Every Judge step runs it, local ones too. */
const packSpawn = (argv: string[]) => { const m = argv.join(" ").match(/-Out '([^']+)'/); if (m) writeFileSync(m[1], "PACK"); return 0; };
const packCmd = (n = 0) => spawns.filter((a) => a.join(" ").includes("judge_pack.ps1"))[n]!.join(" ");
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "chain-")); spawns = []; onSpawn = packSpawn; });
afterEach(() => rmSync(root, { recursive: true, force: true }));

const deps = (backend: Backend) => ({ backend, spawn: async (argv: string[]) => { spawns.push(argv); return onSpawn(argv); }, now: () => Date.now() });
function chainFile(steps: Step[], over: Partial<ChainFile> = {}): string {
  const f = join(root, ".harness", "chains", "t1", "chain.json");
  mkdirSync(dirname(f), { recursive: true });
  writeFileSync(f, JSON.stringify({ task: "t1", dir: root, request: "Build a counter page.", images: [], steps, ...over }));
  return f;
}
const stateOf = (f: string): ChainState => JSON.parse(readFileSync(join(dirname(f), "state.json"), "utf8"));
const setState = (f: string, edit: (s: ChainState) => void) => { const s = stateOf(f); edit(s); writeFileSync(join(dirname(f), "state.json"), JSON.stringify(s)); };
const outputs = () => JSON.parse(readFileSync(join(root, ".harness", "outputs.json"), "utf8"));
const arg = (argv: string[], name: string) => argv[argv.indexOf(name) + 1];

// A fake `cli.ts plan`: the ask stage writes one question, the first --continue a round-2 question, the second the plan.
function fakePlanner(argv: string[]): number {
  if (!argv.includes("plan")) return 0;
  const dir = arg(argv, argv.includes("--continue") ? "--continue" : "--out");
  mkdirSync(dir, { recursive: true });
  const scopeF = join(dir, "scope.json");
  const q = (id: string) => ({ id, question: `Question ${id}?`, why: "w", options: ["a", "b"], recommended: "a" });
  if (argv.includes("--ask")) {
    writeFileSync(scopeF, JSON.stringify({ request: "r", scope: { questions: [q("q1")] }, sessions: ["p1"] }));
  } else if (argv.includes("--continue") && (JSON.parse(readFileSync(scopeF, "utf8")).round ?? 1) === 1) {
    writeFileSync(scopeF, JSON.stringify({ request: "r", scope: { questions: [q("q1"), q("q2")] }, round: 2, sessions: ["p1", "p2"] }));
  } else {
    writeFileSync(join(dir, "plan.json"), JSON.stringify({ summary: "A counter page.", requirements: [{ id: "R1", text: "It counts.", priority: "must", check: "unit" }],
      tasks: [{ id: "t1", goal: "Make the page", done_when: "page exists" }, { id: "t2", goal: "Add the button", done_when: "button works" }] }));
    writeFileSync(join(dir, "plan.md"), "# Plan\nA counter page.\n");
    writeFileSync(join(dir, "meta.json"), JSON.stringify({ sessions: ["p1", "p2", "p3"] }));
  }
  return 0;
}

describe("runChain", () => {
  test("resume re-waits the in-flight turn", async () => {
    const f = chainFile([coder]);
    writeFileSync(join(dirname(f), "state.json"), JSON.stringify({ step: 1, steps: [{ status: "running", sessions: ["s1"], sent: true, turns: 0, idle: 0, next: "Build a counter page." }] }));
    const b = new FakeBackend(root, () => "unused");
    b.sessions.set("s1", { agent: "coder-local", title: "t", replies: ["Built the counter."] });
    const st = await runChain(f, deps(b));
    expect(b.prompts().length).toBe(0);
    expect(b.calls.filter((c) => c.op === "wait").map((c) => c.session)).toEqual(["s1"]);
    expect(st.steps[0].status).toBe("done");
    expect(st.result).toBe("done");
  });

  test("a job stopped mid-turn carries on in the same session with a word about the stop (plan 2026-12-23-queue-stop-restart)", async () => {
    const f = chainFile([coder]);
    writeFileSync(join(dirname(f), "state.json"), JSON.stringify({ step: 1, stopped: true, result: "stopped", steps: [{ status: "running", sessions: ["s1"], sent: true, turns: 0, idle: 0, next: "Build a counter page." }] }));
    setState(f, resumable);
    const b = new FakeBackend(root, () => "Built the counter.");
    b.sessions.set("s1", { agent: "coder-local", title: "t", replies: ["half a"] });
    const st = await runChain(f, deps(b));
    expect(b.prompts().map((c) => c.session)).toEqual(["s1"]);
    expect(b.prompts()[0].text).toContain("was stopped");
    expect(st.steps[0].sessions).toEqual(["s1"]);
    expect(st.result).toBe("done");
  });

  test("a running step records when it started, minus the minutes it already ran (for the dashboard's live minutes)", async () => {
    const f = chainFile([coder]);
    writeFileSync(join(dirname(f), "state.json"), JSON.stringify({ step: 1, steps: [{ status: "failed", sessions: [], minutes: 2, error: "x" }] }));
    let clock = 1_000_000;
    const seen: (number | undefined)[] = [];
    const b = new FakeBackend(root, () => { seen.push(stateOf(f).steps[0].started); clock += 60_000; return "Built it."; });
    const st = await runChain(f, { ...deps(b), now: () => clock });
    expect(seen[0]).toBe(1_000_000 - 2 * 60_000);   // effective start: the 2 minutes from the failed run count
    expect(st.steps[0].started).toBe(1_000_000 - 2 * 60_000);
    expect(st.steps[0].minutes).toBe(3);
  });

  test("a coder turn that ends in reasoning only gets continue, not done (plan 2026-12-14-reasoning-only-ending)", async () => {
    const b = new FakeBackend(root, ({ text }) => { if (text !== "continue") put(root, "src/world.js", "half"); return text === "continue" ? "Fish added." : "Now world.js: more berry bushes and the fish:"; });
    b.bareTurns.add(1);
    const f = chainFile([coder]);
    await runChain(f, deps(b));
    expect(b.prompts().map((c) => c.text === "continue")).toEqual([false, true]);
    expect(stateOf(f).steps[0].status).toBe("done");
    expect(readFileSync(join(dirname(f), "1-coder.md"), "utf8")).toContain("Fish added.");
  });

  // Plan 2026-12-15-coder-effort-dropdown: a Coder step's effort picks the local model's effort entry for its session.
  test("a Coder step with an effort opens its session on that effort's model; other steps use the agent's own", async () => {
    const effortModels = () => ({ low: "strata/m-effort-low", high: "strata/m-effort-high", xhigh: "strata/m-effort-xhigh" });
    const b = new FakeBackend(root, ({ agent }) => (agent.startsWith("judge") ? "NOTES: none" : "Done."));
    const f = chainFile([{ agent: "coder", model: "local", effort: "low" }, { agent: "judge", model: "local" }, { agent: "coder", model: "local" }]);
    const st = await runChain(f, { ...deps(b), effortModels });
    expect(b.models).toEqual(["strata/m-effort-low", undefined]);   // the judge found nothing, so the last Coder is skipped
    expect(b.calls.find((c) => c.op === "create")!.text).toContain("effort low");
    expect(st.result).toBe("done");
  });
  test("a local Planner's and Judge's effort reach their sessions; without one the agent's own model is used", async () => {
    const effortModels = () => ({ low: "strata/m#low", high: "strata/m#high", xhigh: "strata/m#xhigh" });
    const b = new FakeBackend(root, () => "NOTES\nnone");
    onSpawn = (a) => { const o = a.includes("--out") ? arg(a, "--out") : undefined; if (o) { mkdirSync(o, { recursive: true }); writeFileSync(join(o, "plan.json"), "{}"); writeFileSync(join(o, "plan.md"), "# Plan"); } return packSpawn(a); };
    await runChain(chainFile([{ agent: "planner", model: "local", effort: "high" }, { agent: "judge", model: "local", effort: "low" }]), { ...deps(b), effortModels });
    expect(arg(spawns[0], "--model")).toBe("strata/m#high");
    expect(b.models).toEqual(["strata/m#low"]);
  });
  test("a Planner effort with no effort model fails the step before its command starts", async () => {
    const st = await runChain(chainFile([{ agent: "planner", model: "local", effort: "high" }, { agent: "coder", model: "local" }]), { ...deps(new FakeBackend(root, () => "x")), effortModels: () => null });
    expect(st.steps[0].status).toBe("failed"); expect(st.steps[0].error).toContain("effort high"); expect(spawns).toEqual([]);
  });
  test("a Coder effort with no effort model fails the step instead of running at another level", async () => {
    const b = new FakeBackend(root, () => "Done.");
    const f = chainFile([{ agent: "coder", model: "local", effort: "high" }]);
    const st = await runChain(f, { ...deps(b), effortModels: () => null });
    expect(b.models).toEqual([]);
    expect(st.steps[0].status).toBe("failed");
    expect(st.steps[0].error).toContain("effort high");
  });

  test("log lines carry local time, like queue_job.ps1's own lines in the same log", async () => {
    // bun test runs in UTC unless TZ says otherwise, so the test sets a zone where UTC and local differ.
    const tz = process.env.TZ, log = console.log, lines: string[] = [];
    process.env.TZ = "Australia/Sydney";                       // UTC+11 in December
    const at = Date.UTC(2026, 11, 13, 3, 24, 10);              // 14:24:10 in Sydney
    console.log = (...a: unknown[]) => { lines.push(a.join(" ")); };
    try { await runChain(chainFile([coder]), { ...deps(new FakeBackend(root, () => "Built it.")), now: () => at }); }
    finally { console.log = log; if (tz === undefined) delete process.env.TZ; else process.env.TZ = tz; }
    expect(lines.find((l) => l.endsWith("step 1: coder"))).toBe("14:24:10 step 1: coder");
  });

  test("finished steps never rerun", async () => {
    const steps: Step[] = [coder, { agent: "research", model: "local" }, { agent: "general", model: "local" }];
    const f = chainFile(steps);
    const d = dirname(f);
    writeFileSync(join(d, "1-coder.md"), "Built it.");
    writeFileSync(join(d, "2-research.md"), "The answer is 42.");
    writeFileSync(join(d, "state.json"), JSON.stringify({ step: 3, steps: [
      { status: "done", sessions: ["x1"], output: join(d, "1-coder.md") },
      { status: "done", sessions: ["x2"], output: join(d, "2-research.md") },
      { status: "pending", sessions: [] },
    ] }));
    const b = new FakeBackend(root, () => "Here is the write-up.");
    const st = await runChain(f, deps(b));
    expect(b.calls.filter((c) => c.op === "create").map((c) => c.agent)).toEqual(["general-local"]);
    expect(b.prompts()[0].text).toContain("The answer is 42.");
    expect(st.result).toBe("done");
  });

  test("judge none skips the coder", async () => {
    // No operator findings in the request (with some, the Coder runs on them: final fix wave item 1).
    const f = chainFile([{ agent: "judge", model: "deepseek" }, coder], { request: "" });
    // The fake judge_pack.ps1 writes its pack where -Out says.
    onSpawn = (argv) => { const m = argv.join(" ").match(/-Out '([^']+)'/); if (m) writeFileSync(m[1], "===== PROJECT FILES (1) =====\nPACKED-SOURCE"); return 0; };
    const b = new FakeBackend(root, () => "NOTES\nnone");
    const st = await runChain(f, deps(b));
    expect(spawns.some((a) => a.join(" ").includes("judge_pack.ps1"))).toBe(true);
    expect(b.calls.find((c) => c.op === "create")!.agent).toBe("judge-deepseek");
    expect(b.prompts()[0].text).toContain("PACKED-SOURCE");
    expect(st.steps[0].findings).toBe(0);
    expect(st.steps[1].status).toBe("skipped");
    expect(st.steps[1].note).toBe("nothing to fix");
    expect(st.result).toBe("done");
    expect(b.prompts("coder-local").length).toBe(0);
  });

  test("judge without NOTES fails", async () => {
    const f = chainFile([{ agent: "judge", model: "local" }, coder]);
    const b = new FakeBackend(root, () => "I looked around and it seems fine.");
    const st = await runChain(f, deps(b));
    expect(st.steps[0].status).toBe("failed");
    expect(st.steps[0].error).toMatch(/no findings and no `none`/);
    expect(st.result).toBe("failed");
    expect(st.steps[1].status).toBe("pending");
  });

  test("judge findings run the coder with them", async () => {
    const f = chainFile([{ agent: "judge", model: "local" }, coder]);
    const b = new FakeBackend(root, ({ agent }) => agent.startsWith("judge") ? "NOTES\n- [major] the button does nothing (src/app.js:3)" : "Fixed.");
    const st = await runChain(f, deps(b));
    expect(st.steps[0].findings).toBe(1);
    expect(st.steps[1].status).toBe("done");
    expect(b.prompts("coder-local")[0].text).toContain("the button does nothing");
    expect(b.prompts("coder-local")[0].text).toContain("Input (Judge findings)");
  });

  // Operator 2026-12-22: a running Planner could not be opened, its session was only known once its command ended.
  test("a running planner's session is in state.json before its command ends", async () => {
    const f = chainFile([{ agent: "planner", model: "opus" }, coder]);
    let live: string[] = [];
    const spawn = async (argv: string[]) => {
      const out = arg(argv, "--out");
      writeFileSync(join(out, "sessions.json"), JSON.stringify({ sessions: ["p1"] }));
      for (let i = 0; i < 40 && !live.length; i++) { await new Promise((r) => setTimeout(r, 100)); live = JSON.parse(readFileSync(join(dirname(f), "state.json"), "utf8")).steps[0].sessions; }
      writeFileSync(join(out, "plan.json"), "{}"); writeFileSync(join(out, "plan.md"), "# Plan");
      return 0;
    };
    const st = await runChain(f, { ...deps(new FakeBackend(root, () => "Done.")), spawn });
    expect(live).toEqual(["p1"]);
    expect(st.steps[0].sessions).toEqual(["p1"]);
  });

  test("planner asks when last", async () => {
    const f = chainFile([{ agent: "planner", model: "deepseek" }]);
    onSpawn = fakePlanner;
    const b = new FakeBackend(root, () => "unused");
    let st = await runChain(f, deps(b));
    expect(spawns[0]).toContain("--ask");
    expect(arg(spawns[0], "--agent")).toBe("planner-deepseek");
    expect(st.steps[0].status).toBe("waiting");
    expect(st.steps[0].wait).toBe("questions");
    expect(st.result).toBe("waiting");

    setState(f, (s) => { s.steps[0].answers = [{ q1: "b" }]; });
    st = await runChain(f, deps(b));
    expect(spawns[1]).toContain("--continue");
    expect(arg(spawns[1], "--agent")).toBe("planner-deepseek");
    expect(JSON.parse(readFileSync(arg(spawns[1], "--answers"), "utf8"))).toEqual({ q1: "b" });
    expect(st.steps[0].status).toBe("waiting");
    expect(st.step).toBe(1);
    expect(st.result).toBe("waiting");

    setState(f, (s) => { s.steps[0].answers!.push({ q2: "a" }); });
    st = await runChain(f, deps(b));
    expect(spawns[2]).toContain("--continue");
    expect(JSON.parse(readFileSync(arg(spawns[2], "--answers"), "utf8"))).toEqual({ q2: "a" });
    expect(st.steps[0].status).toBe("done");
    expect(st.steps[0].sessions).toEqual(["p1", "p2", "p3"]);
    expect(st.result).toBe("done");
    expect(st.planOfRecord).toContain("1-planner");
    expect(outputs()[0]).toMatchObject({ label: "Plan v1", kind: "plan", task: "t1", step: 1, agent: "planner", model: "deepseek" });
    expect(b.calls.length).toBe(0);
  });

  test("planner before a coder takes its recommendations, and the coder gets the plan", async () => {
    put(root, "src/app.js", "// existing code\n");
    const f = chainFile([{ agent: "planner", model: "opus" }, coder]);
    // --accept-recommendations runs both stages in one call: the fake writes the plan straight away.
    onSpawn = (argv) => {
      const dir = arg(argv, "--out");
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "plan.json"), JSON.stringify({ summary: "Add a reset button.\nMore.", requirements: [], tasks: [] }));
      writeFileSync(join(dir, "plan.md"), "# Plan\nReset button.\n");
      writeFileSync(join(dir, "meta.json"), JSON.stringify({ sessions: ["p1"] }));
      return 0;
    };
    const b = new FakeBackend(root, () => "Added the reset button.");
    const st = await runChain(f, deps(b));
    expect(spawns[0]).toContain("--accept-recommendations");
    expect(arg(spawns[0], "--agent")).toBe("planner-opus");
    expect(readFileSync(arg(spawns[0], "--request-file"), "utf8")).toContain("Build a counter page.");
    expect(st.result).toBe("done");
    expect(outputs()[0]).toMatchObject({ label: "Feature plan: Add a reset button.", kind: "feature" });
    expect(b.prompts()[0].text).toContain(`Plan of record: ${st.planOfRecord}`);
  });

  test("approval waits and passes the note", async () => {
    const f = chainFile([coder, approval, coder]);
    const b = new FakeBackend(root, () => "Done.");
    let st = await runChain(f, deps(b));
    expect(st.step).toBe(2);
    expect(st.steps[1].status).toBe("waiting");
    expect(st.steps[1].wait).toBe("approval");
    expect(st.result).toBe("waiting");
    expect(b.prompts().length).toBe(1);

    st = await runChain(f, deps(b));               // relaunched before the operator acted: still waiting
    expect(st.result).toBe("waiting");
    expect(b.prompts().length).toBe(1);

    setState(f, (s) => { (s.steps[1] as any).approved = true; s.steps[1].note = "skip finding 3"; });
    st = await runChain(f, deps(b));
    expect(st.steps[1].status).toBe("done");
    expect(b.prompts().length).toBe(2);
    expect(b.prompts()[1].text).toContain("Note from the operator: skip finding 3");
    expect(st.result).toBe("done");
  });

  // Operator messages (plan 2026-12-18-chain-messages): Plodder appends them to messages.jsonl beside chain.json.
  const say = (f: string, text: string) => appendFileSync(join(dirname(f), "messages.jsonl"), JSON.stringify({ at: new Date().toISOString(), text }) + "\n");

  test("operator notes reach every later step: earlier Approval notes and messages, and they win over the plan (plan 2026-12-18-chain-messages)", async () => {
    const f = chainFile([coder, approval, coder, coder]);
    const b = new FakeBackend(root, () => "Done.");
    await runChain(f, deps(b));
    setState(f, (s) => { (s.steps[1] as any).approved = true; s.steps[1].note = "skip finding 3"; });
    say(f, "5 clean runs are enough, not 10.");
    const st = await runChain(f, deps(b));
    expect(st.result).toBe("done");
    expect(b.prompts()).toHaveLength(3);          // in the steps' input, not as extra prompts
    for (const p of [b.prompts()[1].text!, b.prompts()[2].text!]) {
      expect(p).toContain("Note from the operator: skip finding 3");
      expect(p).toContain("Message from the operator: 5 clean runs are enough, not 10.");
      expect(p).toContain("the note wins");
    }
    expect((st as any).msgSeen).toBe(1);
  });

  test("a message sent while a step runs reaches its session at the next turn boundary, once (plan 2026-12-18-chain-messages)", async () => {
    const f = chainFile([coder, coder]);
    const b = new FakeBackend(root, ({ text, session }) => {
      if (session === "s1" && !text.includes("Message from the operator")) say(f, "Use 5 runs.");
      return "Done.";
    });
    const st = await runChain(f, deps(b));
    expect(st.result).toBe("done");
    const s1 = b.prompts().filter((c) => c.session === "s1");
    expect(s1).toHaveLength(2);
    expect(s1[1].text).toContain("Message from the operator");
    expect(s1[1].text).toContain("Use 5 runs.");
    const s2 = b.prompts().filter((c) => c.session === "s2");
    expect(s2).toHaveLength(1);                   // the next step gets it in its input, not delivered again
    expect(s2[0].text).toContain("Use 5 runs.");
    expect((st as any).msgSeen).toBe(1);
  });

  test("a message reaches a session that only waits on its background job at once (plan 2026-12-18-chain-messages)", async () => {
    class BgBackend extends FakeBackend {
      sleeps = 0; sleepsAtMsg = -1;
      override async prompt(s: Session, text: string) { if (text.includes("Message from the operator")) this.sleepsAtMsg = this.sleeps; return super.prompt(s, text); }
      override async messages(_s: Session) {
        const bg = { type: "assistant", content: [{ type: "tool", name: "shell", state: { status: "completed", metadata: { status: "running", shellID: "sh_1" } } }] };
        if (this.sleeps < 5) return [{ type: "idle" }, { type: "assistant", content: [{ type: "text", text: "Waiting on the suite." }] }, bg];
        return [{ type: "assistant", content: [] }, { type: "synthetic", metadata: { shellID: "sh_1" } }, bg];
      }
    }
    const f = chainFile([coder]);
    const b = new BgBackend(root, ({ text }) => { if (!text.includes("Message from the operator")) say(f, "Stop at the first failure."); return "Done."; });
    const st = await runChain(f, { ...deps(b), sleep: async () => { b.sleeps++; } });
    expect(st.steps[0].status).toBe("done");
    expect(b.prompts("coder-local")).toHaveLength(2);
    expect(b.prompts("coder-local")[1].text).toContain("Stop at the first failure.");
    expect(b.sleepsAtMsg).toBe(0);                // delivered before the job's result, not after it
    expect(b.sleeps).toBeGreaterThanOrEqual(5);   // and the step still waited for the job
  });

  test("stop at an approval ends the chain stopped", async () => {
    const f = chainFile([coder, approval, coder]);
    const b = new FakeBackend(root, () => "Done.");
    await runChain(f, deps(b));
    setState(f, (s) => { (s as any).stopped = true; });
    const st = await runChain(f, deps(b));
    expect(st.result).toBe("stopped");
    expect(b.prompts().length).toBe(1);
    expect(outputs().length).toBe(1);
  });

  test("missing carried input fails clearly", async () => {
    const f = chainFile([coder], { input: join(root, ".harness", "chains", "old", "1-coder.md") });
    const b = new FakeBackend(root, () => "Done.");
    const st = await runChain(f, deps(b));
    expect(st.steps[0].status).toBe("failed");
    expect(st.steps[0].error).toContain("input file not found");
    expect(st.result).toBe("failed");
    expect(b.calls.length).toBe(0);
  });

  test("carried input reaches step 1 with its label", async () => {
    put(root, ".harness/chains/old/1-judge.md", "NOTES\n- [major] the counter skips 7");
    writeFileSync(join(root, ".harness", "outputs.json"), JSON.stringify([{ id: "old-1", label: "Judge findings", kind: "findings", task: "old", step: 1, agent: "judge", model: "deepseek", at: "x", path: join(root, ".harness/chains/old/1-judge.md") }]));
    const f = chainFile([coder], { input: join(root, ".harness/chains/old/1-judge.md"), images: ["/tmp/shot1.png"] });
    const b = new FakeBackend(root, () => "Fixed.");
    await runChain(f, deps(b));
    const text = b.prompts()[0].text!;
    expect(text).toContain("Input (Judge findings)");
    expect(text).toContain("the counter skips 7");
    expect(text).toContain("/tmp/shot1.png");
  });

  // OpenCode refuses reads outside the project ("external_directory"; live 2026-12-12, the Planner could not open the
  // operator's style image in queue\jobs), so the steps get a copy inside the chain's folder.
  test("images are copied into the chain folder and the steps get the copy", async () => {
    const outside = mkdtempSync(join(tmpdir(), "chain-img-"));
    try {
      const img = join(outside, "t1.img-1.jpg");
      writeFileSync(img, "fake jpeg bytes");
      const f = chainFile([coder, coder], { images: [img] });
      const b = new FakeBackend(root, () => "Done.");
      await runChain(f, deps(b));
      const copy = join(dirname(f), "images", "t1.img-1.jpg");
      expect(readFileSync(copy, "utf8")).toBe("fake jpeg bytes");
      for (const p of b.prompts()) {
        expect(p.text).toContain(copy);
        expect(p.text).not.toContain(img);
      }
    } finally { rmSync(outside, { recursive: true, force: true }); }
  });

  test("outputs.json gets one entry per done step", async () => {
    const f = chainFile([coder, { agent: "judge", model: "local" }, coder]);
    const b = new FakeBackend(root, ({ agent, root: r }) => {
      if (agent === "coder-local") { put(r, "src/app.js", `// ${Math.random()}\n`); return "Built it."; }
      return "NOTES\n- [critical] it crashes on load";
    });
    const st = await runChain(f, deps(b));
    expect(st.result).toBe("done");
    const o = outputs();
    expect(o.map((e: any) => [e.step, e.label, e.kind, e.agent, e.model])).toEqual([
      [1, "Coder changes", "changes", "coder", "local"],
      [2, "Judge findings", "findings", "judge", "local"],
      [3, "Coder changes", "changes", "coder", "local"],
    ]);
    expect(readFileSync(o[0].path, "utf8")).toContain("src/app.js");
    const calls = b.calls.length;
    await runChain(f, deps(b));                    // a rerun of a finished chain changes nothing
    expect(outputs().length).toBe(3);
    expect(b.calls.length).toBe(calls);
  });

  test("session title and agent id", async () => {
    const f = chainFile([{ agent: "research", model: "deepseek" }]);
    const b = new FakeBackend(root, () => "The answer, with sources.");
    await runChain(f, deps(b));
    const c = b.calls.find((x) => x.op === "create")!;
    expect(c.agent).toBe("research-deepseek");
    expect(c.text).toBe("harness: chain t1 step 1 Research (DeepSeek)");
    expect(outputs()[0].label).toBe("Answer");
  });

  test("a turn that used the step cap gets continue", async () => {
    const f = chainFile([{ agent: "general", model: "local" }]);
    const b = new FakeBackend(root, () => (b.prompts().length === 1 ? "partial" : "All written."));
    b.turnSteps = [15, 2];                         // general's cap in agents.json is 15
    const st = await runChain(f, deps(b));
    expect(b.prompts().map((p) => p.text)[1]).toBe("continue");
    expect(b.prompts().length).toBe(2);
    expect(st.steps[0].status).toBe("done");
  });

  test("a stalled coder fails stuck; retry starts a fresh session", async () => {
    const f = chainFile([coder]);
    let st = await runChain(f, deps(new FakeBackend(root, () => "")));
    expect(st.steps[0].status).toBe("failed");
    expect(st.steps[0].error).toMatch(/stuck/);
    expect(st.result).toBe("failed");
    const b = new FakeBackend(root, () => "Built it.");
    st = await runChain(f, deps(b));
    expect(st.steps[0].status).toBe("done");
    expect(b.prompts()[0].text).toContain("Build a counter page.");
    expect(st.steps[0].sessions.length).toBe(2);
  });

  test("task coder sends the plan's tasks in order in one session", async () => {
    put(root, ".harness/plans/2026-12-12/plan.json", JSON.stringify({ summary: "s", requirements: [],
      tasks: [{ id: "t1", goal: "Make the page", done_when: "page exists" }, { id: "t2", goal: "Add the button", done_when: "button works" }] }));
    put(root, ".harness/plans/2026-12-12/plan.md", "# Plan");
    const f = chainFile([{ agent: "task-coder", model: "local" }]);
    const b = new FakeBackend(root, ({ text }) => `Finished ${text.match(/TASK (\w+)/)?.[1]}.`);
    const st = await runChain(f, deps(b));
    expect(st.result).toBe("done");
    expect(b.calls.filter((c) => c.op === "create").length).toBe(1);
    const p = b.prompts().map((x) => x.text!);
    expect(p.length).toBe(2);
    expect(p[0]).toContain("TASK t1");
    expect(p[0]).toContain("Done when: page exists");
    expect(p[1]).toContain("TASK t2");
    expect(readFileSync(st.steps[0].output!, "utf8")).toContain("Finished t2.");
  });
  // A one-call planner for the kind tests: writes the plan at once.
  const planAtOnce = (argv: string[]) => {
    const dir = arg(argv, "--out");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "plan.json"), JSON.stringify({ summary: "Counter page.", requirements: [], tasks: [] }));
    writeFileSync(join(dir, "plan.md"), "# Plan\n");
    return 0;
  };

  test("a folder with only notes, a request and pictures gets a project plan", async () => {
    put(root, "README.md", "# idea"); put(root, "REQUEST.txt", "build it"); put(root, ".gitignore", "node_modules"); put(root, "refs/a.png", "png");
    const f = chainFile([{ agent: "planner", model: "local" }, coder]);
    onSpawn = planAtOnce;
    await runChain(f, deps(new FakeBackend(root, () => "Built.")));
    expect(outputs()[0]).toMatchObject({ label: "Plan v1", kind: "plan" });
  });

  test("a folder with code gets a feature plan", async () => {
    put(root, "index.html", "<html></html>");
    const f = chainFile([{ agent: "planner", model: "local" }, coder]);
    onSpawn = planAtOnce;
    await runChain(f, deps(new FakeBackend(root, () => "Built.")));
    expect(outputs()[0]).toMatchObject({ label: "Feature plan: Counter page.", kind: "feature" });
  });

  test("a planner killed after cli.ts finished still records its sessions", async () => {
    const f = chainFile([{ agent: "planner", model: "deepseek" }]);
    const pdir = join(dirname(f), "1-planner");
    put(pdir, "plan.json", JSON.stringify({ summary: "s", requirements: [], tasks: [] }));
    put(pdir, "plan.md", "# Plan");
    put(pdir, "meta.json", JSON.stringify({ sessions: ["p7", "p8"] }));
    writeFileSync(join(dirname(f), "state.json"), JSON.stringify({ step: 1, steps: [{ status: "running", sessions: [] }] }));
    const st = await runChain(f, deps(new FakeBackend(root, () => "unused")));
    expect(spawns.length).toBe(0);
    expect(st.steps[0].status).toBe("done");
    expect(st.steps[0].sessions).toEqual(["p7", "p8"]);
  });

  // Plan 2026-12-14-art-review-agent: Visual Review rounds (Visual Review > Coder, repeated).
  const vr: Step = { agent: "visual-review", model: "opus" };
  test("visual review: findings go to its Coder, which is told to end with fresh screenshots; the request stays the spec", async () => {
    const f = chainFile([coder, vr, coder]);
    const b = new FakeBackend(root, ({ agent }) => agent === "visual-review-opus" ? "NOTES\n- [critical] VIS-A roofs are flat slabs (shots/1.png)" : "Done, screenshots in shots/.");
    const st = await runChain(f, deps(b));
    expect(st.result).toBe("done");
    expect(st.steps[1].findings).toBe(1);
    const [first, second] = b.prompts("coder-local").map((x) => x.text!);
    expect(first).toContain("Visual Review follows");
    expect(second).toContain("VIS-A");
    expect(second).not.toContain("Visual Review follows");
    expect(b.prompts("visual-review-opus")[0].text).toContain("Build a counter page.");
    expect(b.prompts("visual-review-opus")[0].text).not.toContain("Operator's findings");
  });

  // plan 2026-12-16-shots-runner
  test("with a views file, the Coder before a Visual Review is told the shots command and its own out folder", async () => {
    put(root, ".harness/shots.json", JSON.stringify({ views: [{ name: "top" }] }));
    const b = new FakeBackend(root, ({ agent }) => agent === "visual-review-opus" ? "NOTES\nnone" : "Done.");
    await runChain(chainFile([coder, vr]), deps(b));
    const first = b.prompts("coder-local")[0].text!;
    expect(first).toContain(`shots "${root}" --out "${join(root, ".harness", "chains", "t1", "1-shots")}"`);
    expect(first).toContain(".harness/shots.json");
    expect(first).toContain("sheet.png");
    expect(first).not.toContain("Write .harness/shots.json");
  });

  // plan 2026-12-20-visual-review-take-shots: the Visual Review asks for views; a low-effort local Coder takes them.
  describe("take_shots", () => {
    const EFF = () => ({ low: "local/low", high: "local/high", xhigh: "local/xhigh" });
    const view: ShotView = { name: "coast-start", show: "chase view at the gantry" };
    const out1 = () => join(root, ".harness", "chains", "t1", "1-shots-1");
    const outOf = (text: string) => /--out "([^"]+)"/.exec(text)?.[1];
    const shooter = (write: boolean) => ({ agent, text }: { agent: string; text: string }) => {
      if (agent === "coder-local" && text.includes("Take exactly these views")) {
        const out = outOf(text)!;
        if (write) { mkdirSync(out, { recursive: true }); writeFileSync(join(out, "coast-start.png"), "x"); writeFileSync(join(out, "sheet.png"), "x"); }
        return "Took coast-start.";
      }
      return agent.startsWith("visual-review") ? "NOTES\nnone" : "Done.";
    };
    const project = () => { put(root, "index.html", "<canvas></canvas>"); put(root, ".harness/shots.json", JSON.stringify({ views: [{ name: "top" }] })); };
    const shotSessions = (b: FakeBackend) => b.calls.filter((c) => c.op === "create" && c.agent === "coder-local" && c.text!.includes("Shot taker"));

    test("a low-effort local Coder takes the views and the pictures go back into the same review session", async () => {
      project();
      const b = new FakeBackend(root, shooter(true));
      b.shots.set(1, [view]);
      const st = await runChain(chainFile([{ agent: "visual-review", model: "opus" }, coder]), { ...deps(b), effortModels: EFF });
      expect(st.result).toBe("done");
      const shots = shotSessions(b);
      expect(shots.length).toBe(1);
      expect(b.models[b.calls.filter((c) => c.op === "create").indexOf(shots[0])]).toBe("local/low");
      const ask = b.prompts("coder-local")[0].text!;
      for (const w of ["coast-start", "chase view at the gantry", `--out "${out1()}"`, "Change nothing else"]) expect(ask).toContain(w);
      const rev = b.prompts("visual-review-opus");
      expect(rev.length).toBe(2);
      expect(rev[1].session).toBe(rev[0].session);
      for (const w of [join(out1(), "sheet.png"), join(out1(), "coast-start.png"), "harness_report"]) expect(rev[1].text).toContain(w);
      expect(st.steps[0].findings).toBe(0);
      expect(st.steps[0].shotSessions).toEqual([shots[0].session]);
      expect(st.steps[0].shotTaker).toBeUndefined();
    });

    test("a 4th request gets no shot taker, and later requests are not answered", async () => {
      project();
      const b = new FakeBackend(root, shooter(true));
      for (const n of [1, 2, 3, 4, 5]) b.shots.set(n, [view]);
      const st = await runChain(chainFile([{ agent: "visual-review", model: "opus" }, coder]), { ...deps(b), effortModels: EFF });
      expect(st.steps[0].status).toBe("done");
      expect(shotSessions(b).length).toBe(3);
      const rev = b.prompts("visual-review-opus");
      expect(rev.length).toBe(5);
      expect(rev[4].text).toContain("No more screenshots");
    });

    test("a shot taker with no low-effort model is reported to the review, which goes on", async () => {
      project();
      const b = new FakeBackend(root, shooter(true));
      b.shots.set(1, [view]);
      const st = await runChain(chainFile([{ agent: "visual-review", model: "opus" }, coder]), { ...deps(b), effortModels: () => ({ high: "local/high" }) });
      expect(st.steps[0].status).toBe("done");
      expect(b.prompts("visual-review-opus")[1].text).toContain("could not be taken");
    });

    test("a shot taker whose model errors is reported to the review, which goes on", async () => {
      project();
      const b = new FakeBackend(root, shooter(true));
      b.shots.set(1, [view]);
      const lt = b.lastTurn.bind(b);
      b.lastTurn = async (s) => (b.sessions.get(s.id)?.agent === "coder-local" ? { ...(await lt(s)), text: "", finish: "error", error: { type: "api", message: "server down" } } : lt(s));
      const st = await runChain(chainFile([{ agent: "visual-review", model: "opus" }, coder]), { ...deps(b), effortModels: EFF });
      expect(st.steps[0].status).toBe("done");
      const msg = b.prompts("visual-review-opus")[1].text!;
      expect(msg).toContain("could not be taken");
      expect(msg).toContain("server down");
    });

    test("no pictures written means the review hears none were found", async () => {
      project();
      const b = new FakeBackend(root, shooter(false));
      b.shots.set(1, [view]);
      await runChain(chainFile([{ agent: "visual-review", model: "opus" }, coder]), { ...deps(b), effortModels: EFF });
      const msg = b.prompts("visual-review-opus")[1].text!;
      expect(msg).toContain("wrote no pictures");
      expect(msg).toContain("coast-start: (no picture)");
    });

    test("findings reported before the pictures do not count; the review after them decides", async () => {
      project();
      const b = new FakeBackend(root, shooter(true));
      b.shots.set(1, [view]);
      b.reports.set(1, [{ severity: "major", title: "Cannot see the start" }]);
      const st = await runChain(chainFile([{ agent: "visual-review", model: "opus" }, coder]), { ...deps(b), effortModels: EFF });
      expect(st.steps[0].findings).toBe(0);
    });

    test("an operator message sent during the request goes with the pictures, never to the shot taker", async () => {
      project();
      const f = chainFile([{ agent: "visual-review", model: "opus" }, coder]);
      const behave = shooter(true);
      const b = new FakeBackend(root, (c) => {
        if (c.agent.startsWith("visual-review") && b.prompts("visual-review-opus").length === 1) appendFileSync(join(dirname(f), "messages.jsonl"), JSON.stringify({ at: "t", text: "Use the dusk sky." }) + "\n");
        return behave(c);
      });
      b.shots.set(1, [view]);
      await runChain(f, { ...deps(b), effortModels: EFF });
      expect(b.prompts("coder-local")[0].text).not.toContain("dusk");
      const rev = b.prompts("visual-review-opus");
      expect(rev.length).toBe(2);
      expect(rev[1].text).toContain("Use the dusk sky.");
      expect(rev[1].text).toContain("coast-start.png");
    });

    test("a retry after the runner failed mid shot taker resumes it, keeping the review's turn", async () => {
      project();
      const f = chainFile([{ agent: "visual-review", model: "opus" }, coder]);
      const b = new FakeBackend(root, shooter(true));
      b.shots.set(1, [view]);
      let thrown = false;
      const w = b.wait.bind(b);
      b.wait = async (s) => { if (!thrown && b.sessions.get(s.id)?.agent === "coder-local") { thrown = true; throw new Error("fetch failed"); } return w(s); };
      let st = await runChain(f, { ...deps(b), effortModels: EFF });
      expect(st.steps[0].status).toBe("failed");
      st = await runChain(f, { ...deps(b), effortModels: EFF });
      expect(st.result).toBe("done");
      expect(b.calls.filter((c) => c.op === "create" && c.agent === "visual-review-opus").length).toBe(1);
      expect(shotSessions(b).length).toBe(1);
      expect(b.prompts("visual-review-opus").length).toBe(2);
    });

    test("pictures from an earlier attempt are never passed off as new", async () => {
      project();
      const f = chainFile([{ agent: "visual-review", model: "opus" }, coder]);
      mkdirSync(out1(), { recursive: true });
      writeFileSync(join(out1(), "coast-start.png"), "old");
      writeFileSync(join(dirname(f), "state.json"), JSON.stringify({ step: 1, steps: [
        { status: "failed", error: "x", sessions: ["old-review"], shotReqs: 1, shotSessions: ["old-shots"] }, { status: "pending", sessions: [] }] }));
      const b = new FakeBackend(root, shooter(false));
      b.shots.set(1, [view]);
      await runChain(f, { ...deps(b), effortModels: EFF });
      const msg = b.prompts("visual-review-opus")[1].text!;
      expect(msg).toContain("wrote no pictures");
      expect(msg).not.toContain(join(out1(), "coast-start.png"));
    });

    test("a restart while the shot taker works resumes it", async () => {
      project();
      const f = chainFile([{ agent: "visual-review", model: "opus" }, coder]);
      mkdirSync(out1(), { recursive: true });
      writeFileSync(join(out1(), "coast-start.png"), "x");
      writeFileSync(join(dirname(f), "state.json"), JSON.stringify({ step: 1, steps: [
        { status: "running", sessions: ["s1"], sent: false, ended: true, turns: 1, shotTaker: { n: 1, sessions: ["s2"], sent: true }, shotSessions: ["s2"] },
        { status: "pending", sessions: [] }] }));
      const b = new FakeBackend(root, shooter(true));
      b.sessions.set("s1", { agent: "visual-review-opus", title: "", replies: ["Asking for the start view."] });
      b.sessions.set("s2", { agent: "coder-local", title: "", replies: ["Took coast-start."] });
      b.shots.set(0, [view]);
      const st = await runChain(f, { ...deps(b), effortModels: EFF });
      expect(st.result).toBe("done");
      expect(b.calls.filter((c) => c.op === "create").length).toBe(0);
      expect(b.prompts("coder-local").length).toBe(0);
      const rev = b.prompts("visual-review-opus");
      expect(rev.length).toBe(1);
      expect(rev[0].session).toBe("s1");
      expect(rev[0].text).toContain(join(out1(), "coast-start.png"));
    });
  });

  // plan 2026-12-19-screenshot-gallery-and-tool: every Coder can see its work, not only the one before a Visual Review.
  test("a Coder with no Visual Review after it is told the shots command too, with one-off views and its own folder", async () => {
    put(root, ".harness/shots.json", JSON.stringify({ views: [{ name: "top" }] }));
    const judge: Step = { agent: "judge", model: "opus" };
    const b = new FakeBackend(root, ({ agent }) => agent.startsWith("judge") ? "FINDINGS\nnone" : "Done.");
    await runChain(chainFile([coder, judge]), deps(b));
    const first = b.prompts("coder-local")[0].text!;
    expect(first).toContain(`shots "${root}" --out "${join(root, ".harness", "chains", "t1", "1-shots")}"`);
    expect(first).toContain("--extra");
    expect(first).toContain("sheet.png");
    expect(first).not.toContain("Visual Review follows");
  });

  test("the Coder before a Visual Review also hears about one-off views, in a separate folder from the review's pictures", async () => {
    put(root, ".harness/shots.json", JSON.stringify({ views: [{ name: "top" }] }));
    const b = new FakeBackend(root, ({ agent }) => agent === "visual-review-opus" ? "NOTES\nnone" : "Done.");
    await runChain(chainFile([coder, vr]), deps(b));
    const first = b.prompts("coder-local")[0].text!;
    expect(first).toContain("--extra");
    expect(first).toContain(join(root, ".harness", "chains", "t1", "1-check"));
  });

  test("without a views file, that Coder is told to write one (with the format) and then run the command", async () => {
    const b = new FakeBackend(root, ({ agent }) => agent === "visual-review-opus" ? "NOTES\nnone" : "Done.");
    await runChain(chainFile([coder, vr]), deps(b));
    const first = b.prompts("coder-local")[0].text!;
    expect(first).toContain("Write .harness/shots.json");
    expect(first).toContain('"views"');
    expect(first).toContain(" shots ");
  });

  test("visual review first: the request is what to match, not the operator's findings", async () => {
    const f = chainFile([vr, coder]);
    const b = new FakeBackend(root, ({ agent }) => agent === "visual-review-opus" ? "NOTES\n- [critical] no screenshot of the main view" : "Done.");
    await runChain(f, deps(b));
    expect(b.prompts("visual-review-opus")[0].text).not.toContain("Operator's findings");
  });

  test("a clean visual review ends the rounds: later reviews and Coders are skipped, no paid call", async () => {
    const f = chainFile([coder, vr, coder, vr, coder, vr, coder]);
    let reviews = 0;
    const b = new FakeBackend(root, ({ agent }) => agent === "visual-review-opus" ? (++reviews === 1 ? "NOTES\n- [major] VIS-B grass is flat" : "NOTES\nnone") : "Done.");
    const st = await runChain(f, deps(b));
    expect(st.result).toBe("done");
    expect(st.steps.map((x) => x.status)).toEqual(["done", "done", "done", "done", "skipped", "skipped", "skipped"]);
    expect(st.steps[5].note).toBe("no change since a clean review");
    expect(b.prompts("visual-review-opus").length).toBe(2);
  });

  test("a different review after a clean review still runs (Judge after a clean Quick Review)", async () => {
    const f = chainFile([coder, { agent: "quick-review", model: "local" }, coder, { agent: "judge", model: "local" }, coder]);
    const b = new FakeBackend(root, ({ agent }) => agent === "quick-review-local" ? "NOTES\nnone" : agent === "judge-local" ? "NOTES\n- [major] J-1 broken" : "Done.");
    const st = await runChain(f, deps(b));
    expect(st.steps.map((x) => x.status)).toEqual(["done", "done", "skipped", "done", "done"]);
  });

  test("two judges in a row feed one coder with both findings", async () => {
    const f = chainFile([{ agent: "judge", model: "local" }, { agent: "judge", model: "deepseek" }, coder]);
    onSpawn = (argv) => { const m = argv.join(" ").match(/-Out '([^']+)'/); if (m) writeFileSync(m[1], "PACK"); return 0; };
    const b = new FakeBackend(root, ({ agent }) =>
      agent === "judge-local" ? "NOTES\n- [major] BUG-A the button does nothing"
      : agent === "judge-deepseek" ? "NOTES\n- [critical] BUG-B it crashes\n- [major] BUG-C the total is wrong"
      : "Fixed all three.");
    const st = await runChain(f, deps(b));
    expect(st.result).toBe("done");
    expect([st.steps[0].findings, st.steps[1].findings]).toEqual([1, 2]);
    expect(b.prompts("judge-deepseek")[0].text).toContain("BUG-A");
    const msg = b.prompts("coder-local")[0].text!;
    expect(msg).toContain("BUG-A");
    expect(msg).toContain("BUG-C");
    expect(b.prompts("coder-local").length).toBe(1);
  });

  // Plan 2026-12-25-switch-model-step: the runner stops at the step, the queue loads the model and starts it again.
  const sw = (model = "iq3"): Step => ({ agent: "switch-model", model, name: model.toUpperCase() });
  const judge: Step = { agent: "judge", model: "opus" };
  const fakeRound = (findings = "- [major] BUG-A it crashes") => new FakeBackend(root, ({ agent }) => (agent.startsWith("judge") ? `NOTES\n${findings}` : "REPORT pause key added."));
  test("Switch model ends the launch, and the next launch carries on with the findings and the earlier report", async () => {
    const f = chainFile([coder, judge, sw(), coder]);
    const b = fakeRound();
    const st = await runChain(f, deps(b));
    expect(st).toMatchObject({ step: 3, result: "waiting" });
    expect(st.steps[2]).toMatchObject({ status: "waiting", wait: "model" });
    expect(b.prompts("coder-local").length).toBe(1);
    const end = await runChain(f, deps(b));
    expect(end.result).toBe("done");
    expect(end.steps[2].status).toBe("done");
    expect(end.steps[2].wait).toBeUndefined();
    const fix = b.prompts("coder-local")[1].text!;
    expect(fix).toContain("BUG-A");
    expect(fix).toContain("EARLIER CODER'S REPORT");
    expect(outputs().some((o: any) => o.agent === "switch-model")).toBe(false);
  });
  test("Switch model is skipped when the Judge found nothing, or only cloud steps follow", async () => {
    const b = fakeRound("none");
    const st = await runChain(chainFile([coder, judge, sw(), coder]), deps(b));
    expect(st.result).toBe("done");
    expect(st.steps.map((s) => s.status)).toEqual(["done", "done", "skipped", "skipped"]);
    rmSync(join(root, ".harness"), { recursive: true });
    const st2 = await runChain(chainFile([coder, sw(), judge]), deps(fakeRound()));
    expect(st2.steps.map((s) => s.status)).toEqual(["done", "skipped", "done"]);
  });
  test("Switch model still happens when a later local step runs after a skipped fix, but not for steps after the next switch", async () => {
    const st = await runChain(chainFile([coder, judge, sw(), coder, { agent: "commit", model: "local" }]), deps(fakeRound("none")));
    expect(st).toMatchObject({ step: 3, result: "waiting" });
    rmSync(join(root, ".harness"), { recursive: true });
    const st2 = await runChain(chainFile([coder, judge, sw(), coder, sw("q6"), coder]), deps(fakeRound("none")));
    expect(st2.steps[2].status).toBe("skipped");
  });
  test("after a failed load the step carries on once the queue starts the runner again", async () => {
    const f = chainFile([coder, sw(), coder]);
    const b = fakeRound();
    await runChain(f, deps(b));
    setState(f, (s) => { s.result = "failed"; Object.assign(s.steps[1], { status: "failed", error: "IQ3 did not load" }); });
    const st = await runChain(f, deps(b));
    expect(st.result).toBe("done");
    expect(st.steps[1].error).toBeUndefined();
  });
  test("whether a Coder is told it can see follows the switched model", async () => {
    const f = chainFile([coder, sw("blind"), coder]);
    put(root, "index.html", "<html></html>"); put(root, "package.json", JSON.stringify({ scripts: { dev: "vite" }, devDependencies: { vite: "5" } }));
    const asked: (string | undefined)[] = [], b = fakeRound();
    const d = { ...deps(b), localSees: (m?: string) => { asked.push(m); return m !== "blind"; } };
    await runChain(f, d); await runChain(f, d);
    expect(new Set(asked)).toEqual(new Set([undefined, "blind"]));
    const [one, two] = b.prompts("coder-local").map((x) => x.text!);
    expect(one).not.toContain("You cannot see pictures");
    expect(two).toContain("You cannot see pictures");
  });

  // 40 % of job time was fix rounds that started without knowing what the Coder before had done (Fable review 2026-12-25).
  test("a Coder fixing review findings also gets the report of the Coder before the reviews, after the findings", async () => {
    const f = chainFile([coder, { agent: "judge", model: "local" }, { agent: "approval" }, { agent: "judge", model: "local" }, coder, { agent: "judge", model: "local" }, coder]);
    let c = 0, j = 0;
    const b = new FakeBackend(root, ({ agent }) => (agent.startsWith("judge") ? `NOTES\n- [major] BUG-${++j}` : `REPORT-${++c} pause key added in ui.js.`));
    await runChain(f, deps(b));
    setState(f, (s) => { (s.steps[2] as any).approved = true; });
    expect((await runChain(f, deps(b))).result).toBe("done");
    const [first, second, third] = b.prompts("coder-local").map((x) => x.text!);
    expect(first).not.toContain("EARLIER CODER");
    expect(second).toContain("REPORT-1");
    expect(second.indexOf("BUG-2")).toBeLessThan(second.indexOf("REPORT-1"));
    expect(third).toContain("REPORT-2");
    expect(third).not.toContain("REPORT-1");
  });

  test("stopped on a step ends the chain stopped", async () => {
    const f = chainFile([coder, approval, coder]);
    const b = new FakeBackend(root, () => "Done.");
    await runChain(f, deps(b));
    setState(f, (s) => { s.steps[1].stopped = true; });
    const st = await runChain(f, deps(b));
    expect(st.result).toBe("stopped");
    expect(b.prompts().length).toBe(1);
  });

  // Plan 2026-12-17-review-report-tool: harness_report decides the count; the text parser is the fallback.
  test("a review's harness_report decides the count and its lines reach the coder", async () => {
    const f = chainFile([{ agent: "judge", model: "local" }, coder]);
    const b = new FakeBackend(root, ({ agent }) => agent.startsWith("judge") ? "**Judge notes**\n\nOne thing, in the report.\n- **Small.** not tagged" : "Fixed.");
    b.reports.set(1, [{ severity: "major", title: "The jump does nothing", where: "src/input.js:12", detail: "Space is not bound." }, { severity: "minor", title: "Typo" }]);
    const st = await runChain(f, deps(b));
    expect(st.steps[0].findings).toBe(1);
    expect(b.prompts("judge-local").length).toBe(1);
    expect(b.prompts("coder-local")[0].text).toContain("- [major] The jump does nothing (src/input.js:12): Space is not bound.");
    expect(b.prompts("coder-local")[0].text).toContain("NOTES (harness_report)");
  });

  test("an empty harness_report is none, whatever the prose says", async () => {
    const f = chainFile([{ agent: "judge", model: "local" }, coder]);
    const b = new FakeBackend(root, ({ agent }) => agent.startsWith("judge") ? "**Judge notes**\n\n- none at all, really\n- **Typo.** minor" : "Fixed.");
    b.reports.set(1, []);
    const st = await runChain(f, deps(b));
    expect(st.steps[0].status).toBe("done");
    expect(st.steps[0].findings).toBe(0);
  });

  test("no report and no NOTES: asked once to call harness_report, then counted", async () => {
    const f = chainFile([{ agent: "judge", model: "local" }, coder]);
    const b = new FakeBackend(root, ({ agent }) => agent.startsWith("judge") ? "Looked through everything." : "Fixed.");
    b.reports.set(2, [{ severity: "critical", title: "Crash on load" }]);
    const st = await runChain(f, deps(b));
    expect(b.prompts("judge-local").length).toBe(2);
    expect(b.prompts("judge-local")[1].text).toContain("harness_report");
    expect(st.steps[0].findings).toBe(1);
    expect(b.prompts("coder-local")[0].text).toContain("- [critical] Crash on load");
  });

  test("quick review without NOTES fails", async () => {
    const f = chainFile([{ agent: "quick-review", model: "local" }, coder]);
    const qb = new FakeBackend(root, () => "Tests pass, looks good.");
    const st = await runChain(f, deps(qb));
    expect(qb.prompts("quick-review-local").length).toBe(2);   // asked once for harness_report
    expect(st.steps[0].status).toBe("failed");
    expect(st.steps[0].error).toMatch(/no findings and no `none`/);
    expect(st.steps[1].status).toBe("pending");
    expect(st.result).toBe("failed");
  });

  // ---- final fix wave ----
  test("judge none with the operator's findings still runs the coder on them", async () => {
    const f = chainFile([{ agent: "judge", model: "local" }, coder], { request: "The jump button does nothing on the second level." });
    const b = new FakeBackend(root, ({ agent }) => (agent.startsWith("judge") ? "NOTES\nnone" : "Fixed the jump button."));
    const st = await runChain(f, deps(b));
    expect(st.steps[0].findings).toBe(0);
    expect(st.steps[1].status).toBe("done");
    expect(b.prompts("coder-local").length).toBe(1);
    expect(b.prompts("coder-local")[0].text).toContain("The jump button does nothing on the second level.");
    expect(st.result).toBe("done");
  });

  test("judge none with no operator text still skips the coder", async () => {
    const f = chainFile([approval, { agent: "judge", model: "local" }, coder], { request: "  " });
    const b = new FakeBackend(root, () => "NOTES\nnone");
    writeFileSync(join(dirname(f), "state.json"), JSON.stringify({ step: 1, steps: [{ status: "pending", sessions: [], approved: true }] }));
    const st = await runChain(f, deps(b));
    expect(st.steps[2].status).toBe("skipped");
    expect(b.prompts("coder-local").length).toBe(0);
  });

  test("a later judge's none skips its coder even when the operator wrote findings", async () => {
    const f = chainFile([{ agent: "judge", model: "local" }, coder, { agent: "judge", model: "local" }, coder], { request: "The score never resets." });
    const b = new FakeBackend(root, ({ agent }) => (agent.startsWith("judge") ? "NOTES\nnone" : "Fixed."));
    const st = await runChain(f, deps(b));
    expect(st.steps.map((s) => s.status)).toEqual(["done", "done", "done", "skipped"]);
  });

  test("a step is not done while its background shell job runs; the turn the result wakes decides (plan 2026-12-15-background-shell-step-end)", async () => {
    class BgBackend extends FakeBackend {
      waits = 0; sleeps = 0;
      override async wait(s: Session) { this.waits++; this.calls.push({ op: "wait", session: s.id }); }
      override async messages(s: Session) {
        if (!this.sessions.get(s.id)?.agent.startsWith("coder")) return super.messages(s, 200);
        const bg = { type: "assistant", content: [{ type: "tool", name: "shell", state: { status: "completed", metadata: { status: "running", shellID: "sh_1" } } }] };
        // The job's result lands after two polls; then the woken turn replaces the reply.
        if (this.sleeps < 2) return [{ type: "assistant", content: [{ type: "text", text: "Waiting on the suite." }] }, bg];
        const sess = this.sessions.get(s.id)!;
        if (sess.replies.at(-1) === "Waiting on the suite.") sess.replies.push("Suite: 296 passed. Done.");
        return [{ type: "assistant", content: [] }, { type: "synthetic", metadata: { shellID: "sh_1" } }, bg];
      }
    }
    const f = chainFile([coder]);
    const b = new BgBackend(root, () => "Waiting on the suite.");
    const st = await runChain(f, { ...deps(b), sleep: async () => { b.sleeps++; } });
    expect(st.steps[0].status).toBe("done");
    expect(b.prompts("coder-local")).toHaveLength(1);          // no extra prompt: OpenCode wakes the session itself
    expect(b.waits).toBeGreaterThanOrEqual(2);                 // the turn the result woke was waited for
    expect(readFileSync(st.steps[0].output!, "utf8")).toContain("Suite: 296 passed. Done.");
  });

  // plan 2026-12-20-chain-job-wait: a job that never ends (a dev server) no longer holds the step for 8 hours.
  class JobBackend extends FakeBackend {
    jobDone = false;                              // the job has reported back (OpenCode's synthetic message)
    endOnStop = true;                             // the agent stops the job when asked
    stops = 0;
    seen: any[] = [];                             // waitingJobs as the state file showed it at each sleep
    override async prompt(s: Session, text: string) {
      if (/still running: `node server\.mjs`/.test(text)) { this.stops++; if (this.endOnStop) this.jobDone = true; }
      return super.prompt(s, text);
    }
    override async messages(s: Session) {
      if (!this.sessions.get(s.id)?.agent.startsWith("coder")) return super.messages(s, 200);
      const bg = { type: "assistant", content: [{ type: "tool", name: "shell", state: { status: "completed", input: { command: "node server.mjs" }, metadata: { status: "running", shellID: "sh_9" } } }] };
      if (this.jobDone) return [{ type: "idle" }, { type: "assistant", content: [] }, { type: "synthetic", metadata: { shellID: "sh_9" } }, bg];
      return [{ type: "idle" }, { type: "assistant", content: [{ type: "text", text: "Done." }] }, bg];
    }
  }
  const clocked = (b: JobBackend, f: string) => {
    let t = 1_000_000;
    return { ...deps(b), now: () => t, sleep: async (ms: number) => { t += ms; b.seen.push((JSON.parse(readFileSync(join(dirname(f), "state.json"), "utf8")) as any).steps[0].waitingJobs ?? null); } };
  };

  test("a background job still running 3 minutes after the turn ended gets one turn asking to stop it (plan 2026-12-20-chain-job-wait)", async () => {
    const f = chainFile([coder]);
    const b = new JobBackend(root, ({ text }) => (/still running/.test(text) ? "Stopped the server." : "Done."));
    const st = await runChain(f, clocked(b, f));
    expect(st.steps[0].status).toBe("done");
    const p = b.prompts("coder-local");
    expect(p).toHaveLength(2);
    expect(p[1].text).toContain("still running: `node server.mjs`");
    expect(p[1].text).toContain("If one is a result you are waiting for, say so and leave it running.");
    const sleptMs = b.seen.length * 5_000;
    expect(sleptMs).toBeGreaterThanOrEqual(3 * 60_000);       // not before the limit
    expect(sleptMs).toBeLessThan(4 * 60_000);                  // and not long after it
    const turns = readFileSync(join(dirname(f), "turns.jsonl"), "utf8");
    expect(turns).toContain('"jobsAsked":["node server.mjs"]');
  });

  test("the step's report survives the question about a leftover job: the next step reads both (RidgeRun job mxy0i5dxj509)", async () => {
    const f = chainFile([coder, { agent: "quick-review", model: "opus" }]);
    const b = new JobBackend(root, ({ text }) => (/still running/.test(text) ? "Stopped the server." : "Fixed the pile-up in src/ai.js."));
    const st = await runChain(f, clocked(b, f));
    const out = readFileSync(st.steps[0].output!, "utf8");
    expect(out).toContain("Fixed the pile-up in src/ai.js.");
    expect(out.indexOf("Fixed the pile-up")).toBeLessThan(out.indexOf("Stopped the server."));
  });

  test("while it waits on a job the step says so in its state, and clears it when it moves on (plan 2026-12-20-chain-stall-alert)", async () => {
    const f = chainFile([coder]);
    const b = new JobBackend(root, ({ text }) => (/still running/.test(text) ? "Stopped the server." : "Done."));
    const st = await runChain(f, clocked(b, f));
    const w = b.seen.find((x) => x);
    expect(w.commands).toEqual(["node server.mjs"]);
    expect(typeof w.since).toBe("number");
    expect((st.steps[0] as any).waitingJobs).toBeUndefined();
  });

  test("a job the agent says it is waiting for is waited on, and not asked about again (plan 2026-12-20-chain-job-wait)", async () => {
    const f = chainFile([coder]);
    const b = new JobBackend(root, ({ text }) => (/still running/.test(text) ? "Leaving it: that is the 25-minute suite I am waiting for." : "Done."));
    b.endOnStop = false;
    const d = clocked(b, f);
    const sleep = d.sleep;
    d.sleep = async (ms: number) => { await sleep(ms); if (b.seen.length === 600) b.jobDone = true; };   // the suite ends 50 min in
    const st = await runChain(f, d);
    expect(st.steps[0].status).toBe("done");
    expect(b.stops).toBe(1);
    expect(b.prompts("coder-local")).toHaveLength(2);
    expect(b.seen.length).toBeGreaterThanOrEqual(600);
  });

  test("a job still running at the turn deadline is named in the step's output (plan 2026-12-20-chain-job-wait)", async () => {
    const f = chainFile([coder]);
    const b = new JobBackend(root, ({ text }) => (/still running/.test(text) ? "Keeping it running." : "Done."));
    b.endOnStop = false;
    const st = await runChain(f, clocked(b, f));
    expect(st.steps[0].status).toBe("done");
    expect(b.stops).toBe(1);
    expect(readFileSync(st.steps[0].output!, "utf8")).toContain("Still running when the step ended: `node server.mjs`");
  });

  test("an Investigate first gets the reported bugs as the operator's findings; its Coder fixes from the report (plan 2026-12-15-investigate-agent)", async () => {
    const f = chainFile([{ agent: "investigate", model: "local" }, coder], { request: "Villagers stall on hills." });
    const report = "## Bug 1: villagers stall\n- Suggested fix: entities.js:340\n\nNOTES\n- [minor] villagers stall: re-route wait -> slide (entities.js:340)";
    const b = new FakeBackend(root, ({ agent }) => (agent.startsWith("investigate") ? report : "Fixed."));
    const st = await runChain(f, deps(b));
    expect(st.steps.map((s) => s.status)).toEqual(["done", "done"]);
    const inv = b.prompts("investigate-local")[0].text!;
    expect(inv).toContain("Operator's findings");
    expect(inv).toContain("Villagers stall on hills.");
    const c = b.prompts("coder-local")[0].text!;
    expect(c).toContain("Villagers stall on hills.");
    expect(c).toContain("Suggested fix: entities.js:340");
  });

  test("a cloud Investigate reads the code itself: no judge pack is built", async () => {
    const f = chainFile([{ agent: "investigate", model: "opus" }, coder], { request: "The score never resets." });
    const b = new FakeBackend(root, ({ agent }) => (agent.startsWith("investigate") ? "NOTES\n- [major] score: no reset -> reset in restart (game.js:9)" : "Fixed."));
    const st = await runChain(f, deps(b));
    expect(st.steps.map((s) => s.status)).toEqual(["done", "done"]);
    expect(spawns.some((a) => a.join(" ").includes("judge_pack.ps1"))).toBe(false);
    expect(b.prompts("investigate-opus")[0].text).toContain("The score never resets.");
  });

  test("a judge first gets the operator's text labelled as their findings, not as the spec", async () => {
    const f = chainFile([{ agent: "judge", model: "local" }, coder], { request: "The pause menu overlaps the score." });
    const b = new FakeBackend(root, ({ agent }) => (agent.startsWith("judge") ? "NOTES\n- [major] the menu overlaps (ui.js:3)" : "Fixed."));
    await runChain(f, deps(b));
    const j = b.prompts("judge-local")[0].text!;
    expect(j).toContain("Operator's findings");
    expect(j).toContain("The pause menu overlaps the score.");
    expect(j).not.toContain("SPEC (the request):\nThe pause menu overlaps the score.");
    expect(b.prompts("coder-local")[0].text).toContain("Operator's findings");
  });

  test("a cloud judge first gets the operator's findings in its message, not packed as the spec", async () => {
    const f = chainFile([{ agent: "judge", model: "deepseek" }, coder], { request: "The pause menu overlaps the score." });
    onSpawn = (argv) => { const m = argv.join(" ").match(/-Out '([^']+)'/); if (m) writeFileSync(m[1], "PACK"); return 0; };
    const b = new FakeBackend(root, () => "NOTES\nnone");
    await runChain(f, deps(b));
    const cmd = spawns.find((a) => a.join(" ").includes("judge_pack.ps1"))!.join(" ");
    expect(cmd).not.toContain("request.md");
    const j = b.prompts("judge-deepseek")[0].text!;
    expect(j).toContain("Operator's findings");
    expect(j).toContain("The pause menu overlaps the score.");
  });

  test("a cloud judge after a coder still packs the request as the spec", async () => {
    const f = chainFile([coder, { agent: "judge", model: "deepseek" }, coder]);
    onSpawn = (argv) => { const m = argv.join(" ").match(/-Out '([^']+)'/); if (m) writeFileSync(m[1], "PACK"); return 0; };
    const b = new FakeBackend(root, ({ agent }) => (agent.startsWith("judge") ? "NOTES\nnone" : "Built."));
    await runChain(f, deps(b));
    expect(spawns.find((a) => a.join(" ").includes("judge_pack.ps1"))!.join(" ")).toContain("request.md");
    expect(b.prompts("judge-deepseek")[0].text).not.toContain("Operator's findings");
  });

  // plan 2026-12-16-step-cap-recovery: OpenCode ends a capped run on an assistant message (anomalyco/opencode#56250)
  const PREFILL = { type: "provider.invalid-request", message: "This model does not support assistant message prefill. The conversation must end with a user message." };
  const capped = (b: FakeBackend, failOn: (n: number) => boolean) => {
    const lt = b.lastTurn.bind(b);
    b.lastTurn = async (s) => (failOn(b.prompts().length) ? { ...(await lt(s)), text: "", finish: "error", error: PREFILL } : lt(s));
  };
  test("a step that errors at its step cap is asked once, in the same session, for its findings", async () => {
    const b = new FakeBackend(root, () => "NOTES\n- [major] INV-1 the monk is never registered");
    b.turnSteps = [500];
    capped(b, (n) => n === 1);
    const st = await runChain(chainFile([{ agent: "investigate", model: "opus" }]), deps(b));
    expect(st.steps[0].status).toBe("done");
    expect(st.steps[0].findings).toBe(1);
    const ps = b.prompts();
    expect(ps.length).toBe(2);
    expect(ps[1].session).toBe(ps[0].session);
    expect(ps[1].text).toContain("step limit");
    expect(ps[1].text).toContain("no more tools");
  });

  test("a second error at the cap fails the step", async () => {
    const b = new FakeBackend(root, () => "");
    b.turnSteps = [500, 500];
    capped(b, () => true);
    const st = await runChain(chainFile([{ agent: "investigate", model: "opus" }]), deps(b));
    expect(st.steps[0].status).toBe("failed");
    expect(st.steps[0].error).toContain("prefill");
    expect(b.prompts().length).toBe(2);
  });

  test("the same error below the cap fails at once", async () => {
    const b = new FakeBackend(root, () => "");
    b.turnSteps = [3];
    capped(b, () => true);
    const st = await runChain(chainFile([{ agent: "investigate", model: "opus" }]), deps(b));
    expect(st.steps[0].status).toBe("failed");
    expect(b.prompts().length).toBe(1);
  });

  test("a turn ending in a model error fails the step at once; retry starts a fresh session", async () => {
    const f = chainFile([{ agent: "research", model: "deepseek" }]);
    const b = new FakeBackend(root, () => "");
    const lt = b.lastTurn.bind(b);
    b.lastTurn = async (s) => ({ ...(await lt(s)), finish: "error", error: { type: "APIError", message: "Insufficient credits (402)" } });
    let st = await runChain(f, deps(b));
    expect(st.steps[0].status).toBe("failed");
    expect(st.steps[0].error).toBe("model error: Insufficient credits (402)");
    expect(st.result).toBe("failed");
    expect(b.prompts().length).toBe(1);
    const b2 = new FakeBackend(root, () => "The answer.");
    st = await runChain(f, deps(b2));
    expect(st.steps[0].status).toBe("done");
    expect(b2.calls.filter((c) => c.op === "create").length).toBe(1);
    expect(st.steps[0].sessions.length).toBe(2);
  });

  test("a context overflow is not a model error", async () => {
    const f = chainFile([coder]);
    const b = new FakeBackend(root, () => (b.prompts().length === 1 ? "" : "Built it."));
    const lt = b.lastTurn.bind(b);
    b.lastTurn = async (s) => {
      const t = await lt(s);
      return b.prompts().length === 1 ? { ...t, finish: "error", error: { type: "ContextOverflowError", message: "too long" }, overflow: true } : t;
    };
    const st = await runChain(f, deps(b));
    expect(st.steps[0].status).toBe("done");
    expect(b.prompts().map((p) => p.text)[1]).toBe("continue");
  });

  test("the plan of record falls back to the newest build plan in .harness/runs", async () => {
    const t0 = new Date("2026-12-10T12:00:00"), t1 = new Date("2026-12-11T12:00:00");
    put(root, ".harness/plans/old/plan.md", "# Old");
    put(root, ".harness/plans/old/plan.json", JSON.stringify({ summary: "s", requirements: [], tasks: [{ id: "OLD", goal: "Old task", done_when: "x" }] }));
    put(root, ".harness/runs/run-2/plan.md", "# Build plan");
    put(root, ".harness/runs/run-2/plan.json", JSON.stringify({ summary: "s", requirements: [], tasks: [{ id: "NEW", goal: "New task", done_when: "y" }] }));
    put(root, ".harness/runs/run-3/plan.md", "# No json beside it");
    const { utimesSync } = await import("node:fs");
    utimesSync(join(root, ".harness/plans/old/plan.json"), t0, t0);
    utimesSync(join(root, ".harness/runs/run-2/plan.json"), t1, t1);
    const f = chainFile([{ agent: "task-coder", model: "local" }]);
    const b = new FakeBackend(root, () => "Done.");
    const st = await runChain(f, deps(b));
    expect(st.planOfRecord).toBe(join(root, ".harness/runs/run-2/plan.md"));
    expect(b.prompts()[0].text).toContain("TASK NEW");
  });

  test("a build plan newer than every listed plan is the plan of record", async () => {
    put(root, ".harness/chains/old/1-planner.md", "# Listed plan");
    writeFileSync(join(root, ".harness", "outputs.json"), JSON.stringify([{ id: "old-1", label: "Plan v1", kind: "plan", task: "old", step: 1, agent: "planner", model: "local", at: "2026-12-01T10:00:00.000Z", path: join(root, ".harness/chains/old/1-planner.md") }]));
    put(root, ".harness/runs/run-9/plan.md", "# Build plan");
    put(root, ".harness/runs/run-9/plan.json", JSON.stringify({ summary: "s", requirements: [], tasks: [] }));
    const f = chainFile([coder]);
    const st = await runChain(f, deps(new FakeBackend(root, () => "Done.")));
    expect(st.planOfRecord).toBe(join(root, ".harness/runs/run-9/plan.md"));
  });

  // plan 2026-12-15-judge-own-request: a borrowed project plan is not the spec of a chain with its own request.
  const projectPlan = () => {
    put(root, ".harness/runs/run-5/plan.md", "# Rendering plan");
    put(root, ".harness/runs/run-5/plan.json", JSON.stringify({ summary: "s", requirements: [{ id: "R1", priority: "must", text: "Shadows everywhere." }], tasks: [] }));
  };
  // Operator 2026-12-23: the local Judge is the cloud Judge on another model: the same pack, prompt, tools and cap.
  test("a local judge reads the same pack as a cloud judge: the chain's own request as the spec, the Coder's report as notes", async () => {
    projectPlan();
    const ask = async (model: "local" | "deepseek") => {
      spawns = [];
      const f = chainFile([coder, { agent: "judge", model }, coder], { request: "Add a pause key." });
      rmSync(join(dirname(f), "state.json"), { force: true });
      const b = new FakeBackend(root, ({ agent }) => (agent.startsWith("judge") ? "NOTES\nnone" : "Pause key added in ui.js."));
      await runChain(f, deps(b));
      return { cmd: packCmd(), notes: readFileSync(join(dirname(f), "2-judge.notes.md"), "utf8"), text: b.prompts(`judge-${model}`)[0].text! };
    };
    const local = await ask("local");
    expect(local).toEqual(await ask("deepseek"));
    expect(local.text).toContain("PACK:\nPACK");
    expect(local.cmd).toContain("request.md");
    expect(local.cmd).not.toContain("run-5");
    expect(local.notes).toContain("Pause key added in ui.js.");
    expect(local.notes).toContain("Changed files:");
  });
  test("a later local judge gets the earlier findings, not the Coder's report", async () => {
    const f = chainFile([coder, { agent: "judge", model: "local" }, { agent: "judge", model: "local" }, coder], { request: "Add a pause key." });
    let n = 0;
    const b = new FakeBackend(root, ({ agent }) => (agent.startsWith("judge") ? (n++ ? "NOTES\nnone" : "NOTES\n- [major] pause does nothing (ui.js:3)") : "Pause key added in ui.js."));
    await runChain(f, deps(b));
    expect(packCmd(0)).toContain("-Notes");
    expect(packCmd(1)).not.toContain("-Notes");
    expect(b.prompts("judge-local")[1].text!.split("pause does nothing (ui.js:3)")).toHaveLength(2);   // once, as an earlier finding
  });
  test("a cloud judge in a chain with no planner packs only the request as the spec", async () => {
    projectPlan();
    const f = chainFile([coder, { agent: "judge", model: "deepseek" }, coder], { request: "Make the tests runnable by stage." });
    onSpawn = (argv) => { const m = argv.join(" ").match(/-Out '([^']+)'/); if (m) writeFileSync(m[1], "PACK"); return 0; };
    const b = new FakeBackend(root, ({ agent }) => (agent.startsWith("judge") ? "NOTES\nnone" : "Built."));
    await runChain(f, deps(b));
    const cmd = spawns.find((a) => a.join(" ").includes("judge_pack.ps1"))!.join(" ");
    expect(cmd).toContain("request.md");
    expect(cmd).not.toContain("run-5");
  });
  test("a judge that opens the chain still checks the project's latest plan", async () => {
    projectPlan();
    const f = chainFile([{ agent: "judge", model: "local" }, coder], { request: "The pause menu overlaps the score." });
    const b = new FakeBackend(root, ({ agent }) => (agent.startsWith("judge") ? "NOTES\nnone" : "Fixed."));
    await runChain(f, deps(b));
    expect(packCmd()).toContain("run-5");
  });

  // plan 2026-12-15-judge-carried-request: a plan this chain did not make can be older than the operator's later
  // requests (mxoexgjevlgo judged a raid retune against the older balance plan and its Coder reverted it).
  const T0 = Date.parse("2026-12-15T06:00:00Z") / 1000;   // seconds, for utimesSync
  const at = (p: string, minutes: number) => utimesSync(join(root, p), T0 + minutes * 60, T0 + minutes * 60);
  /** A finished (or failed) earlier chain t<n>, its chain.json stamped `minutes` after T0. Returns its Coder output. */
  const pastChain = (task: string, request: string, minutes: number, o: { done?: boolean; input?: string } = {}) => {
    put(root, `.harness/chains/${task}/chain.json`, JSON.stringify({ task, dir: root, request, images: [], steps: [coder], ...(o.input ? { input: o.input } : {}) }));
    put(root, `.harness/chains/${task}/state.json`, JSON.stringify({ step: 1, steps: [{ status: o.done === false ? "failed" : "done", sessions: [] }] }));
    put(root, `.harness/chains/${task}/1-coder.md`, `Done: ${request}`);
    at(`.harness/chains/${task}/chain.json`, minutes);
    return join(root, `.harness/chains/${task}/1-coder.md`);
  };
  /** The old project plan at T0 + 0, a later retune chain at +10, and this chain at +20. */
  const history = () => {
    projectPlan(); at(".harness/runs/run-5/plan.md", 0);
    return pastChain("t0", "Retune the raids: waveSizes [4, 6, 8].", 10);
  };
  const run = async (steps: Step[], over: Partial<ChainFile>, reply: (agent: string) => string) => {
    const f = chainFile(steps, over); at(".harness/chains/t1/chain.json", 20);
    const b = new FakeBackend(root, ({ agent }) => reply(agent));
    await runChain(f, deps(b));
    return { f, b };
  };
  const judgeReply = (agent: string) => (agent.startsWith("judge") ? "NOTES\n- [major] seen: something" : "Fixed.");
  const NEWER = "Operator requests newer than the plan of record";

  test("1. a judge checking another chain's output gets that chain's request as newer than the plan, and so does its Coder", async () => {
    const input = history();
    const { b } = await run([{ agent: "judge", model: "local" }, coder], { request: "Check the last round's config changes.", input }, judgeReply);
    for (const who of ["judge-local", "coder-local"]) {
      const t = b.prompts(who)[0].text!;
      expect(t).toContain(`${NEWER} (oldest first). Where one differs from the plan, the request wins`);
      expect(t).toContain("Chain t0 (the input came from this chain):\nRetune the raids: waveSizes [4, 6, 8].");
    }
  });
  test("1b. a cloud judge packs the newer requests first in the spec", async () => {
    const input = history();
    onSpawn = (argv) => { const m = argv.join(" ").match(/-Out '([^']+)'/); if (m) writeFileSync(m[1], "PACK"); return 0; };
    const { f, b } = await run([{ agent: "judge", model: "deepseek" }, coder], { request: "Check the last round's config changes.", input }, (a) => (a.startsWith("judge") ? "NOTES\nnone" : "Fixed."));
    expect(spawns.find((a) => a.join(" ").includes("judge_pack.ps1"))!.join(" ")).toMatch(/-Spec @\('[^']*newer-requests\.md'/);
    expect(readFileSync(join(dirname(f), "newer-requests.md"), "utf8")).toContain("Retune the raids: waveSizes [4, 6, 8].");
    expect(b.prompts("judge-deepseek")[0].text).toContain(NEWER);
  });
  test("2. a judge opening a chain with no input still sees requests made after the borrowed plan", async () => {
    history();
    const { b } = await run([{ agent: "judge", model: "local" }, coder], { request: "The raids feel off." }, judgeReply);
    const j = b.prompts("judge-local")[0].text!;
    expect(packCmd()).toContain("run-5");          // the borrowed plan is still there
    expect(j).toContain("Chain t0:\nRetune the raids: waveSizes [4, 6, 8].");
  });
  test("3. a plain Coder chain pointed at a borrowed plan also gets the newer requests", async () => {
    history();
    const { b } = await run([coder], { request: "Make the boss a bit bigger." }, () => "Done.");
    const t = b.prompts("coder-local")[0].text!;
    expect(t).toContain("Plan of record:");
    expect(t).toContain("Chain t0:\nRetune the raids: waveSizes [4, 6, 8].");
  });
  test("4. two hops: a check of a check still reaches the original request", async () => {
    projectPlan(); at(".harness/runs/run-5/plan.md", 30);                // a plan newer than both earlier chains
    const c0 = pastChain("t7", "Retune the raids: waveSizes [4, 6, 8].", 5);
    const c1 = pastChain("t8", "Check it.", 8, { input: c0 });
    const { b } = await run([{ agent: "judge", model: "local" }, coder], { request: "Check that check.", input: c1 }, judgeReply);
    const j = b.prompts("judge-local")[0].text!;
    expect(j).toContain("Chain t7:\nRetune the raids");
    expect(j).toContain("Chain t8 (the input came from this chain):\nCheck it.");
  });
  test("5. chains from before the plan, failed chains and later chains are left out", async () => {
    history();
    pastChain("t2", "Old request before the plan.", -5);
    pastChain("t3", "A chain that failed.", 12, { done: false });
    pastChain("t4", "Queued after this chain.", 25);
    const { b } = await run([coder], { request: "Small fix." }, () => "Done.");
    const t = b.prompts("coder-local")[0].text!;
    expect(t).toContain("Chain t0:");
    for (const x of ["t2", "t3", "t4"]) expect(t).not.toContain(`Chain ${x}`);
  });
  test("6. a chain whose own Planner made the plan gets no newer requests", async () => {
    history();
    onSpawn = fakePlanner;
    const f = chainFile([{ agent: "planner", model: "opus" }, coder]); at(".harness/chains/t1/chain.json", 20);
    const b = new FakeBackend(root, () => "Built.");
    await runChain(f, deps(b));
    expect(b.prompts("coder-local")[0].text).not.toContain(NEWER);
  });
  // mxpxvohcduhi: a fresh-start Planner got two earlier bug chains' requests and the last chain's plan, and planned
  // that bug fix again (operator 2026-12-16: "These chain should not be part of the planner as it was a start new").
  test("8. a Planner opening a chain with no input gets only the request: no earlier chains, no borrowed plan", async () => {
    history();
    onSpawn = fakePlanner;
    const f = chainFile([{ agent: "planner", model: "opus" }, coder]); at(".harness/chains/t1/chain.json", 20);
    await runChain(f, deps(new FakeBackend(root, () => "Built.")));
    const t = readFileSync(join(dirname(f), "1-planner.request.md"), "utf8");
    expect(t).toBe("Build a counter page.");
  });
  test("9. a Planner continuing another chain's output still gets that plan and the newer requests", async () => {
    const input = history();
    onSpawn = fakePlanner;
    const f = chainFile([{ agent: "planner", model: "opus" }, coder], { input }); at(".harness/chains/t1/chain.json", 20);
    await runChain(f, deps(new FakeBackend(root, () => "Built.")));
    const t = readFileSync(join(dirname(f), "1-planner.request.md"), "utf8");
    expect(t).toContain("Plan of record:");
    expect(t).toContain("Chain t0 (the input came from this chain):");
  });
  test("7. an input that is not a chain's output adds nothing on its own", async () => {
    put(root, "notes/bugs.md", "The score never resets.");
    const { b } = await run([coder], { input: join(root, "notes/bugs.md") }, () => "Done.");
    expect(b.prompts("coder-local")[0].text).not.toContain(NEWER);
  });

  test("turns.jsonl records token counts, the peak context and a shortened conversation; no temp files left behind", async () => {
    const f = chainFile([coder, coder]);
    const b = new FakeBackend(root, () => "Done.");
    b.compactedTurns.add(2);
    await runChain(f, deps(b));
    const lines = readFileSync(join(dirname(f), "turns.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l)).filter((l) => l.turn);
    expect(lines.map((l) => [l.context, l.compacted])).toEqual([[90, undefined], [90, true]]);
    const line = JSON.parse(readFileSync(join(dirname(f), "turns.jsonl"), "utf8").trim().split("\n")[0]);
    expect(line).toMatchObject({ input: 100, out: 10, reasoning: 0 });
    const { readdirSync } = await import("node:fs");
    expect(readdirSync(dirname(f)).some((x) => x.endsWith(".tmp"))).toBe(false);
    expect(readdirSync(join(root, ".harness")).some((x) => x.endsWith(".tmp"))).toBe(false);
  });
});

// Coder steps get the project's build guide (plan 2026-12-16-coder-build-guide).
describe("build guide", () => {
  let guides: string;
  beforeEach(() => {
    guides = mkdtempSync(join(tmpdir(), "guides-"));
    writeFileSync(join(guides, "game.md"), "# Guide: game\n\n## Build (worker)\n\n- Time: scale by frame time.\n\n## Check (judge)\n\n- Play it.\n");
  });
  afterEach(() => rmSync(guides, { recursive: true, force: true }));
  const gdeps = (b: Backend) => ({ ...deps(b), guidesDir: guides });

  test("a Coder's first message carries the Build part of the project's guide, not the Check part", async () => {
    put(root, ".harness/project.json", JSON.stringify({ kind: "game" }));
    const b = new FakeBackend(root, () => "Done.");
    await runChain(chainFile([coder]), gdeps(b));
    const first = b.prompts()[0].text!;
    expect(first).toContain("BUILD GUIDE (opencode/guides/game.md, Build part; follow it):");
    expect(first).toContain("- Time: scale by frame time.");
    expect(first).not.toContain("Play it.");
    expect(first).toContain("Build a counter page.");
  });

  test("a Quick Review gets no guide", async () => {
    put(root, ".harness/project.json", JSON.stringify({ kind: "game" }));
    const b = new FakeBackend(root, () => "NOTES\nnone");
    await runChain(chainFile([{ agent: "quick-review", model: "local" }]), gdeps(b));
    expect(b.prompts()[0].text).not.toContain("BUILD GUIDE");
    expect(b.prompts()[0].text).not.toContain("CHECK GUIDE");
  });

  // plan 2026-12-16-guides-for-all-agents: a Planner step's kind becomes the project's project.json
  const planWithKind = (kind: string) => (argv: string[]) => {
    const out = arg(argv, "--out");
    mkdirSync(out, { recursive: true });
    writeFileSync(join(out, "plan.json"), JSON.stringify({ summary: "A game.", requirements: [], tasks: [] }));
    writeFileSync(join(out, "plan.md"), "# Plan\nA game.\n");
    writeFileSync(join(out, "scope.json"), JSON.stringify({ scope: { goal: "g", domain: "d", domain_slug: "d", kind, features: [], questions: [] } }));
    return 0;
  };
  test("a Planner step's kind becomes project.json, and the Coder after it gets the Build part", async () => {
    rmSync(join(root, ".harness", "project.json"), { force: true });
    onSpawn = planWithKind("game");
    const b = new FakeBackend(root, () => "Done.");
    const st = await runChain(chainFile([{ agent: "planner", model: "opus" }, coder]), gdeps(b));
    expect(st.result).toBe("done");
    expect(JSON.parse(readFileSync(join(root, ".harness", "project.json"), "utf8"))).toEqual({ kind: "game" });
    expect(b.prompts()[0].text).toContain("BUILD GUIDE (opencode/guides/game.md, Build part; follow it):");
  });

  test("a Planner step never replaces the project's own project.json, and writes none for a kind with no guide", async () => {
    put(root, ".harness/project.json", JSON.stringify({ kind: "web" }));
    onSpawn = planWithKind("game");
    await runChain(chainFile([{ agent: "planner", model: "opus" }, coder]), gdeps(new FakeBackend(root, () => "Done.")));
    expect(JSON.parse(readFileSync(join(root, ".harness", "project.json"), "utf8"))).toEqual({ kind: "web" });
    rmSync(join(root, ".harness"), { recursive: true, force: true });
    onSpawn = planWithKind("none");
    await runChain(chainFile([{ agent: "planner", model: "opus" }, coder]), gdeps(new FakeBackend(root, () => "Done.")));
    expect(existsSync(join(root, ".harness", "project.json"))).toBe(false);
  });

  // Every Judge reads code only (operator 2026-12-23), so no play-test guide.
  test("a local Judge gets no guide", async () => {
    put(root, ".harness/project.json", JSON.stringify({ kind: "game" }));
    const b = new FakeBackend(root, () => "NOTES\nnone");
    await runChain(chainFile([{ agent: "judge", model: "local" }]), gdeps(b));
    const first = b.prompts()[0].text!;
    expect(first).toContain("PACK:");
    expect(first).not.toContain("CHECK GUIDE");
    expect(first).not.toContain("BUILD GUIDE");
  });

  // Operator 2026-12-16: the Check part (a full play-test) widens an investigation of the reported bugs.
  test("an Investigate step gets no guide, local or cloud", async () => {
    put(root, ".harness/project.json", JSON.stringify({ kind: "game" }));
    for (const model of ["local", "opus"] as const) {
      rmSync(join(root, ".harness", "chains"), { recursive: true, force: true });
      const b = new FakeBackend(root, () => "NOTES\nnone");
      await runChain(chainFile([{ agent: "investigate", model }]), gdeps(b));
      const first = b.prompts()[0].text!;
      expect(first).not.toContain("CHECK GUIDE");
      expect(first).not.toContain("BUILD GUIDE");
    }
  });

  test("no project.json, an unknown kind or a broken file give no guide", async () => {
    for (const body of [null, JSON.stringify({ kind: "spaceship" }), "{not json", JSON.stringify({ kind: "../agents" })]) {
      if (body === null) rmSync(join(root, ".harness", "project.json"), { force: true }); else put(root, ".harness/project.json", body);
      rmSync(join(root, ".harness", "chains"), { recursive: true, force: true });
      const b = new FakeBackend(root, () => "Done.");
      const st = await runChain(chainFile([coder]), gdeps(b));
      expect(st.result).toBe("done");
      expect(b.prompts()[0].text).not.toContain("BUILD GUIDE");
    }
  });

  test("a Task Coder gets the guide too", async () => {
    put(root, ".harness/project.json", JSON.stringify({ kind: "game" }));
    put(root, ".harness/plans/2026-12-12/plan.json", JSON.stringify({ summary: "s", requirements: [], tasks: [{ id: "t1", goal: "Make the page", done_when: "page exists" }] }));
    put(root, ".harness/plans/2026-12-12/plan.md", "# Plan");
    const b = new FakeBackend(root, () => "Finished.");
    await runChain(chainFile([{ agent: "task-coder", model: "local" }]), gdeps(b));
    expect(b.prompts()[0].text).toContain("- Time: scale by frame time.");
  });
});

// Operator 2026-12-22: Coders opened about 9 code files before their first edit and changed about 5 of them.
describe("repo map for Coders", () => {
  const MAP = "REPO MAP";
  const plan = () => {
    put(root, ".harness/plans/2026-12-12/plan.json", JSON.stringify({ summary: "s", requirements: [], tasks: [{ id: "t1", goal: "Make the page", done_when: "page exists" }] }));
    put(root, ".harness/plans/2026-12-12/plan.md", "# Plan");
  };

  test("a Coder's and a Task Coder's first message carry the project's map", async () => {
    put(root, "src/car.js", "export function buildCar(def) {}\nfunction addWheels() {}\n");
    plan();
    for (const agent of ["coder", "task-coder"] as const) {
      rmSync(join(root, ".harness", "chains"), { recursive: true, force: true });
      const b = new FakeBackend(root, () => "Done.");
      await runChain(chainFile([{ agent, model: "local" }]), deps(b));
      const first = b.prompts()[0].text!;
      expect(first).toContain(MAP);
      expect(first).toContain("src/car.js: buildCar, addWheels");
    }
  });

  test("the map is the project as the step finds it: a later Coder sees the files an earlier one made", async () => {
    const b = new FakeBackend(root, ({ root }) => { put(root, "src/late.js", "export function late() {}\n"); return "Done."; });
    await runChain(chainFile([coder, coder]), deps(b));
    expect(b.prompts()[0].text).not.toContain(MAP);          // an empty project has no map
    expect(b.prompts()[1].text).toContain("src/late.js: late");
  });

  test("a Quick Review gets no map", async () => {
    put(root, "src/car.js", "export function buildCar(def) {}\n");
    const b = new FakeBackend(root, () => "NOTES\nnone");
    await runChain(chainFile([{ agent: "quick-review", model: "local" }]), deps(b));
    expect(b.prompts()[0].text).not.toContain(MAP);
  });
});

// plan 2026-12-21-plodder-public-plan, Task 2: what an agent turn changes in the harness checkout is put back.
describe("harness guard", () => {
  let hroot: string;
  const hgit = (...a: string[]) => { const r = realGit(a, hroot); if (r.code) throw new Error(r.err); return r.out; };
  beforeEach(() => {
    hroot = mkdtempSync(join(tmpdir(), "chain-harness-"));
    hgit("init", "-q"); hgit("config", "user.email", "t@example.com"); hgit("config", "user.name", "t");
    put(hroot, "acceptance/shots.cjs", "v1\n");
    hgit("add", "-A"); hgit("commit", "-q", "-m", "base");
  });
  afterEach(() => rmSync(hroot, { recursive: true, force: true }));
  const gd = (b: Backend) => ({ ...deps(b), harnessRoot: hroot });
  const lines = (f: string) => readFileSync(join(dirname(f), "turns.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));

  test("a coder turn's edit to a harness file is put back, the agent's version kept, and the step still ends", async () => {
    const b = new FakeBackend(root, ({ agent }) => { if (agent === "coder-local") put(hroot, "acceptance/shots.cjs", "agent\n"); return "Done."; });
    const f = chainFile([coder]);
    const st = await runChain(f, gd(b));
    expect(st.result).toBe("done");
    expect(readFileSync(join(hroot, "acceptance/shots.cjs"), "utf8")).toBe("v1\n");
    const hit = lines(f).find((l) => l.harnessRestored);
    expect(hit.harnessRestored).toEqual(["acceptance/shots.cjs"]);
    expect(readFileSync(join(hit.evidence, "files", "acceptance/shots.cjs"), "utf8")).toBe("agent\n");
    expect(stateOf(f).steps[0].harnessSnap).toBeUndefined();
  });

  test("off without a harness root (tests, tools), and off when the project is the harness itself", async () => {
    const edit = ({ agent }: { agent: string }) => { if (agent === "coder-local") put(hroot, "acceptance/shots.cjs", "agent\n"); return "Done."; };
    await runChain(chainFile([coder]), deps(new FakeBackend(root, edit)));
    expect(readFileSync(join(hroot, "acceptance/shots.cjs"), "utf8")).toBe("agent\n");
    hgit("checkout", "--", "acceptance/shots.cjs");
    rmSync(join(root, ".harness"), { recursive: true, force: true });   // a fresh chain, aimed at the harness itself
    const st = await runChain(chainFile([coder], { dir: hroot }), gd(new FakeBackend(hroot, edit)));
    expect(st.result).toBe("done");
    expect(readFileSync(join(hroot, "acceptance/shots.cjs"), "utf8")).toBe("agent\n");
  });

  test("a restart drops the in-flight turn's snapshot (a fix made while the chain was down must survive) and says what differs", async () => {
    const b1 = new FakeBackend(root, () => "Done.");
    const f = chainFile([coder]);
    await runChain(f, gd(b1));
    setState(f, (s) => { const x = s.steps[0] as any; x.status = "running"; x.sent = true; x.ended = false; x.turns = 0; x.harnessSnap = { head: hgit("rev-parse", "HEAD").trim(), dirty: {}, watched: {}, untracked: [] }; s.step = 1; delete (s as any).result; });
    put(hroot, "acceptance/shots.cjs", "hot-fix\n");
    const b2 = new FakeBackend(root, () => "Done.");
    b2.sessions.set("s1", { agent: "coder-local", title: "t", replies: ["Done."] });
    const said: string[] = []; const log = console.log; console.log = (x: string) => { said.push(String(x)); };
    try { await runChain(f, gd(b2)); } finally { console.log = log; }
    expect(readFileSync(join(hroot, "acceptance/shots.cjs"), "utf8")).toBe("hot-fix\n");
    expect(said.some((l) => l.includes("differ from git at chain start") && l.includes("acceptance/shots.cjs"))).toBe(true);
  });

  test("a guard that throws never fails the chain", async () => {
    const b = new FakeBackend(root, () => "Done.");
    const st = await runChain(chainFile([coder]), { ...gd(b), git: () => { throw new Error("EBUSY"); } });
    expect(st.result).toBe("done");
  });

  test("a shot taker's harness edit is put back and the review is told its pictures may come from changed files", async () => {
    put(root, "index.html", "<canvas></canvas>"); put(root, ".harness/shots.json", JSON.stringify({ views: [{ name: "top" }] }));
    const b = new FakeBackend(root, ({ agent, text }) => {
      if (agent === "coder-local" && text.includes("Take exactly these views")) { put(hroot, "acceptance/shots.cjs", "dpr\n"); return "Took it."; }
      return agent.startsWith("visual-review") ? "NOTES\nnone" : "Done.";
    });
    b.shots.set(1, [{ name: "top", show: "the top view" }]);
    const st = await runChain(chainFile([{ agent: "visual-review", model: "opus" }]), { ...gd(b), effortModels: () => ({ low: "local/low", high: "local/high", xhigh: "local/xhigh" }) });
    expect(st.result).toBe("done");
    expect(readFileSync(join(hroot, "acceptance/shots.cjs"), "utf8")).toBe("v1\n");
    const pics = b.prompts("visual-review-opus")[1].text!;
    expect(pics).toContain("acceptance/shots.cjs");
    expect(pics).toContain("undone");
  });
});

// Operator 2026-12-23: NemoChonk runs text-only and was told to look at screenshots it could not open.
describe("a local model that cannot see pictures", () => {
  const vr: Step = { agent: "visual-review", model: "opus" } as Step;
  const first = async (steps: Step[], sees: boolean) => {
    put(root, "index.html", "<!doctype html><script src=app.js></script>");
    put(root, "package.json", JSON.stringify({ name: "x", dependencies: { vite: "1" } }));
    const b = new FakeBackend(root, () => "NOTES\nnone");
    await runChain(chainFile(steps), { ...deps(b), localSees: () => sees });
    return b.prompts("coder-local")[0].text!;
  };
  test("is not told to look at screenshots, and is told how to check instead", async () => {
    expect(await first([coder], true)).toContain("To see your work while you build");
    rmSync(join(root, ".harness", "chains"), { recursive: true, force: true });
    const t = await first([coder], false);
    expect(t).not.toContain("take screenshots with");
    expect(t).toContain("You cannot see pictures");
  });
  test("still takes the pictures a Visual Review after it needs, without opening them", async () => {
    const t = await first([coder, vr], false);
    expect(t).toContain("A Visual Review follows this step");
    expect(t).toContain("You cannot see pictures");
  });
});
