// Task graph: parsing the planner's reply, validating it, and scheduling.
// Mirrors schema/task-graph.schema.json, plus the checks a schema cannot express
// (unique ids, known dependencies, no cycles, no unordered tasks writing the same file).

export interface Task {
  id: string;
  goal: string;
  reads: string[];
  writes: string[];
  tests: string[];
  depends_on: string[];
  done_when: string;
  covers?: string[];          // requirement ids (planner v2)
  outcome?: string;           // continuous mode (v3 Part A): what the user can do when the milestone is done, plain words
}

export interface Graph {
  summary: string;
  test_command: string;
  tasks: Task[];
}

const ID = /^t[0-9]{1,2}(\.[0-9])?$/;   // t3.1, t3.2: the tasks a split of t3 makes
const TASK_KEYS = ["id", "goal", "reads", "writes", "tests", "depends_on", "done_when", "covers"];

/** Pulls the JSON object out of a model reply: a ```json block if present, else the outermost braces. */
export function extractJson(reply: string): unknown {
  const fence = reply.match(/```(?:json)?\s*\n([\s\S]*?)```/);
  const text = fence ? fence[1] : reply.slice(reply.indexOf("{"), reply.lastIndexOf("}") + 1);
  if (!text.trim()) throw new Error("no JSON object in the reply");
  return JSON.parse(text);
}

function strList(v: unknown, field: string, errs: string[], min: number, max: number) {
  if (!Array.isArray(v) || v.some((x) => typeof x !== "string" || !x.trim())) {
    errs.push(`${field} must be a list of non-empty strings`);
    return;
  }
  if (v.length < min || v.length > max) errs.push(`${field} must have ${min} to ${max} items (has ${v.length})`);
}

