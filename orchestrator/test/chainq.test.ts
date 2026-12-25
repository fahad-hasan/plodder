import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { chainTaskState, nextTask, planLabel, readOutputs } from "../../dashboard/chainq";
import { createQueue, type Task } from "../../dashboard/queue";
import type { ChainState } from "../src/chain";
import type { Step } from "../src/chainlogic";

const task = (id: string, dir: string, state: Task["state"], created: number): Task =>
  ({ id, dir, title: id, text: id, kind: "chain", priority: "normal", state, created, updated: created });

describe("nextTask", () => {
  test("waiting chain holds its project", () => {
    const A = task("A", "/p/X", "questions", 1), B = task("B", "/p/X", "queued", 2), C = task("C", "/p/Y", "queued", 3);
    expect(nextTask([A, B, C])?.id).toBe("C");
  });
  test("priority, then oldest; a later waiting task does not hold an earlier one", () => {
    const A = task("A", "/p/X", "queued", 1), B = task("B", "/p/X", "plan_ready", 2), C = { ...task("C", "/p/Y", "queued", 3), priority: "high" as const };
    expect(nextTask([A, B, C])?.id).toBe("C");
    expect(nextTask([A, B])?.id).toBe("A");
  });
});

describe("chainTaskState", () => {
  const st = (result: ChainState["result"], wait?: "questions" | "approval"): ChainState =>
    ({ step: 2, result, steps: [{ status: "done", sessions: [] }, { status: result === "waiting" ? "waiting" : result === "failed" ? "failed" : "done", sessions: [], wait, error: result === "failed" ? "stuck" : undefined }] });
  test.each([
    ["done", undefined, "done"],
    ["failed", undefined, "failed"],
    ["stopped", undefined, "cancelled"],
    ["waiting", "questions", "questions"],
    ["waiting", "approval", "plan_ready"],
  ] as const)("%s %s -> %s", (result, wait, want) => {
    expect(chainTaskState(st(result, wait)).state).toBe(want);
  });
  test("the stage names the step", () => {
    expect(chainTaskState(st("failed")).stage).toBe("failed at step 2: stuck");
    expect(chainTaskState(st("waiting", "approval")).stage).toBe("approval at step 2");
  });
});

let root: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "chainq-")); });
afterEach(() => rmSync(root, { recursive: true, force: true }));
const put = (p: string, s: string) => { mkdirSync(dirname(join(root, p)), { recursive: true }); writeFileSync(join(root, p), s); };
const readJ = (p: string) => JSON.parse(readFileSync(p, "utf8"));

describe("readOutputs", () => {
  test("seeds the project's plans as Plan (<date>), newest first", () => {
    for (const [n, d] of [["queue-a", "2026-12-11"], ["queue-b", "2026-12-12"]]) {
      put(`.harness/plans/${n}/plan.md`, "# Plan");
      put(`.harness/plans/${n}/plan.json`, "{}");
      const t = new Date(`${d}T12:00:00`);
      utimesSync(join(root, `.harness/plans/${n}/plan.json`), t, t);
    }
    put(".harness/plans/no-json/plan.md", "# Plan");
    const out = readOutputs(root);
    expect(out.map((o) => o.label)).toEqual(["Plan (2026-12-12)", "Plan (2026-12-11)"]);
    expect(out[0]).toMatchObject({ kind: "plan", path: join(root, ".harness/plans/queue-b/plan.md") });
    expect(readJ(join(root, ".harness/outputs.json")).length).toBe(2);   // seeded once, so the runner appends to it
  });
  test("an existing list is read as is, newest first", () => {
    put(".harness/plans/old/plan.md", "# Plan");
    put(".harness/plans/old/plan.json", "{}");
    put(".harness/outputs.json", JSON.stringify([{ id: "t-1", label: "Coder changes", at: "2026-12-12T10:00:00Z" }, { id: "t-2", label: "Judge findings", at: "2026-12-12T11:00:00Z" }]));
    expect(readOutputs(root).map((o) => o.id)).toEqual(["t-2", "t-1"]);
  });
  test("seeds build plans from .harness/runs as Build plan (<date>) with the project's plans, newest first (final fix wave)", () => {
    const at = (f: string, d: string) => { const t = new Date(`${d}T12:00:00`); utimesSync(join(root, f), t, t); };
    put(".harness/plans/p1/plan.md", "# Plan"); put(".harness/plans/p1/plan.json", "{}"); at(".harness/plans/p1/plan.json", "2026-12-10");
    put(".harness/runs/r1/plan.md", "# Build"); put(".harness/runs/r1/plan.json", "{}"); at(".harness/runs/r1/plan.json", "2026-12-11");
    put(".harness/runs/r2/plan.md", "# No json");
    put(".harness/runs/r3/state.json", "{}");
    const out = readOutputs(root);
    expect(out.map((o) => o.label)).toEqual(["Build plan (2026-12-11)", "Plan (2026-12-10)"]);
    expect(out[0]).toMatchObject({ kind: "plan", path: join(root, ".harness/runs/r1/plan.md") });
  });
  test("no plans and no list: empty, nothing written", () => {
    expect(readOutputs(root)).toEqual([]);
    expect(existsSync(join(root, ".harness/outputs.json"))).toBe(false);
  });
});

describe("planLabel (final fix wave)", () => {
  test("the label from outputs.json, else a build plan's label, else the file name", () => {
    put(".harness/chains/a/1-planner.md", "# P");
    put(".harness/outputs.json", JSON.stringify([{ id: "a-1", label: "Plan v2", kind: "plan", at: "2026-12-12T10:00:00Z", path: join(root, ".harness/chains/a/1-planner.md") }]));
    put(".harness/runs/r1/plan.md", "# B"); put(".harness/runs/r1/plan.json", "{}");
    const t = new Date("2026-12-11T12:00:00"); utimesSync(join(root, ".harness/runs/r1/plan.json"), t, t);
    expect(planLabel(root, join(root, ".harness/chains/a/1-planner.md"))).toBe("Plan v2");
    expect(planLabel(root, join(root, ".harness/runs/r1/plan.md"))).toBe("Build plan (2026-12-11)");
    expect(planLabel(root, join(root, "notes", "my-plan.md"))).toBe("my-plan.md");
    // A Planner step's plan of record is the plan.md in its folder; its output is the step's <n>-planner.md.
    expect(planLabel(root, join(root, ".harness/chains/a/1-planner/plan.md"))).toBe("Plan v2");
    expect(existsSync(join(root, ".harness/runs/r1/outputs.json"))).toBe(false);
  });
});

