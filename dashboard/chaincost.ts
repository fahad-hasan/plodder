// Pure helpers for the chain endpoints of server.ts (which starts a server on import, so it cannot be tested directly).

/** Cloud spend of a chain: the sum of each step session's cloud cost. A session not counted yet costs 0. */
export function chainCost(ids: string[], sumOf: (id: string) => { cloud: number } | null): { cost: number; sessions: { id: string; cost: number }[] } {
  const sessions = ids.map((id) => ({ id, cost: sumOf(id)?.cloud ?? 0 }));
  return { cost: sessions.reduce((a, s) => a + s.cost, 0), sessions };
}

/** A chain's sessions for its cost: every step's sessions from its state.json, in step order (so a running step's
 *  session counts while it runs), then any the queue task lists that the state lacks. The task's own list is set only
 *  when a launch ends. */
export function chainSessionIds(state: { steps?: { sessions?: string[]; shotSessions?: string[] }[] } | null | undefined, taskSessions: string[] | undefined): string[] {
  // A Visual Review's shot-taker sessions (plan 2026-12-20-visual-review-take-shots) follow the step's own.
  const ids = (state?.steps ?? []).flatMap((s) => [...(s?.sessions ?? []), ...(s?.shotSessions ?? [])]);
  for (const id of taskSessions ?? []) ids.push(id);
  return [...new Set(ids)];
}

/** TypeScript to browser JavaScript (types stripped, ES module syntax kept). */
export function transpileTs(src: string): string {
  return new Bun.Transpiler({ loader: "ts" }).transformSync(src);
}
