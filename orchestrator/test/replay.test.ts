import { describe, expect, it } from "bun:test";
import { doneBefore, filesToReset, seedState } from "../src/replay";

// A small run shaped like racer run 4: t1 scaffold writes main.ts, t3 runs before t2's dependant t4, t5 later
// rewrites main.ts (as t12 did).
const graph = {
  summary: "s", test_command: "npx vitest run",
  tasks: [
    { id: "t1", goal: "g", reads: [], writes: ["package.json", "src/main.ts"], tests: ["tests/a.test.ts"], depends_on: [], done_when: "x" },
    { id: "t2", goal: "g", reads: [], writes: ["src/b.ts"], tests: ["tests/b.test.ts"], depends_on: ["t1"], done_when: "x" },
    { id: "t3", goal: "g", reads: [], writes: ["src/c.ts"], tests: ["tests/c.test.ts"], depends_on: ["t1"], done_when: "x" },
    { id: "t4", goal: "g", reads: [], writes: ["src/d.ts"], tests: ["tests/d.test.ts"], depends_on: ["t2"], done_when: "x" },
    { id: "t5", goal: "g", reads: [], writes: ["src/main.ts", "src/e.ts"], tests: ["tests/e.test.ts"], depends_on: ["t4"], done_when: "x" },
  ],
};
const rec = (n: number) => ({ state: "done", attempts: n, sessions: ["s" + n], tokens: { input: 1, output: 1, reasoning: 0 }, report: { status: "done", notes: "note " + n } });
const state = {
  version: 1, request: "r", root: "D:\\Code\\racer", created: "c", split: [{ x: 1 }], plan: { requirements: [], contracts: [] }, graph,
  tasks: { t1: rec(1), t2: rec(2), t3: rec(3), t4: rec(4), t5: rec(5) }, acceptance: { ok: true }, finished: "f", outcome: "done",
};
const ev = (task: string, t: string, kind = "test_phase") => ({ kind, task, t });
const events = [
  { kind: "say", t: "2026-01-01T00:00:00Z" },
  ev("t1", "2026-01-01T00:01:00Z"), ev("t1", "2026-01-01T00:02:00Z", "code_review"),
  ev("t2", "2026-01-01T00:03:00Z"), ev("t3", "2026-01-01T00:04:00Z"),
  ev("t4", "2026-01-01T00:05:00Z"), ev("t5", "2026-01-01T00:06:00Z"),
];

describe("replay", () => {
  it("lists the tasks that started before the target, in run order", () => {
    expect(doneBefore(events, "t4")).toEqual(["t1", "t2", "t3"]);
    expect(doneBefore(events, "t1")).toEqual([]);
    expect(() => doneBefore(events, "t9")).toThrow("never ran");
  });

  it("seeds a resume state: earlier tasks done with their reports, the target pending, later tasks gone", () => {
    const s = seedState(state, "t4", ["t1", "t2", "t3"], "D:\\Code\\replay-t4");
    expect(s.graph.tasks.map((t: any) => t.id)).toEqual(["t1", "t2", "t3", "t4"]);
    expect(Object.keys(s.tasks)).toEqual(["t1", "t2", "t3", "t4"]);
    expect(s.tasks.t2.report.notes).toBe("note 2");
    expect(s.tasks.t4).toEqual({ state: "pending", attempts: 0, sessions: [], tokens: { input: 0, output: 0, reasoning: 0 } });
    expect(s.root).toBe("D:\\Code\\replay-t4");
    expect(s.finished).toBeUndefined(); expect(s.outcome).toBeUndefined(); expect(s.acceptance).toBeUndefined();
    expect(s.split).toEqual([]);
    expect(s.plan).toEqual(state.plan);
    expect(state.graph.tasks).toHaveLength(5);  // the original is not changed
  });

  it("refuses a target whose dependencies had not run before it", () => {
    expect(() => seedState(state, "t4", ["t1", "t3"], "x")).toThrow("depends on t2");
  });

  it("removes what the target and later tasks made, and restores files a finished task also wrote", () => {
    expect(filesToReset(state, "t4", ["t1", "t2", "t3"])).toEqual({
      remove: ["src/d.ts", "src/e.ts", "tests/d.test.ts", "tests/e.test.ts"],
      restore: ["src/main.ts"],
    });
  });
});