describe("queue: chain tasks", () => {
  let proj: string, harness: string;
  beforeEach(() => {
    proj = join(root, "code", "proj"); harness = join(root, "harness");
    mkdirSync(proj, { recursive: true }); mkdirSync(join(harness, "queue"), { recursive: true });
  });
  const queue = (kill?: (pid: number) => void) => createQueue({ harnessDir: harness, dataDir: harness, roots: [join(root, "code")], opencode: "http://127.0.0.1:1", authHeader: () => "",
    sessions: async () => [], isBusy: () => false, slotBusy: () => false, timer: false, kill });
  const seed = (tasks: Partial<Task>[]) => writeFileSync(join(harness, "queue", "queue.json"), JSON.stringify({ paused: false, loaded: null, modelJob: null,
    tasks: tasks.map((t, i) => ({ id: `t${i}`, dir: proj, title: "x", text: "x", kind: "chain", priority: "normal", state: "queued", created: i, updated: i, ...t })) }));
  const stateF = (id: string) => join(proj, ".harness", "chains", id, "state.json");
  const putState = (id: string, s: ChainState) => { mkdirSync(dirname(stateF(id)), { recursive: true }); writeFileSync(stateF(id), JSON.stringify(s)); };
  const taskOf = (q: ReturnType<typeof queue>, id: string) => q.view().tasks.find((t: Task) => t.id === id)!;

  test("add rejects an unknown agent and a model the agent lacks", () => {
    const q = queue();
    expect(q.add({ dir: proj, text: "Build it.", kind: "chain", steps: [{ agent: "wizard", model: "local" }] }, "me")).toBe("step 1: unknown agent wizard");
    expect(q.add({ dir: proj, text: "Build it.", kind: "chain", steps: [{ agent: "coder", model: "deepseek" }] }, "me")).toBe("step 1: Coder has no deepseek model");
    expect(q.add({ dir: proj, text: "Build it.", kind: "chain", steps: [] }, "me")).toBe("a chain needs at least one step");
  });

  test("a Commit step is accepted, on the local model only, and gets no Coder after it (plan 2026-12-19-presets-and-commit-step)", () => {
    const q = queue();
    const t = q.add({ dir: proj, text: "Commit the mountains work.", kind: "chain", steps: [{ agent: "coder", model: "local" }, { agent: "commit", model: "local" }], autoCoders: true }, "me") as Task;
    expect(typeof t).toBe("object");
    expect(t.chain).toEqual([{ agent: "coder", model: "local" }, { agent: "commit", model: "local" }]);
    expect(q.add({ dir: proj, text: "x", kind: "chain", steps: [{ agent: "commit", model: "opus" }] }, "me")).toBe("step 1: Commit has no opus model");
  });

  test("add snapshots exactly the steps submitted; auto Coders only when asked", () => {
    const q = queue();
    const steps: Step[] = [{ agent: "planner", model: "deepseek" }, { agent: "approval" }, { agent: "judge", model: "deepseek" }];
    const t = q.add({ dir: proj, text: "Build a counter.", kind: "chain", steps }, "me") as Task;
    expect(typeof t).toBe("object");
    expect(t.chain).toEqual(steps);
    const cf = readJ(join(proj, ".harness", "chains", t.id, "chain.json"));
    expect(cf).toMatchObject({ task: t.id, dir: proj, request: "Build a counter.", images: [], steps });
    const t2 = q.add({ dir: proj, text: "Judge it.", kind: "chain", steps: [{ agent: "judge", model: "deepseek" }], autoCoders: true }, "me") as Task;
    expect(t2.chain).toEqual([{ agent: "judge", model: "deepseek" }, { agent: "coder", model: "local" }]);
  });

  test("add takes continuesFrom from the project's outputs only", () => {
    put("code/proj/.harness/chains/old/1-judge.md", "NOTES\n- [major] x");
    const path = join(proj, ".harness/chains/old/1-judge.md");
    put("code/proj/.harness/outputs.json", JSON.stringify([{ id: "old-1", label: "Judge findings", kind: "findings", task: "old", step: 1, agent: "judge", model: "deepseek", at: "x", path }]));
    const q = queue();
    const t = q.add({ dir: proj, text: "", kind: "chain", steps: [{ agent: "coder", model: "local" }], continuesFrom: "old-1" }, "me") as Task;
    expect(t.continuesFrom).toBe(path);
    expect(readJ(join(proj, ".harness", "chains", t.id, "chain.json")).input).toBe(path);
    expect(q.add({ dir: proj, text: "x", kind: "chain", steps: [{ agent: "coder", model: "local" }], continuesFrom: "/etc/passwd" }, "me")).toBe("continues from an unknown output");
  });

  test("outputs leaves out an output whose file is gone (the add form never offers it)", () => {
    put("code/proj/.harness/chains/old/1-judge.md", "NOTES\n- [major] x");
    const here = join(proj, ".harness/chains/old/1-judge.md"), gone = join(proj, ".harness/chains/old/2-coder.md");
    put("code/proj/.harness/outputs.json", JSON.stringify([
      { id: "old-1", label: "Judge findings", kind: "findings", task: "old", step: 1, agent: "judge", model: "deepseek", at: "2026-12-12T10:00:00Z", path: here },
      { id: "old-2", label: "Coder changes", kind: "changes", task: "old", step: 2, agent: "coder", model: "local", at: "2026-12-12T11:00:00Z", path: gone }]));
    expect(queue().outputs(proj).map((o) => o.id)).toEqual(["old-1"]);
  });

  test("output serves a step's file only from the chain's own folder", () => {
    const cd = join(proj, ".harness", "chains", "t0");
    put("code/proj/.harness/chains/t0/1-coder.md", "Changed the counter.");
    put("code/proj/.harness/chains/other/1-judge.md", "someone else's output");
    put("outside.md", "secret");
    putState("t0", { step: 4, result: "failed", steps: [
      { status: "done", sessions: [], output: join(cd, "1-coder.md") },
      { status: "done", sessions: [], output: join(cd, "..", "other", "1-judge.md") },
      { status: "done", sessions: [], output: join(root, "outside.md") },
      { status: "done", sessions: [], output: join(cd, "4-gone.md") },
    ] });
    seed([{ state: "failed" }]);
    const q = queue();
    expect(q.output("t0", "1")).toEqual({ text: "Changed the counter." });
    expect(q.output("t0", "2")).toMatchObject({ status: 403 });
    expect(q.output("t0", "3")).toMatchObject({ status: 403 });
    expect(q.output("t0", "4")).toMatchObject({ status: 404 });
    expect(q.output("t0", "5")).toMatchObject({ status: 404 });
    expect(q.output("t0", "x")).toMatchObject({ status: 404 });
    expect(q.output("nope", "1")).toMatchObject({ status: 404 });
  });

  test("a finished job reads the chain state: questions from the planner's scope.json", async () => {
    seed([{ state: "running", job: "t0-chain", stage: "chain" as any, pid: 1 }]);
    put("harness/queue/jobs/t0-chain.result.json", JSON.stringify({ exit: 0 }));
    putState("t0", { step: 1, result: "waiting", steps: [{ status: "waiting", sessions: ["s1"], wait: "questions" }, { status: "pending", sessions: [] }] });
    put("code/proj/.harness/chains/t0/1-planner/scope.json", JSON.stringify({ scope: { questions: [{ id: "q1", question: "Q1?", options: ["a"], recommended: "a" }, { id: "q2", question: "Q2?", options: ["b"], recommended: "b" }] }, answers: { q1: "a" }, round: 2 }));
    const q = queue();
    await q.tick();
    const t = taskOf(q, "t0");
    expect(t.state).toBe("questions");
    expect(t.questions!.map((x) => x.id)).toEqual(["q2"]);
    expect(t.sessions).toEqual(["s1"]);
  });

  test("answer pushes one answers round onto the waiting step and requeues", () => {
    seed([{ state: "questions", step: 1, questions: [{ id: "q1", question: "Q1?", options: ["a", "b"], recommended: "a" }, { id: "q2", question: "Q2?", options: ["c"], recommended: "c" }] }]);
    putState("t0", { step: 1, result: "waiting", steps: [{ status: "waiting", sessions: [], wait: "questions", answers: [{ q0: "x" }] }] });
    const q = queue();
    expect(q.answer("t0", { q1: "b" })).toBeNull();
    expect(readJ(stateF("t0")).steps[0].answers).toEqual([{ q0: "x" }, { q1: "b", q2: "c" }]);
    expect(taskOf(q, "t0").state).toBe("queued");
    expect(q.answer("t0", { q1: "b" })).toBe("the task is not waiting for answers");
  });

  test("approve sets approved and the note on the waiting step and requeues", () => {
    seed([{ state: "plan_ready", step: 2 }]);
    putState("t0", { step: 2, result: "waiting", steps: [{ status: "done", sessions: [] }, { status: "waiting", sessions: [], wait: "approval" }] });
    const q = queue();
    expect(q.approve("t0", "skip finding 3")).toBeNull();
    const s = readJ(stateF("t0"));
    expect(s.steps[1]).toMatchObject({ approved: true, note: "skip finding 3" });
    expect(s.steps[0].approved).toBeUndefined();
    expect(taskOf(q, "t0").state).toBe("queued");
  });

  test("message appends to the chain's messages.jsonl and the chain view lists them (plan 2026-12-18-chain-messages)", () => {
    seed([{ state: "running" }, { state: "done" }, { kind: "change", state: "running" }, { state: "cancelled" }]);
    const q = queue();
    expect(q.message("t0", "  Use 5 runs.\r\nNot 10.  ")).toBeNull();
    expect(q.message("t0", "x".repeat(3000))).toBeNull();
    const lines = readFileSync(join(proj, ".harness/chains/t0/messages.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(lines.map((m: any) => m.text)).toEqual(["Use 5 runs.\nNot 10.", "x".repeat(2000)]);
    expect(Object.keys(lines[0]).sort()).toEqual(["at", "text"]);
    expect(q.chain("t0")!.messages.map((m) => m.text)).toEqual(["Use 5 runs.\nNot 10.", "x".repeat(2000)]);
    expect(q.message("t0", "   ")).toBe("the message is empty");
    expect(q.message("t0", 42)).toBe("the message is empty");
    for (const id of ["t1", "t2", "t3", "nope"]) expect(q.message(id, "hi")).toBe("only a chain that has not finished takes messages");
  });

  test("cancel stops a waiting chain in its state", async () => {
    seed([{ state: "plan_ready", step: 2 }]);
    putState("t0", { step: 2, result: "waiting", steps: [{ status: "done", sessions: [] }, { status: "waiting", sessions: [], wait: "approval" }] });
    const q = queue();
    expect(await q.cancel("t0")).toBeNull();
    expect(readJ(stateF("t0"))).toMatchObject({ stopped: true, result: "stopped" });
    expect(taskOf(q, "t0").state).toBe("cancelled");
  });

  test("retry requeues a failed chain and leaves its state alone", () => {
    seed([{ state: "failed", error: "failed at step 2: stuck", finished: 5 }, { kind: "change", state: "failed" }]);
    const s: ChainState = { step: 2, result: "failed", steps: [{ status: "done", sessions: ["a"] }, { status: "failed", sessions: ["b"], error: "stuck" }] };
    putState("t0", s);
    const q = queue();
    expect(q.retry("t0")).toBeNull();
    expect(taskOf(q, "t0")).toMatchObject({ state: "queued", error: undefined, finished: undefined });
    expect(readJ(stateF("t0"))).toEqual(s);
    expect(q.retry("t0")).toBe("only a failed or stopped chain can carry on");
    expect(q.retry("t1")).toBe("only a failed or stopped chain can carry on");
  });

  test("add seeds the project's outputs from its plans for every chain", () => {
    put("code/proj/.harness/plans/old/plan.md", "# Old plan");
    put("code/proj/.harness/plans/old/plan.json", "{}");
    const q = queue();
    const t = q.add({ dir: proj, text: "Build it.", kind: "chain", steps: [{ agent: "coder", model: "local" }] }, "me") as Task;
    expect(typeof t).toBe("object");
    expect(readJ(join(proj, ".harness/outputs.json")).map((o: any) => o.label)).toEqual([expect.stringMatching(/^Plan \(\d{4}-\d\d-\d\d\)$/)]);
  });

  test("chain shows the plan of record with its label (final fix wave)", () => {
    seed([{ id: "t0" }]);
    put("code/proj/.harness/runs/r1/plan.md", "# B"); put("code/proj/.harness/runs/r1/plan.json", "{}");
    const t = new Date("2026-12-11T12:00:00"); utimesSync(join(proj, ".harness/runs/r1/plan.json"), t, t);
    putState("t0", { step: 1, steps: [{ status: "pending", sessions: [] }], planOfRecord: join(proj, ".harness/runs/r1/plan.md") });
    expect(queue().chain("t0")!.planLabel).toBe("Build plan (2026-12-11)");
    putState("t0", { step: 1, steps: [{ status: "pending", sessions: [] }] });
    expect(queue().chain("t0")!.planLabel).toBeUndefined();
  });

  test("chain leaves the steps' prompts out (an old judge prompt held an 11 MB pack)", () => {
    seed([{ id: "t0" }]);
    putState("t0", { step: 2, steps: [{ status: "done", sessions: ["s1"], next: "x".repeat(1000) }, { status: "running", sessions: [], next: "continue" }] });
    const st = queue().chain("t0")!.state!;
    expect(st.steps.map((s) => s.next)).toEqual([undefined, undefined]);
    expect(st.steps.map((s) => s.status)).toEqual(["done", "running"]);
    expect(st.steps[0].sessions).toEqual(["s1"]);
    expect(JSON.parse(readFileSync(stateF("t0"), "utf8")).steps[0].next).toHaveLength(1000);
  });

  // Plan 2026-12-14-image-names: attached images keep their file names, so a request can name them.
  test("add keeps attached images' names, cleaned and unique, with the extension of their real type", () => {
    const q = queue();
    const png = "data:image/png;base64,iVBORw0KGgo=", jpg = "data:image/jpeg;base64,/9j/4AA=", webp = "data:image/webp;base64,UklGRg==";
    const t = q.add({ dir: proj, text: "Restyle.", kind: "chain", steps: [{ agent: "coder", model: "local" }],
      images: [png, jpg, webp, png, png], imageNames: ["1-target-world-style.png", "C:\\shots\\Big Shot!.png", "ref.webp", "1-target-world-style.png", ""] }, "me") as Task;
    expect(typeof t).toBe("object");
    expect(t.images!.map((p) => basename(p))).toEqual(["1-target-world-style.png", "Big Shot-.jpg", "ref.webp", "1-target-world-style-2.png", "image-5.png"]);
    expect(t.images!.every((p) => existsSync(p) && basename(dirname(p)) === `${t.id}.images`)).toBe(true);
    expect(readJ(join(proj, ".harness", "chains", t.id, "chain.json")).images).toEqual(t.images);
  });
  test("add without image names numbers them", () => {
    const t = queue().add({ dir: proj, text: "Fix.", kind: "chain", steps: [{ agent: "coder", model: "local" }], images: ["data:image/png;base64,iVBORw0KGgo="] }, "me") as Task;
    expect(t.images!.map((p) => basename(p))).toEqual(["image-1.png"]);
  });

  // Plan 2026-12-14-art-review-agent: the form's Visual Review with a rounds dropdown.
  test("add expands a Visual Review's rounds into Visual Review > Coder pairs, and checks the rounds", () => {
    const q = queue();
    const t = q.add({ dir: proj, text: "Match the reference.", kind: "chain", steps: [{ agent: "coder", model: "local" }, { agent: "visual-review", model: "opus", rounds: 3 }] }, "me") as Task;
    expect(t.chain).toEqual([{ agent: "coder", model: "local" }, ...Array.from({ length: 3 }, () => [{ agent: "visual-review", model: "opus" }, { agent: "coder", model: "local" }]).flat()]);
    expect(q.add({ dir: proj, text: "x", kind: "chain", steps: [{ agent: "visual-review", model: "opus", rounds: 9 }] }, "me")).toBe("step 1: Visual Review rounds must be 1 to 5");
    expect(q.add({ dir: proj, text: "x", kind: "chain", steps: [{ agent: "visual-review", model: "local" }] }, "me")).toBe("step 1: Visual Review has no local model");
    const t2 = q.add({ dir: proj, text: "x", kind: "chain", steps: [{ agent: "visual-review", model: "opus" }], autoCoders: true }, "me") as Task;
    expect(t2.chain).toEqual([{ agent: "visual-review", model: "opus" }, { agent: "coder", model: "local" }]);
  });

  // Plan 2026-12-15-coder-effort-dropdown: an effort level per local Coder step.
  test("add keeps a local Coder's effort, gives a Visual Review's to its Coder rounds, and refuses a bad one", () => {
    const q = queue();
    const t = q.add({ dir: proj, text: "Tweak it.", kind: "chain", steps: [{ agent: "coder", model: "local", effort: "low" }, { agent: "visual-review", model: "opus", rounds: 1, effort: "high" }, { agent: "task-coder", model: "local" }] }, "me") as Task;
    expect(t.chain).toEqual([{ agent: "coder", model: "local", effort: "low" }, { agent: "visual-review", model: "opus" }, { agent: "coder", model: "local", effort: "high" }, { agent: "task-coder", model: "local" }]);
    expect(readJ(join(proj, ".harness", "chains", t.id, "chain.json")).steps[0]).toEqual({ agent: "coder", model: "local", effort: "low" });
    expect(q.add({ dir: proj, text: "x", kind: "chain", steps: [{ agent: "coder", model: "local", effort: "max" }] }, "me")).toBe("step 1: Coder effort must be low, high or xhigh");
    expect(q.add({ dir: proj, text: "x", kind: "chain", steps: [{ agent: "judge", model: "opus", effort: "low" }] }, "me")).toBe("step 1: Judge takes no effort setting");
    expect(q.add({ dir: proj, text: "x", kind: "chain", steps: [{ agent: "investigate", model: "opus", effort: "low" }] }, "me")).toBe("step 1: Investigate takes no effort setting");
  });

  test("add takes any number of steps", () => {
    const steps = Array.from({ length: 25 }, () => ({ agent: "coder", model: "local" }));
    expect(typeof queue().add({ dir: proj, text: "Build it.", kind: "chain", steps }, "me")).toBe("object");
  });

  // chainDone, through tick(): a running chain job whose result.json is there
  const finished = (exit: number, s?: ChainState) => {
    seed([{ state: "running", job: "t0-chain", stage: "chain" as any, pid: 1 }]);
    put("harness/queue/jobs/t0-chain.result.json", JSON.stringify({ exit }));
    put("harness/queue/jobs/t0-chain.log", "line one\nchain: boom");
    if (s) putState("t0", s);
  };
  const waiting: ChainState = { step: 1, result: "waiting", steps: [{ status: "waiting", sessions: ["s1"], wait: "approval" }] };
  test("chainDone: a non-zero exit without a failed result is a crash", async () => {
    finished(1, waiting);
    const q = queue(); await q.tick();
    const t = taskOf(q, "t0");
    expect(t.state).toBe("failed");
    expect(t.error).toContain("the chain runner ended without a result (exit 1)");
    expect(t.error).toContain("chain: boom");
  });
  test("chainDone: no state.json is a failure", async () => {
    finished(0);
    const q = queue(); await q.tick();
    expect(taskOf(q, "t0")).toMatchObject({ state: "failed", error: expect.stringContaining("ended without a result (exit 0)") });
  });
  test("chainDone: done", async () => {
    finished(0, { step: 2, result: "done", steps: [{ status: "done", sessions: ["a"] }, { status: "skipped", sessions: [] }] });
    const q = queue(); await q.tick();
    expect(taskOf(q, "t0")).toMatchObject({ state: "done", result: "chain done (2 steps)", step: 2, sessions: ["a"] });
  });
  test("chainDone: failed names the step", async () => {
    finished(1, { step: 2, result: "failed", steps: [{ status: "done", sessions: ["a"] }, { status: "failed", sessions: ["b"], error: "stuck" }] });
    const q = queue(); await q.tick();
    const t = taskOf(q, "t0");
    expect(t.state).toBe("failed");
    expect(t.error).toStartWith("failed at step 2: stuck");
    expect(t.sessions).toEqual(["a", "b"]);
  });
  test("chainDone: waiting at an approval", async () => {
    finished(0, waiting);
    const q = queue(); await q.tick();
    expect(taskOf(q, "t0")).toMatchObject({ state: "plan_ready", step: 1 });
  });

  test("cancel of a running chain kills it first, then writes stopped", async () => {
    seed([{ state: "running", job: "t0-chain", stage: "chain" as any, pid: 4242 }]);
    putState("t0", { step: 1, steps: [{ status: "running", sessions: ["s1"] }] });
    const seen: { pid: number; stopped: unknown }[] = [];
    const q = queue((pid) => seen.push({ pid, stopped: readJ(stateF("t0")).stopped }));
    expect(await q.cancel("t0")).toBeNull();
    expect(seen).toEqual([{ pid: 4242, stopped: undefined }]);
    expect(readJ(stateF("t0"))).toMatchObject({ stopped: true, result: "stopped", steps: [{ sessions: ["s1"] }] });
    expect(taskOf(q, "t0").state).toBe("cancelled");
  });

  // Plan 2026-12-25-switch-model-step: the queue loads the model a Switch model step names and starts the same job again.
  describe("Switch model", () => {
    const steps: Step[] = [{ agent: "coder", model: "local" }, { agent: "switch-model", model: "iq3", name: "Q IQ3" }, { agent: "coder", model: "local" }];
    let log: string | null, now: number;
    const real = Date.now;
    beforeEach(() => { log = null; now = real(); Date.now = () => now; process.env.PLODDER_QUEUE_LAUNCH = "spawn"; });
    afterEach(() => { Date.now = real; delete process.env.PLODDER_QUEUE_LAUNCH; });
    const sq = () => createQueue({ harnessDir: harness, dataDir: harness, roots: [join(root, "code")], opencode: "http://127.0.0.1:1", authHeader: () => "", sessions: async () => [], isBusy: () => false, slotBusy: () => false, timer: false,
      kill: () => {}, stack: () => ({ defaultModel: "q6", models: [{ id: "iq3", name: "Q IQ3" }, { id: "q6", name: "Q Q6" }] }), lastLoaded: () => log });
    const db = () => readJ(join(harness, "queue", "queue.json"));
    const setDb = (o: object) => writeFileSync(join(harness, "queue", "queue.json"), JSON.stringify({ ...db(), ...o }));
    const args = () => readdirSync(join(harness, "queue", "jobs")).filter((f) => f.startsWith("model-") && f.endsWith(".args.json")).map((f) => readJ(join(harness, "queue", "jobs", f)));
    const atSwitch: ChainState = { step: 2, result: "waiting", steps: [{ status: "done", sessions: ["a"] }, { status: "waiting", sessions: [], wait: "model" }, { status: "pending", sessions: [] }] };
    const ended = (over: Partial<Task>[] = [{}]) => { seed(over.map((o, i) => (i ? o : { state: "running", job: "t0-chain", stage: "chain" as any, pid: 1, chain: steps, ...o }))); put("harness/queue/jobs/t0-chain.result.json", JSON.stringify({ exit: 0 })); putState("t0", atSwitch); };

    test("add takes a model from stack.json and keeps its name; others are refused", () => {
      const q = sq();
      const t = q.add({ dir: proj, text: "x", kind: "chain", steps: [steps[0], { agent: "switch-model", model: "iq3" }, steps[2]] }, "me") as Task;
      expect(t.chain).toEqual(steps);
      expect(q.add({ dir: proj, text: "x", kind: "chain", steps: [{ agent: "switch-model", model: "gone" }] }, "me")).toBe("step 1: Switch model has no gone model");
      const named = q.add({ dir: proj, text: "", kind: "chain", steps: [{ agent: "judge", model: "opus" }, { agent: "switch-model", model: "iq3" }] }, "me") as Task;
      expect(named.title).toBe("Judge > Switch model: proj");
    });
    test("loads the model at once, ahead of other jobs and also while paused, then starts the same job", async () => {
      ended([{ created: 5 }, { priority: "high", created: 1, chain: steps }]);
      setDb({ paused: true });
      const q = sq(); await q.tick();
      expect(args()).toEqual([{ model: "iq3" }]);
      expect(q.view().order[0]).toBe("t0");
      expect(q.view().status).toBe("loading model: Q IQ3");
      await q.tick();
      expect(q.view().loaded).toBe("iq3");
      expect(taskOf(q, "t0")).toMatchObject({ state: "running" });
      expect(taskOf(q, "t0").switching).toBeUndefined();
      expect(args().length).toBe(1);
    });
    test("the next job without a switch gets the active model back; so does an empty queue", async () => {
      seed([{ chain: [steps[0]] }]); setDb({ loaded: "iq3" });
      let q = sq(); await q.tick(); now += 61_000; await q.tick();
      expect(args()).toEqual([{ model: "" }]);
      await q.tick();
      expect(q.view().loaded).toBe("default");
      seed([]); setDb({ loaded: "iq3" });
      q = sq(); await q.tick(); now += 61_000; await q.tick();
      expect(q.view().status).toContain("live coder");
    });
    test("a switch to the active model loads nothing", async () => {
      ended([{ chain: [steps[0], { agent: "switch-model", model: "q6", name: "Q Q6" }, steps[2]] }]);
      const q = sq(); await q.tick();
      expect(args()).toEqual([]);
      expect(taskOf(q, "t0").state).toBe("running");
    });
    test("a load that fails fails the job at that step; Retry loads again, and the queue no longer counts on the old model", async () => {
      ended();
      let q = sq(); await q.tick();
      const job = db().modelJob.job;
      writeFileSync(join(harness, "queue", "jobs", `${job}.result.json`), JSON.stringify({ exit: 1 }));
      await q.tick();
      expect(taskOf(q, "t0")).toMatchObject({ state: "failed", error: expect.stringContaining("Q IQ3 did not load") });
      expect(readJ(stateF("t0"))).toMatchObject({ result: "failed", steps: [{}, { status: "failed", wait: "model", error: expect.stringContaining("Q IQ3 did not load") }, {}] });
      expect(q.view().loaded).not.toBe("default");
      expect(q.retry("t0")).toBeNull();
      await q.tick(); now += 61_000; await q.tick();
      expect(args()).toEqual([{ model: "iq3" }, { model: "iq3" }]);
    });
    test("a failed load of the active model is not tried again every minute", async () => {
      seed([]); setDb({ loaded: "iq3", modelJob: { job: "model-default-x", pid: 1, target: "default", started: 0 } });
      put("harness/queue/jobs/model-default-x.result.json", JSON.stringify({ exit: 1 }));
      const q = sq(); await q.tick(); now += 61_000; await q.tick();
      expect(args()).toEqual([]);
      expect(q.view().loaded).toBe("stopped");
    });
    test("a job resumed after its switch runs on the switched model, not on what the queue last loaded", async () => {
      seed([{ chain: steps, state: "failed" }]);
      putState("t0", { step: 3, result: "failed", steps: [{ status: "done", sessions: [] }, { status: "done", sessions: [] }, { status: "failed", sessions: [] }] });
      const q = sq(); q.retry("t0"); await q.tick(); now += 61_000; await q.tick();
      expect(args()).toEqual([{ model: "iq3" }]);
    });
    test("a PC restart that brought the active model back is noticed", async () => {
      seed([{ chain: steps }]); setDb({ loaded: "iq3" }); log = "Q Q6";
      putState("t0", { step: 3, steps: [{ status: "done", sessions: [] }, { status: "done", sessions: [] }, { status: "running", sessions: [] }] });
      const q = sq(); await q.tick(); now += 61_000; await q.tick();
      expect(args()).toEqual([{ model: "iq3" }]);
    });
    // The three below: Fable review 2026-12-25.
    test("Stop just after the runner ended at the switch holds the job too", async () => {
      ended();
      const q = sq();
      expect(await q.stop()).toBeNull();
      await q.tick(); now += 61_000; await q.tick();
      expect(args()).toEqual([]);
      expect(taskOf(q, "t0").state).toBe("queued");
    });
    test("a job cancelled at a switch and carried on waits for a paused queue", async () => {
      ended();
      const q = sq(); await q.tick(); await q.tick();
      seed([{ chain: steps, switching: true }]); putState("t0", atSwitch);
      const q2 = sq();
      await q2.cancel("t0"); q2.pause(true); q2.retry("t0");
      await q2.tick(); now += 61_000; await q2.tick();
      expect(taskOf(q2, "t0").state).toBe("queued");
    });
    test("a model listed in models.json under its own id is loaded once", async () => {
      put("harness/queue/models.json", JSON.stringify([{ id: "default", label: "Live coder", config: null }, { id: "big", label: "Big", config: "iq3" }]));
      seed([{ chain: [steps[0]], model: "big" }]);
      const q = sq(); await q.tick(); now += 61_000; await q.tick();
      log = "Q IQ3";
      await q.tick(); now += 61_000; await q.tick();
      expect(args()).toEqual([{ model: "iq3" }]);
      expect(taskOf(q, "t0").state).toBe("running");
    });
    test("Stop during the switch holds the job until the queue is started again", async () => {
      ended();
      const q = sq(); await q.tick();
      expect(await q.stop()).toBeNull();
      await q.tick(); now += 61_000; await q.tick();
      expect(taskOf(q, "t0").state).toBe("queued");
      q.pause(false); await q.tick(); now += 61_000; await q.tick();
      expect(taskOf(q, "t0").state).toBe("running");
    });
  });

  // Plan 2026-12-23-queue-stop-restart.
  test("stop pauses, kills the running job and puts it back in line; its cut-off turn is sent again", async () => {
    seed([{ state: "running", job: "t0-chain", stage: "chain" as any, pid: 4242, step: 2 }, {}]);
    putState("t0", { step: 2, steps: [{ status: "done", sessions: ["s1"] }, { status: "running", sessions: ["s2"], sent: true, turns: 3, next: "old" }] } as ChainState);
    const killed: number[] = [];
    const q = queue((pid) => killed.push(pid));
    expect(await q.stop()).toBeNull();
    expect(killed).toEqual([4242]);
    expect(q.view().paused).toBe(true);
    const t = taskOf(q, "t0");
    expect(t.state).toBe("queued"); expect(t.pid).toBeUndefined(); expect(t.finished).toBeUndefined();
    const s = readJ(stateF("t0"));
    expect(s.stopped).toBeUndefined(); expect(s.result).toBeUndefined();
    expect(s.steps[0]).toEqual({ status: "done", sessions: ["s1"] });
    expect(s.steps[1]).toMatchObject({ status: "running", sessions: ["s2"], sent: false, turns: 3 });
    expect(s.steps[1].next).toContain("stopped");
    await q.tick();
    expect(taskOf(q, "t0").state).toBe("queued");
  });

  test("stop with nothing running only pauses", async () => {
    seed([{}]);
    const q = queue();
    expect(await q.stop()).toBeNull();
    expect(q.view().paused).toBe(true);
    expect(taskOf(q, "t0").state).toBe("queued");
  });

  test("stop leaves a job that has just finished to its result", async () => {
    seed([{ state: "running", job: "t0-chain", stage: "chain" as any, pid: 4242 }]);
    put("harness/queue/jobs/t0-chain.result.json", JSON.stringify({ exit: 0 }));
    putState("t0", { step: 1, result: "done", steps: [{ status: "done", sessions: ["s1"] }] });
    const killed: number[] = [];
    const q = queue((pid) => killed.push(pid));
    expect(await q.stop()).toBeNull();
    expect(killed).toEqual([]);
    await q.tick();
    expect(taskOf(q, "t0").state).toBe("done");
  });

  test("a turn not sent yet keeps its message, and a shot taker at work is sent again too", async () => {
    seed([{ state: "running", job: "t0-chain", stage: "chain" as any, pid: 1 }]);
    putState("t0", { step: 1, steps: [{ status: "running", sessions: ["s1"], sent: false, next: "the request", shotTaker: { sessions: ["s9"], sent: true } }] } as any);
    const q = queue(() => {});
    await q.stop();
    const s = readJ(stateF("t0")).steps[0];
    expect(s.next).toBe("the request");
    expect(s.shotTaker.sent).toBe(false); expect(s.shotTaker.next).toContain("stopped");
  });

  test("retry carries a stopped chain on from its step", async () => {
    seed([{ state: "running", job: "t0-chain", stage: "chain" as any, pid: 1 }]);
    putState("t0", { step: 2, steps: [{ status: "done", sessions: ["s1"] }, { status: "running", sessions: ["s2"], sent: true }] } as ChainState);
    const q = queue(() => {});
    await q.cancel("t0");
    expect(q.retry("t0")).toBeNull();
    expect(taskOf(q, "t0")).toMatchObject({ state: "queued", finished: undefined });
    const s = readJ(stateF("t0"));
    expect(s.stopped).toBeUndefined(); expect(s.result).toBeUndefined();
    expect(s.steps[1]).toMatchObject({ status: "running", sessions: ["s2"], sent: false });
  });

  test("restart queues a fresh copy of a stopped or failed job and keeps the old one", async () => {
    const q = queue();
    const png = "data:image/png;base64,iVBORw0KGgo=";
    const a = q.add({ dir: proj, text: "Build it.", kind: "chain", priority: "high", steps: [{ agent: "coder", model: "local" }], images: [png], imageNames: ["look.png"] }, "me") as Task;
    expect(typeof a).toBe("object");
    expect(q.restart(a.id)).toBe("only a stopped or failed chain can be restarted");
    await q.cancel(a.id);
    const b = q.restart(a.id) as Task;
    expect(typeof b).toBe("object");
    expect(b.id).not.toBe(a.id);
    expect(b).toMatchObject({ state: "queued", text: "Build it.", priority: "high", chain: a.chain, dir: proj });
    expect(b.job).toBeUndefined();
    expect(taskOf(q, a.id).state).toBe("cancelled");
    const cf = readJ(join(proj, ".harness", "chains", b.id, "chain.json"));
    expect(cf).toMatchObject({ task: b.id, request: "Build it.", steps: a.chain });
    expect(cf.images).toEqual(b.images);
    expect(b.images![0]).toContain(b.id); expect(existsSync(b.images![0])).toBe(true);
    expect(existsSync(stateF(b.id))).toBe(false);
    expect(q.restart("nope")).toBe("only a stopped or failed chain can be restarted");
  });

  test("approve and answer check what the step waits for", () => {
    seed([{ state: "plan_ready", step: 1 }, { state: "questions", step: 1, questions: [{ id: "q1", question: "Q?", options: ["a"], recommended: "a" }] }]);
    putState("t0", { step: 1, result: "waiting", steps: [{ status: "waiting", sessions: [], wait: "questions" }] });
    putState("t1", { step: 1, result: "waiting", steps: [{ status: "waiting", sessions: [], wait: "approval" }] });
    const q = queue();
    expect(q.approve("t0")).toBe("step 1 of the chain is not waiting for an approval");
    expect(q.answer("t1", {})).toBe("step 1 of the chain is not waiting for answers");
    expect(q.approve("t1")).toBe("the task has no plan waiting for approval");     // a questions task
    expect(readJ(stateF("t0")).steps[0].approved).toBeUndefined();
    expect(readJ(stateF("t1")).steps[0].answers).toBeUndefined();
  });

  test("an Approval with nothing before it shows the carried-forward input", () => {
    put("code/proj/.harness/chains/old/1-judge.md", "NOTES\n- [major] x");
    seed([{ state: "plan_ready", step: 1, continuesFrom: join(proj, ".harness/chains/old/1-judge.md") }]);
    putState("t0", { step: 1, result: "waiting", steps: [{ status: "waiting", sessions: [], wait: "approval" }, { status: "pending", sessions: [] }] });
    expect(queue().plan("t0")).toBe("NOTES\n- [major] x");
  });

  test("when every queued task is held, the status says which project waits", async () => {
    seed([{ state: "questions" }, { state: "queued" }]);
    const q = queue(); await q.tick();
    expect(q.view().status).toBe("held: proj waits for you");
  });
});

// Plan Task 8: the old task kinds (fix, change, feature, judge-fix) are gone; chains replace them.
describe("queue: old task kinds", () => {
  let proj: string, harness: string;
  beforeEach(() => {
    proj = join(root, "code", "proj"); harness = join(root, "harness");
    mkdirSync(proj, { recursive: true }); mkdirSync(join(harness, "queue"), { recursive: true });
  });
  const queue = () => createQueue({ harnessDir: harness, dataDir: harness, roots: [join(root, "code")], opencode: "http://127.0.0.1:1", authHeader: () => "",
    sessions: async () => [], isBusy: () => false, slotBusy: () => false, timer: false });
  const seed = (tasks: Partial<Task>[]) => writeFileSync(join(harness, "queue", "queue.json"), JSON.stringify({ paused: false, loaded: null, modelJob: null,
    tasks: tasks.map((t, i) => ({ id: `t${i}`, dir: proj, title: "x", text: "x", priority: "normal", state: "queued", created: i, updated: i, ...t })) }));
  const taskOf = (q: ReturnType<typeof queue>, id: string) => q.view().tasks.find((t: Task) => t.id === id)!;

  test("add refuses an old kind as an unknown kind", () => {
    const q = queue();
    for (const kind of ["fix", "change", "feature", "judge-fix", "bugfix", "local"])
      expect({ kind, got: q.add({ dir: proj, text: "Make the title bold.", kind, judge: "cloud", auto: true }, "me") }).toEqual({ kind, got: "unknown kind" });
    expect(q.view().tasks).toEqual([]);
  });

  test("an old-kind task still queued or waiting at start fails with a plain error; finished ones stay as they were", async () => {
    seed([
      { kind: "change", state: "queued" },
      { kind: "feature", state: "questions", stage: "continue" as any, questions: [{ id: "q1", question: "Q?", options: ["a"], recommended: "a" }] },
      { kind: "feature", state: "plan_ready", stage: "build" as any },
      { kind: "judge-fix", state: "running", job: "t3-run", stage: "run" as any, pid: 999_999 },
      { kind: "feature", state: "done", finished: Date.now(), result: "run r1: done", runId: "r1", job: "t4-build" },
    ]);
    const q = queue();
    for (const id of ["t0", "t1", "t2", "t3"]) {
      const t = taskOf(q, id);
      expect({ id, state: t.state }).toEqual({ id, state: "failed" });
      expect(t.error).toBe("The old task kinds no longer run. Add this task again as a chain.");
      expect(t.finished).toBeGreaterThan(0);
    }
    expect(taskOf(q, "t4")).toMatchObject({ kind: "feature", state: "done", result: "run r1: done", runId: "r1", job: "t4-build" });
    expect(readJ(join(harness, "queue", "queue.json")).tasks.map((t: Task) => t.state)).toEqual(["failed", "failed", "failed", "failed", "done"]);
    await q.tick();
    expect(q.view().order).toEqual([]);
    expect(q.view().status).toBe("idle: nothing queued");
    expect(readdirSync(join(harness, "queue", "jobs")).filter((f) => f.endsWith(".args.json"))).toEqual([]);   // nothing was launched
  });
  describe("edit a job that has not started (plan 2026-12-14-queue-edit)", () => {
    const png = "data:image/png;base64," + Buffer.from("png-bytes").toString("base64");
    const steps: Step[] = [{ agent: "coder", model: "local" }, { agent: "visual-review", model: "opus", rounds: 2 } as Step];
    test("keeps its id, place, created time and author; replaces text, steps and images", () => {
      const q = queue();
      const a = q.add({ dir: proj, text: "First.", kind: "chain", steps, images: [png], imageNames: ["ref.png"] }, "me") as Task;
      const b = q.add({ dir: proj, text: "Second.", kind: "chain", steps: [{ agent: "coder", model: "local" }] }, "me") as Task;
      const j = q.job(a.id)!;
      expect(j).toMatchObject({ id: a.id, dir: proj, text: "First.", priority: "normal", model: "default", steps, continuesFrom: null });
      expect((j.images as any[]).map((x) => x.name)).toEqual(["ref.png"]);
      expect((j.images as any[])[0].data).toBe(png);
      const e = q.edit(a.id, { dir: proj, text: "First, changed.", kind: "chain", steps: [{ agent: "judge", model: "local" }], priority: "high" }, "other") as Task;
      expect(typeof e).toBe("object");
      expect(e).toMatchObject({ id: a.id, created: a.created, by: "me", text: "First, changed.", priority: "high", chain: [{ agent: "judge", model: "local" }] });
      expect(e.images).toBeUndefined();
      expect(existsSync(join(harness, "queue", "jobs", `${a.id}.images`))).toBe(false);
      expect(readJ(join(proj, ".harness", "chains", a.id, "chain.json"))).toMatchObject({ request: "First, changed.", images: [], steps: [{ agent: "judge", model: "local" }] });
      const ids = readJ(join(harness, "queue", "queue.json")).tasks.map((t: Task) => t.id);
      expect(ids).toEqual([a.id, b.id]);
    });
    test("is refused once the job has started, and checked like add", () => {
      const q = queue();
      const a = q.add({ dir: proj, text: "First.", kind: "chain", steps }, "me") as Task;
      expect(q.edit(a.id, { dir: proj, text: "x", kind: "chain", steps: [{ agent: "wizard", model: "local" }] }, "me")).toBe("step 1: unknown agent wizard");
      expect(readJ(join(proj, ".harness", "chains", a.id, "chain.json")).request).toBe("First.");
      expect((q.edit(a.id, { dir: join(root, "code", "other"), text: "Kept folder.", kind: "chain", steps }, "me") as Task).dir).toBe(proj);
      writeFileSync(join(proj, ".harness", "chains", a.id, "state.json"), JSON.stringify({ steps: [] }));   // launched once: back in the queue after an approval
      expect(q.edit(a.id, { dir: proj, text: "x", kind: "chain", steps }, "me")).toMatch(/has not started/);
      expect(q.job(a.id)).toBeNull();
      const view = (id: string) => q.view().tasks.find((t: Task) => t.id === id) as Task & { editable?: boolean };
      expect(view(a.id).editable).toBeUndefined();
      const b = q.add({ dir: proj, text: "Second.", kind: "chain", steps }, "me") as Task;
      expect(view(b.id).editable).toBe(true);
      expect(q.edit("nope", { dir: proj, text: "x", kind: "chain", steps }, "me")).toMatch(/has not started/);
    });
    // Operator 2026-12-22: a chain that failed at step 1 had no Edit, only Retry with the same steps.
    test("a job that failed before finishing a step can be edited and starts over; one with a finished step cannot", () => {
      const q0 = queue(), a = q0.add({ dir: proj, text: "First.", kind: "chain", steps }, "me") as Task;
      const qf = join(harness, "queue", "queue.json"), db = readJ(qf); Object.assign(db.tasks[0], { state: "failed", error: "failed at step 1", finished: Date.now(), step: 1 }); writeFileSync(qf, JSON.stringify(db));
      const sf = join(proj, ".harness", "chains", a.id, "state.json"), one = { status: "failed", sessions: [], error: "x" };
      const q = queue(), view = () => q.view().tasks.find((t: Task) => t.id === a.id) as Task & { editable?: boolean };
      writeFileSync(sf, JSON.stringify({ step: 2, result: "failed", steps: [{ status: "done", sessions: [] }, one] }));
      expect(view().editable).toBeUndefined(); expect(q.job(a.id)).toBeNull();
      expect(q.edit(a.id, { dir: proj, text: "x", kind: "chain", steps }, "me")).toMatch(/failed before finishing a step/);
      writeFileSync(sf, JSON.stringify({ step: 1, result: "failed", steps: [one] }));
      expect(view().editable).toBe(true); expect(q.job(a.id)).toMatchObject({ failed: true, text: "First." });
      const e = q.edit(a.id, { dir: proj, text: "First.", kind: "chain", steps: [{ agent: "coder", model: "local", effort: "low" }] }, "me") as Task;
      expect(e).toMatchObject({ id: a.id, state: "queued", chain: [{ agent: "coder", model: "local", effort: "low" }] });
      expect(e.error).toBeUndefined(); expect(e.finished).toBeUndefined(); expect(existsSync(sf)).toBe(false);
    });
  });
});
