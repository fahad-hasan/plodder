import { describe, expect, test } from "bun:test";
import { DownWatch, StallWatch, quietOf, taskNotes, type TaskSnap, liveSessionOf } from "../../dashboard/notify";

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
    expect(taskNotes(m(a), [b], label)).toEqual([{ title: "Islewright: Coder done", body: "49m. Restyle the world", tag: "t1-2", task: "t1" }]);
    expect(taskNotes(m(b), [c], label)[0].body).toBe("1m, 5 findings. Restyle the world");
  });

  test("a Switch model step is not announced (plan 2026-12-25-switch-model-step)", () => {
    const a = snap("queued", [["coder", "done"], ["switch-model", "waiting"], ["coder", "pending"]]);
    const b = snap("running", [["coder", "done"], ["switch-model", "done"], ["coder", "running"]]);
    expect(taskNotes(m(a), [b], label)).toEqual([]);
  });

  test("the chain ending is one notification with minutes and cost; its last step is folded in", () => {
    const a = snap("running", [["coder", "done"], ["coder", "running"]]);
    const b = snap("done", [["coder", "done"], ["coder", "done", { minutes: 54.5 }]], { minutes: 106.3, cost: 1.5788 });
    expect(taskNotes(m(a), [b], label)).toEqual([{ title: "Islewright: chain done", body: "2 steps, 1h 46m, $1.58. Restyle the world", tag: "t1-end", task: "t1" }]);
  });

  test("a local-only chain says no cost", () => {
    const b = snap("done", [["coder", "done"]], { minutes: 30, cost: 0 });
    expect(taskNotes(m(snap("running", [["coder", "running"]])), [b], label)[0].body).toBe("1 step, 30m. Restyle the world");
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
    expect(w.update("The model server", false, 120_000)).toEqual({ title: "The model server is down", body: "Not answering for 2m.", tag: "down-The model server" });
    expect(w.update("The model server", false, 400_000)).toBeNull();
    expect(w.update("The model server", true, 410_000)).toEqual({ title: "The model server is back up", body: "Down for 7m.", tag: "down-The model server" });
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

// Plan 2026-12-20-chain-stall-alert: a running step quiet for 20 minutes is said once, again hourly, and its recovery.
describe("stalls", () => {
  const MIN = 60_000;
  const t0 = 1_000_000_000;
  const running = (o: object = {}) => ({ status: "running", sessions: ["ses_1"], started: t0, ...o });
  const idleSess = { id: "ses_1", time: { busy: t0, idle: t0 + MIN } };

  test("why it is quiet: a declared wait on a background job comes first, with the commands", () => {
    const q = quietOf(running({ waitingJobs: { commands: ["node server.mjs"], since: t0 + 2 * MIN } }), idleSess);
    expect(q).toEqual({ since: t0 + 2 * MIN, why: "the step finished its turn; the chain waits for the background job `node server.mjs`" });
  });

  test("why it is quiet: an idle session, no session yet, or nothing when busy or not running", () => {
    expect(quietOf(running(), idleSess)).toEqual({ since: t0 + MIN, why: "the session is idle and the chain has not moved on" });
    expect(quietOf(running({ sessions: [] }), undefined)).toEqual({ since: t0, why: "the step has not started a session" });
    expect(quietOf(running(), { id: "ses_1", time: { busy: t0 + 2 * MIN, idle: t0 + MIN } })).toBeNull();   // busy: working
    expect(quietOf(running(), { id: "ses_1", time: { busy: t0 } })).toBeNull();                              // first turn: no idle mark yet
    expect(quietOf({ ...running(), status: "done" }, idleSess)).toBeNull();
  });

  const inp = (quiet: { since: number; why: string } | null, step = 2) =>
    ({ id: "t1", project: "racer", title: "Add two new tracks", step, label: "Coder", quiet });
  const q = { since: t0, why: "the step finished its turn; the chain waits for the background job `node server.mjs`" };

  test("said once at 20 minutes, with the reason, and not at 19", () => {
    const w = new StallWatch();
    expect(w.update(inp(q), t0 + 19 * MIN)).toBeNull();
    const n = w.update(inp(q), t0 + 20 * MIN)!;
    expect(n.title).toBe("racer: Coder stuck for 20m");
    expect(n.body).toBe("The step finished its turn; the chain waits for the background job `node server.mjs`. Add two new tracks");
    expect(n.task).toBe("t1");
    expect(w.update(inp(q), t0 + 30 * MIN)).toBeNull();
  });

  test("said again an hour later while it stays quiet", () => {
    const w = new StallWatch();
    w.update(inp(q), t0 + 20 * MIN);
    expect(w.update(inp(q), t0 + 79 * MIN)).toBeNull();
    expect(w.update(inp(q), t0 + 80 * MIN)?.title).toBe("racer: Coder stuck for 1h 20m");
  });

  test("moving again when it is no longer quiet, or the chain went on to another step; nothing if it was never said", () => {
    const w = new StallWatch();
    w.update(inp(q), t0 + 25 * MIN);
    const n = w.update(inp(null), t0 + 31 * MIN)!;
    expect(n.title).toBe("racer: Coder moving again");
    expect(n.body).toBe("After 31m. Add two new tracks");
    expect(w.update(inp(null), t0 + 32 * MIN)).toBeNull();
    w.update(inp(q), t0 + 40 * MIN);
    expect(w.update(inp({ since: t0 + 41 * MIN, why: "x" }, 3), t0 + 42 * MIN)?.title).toBe("racer: Coder moving again");
    expect(new StallWatch().update(inp(null), t0)).toBeNull();
  });

  test("a model load holds it, and stuck() lists what the Now page shows", () => {
    const w = new StallWatch();
    expect(w.update(inp(q), t0 + 25 * MIN, true)).toBeNull();
    expect(w.stuck(t0 + 25 * MIN)).toEqual({});
    w.update(inp(q), t0 + 26 * MIN);
    expect(w.stuck(t0 + 27 * MIN)).toEqual({ t1: { minutes: 27, why: q.why, step: 2 } });
    w.forget(new Set());
    expect(w.stuck(t0 + 28 * MIN)).toEqual({});
  });
});

describe("liveSessionOf (plan 2026-12-20-visual-review-take-shots)", () => {
  test("the shot taker's session while one works, else the step's newest", () => {
    expect(liveSessionOf({ sessions: ["r"], shotTaker: { sessions: ["t"] } })).toBe("t");
    expect(liveSessionOf({ sessions: ["r"], shotTaker: { sessions: [] } })).toBe("r");
    expect(liveSessionOf({ sessions: ["q", "r"] })).toBe("r");
    expect(liveSessionOf({})).toBeUndefined();
  });
});

describe("quietOf names a shot taker's background job (plan 2026-12-20-visual-review-take-shots)", () => {
  test("the shot taker's job wait comes first", () => {
    const q = quietOf({ status: "running", sessions: ["r"], shotTaker: { sessions: ["t"], waitingJobs: { commands: ["bun shots"], since: 5 } } } as any, null);
    expect(q?.since).toBe(5);
    expect(q?.why).toContain("bun shots");
  });
});