const norm = (p: string) => p.replace(/\\/g, "/").replace(/^\.\//, "").toLowerCase();

/** Returns a list of problems; empty means the graph is valid. Messages are written for the planner to fix. */
export function validate(g: any, maxTasks = 12): string[] {
  const errs: string[] = [];
  if (typeof g !== "object" || g === null || Array.isArray(g)) return ["the reply must be one JSON object"];
  for (const k of Object.keys(g)) if (!["summary", "test_command", "tasks"].includes(k)) errs.push(`unknown top-level key "${k}"`);
  if (typeof g.summary !== "string" || g.summary.trim().length < 5) errs.push("summary must be a sentence");
  if (typeof g.test_command !== "string" || g.test_command.trim().length < 2) errs.push("test_command must be a command");
  if (!Array.isArray(g.tasks) || g.tasks.length < 1 || g.tasks.length > maxTasks) {
    errs.push(`tasks must be a list of 1 to ${maxTasks} tasks`);
    return errs;
  }
  const ids = new Set<string>();
  g.tasks.forEach((t: any, i: number) => {
    const where = `task ${t?.id ?? i + 1}`;
    if (typeof t !== "object" || t === null) return errs.push(`${where} must be an object`);
    for (const k of Object.keys(t)) if (!TASK_KEYS.includes(k)) errs.push(`${where}: unknown key "${k}"`);
    if (typeof t.id !== "string" || !ID.test(t.id)) errs.push(`${where}: id must look like t1, t2, ...`);
    else if (ids.has(t.id)) errs.push(`${where}: duplicate id`);
    else ids.add(t.id);
    if (typeof t.goal !== "string" || t.goal.trim().length < 10) errs.push(`${where}: goal must be 1-3 sentences`);
    strList(t.reads, `${where}: reads`, errs, 0, 8);
    strList(t.writes, `${where}: writes`, errs, 1, 5);
    strList(t.tests, `${where}: tests`, errs, 1, 3);
    if (!Array.isArray(t.depends_on) || t.depends_on.some((d: unknown) => typeof d !== "string")) errs.push(`${where}: depends_on must be a list of task ids`);
    if (typeof t.done_when !== "string" || t.done_when.trim().length < 2) errs.push(`${where}: done_when must be a test command`);
  });
  if (errs.length) return errs;

  const tasks = g.tasks as Task[];
  for (const t of tasks) {
    for (const d of t.depends_on) {
      if (!ids.has(d)) errs.push(`task ${t.id}: depends on unknown task ${d}`);
      if (d === t.id) errs.push(`task ${t.id}: depends on itself`);
    }
  }
  if (errs.length) return errs;
  const cycle = findCycle(tasks);
  if (cycle) errs.push(`dependency cycle: ${cycle.join(" -> ")}`);
  if (errs.length) return errs;

  // Two tasks that write the same file must be ordered, or a parallel run could clash.
  const before = ancestors(tasks);
  for (let i = 0; i < tasks.length; i++) {
    for (let j = i + 1; j < tasks.length; j++) {
      const a = tasks[i], b = tasks[j];
      const shared = a.writes.map(norm).filter((w) => b.writes.map(norm).includes(w));
      if (shared.length && !before.get(a.id)!.has(b.id) && !before.get(b.id)!.has(a.id)) {
        errs.push(`tasks ${a.id} and ${b.id} both write ${shared.join(", ")}: make one depend on the other`);
      }
    }
  }
  return errs;
}

/** Only what scheduling needs (continuous mode validates nothing else): known dependencies, no cycles. */
export function orderProblems(tasks: Task[]): string[] {
  const ids = new Set(tasks.map((t) => t.id));
  const errs: string[] = [];
  for (const t of tasks) for (const d of t.depends_on) {
    if (!ids.has(d)) errs.push(`task ${t.id}: depends on unknown task ${d}`);
    if (d === t.id) errs.push(`task ${t.id}: depends on itself`);
  }
  if (errs.length) return errs;
  const cycle = findCycle(tasks);
  return cycle ? [`dependency cycle: ${cycle.join(" -> ")}`] : [];
}

function findCycle(tasks: Task[]): string[] | null {
  const by = new Map(tasks.map((t) => [t.id, t]));
  const state = new Map<string, 0 | 1 | 2>();
  const stack: string[] = [];
  const visit = (id: string): string[] | null => {
    state.set(id, 1);
    stack.push(id);
    for (const d of by.get(id)!.depends_on) {
      if (state.get(d) === 1) return [...stack.slice(stack.indexOf(d)), d];
      if (!state.get(d)) {
        const c = visit(d);
        if (c) return c;
      }
    }
    stack.pop();
    state.set(id, 2);
    return null;
  };
  for (const t of tasks) if (!state.get(t.id)) {
    const c = visit(t.id);
    if (c) return c;
  }
  return null;
}

/** For each task, the set of tasks that must finish before it (transitively). */
export function ancestors(tasks: Task[]): Map<string, Set<string>> {
  const by = new Map(tasks.map((t) => [t.id, t]));
  const memo = new Map<string, Set<string>>();
  const get = (id: string): Set<string> => {
    if (memo.has(id)) return memo.get(id)!;
    const s = new Set<string>();
    memo.set(id, s);
    for (const d of by.get(id)!.depends_on) {
      s.add(d);
      for (const x of get(d)) s.add(x);
    }
    return s;
  };
  for (const t of tasks) get(t.id);
  return memo;
}

export type TaskState = "pending" | "running" | "done" | "failed";

/**
 * Tasks that can start now: pending, all dependencies done, and (when something is already
 * running) no file overlap with the running tasks. At most `slots` tasks run at once.
 */
export function ready(tasks: Task[], state: Record<string, TaskState>, slots: number): Task[] {
  const running = tasks.filter((t) => state[t.id] === "running");
  const busy = new Set(running.flatMap((t) => [...t.writes, ...t.tests].map(norm)));
  const out: Task[] = [];
  for (const t of tasks) {
    if (running.length + out.length >= slots) break;
    if (state[t.id] !== "pending") continue;
    if (!t.depends_on.every((d) => state[d] === "done")) continue;
    const files = [...t.writes, ...t.tests].map(norm);
    if (files.some((f) => busy.has(f))) continue;
    files.forEach((f) => busy.add(f));
    out.push(t);
  }
  return out;
}
