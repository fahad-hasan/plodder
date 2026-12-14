import { describe, expect, test } from "bun:test";
import { DownWatch, taskNotes, type TaskSnap } from "../../dashboard/notify";

// Plan 2026-12-14-plodder-notifications: each chain step done, the chain ending, errors, downs over 2 minutes.
const label = (a: string) => ({ planner: "Planner", coder: "Coder", judge: "Judge", approval: "Approval" }[a] ?? a);
const snap = (state: string, steps: [string, string, Partial<TaskSnap["steps"][0]>?][], extra: Partial<TaskSnap> = {}): TaskSnap =>
  ({ id: "t1", project: "Islewright", title: "Restyle the world", state, steps: steps.map(([agent, status, o]) => ({ agent, status, ...o })), ...extra });
const m = (s: TaskSnap) => new Map([[s.id, s]]);

describe("chain notifications", () => {
  test("the first look only records: nothing old is announced", () => {
    expect(taskNotes(null, [snap("done", [["coder", "done"]])], label)).toEqual([]);
  });

  test("a step finishing says which, how long, and the judge's findings", () => {
    const a = snap("running", [["planner", "done"], ["coder", "running"], ["judge", "pending"]]);
    const b = snap("running", [["planner", "done"], ["coder", "done", { minutes: 49.2 }], ["judge", "running"]]);
    const c = snap("running", [["planner", "done"], ["coder", "done"], ["judge", "done", { minutes: 1.1, findings: 5 }]]);
    expect(taskNotes(m(a), [b], label)).toEqual([{ title: "Islewright: Coder done", body: "49 min. Restyle the world", tag: "t1-2", task: "t1" }]);
    expect(taskNotes(m(b), [c], label)[0].body).toBe("1 min, 5 findings. Restyle the world");
  });

  test("the chain ending is one notification with minutes and cost; its last step is folded in", () => {
    const a = snap("running", [["coder", "done"], ["coder", "running"]]);
    const b = snap("done", [["coder", "done"], ["coder", "done", { minutes: 54.5 }]], { minutes: 106.3, cost: 1.5788 });
    expect(taskNotes(m(a), [b], label)).toEqual([{ title: "Islewright: chain done", body: "2 steps, 106 min, $1.58. Restyle the world", tag: "t1-end", task: "t1" }]);
  });

  test("a local-only chain says no cost", () => {
    const b = snap("done", [["coder", "done"]], { minutes: 30, cost: 0 });
    expect(taskNotes(m(snap("running", [["coder", "running"]])), [b], label)[0].body).toBe("1 step, 30 min. Restyle the world");
  });

  test("a failed chain names the failed step and the first line of the error", () => {
    const a = snap("running", [["planner", "done"], ["judge", "running"]]);
    const b = snap("failed", [["planner", "done"], ["judge", "failed", { error: "the reply has no findings\nmore detail" }]], { minutes: 5 });
    expect(taskNotes(m(a), [b], label)).toEqual([{ title: "Islewright: chain failed", body: "Judge failed: the reply has no findings", tag: "t1-end", task: "t1" }]);
  });

  test("a failed chain without a failed step uses the task's error", () => {
    const b = snap("failed", [["coder", "running"]], { error: "the job stopped without a result" });
    expect(taskNotes(m(snap("running", [["coder", "running"]])), [b], label)[0].body).toBe("the job stopped without a result");
  });

  test("a stopped chain says so", () => {
    const b = snap("cancelled", [["coder", "running"]]);
    expect(taskNotes(m(snap("running", [["coder", "running"]])), [b], label)[0].title).toBe("Islewright: chain stopped");
  });

  test("queueing, starting and an approval being given make no noise", () => {
    expect(taskNotes(new Map(), [snap("queued", [["coder", "pending"]])], label)).toEqual([]);
    expect(taskNotes(m(snap("queued", [["coder", "pending"]])), [snap("running", [["coder", "running"]])], label)).toEqual([]);
    const a = snap("plan_ready", [["planner", "done"], ["approval", "running"], ["coder", "pending"]]);
    const b = snap("running", [["planner", "done"], ["approval", "done"], ["coder", "running"]]);
    expect(taskNotes(m(a), [b], label)).toEqual([]);
  });

  test("the Planner asking questions says how many wait for an answer", () => {
    const a = snap("running", [["planner", "running"], ["approval", "pending"]]);
    const b = snap("questions", [["planner", "running"], ["approval", "pending"]], { questions: 3 });
    expect(taskNotes(m(a), [b], label)).toEqual([{ title: "Islewright: Planner has 3 questions",
      body: "Answer them or accept the recommended answers. Restyle the world", tag: "t1-wait", task: "t1" }]);
    expect(taskNotes(m(b), [b], label)).toEqual([]);   // still waiting: said once
    const one = snap("questions", [["planner", "running"]], { questions: 1 });
    expect(taskNotes(m(a), [one], label)[0].title).toBe("Islewright: Planner has 1 question");
  });

  test("a plan waiting for approval is one notification, the Planner finishing folded in", () => {
    const a = snap("running", [["planner", "running"], ["approval", "pending"], ["coder", "pending"]]);
    const b = snap("plan_ready", [["planner", "done", { minutes: 9 }], ["approval", "running"], ["coder", "pending"]]);
    expect(taskNotes(m(a), [b], label)).toEqual([{ title: "Islewright: plan ready for approval",
      body: "Read the plan and approve it to start the next step. Restyle the world", tag: "t1-wait", task: "t1" }]);
  });

  test("a second round of questions after answers is said again", () => {
    const q = snap("questions", [["planner", "running"]], { questions: 2 });
    const back = snap("queued", [["planner", "running"]]);
    expect(taskNotes(m(back), [q], label).map((n) => n.title)).toEqual(["Islewright: Planner has 2 questions"]);
  });

  test("an already finished chain is not announced again", () => {
    const b = snap("done", [["coder", "done"]], { minutes: 1, cost: 0 });
    expect(taskNotes(m(b), [b], label)).toEqual([]);
  });
});

describe("downs", () => {
  test("down for 2 minutes is announced once, and back up after that", () => {
    const w = new DownWatch(120_000);
    expect(w.update("The model server", false, 0)).toBeNull();
    expect(w.update("The model server", false, 119_000)).toBeNull();
    expect(w.update("The model server", false, 120_000)).toEqual({ title: "The model server is down", body: "Not answering for 2 min.", tag: "down-The model server" });
    expect(w.update("The model server", false, 400_000)).toBeNull();
    expect(w.update("The model server", true, 410_000)).toEqual({ title: "The model server is back up", body: "Down for 7 min.", tag: "down-The model server" });
  });

  test("a blip under 2 minutes says nothing either way", () => {
    const w = new DownWatch(120_000);
    w.update("OpenCode", false, 0);
    expect(w.update("OpenCode", true, 60_000)).toBeNull();
    expect(w.update("OpenCode", false, 70_000)).toBeNull();
    expect(w.update("OpenCode", false, 180_000)).toBeNull();   // the clock restarted at 70 s
  });

  test("a model load the queue started holds the clock", () => {
    const w = new DownWatch(120_000);
    w.update("The model server", false, 0, true);
    expect(w.update("The model server", false, 300_000, true)).toBeNull();
    expect(w.update("The model server", false, 310_000)).toBeNull();
    expect(w.update("The model server", false, 430_000)?.title).toBe("The model server is down");
  });
});
