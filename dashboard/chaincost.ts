// Pure helpers for the chain endpoints of server.ts (which starts a server on import, so it cannot be tested directly).

/** Cloud spend of a chain: the sum of each step session's cloud cost. A session not counted yet costs 0. */
export function chainCost(ids: string[], sumOf: (id: string) => { cloud: number } | null): { cost: number; sessions: { id: string; cost: number }[] } {
  const sessions = ids.map((id) => ({ id, cost: sumOf(id)?.cloud ?? 0 }));
  return { cost: sessions.reduce((a, s) => a + s.cost, 0), sessions };
}

/** TypeScript to browser JavaScript (types stripped, ES module syntax kept). */
export function transpileTs(src: string): string {
  return new Bun.Transpiler({ loader: "ts" }).transformSync(src);
}
