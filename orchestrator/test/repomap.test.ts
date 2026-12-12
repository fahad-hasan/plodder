import { describe, expect, test, beforeAll, afterAll } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { symbolsOf, buildEntries, renderMap, detectTestCommand, repoMap } from "../src/repomap";

let root: string;
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "repomap-"));
  const w = (p: string, s: string) => { mkdirSync(join(root, p, ".."), { recursive: true }); writeFileSync(join(root, p), s); };
  w("todo/cli.py", "import argparse\n\ndef main():\n    pass\n\nclass Store:\n    def add(self, t):\n        pass\n    def _private(self):\n        pass\n");
  w("todo/__init__.py", "");
  w("tests/test_cli.py", "def test_main():\n    assert True\n");
  w("web/app.ts", "export function handler() {}\nexport class Router {}\nconst inner = 1;\nexport const PORT = 3000;\n");
  w("pyproject.toml", "[project]\nname='todo'\n");
  w("node_modules/lib/index.js", "export function hidden() {}\n");
  w(".venv/lib/x.py", "def hidden(): pass\n");
  w(".git/config", "[core]\n");
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("symbolsOf", () => {
  test("python top-level and method names, skipping dunders", () => {
    expect(symbolsOf("a.py", "def f():\n  pass\nclass C:\n    def m(self): pass\n    def __init__(self): pass\n")).toEqual(["f", "C", "m"]);
  });
  test("typescript exports", () => {
    expect(symbolsOf("a.ts", "export function f() {}\nexport class K {}\nexport type T = 1;\nconst x = 1;\n")).toEqual(["f", "K", "T"]);
  });
  test("typescript class methods, skipping constructors and control flow", () => {
    const src = "export class Inv {\n  private m = 1;\n  constructor() {}\n  add(item: Item): void {\n    if (x) {}\n  }\n  async load(): Promise<void> {}\n}\n";
    expect(symbolsOf("a.ts", src)).toEqual(["Inv", "add", "load"]);
  });
  test("unknown extensions have no symbols", () => {
    expect(symbolsOf("a.txt", "def f(): pass")).toEqual([]);
  });
});

describe("repo map", () => {
  test("lists source files with symbols, tests separately, skips vendored and dot folders", () => {
    const map = repoMap(root);
    expect(map).toContain("todo/cli.py: main, Store, add, _private");
    expect(map).toContain("web/app.ts: handler, Router, PORT");
    expect(map).toContain("tests:\n  tests/test_cli.py");
    expect(map).toContain("pyproject.toml");
    expect(map).not.toContain("hidden");
    expect(map).not.toContain(".git");
  });
  test("stays within budget by shortening symbol lists, then dropping files with a note", () => {
    const entries = Array.from({ length: 200 }, (_, i) => ({ path: `pkg/module_${i}.py`, symbols: Array.from({ length: 30 }, (_, j) => `function_${j}`), isTest: false }));
    const small = renderMap(entries, 3000);
    expect(small.length).toBeLessThanOrEqual(3000);
    expect(small).toContain("more files not shown");
    const medium = renderMap(entries.slice(0, 20), 3000);
    expect(medium.length).toBeLessThanOrEqual(3000);
    expect(medium).toContain("pkg/module_0.py");
  });
  test("detects pytest", () => {
    expect(detectTestCommand(root)).toBe("python -m pytest -q");
  });
  test("reports none for a project without tests", () => {
    const empty = mkdtempSync(join(tmpdir(), "repomap-empty-"));
    writeFileSync(join(empty, "main.py"), "print(1)\n");
    expect(detectTestCommand(empty)).toBe("none");
    rmSync(empty, { recursive: true, force: true });
  });
  test("uses a bun test script as is, and .harness/config.json overrides detection", () => {
    const p = mkdtempSync(join(tmpdir(), "repomap-bun-"));
    writeFileSync(join(p, "package.json"), JSON.stringify({ scripts: { test: "bun test" } }));
    expect(detectTestCommand(p)).toBe("bun test");
    mkdirSync(join(p, ".harness"));
    writeFileSync(join(p, ".harness", "config.json"), JSON.stringify({ test_command: "bun test --bail" }));
    expect(detectTestCommand(p)).toBe("bun test --bail");
    rmSync(p, { recursive: true, force: true });
  });
  test("buildEntries marks test files", () => {
    const e = buildEntries(root).find((x) => x.path === "tests/test_cli.py");
    expect(e?.isTest).toBe(true);
  });
});
