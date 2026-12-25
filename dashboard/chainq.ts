// Queue helpers for chain tasks (plan 2026-12-12-agent-chains, Task 5): which task runs next (a project with a task
// waiting on the operator is held), what a chain's state.json means for its task, and a project's output list.
// No queue state here: queue.ts calls these.

import { existsSync, linkSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import type { ChainState, Output } from "../orchestrator/src/chain";
import { projectPlans, renameRetry } from "../orchestrator/src/chainfs";
import type { State as TaskState, Task } from "./queue";

const prio = { high: 0, normal: 1, low: 2 } as const;
const WAITING: TaskState[] = ["questions", "plan_ready"];   // a waiting chain is one of these too (chainTaskState)

/** A queued task is held while an earlier task in the same project waits on the operator (questions or approval). */
const held = (t: Task, tasks: Task[]) =>
  tasks.some((u) => u !== t && WAITING.includes(u.state) && u.created < t.created && u.dir.toLowerCase() === t.dir.toLowerCase());

/** Queued tasks in run order: a job in the middle of a Switch model step, then priority, then oldest; held tasks after
 *  the ones that can run. */
export function queueOrder(tasks: Task[]): Task[] {
  const q = tasks.filter((t) => t.state === "queued").sort((a, b) => +!!b.switching - +!!a.switching || prio[a.priority] - prio[b.priority] || a.created - b.created);
  return [...q.filter((t) => !held(t, tasks)), ...q.filter((t) => held(t, tasks))];
}

/** The task to start next: priority, then oldest queued, skipping a task whose project has an earlier task waiting. */
export function nextTask(tasks: Task[]): Task | undefined {
  return queueOrder(tasks).find((t) => !held(t, tasks));
}

/** What a chain run's state.json means for its queue task. `stage` is a short line for the task card. */
export function chainTaskState(s: ChainState): { state: TaskState; stage?: string } {
  const n = s.step, cur = s.steps?.[n - 1];
  if (s.result === "done") return { state: "done", stage: "done" };
  if (s.result === "stopped") return { state: "cancelled", stage: `stopped at step ${n}` };
  if (s.result === "waiting" && cur?.wait === "questions") return { state: "questions", stage: `questions at step ${n}` };
  if (s.result === "waiting" && cur?.wait === "approval") return { state: "plan_ready", stage: `approval at step ${n}` };
  if (s.result === "waiting" && cur?.wait === "model") return { state: "queued", stage: `switching the model at step ${n}` };
  return { state: "failed", stage: `failed at step ${n}${cur?.error ? `: ${cur.error}` : ""}` };
}

/** A project's outputs (`<dir>/.harness/outputs.json`), newest first. When the file is missing, the project's plans
 *  (`.harness/plans/<name>/plan.md` as "Plan (<date>)" and the old Feature kinds' `.harness/runs/<run>/plan.md` as
 *  "Build plan (<date>)", each with a plan.json) are seeded into it. The seed never replaces a file the chain runner
 *  wrote in the meantime. */
export function readOutputs(dir: string): Output[] {
  const f = join(dir, ".harness", "outputs.json");
  const newestFirst = (l: Output[]) => [...l].sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0));
  const read = (): Output[] => { try { const l = JSON.parse(readFileSync(f, "utf8").replace(/^﻿/, "")); return Array.isArray(l) ? l : []; } catch { return []; } };
  if (existsSync(f)) return newestFirst(read());
  const seed = projectPlans(dir);
  if (!seed.length) return [];
  // Created only if still missing: a hard link of a finished temp file, which fails when the runner got there first.
  mkdirSync(dirname(f), { recursive: true });
  const tmp = `${f}.${process.pid}.seed.tmp`;
  writeFileSync(tmp, JSON.stringify(seed, null, 1));
  try { linkSync(tmp, f); } catch { /* the runner wrote it first */ }
  rmSync(tmp, { force: true });
  return newestFirst(read());
}

/** The task card's name for a chain's plan of record: its label in outputs.json (read only, never seeded), else the
 *  label of a plan made outside chains, else the file name. A Planner step's plan of record is `<n>-planner/plan.md`
 *  while its output is `<n>-planner.md` (chain.ts planJsonFor), so both count as the same plan. */
export function planLabel(dir: string, path: string): string {
  const p = resolve(path);
  const same = (o: Output) => !!o.path && (resolve(o.path) === p || resolve(o.path.replace(/\.md$/, ""), "plan.md") === p);
  let list: Output[] = [];
  try { const l = JSON.parse(readFileSync(join(dir, ".harness", "outputs.json"), "utf8").replace(/^\uFEFF/, "")); if (Array.isArray(l)) list = l; } catch { /* none */ }
  return list.find(same)?.label ?? projectPlans(dir).find(same)?.label ?? basename(path);
}

/** Reads a chain's state.json, edits it and writes it back through a temp file and a rename in the same folder (the
 *  runner reads it at any moment, as chain.ts writes it). Returns null when there is no state file. */
export function editChainState(file: string, edit: (s: ChainState) => void): ChainState | null {
  if (!existsSync(file)) return null;
  const s: ChainState = JSON.parse(readFileSync(file, "utf8").replace(/^﻿/, ""));
  edit(s);
  const tmp = `${file}.${process.pid}.q.tmp`;
  writeFileSync(tmp, JSON.stringify(s, null, 1));
  renameRetry(tmp, file);   // tried again when Windows holds the file for a moment
  return s;
}

/** What an agent is told when its turn was cut off by a stop and the job carries on (plan 2026-12-23-queue-stop-restart). */
const WAS_STOPPED = "This job was stopped in the middle of your last turn and has now started again. Check what is already done, then carry on.";
/** Makes a stopped chain runnable again: the stop marks go, and a turn that was cut off is sent again in the same
 *  session. Without that the runner would wait for it and read the interrupted turn as the step's answer. */
export function resumable(s: ChainState) {
  delete s.stopped; delete s.result;
  for (const st of s.steps) {
    delete st.stopped;
    for (const turn of [st, st.shotTaker]) if (turn?.sent && !turn.ended) Object.assign(turn, { sent: false, next: WAS_STOPPED });
  }
}
