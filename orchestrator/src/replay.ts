// Task replay: rebuild a finished run as it stood just before one task started, so that task can be built again
// under a different model setting (reasoning effort, quant) and compared on time and quality. A replay costs one
// task's time (~40 min) instead of a whole game (~4 h). Plan: plans/local-harness.md "Task replay benchmark".
//
//   bun run src/replay.ts seed <run-state.json> <task> <new-root> <out-state.json>
//   bun run src/replay.ts files <run-state.json> <task>      (JSON: { remove, restore } for the project files)

import { readFileSync, writeFileSync } from "node:fs";

/** The tasks that had started before `target` in the run, in run order (from the run's events). */
export function doneBefore(events: { kind: string; task?: string; t: string }[], target: string): string[] {
  const first = new Map<string, number>();
  for (const e of events) if (e.task && !first.has(e.task) && /_phase$|_review$/.test(e.kind)) first.set(e.task, Date.parse(e.t));
  const at = first.get(target);
  if (at == null) throw new Error(`task ${target} never ran in this run`);
  return [...first.entries()].filter(([id, t]) => id !== target && t < at).sort((a, b) => a[1] - b[1]).map(([id]) => id);
}

/** A resume state with `done` tasks finished (their real records and reports kept) and `target` pending; every
 *  later task is removed from the graph, so the run stops after `target`. Plan, requirements and contracts are kept
 *  whole: the task card shows only what the task covers and uses, so it reads as it did in the original run. */
export function seedState(st: any, target: string, done: string[], root: string): any {
  const keep = new Set([...done, target]);
  const tasks = st.graph.tasks.filter((t: any) => keep.has(t.id));
  if (!tasks.some((t: any) => t.id === target)) throw new Error(`task ${target} is not in the run's graph`);
  for (const d of done) if (st.tasks[d]?.state !== "done") throw new Error(`task ${d} was not done in the run`);
  const missing = tasks.find((t: any) => t.id === target).depends_on.filter((d: string) => !done.includes(d));
  if (missing.length) throw new Error(`task ${target} depends on ${missing.join(", ")}, which had not run before it`);
  const records: Record<string, any> = {};
  for (const d of done) records[d] = st.tasks[d];
  records[target] = { state: "pending", attempts: 0, sessions: [], tokens: { input: 0, output: 0, reasoning: 0 } };
  const { finished, outcome, acceptance, ...rest } = st;
  return { ...rest, root, created: new Date().toISOString(), split: [], tasks: records, graph: { ...st.graph, tasks } };
}

/** Project files to take away so the folder matches the moment before `target`: what `target` and every later task
 *  wrote or tested. A file a finished task also wrote (racer: src/main.ts, t1 then t12) cannot simply go: it must be
 *  put back as the finished task left it, so it is listed under `restore` instead. */
export function filesToReset(st: any, target: string, done: string[]): { remove: string[]; restore: string[] } {
  const owned = new Set<string>();
  for (const t of st.graph.tasks) if (done.includes(t.id)) for (const f of [...t.writes, ...t.tests]) owned.add(f);
  const later = new Set<string>();
  for (const t of st.graph.tasks) if (!done.includes(t.id)) for (const f of [...t.writes, ...t.tests]) later.add(f);
  const all = [...later].sort();
  return { remove: all.filter((f) => !owned.has(f)), restore: all.filter((f) => owned.has(f)) };
}

if (import.meta.main) {
  const [cmd, stateFile, target, a, b] = process.argv.slice(2);
  const st = JSON.parse(readFileSync(stateFile, "utf8"));
  const eventsFile = stateFile.replace(/state\.json$/, "events.jsonl");
  const events = readFileSync(eventsFile, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  const done = doneBefore(events, target);
  if (cmd === "seed") {
    writeFileSync(b, JSON.stringify(seedState(st, target, done, a), null, 2));
    console.log(`seeded ${target} after ${done.join(", ")} -> ${b}`);
  } else if (cmd === "files") {
    console.log(JSON.stringify({ done, ...filesToReset(st, target, done) }));
  } else {
    console.error("usage: replay.ts seed <state.json> <task> <new-root> <out.json> | files <state.json> <task>");
    process.exit(2);
  }
}
