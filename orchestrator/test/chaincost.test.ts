import { describe, expect, test } from "bun:test";
import { chainCost, chainSessionIds, transpileTs } from "../../dashboard/chaincost";

describe("chainCost", () => {
  test("sums cloud cost per session, unknown sessions count 0", () => {
    const costs: Record<string, number> = { a: 0.5, b: 0.25 };
    const r = chainCost(["a", "b", "c"], (id) => (id in costs ? { cloud: costs[id] } : null));
    expect(r.cost).toBeCloseTo(0.75);
    expect(r.sessions).toEqual([{ id: "a", cost: 0.5 }, { id: "b", cost: 0.25 }, { id: "c", cost: 0 }]);
  });
  test("no sessions", () => {
    expect(chainCost([], () => null)).toEqual({ cost: 0, sessions: [] });
  });
});

describe("transpileTs", () => {
  test("turns chainlogic.ts into an ES module with exports", async () => {
    const src = await Bun.file(new URL("../src/chainlogic.ts", import.meta.url).pathname).text();
    const js = transpileTs(src);
    expect(js).toContain("export");
    expect(js).not.toContain(": Step[]");
  });
});

describe("chainSessionIds (final fix wave)", () => {
  test("the running chain's sessions from its state, in step order, then any the task has that the state lacks", () => {
    const state = { step: 2, steps: [{ status: "done", sessions: ["a", "b"] }, { status: "running", sessions: ["c"] }, { status: "pending", sessions: [] }] };
    expect(chainSessionIds(state as any, [])).toEqual(["a", "b", "c"]);
    expect(chainSessionIds(state as any, ["a", "z"])).toEqual(["a", "b", "c", "z"]);
  });
  test("a Visual Review's shot-taker sessions count too, after the step's own (plan 2026-12-20-visual-review-take-shots)", () => {
    const state = { steps: [{ status: "done", sessions: ["r"], shotSessions: ["t1", "t2"] }, { status: "pending", sessions: [] }] };
    expect(chainSessionIds(state as any, [])).toEqual(["r", "t1", "t2"]);
  });
  test("no state: the task's own list", () => {
    expect(chainSessionIds(null, ["x"])).toEqual(["x"]);
    expect(chainSessionIds(undefined, undefined)).toEqual([]);
  });
});
