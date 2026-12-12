import { describe, expect, test } from "bun:test";
import { extractJson, validate, ready, type Task } from "../src/graph";

const task = (id: string, over: Partial<Task> = {}): Task => ({
  id, goal: `Do the thing for ${id} properly.`, reads: [], writes: [`src/${id}.py`], tests: [`tests/test_${id}.py`],
  depends_on: [], done_when: `python -m pytest tests/test_${id}.py -q`, ...over,
});
const graph = (tasks: Task[]) => ({ summary: "Add a feature.", test_command: "python -m pytest -q", tasks });

describe("extractJson", () => {
  test("reads a fenced json block", () => {
    expect(extractJson('Here:\n```json\n{"a": 1}\n```\nthanks')).toEqual({ a: 1 });
  });
  test("falls back to the outermost braces", () => {
    expect(extractJson('sure {"a": {"b": 2}} done')).toEqual({ a: { b: 2 } });
  });
  test("throws without JSON", () => {
    expect(() => extractJson("no json here")).toThrow();
  });
});

describe("validate", () => {
  test("accepts a good graph", () => {
    expect(validate(graph([task("t1"), task("t2", { depends_on: ["t1"] })]))).toEqual([]);
  });
  test("rejects missing fields, bad ids, unknown keys", () => {
    const errs = validate({ summary: "x", tasks: [{ id: "a1", goal: "short", extra: 1 }] });
    expect(errs.some((e) => e.includes("test_command"))).toBe(true);
    expect(errs.some((e) => e.includes("summary"))).toBe(true);
    expect(errs.some((e) => e.includes("id must look like"))).toBe(true);
    expect(errs.some((e) => e.includes('unknown key "extra"'))).toBe(true);
  });
  test("accepts split task ids like t3.1, rejects deeper ones", () => {
    expect(validate(graph([task("t1"), task("t3.1", { depends_on: ["t1"] }), task("t3.2", { depends_on: ["t3.1"] })]))).toEqual([]);
    expect(validate(graph([task("t3.1.1")])).some((e) => e.includes("id must look like"))).toBe(true);
  });
  test("requires tests and writes", () => {
    const errs = validate(graph([task("t1", { tests: [], writes: [] })]));
    expect(errs.some((e) => e.includes("tests must have 1 to 3"))).toBe(true);
    expect(errs.some((e) => e.includes("writes must have 1 to 5"))).toBe(true);
  });
  test("rejects unknown dependencies, duplicates and cycles", () => {
    expect(validate(graph([task("t1", { depends_on: ["t9"] })]))[0]).toContain("unknown task t9");
    expect(validate(graph([task("t1"), task("t1")]))[0]).toContain("duplicate id");
    const cyc = validate(graph([task("t1", { depends_on: ["t2"] }), task("t2", { depends_on: ["t1"] })]));
    expect(cyc[0]).toContain("cycle");
  });
  test("rejects unordered tasks writing the same file, accepts ordered ones", () => {
    const clash = validate(graph([task("t1", { writes: ["app.py"] }), task("t2", { writes: ["./APP.py"] })]));
    expect(clash[0]).toContain("both write");
    const ordered = validate(graph([task("t1", { writes: ["app.py"] }), task("t2", { writes: ["app.py"], depends_on: ["t1"] })]));
    expect(ordered).toEqual([]);
  });
  test("rejects more than 12 tasks", () => {
    const many = Array.from({ length: 13 }, (_, i) => task(`t${i + 1}`));
    expect(validate(graph(many))[0]).toContain("1 to 12");
  });
});

describe("ready", () => {
  const tasks = [
    task("t1"),
    task("t2", { depends_on: ["t1"] }),
    task("t3", { depends_on: ["t1"] }),
    task("t4", { depends_on: ["t1"], writes: ["src/t2.py"] }),
  ];
  test("waits for dependencies", () => {
    expect(ready(tasks, { t1: "pending", t2: "pending", t3: "pending", t4: "pending" }, 2).map((t) => t.id)).toEqual(["t1"]);
  });
  test("runs at most `slots` tasks and never two that share a file", () => {
    const st = { t1: "done", t2: "pending", t3: "pending", t4: "pending" } as const;
    expect(ready(tasks, { ...st }, 2).map((t) => t.id)).toEqual(["t2", "t3"]);
    expect(ready(tasks, { ...st }, 1).map((t) => t.id)).toEqual(["t2"]);
    // t2 is running and writes src/t2.py, so t4 (also src/t2.py) must wait; t3 can go.
    expect(ready(tasks, { ...st, t2: "running" }, 2).map((t) => t.id)).toEqual(["t3"]);
  });
  test("a failed dependency blocks its dependents", () => {
    expect(ready(tasks, { t1: "failed", t2: "pending", t3: "pending", t4: "pending" }, 2)).toEqual([]);
  });
});
