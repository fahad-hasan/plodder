import { describe, expect, test } from "bun:test";
import { chainCost, transpileTs } from "../../dashboard/chaincost";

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
