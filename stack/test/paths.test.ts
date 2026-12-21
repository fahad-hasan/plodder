import { describe, expect, test } from "bun:test";
import { execSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dataDir, dataPath, ensureStackFile, projectsRootOf, repoRoot } from "../paths";

// Plan 2026-12-19-plodder-takeover-plan, Task 2: code finds the repo root; runtime data lives in data/.
describe("paths", () => {
  test("the repo root is the folder holding stack.example.json", () => {
    expect(readFileSync(join(repoRoot(), "stack.example.json"), "utf8").length).toBeGreaterThan(0);
  });
  // plan 2026-12-21-plodder-public-plan: stack.json is the user's own, untracked; a fresh clone starts from the example.
  test("a missing stack.json is copied from the example; an existing one is never touched", () => {
    const d = mkdtempSync(join(tmpdir(), "plodder-root-"));
    try {
      writeFileSync(join(d, "stack.example.json"), "example");
      expect(ensureStackFile(d)).toBe(true);
      expect(readFileSync(join(d, "stack.json"), "utf8")).toBe("example");
      writeFileSync(join(d, "stack.json"), "mine");
      expect(ensureStackFile(d)).toBe(false);
      expect(readFileSync(join(d, "stack.json"), "utf8")).toBe("mine");
    } finally { rmSync(d, { recursive: true, force: true }); }
  });
  test("the projects root comes from stack.json's projectsRoot, relative to the repo root; none without it", () => {
    expect(projectsRootOf({ projectsRoot: "D:\\Code" }, "/r")).toBe("D:\\Code");
    expect(projectsRootOf({ projectsRoot: "projects" }, "/r")).toBe(join("/r", "projects"));
    expect(projectsRootOf({}, "/r")).toBeUndefined();
  });
  test("data/ under the root by default", () => {
    const keep = process.env.PLODDER_DATA; delete process.env.PLODDER_DATA;
    try { expect(dataDir()).toBe(join(repoRoot(), "data")); } finally { if (keep !== undefined) process.env.PLODDER_DATA = keep; }
  });
  test("PLODDER_DATA overrides it", () => {
    const keep = process.env.PLODDER_DATA; process.env.PLODDER_DATA = "/tmp/plodder-data";
    try { expect(dataDir()).toBe("/tmp/plodder-data"); expect(dataPath("queue", "jobs")).toBe(join("/tmp/plodder-data", "queue", "jobs")); }
    finally { if (keep === undefined) delete process.env.PLODDER_DATA; else process.env.PLODDER_DATA = keep; }
  });
  // Replaced by later tasks (each drops its line): T10 download_model.ps1. Machine paths belong in stack.json.
  const LATER: string[] = [];
  // Name the old folders because moving off them is their job (Tasks 9 and 10), or to explain the rollback (README).
  const ON_PURPOSE = ["stack/models.ps1", "README.md"];
  test("no tracked file names the old folders", () => {
    const files = execSync("git ls-files", { cwd: repoRoot(), encoding: "utf8" }).split("\n").filter(Boolean)
      .filter((f) => /\.(ts|ps1|cjs|js|json|md|html)$/.test(f))
      .filter((f) => !/(^|\/)(test|test-fixtures|retired|_retired)\//.test(f) && !/\.test\./.test(f) && !/\.live-/.test(f))
      .filter((f) => !["SOURCE.md", "stack.json", ...LATER, ...ON_PURPOSE].includes(f))
      // The bench's history (notes, old configs, Mac-era scripts) records the old machine; only the files in use are checked.
      .filter((f) => !f.startsWith("bench/") || ["bench/run.ps1", "bench/run.sh", "bench/bench.py"].includes(f));
    const bad = files.filter((f) => /D:[\\/]+Code[\\/]+_(harness|utils)|[\\/]_utils[\\/]|LLM Models/.test(readFileSync(join(repoRoot(), f), "utf8")));
    expect(bad).toEqual([]);
  });
});

// Final review (plan 2026-12-21-plodder-public-plan): the dashboard and the queue take their project roots from
// stack.json's projectsRoot; a hard-coded root makes the queue refuse projects the dashboard lists.
test("no service hard-codes its project roots", () => {
  const files = execSync("git ls-files dashboard orchestrator/src stack", { cwd: repoRoot(), encoding: "utf8" }).split("\n")
    .filter((f) => /\.(ts|ps1|cjs|js|html)$/.test(f) && !/(^|\/)test\//.test(f));
  const bad = files.filter((f) => /roots\s*:\s*\[\s*["'`][A-Za-z]:/.test(readFileSync(join(repoRoot(), f), "utf8")));
  expect(bad).toEqual([]);
});

// Final review M10: a stack.json with a syntax error still names its data and secrets folders, so the services keep
// their data while the operator fixes the file.
describe("stack.json that does not parse", () => {
  test("dataDir and secretsDir are still read", async () => {
    const { stackFromText } = await import("../paths");
    const broken = '{\n  "dataDir": "E:\\\\PlodderData",\n  "secretsDir": "keys",\n  "models": [ { "id": "x", }\n';
    expect(stackFromText(broken)).toEqual({ dataDir: "E:\\PlodderData", secretsDir: "keys" });
    expect(stackFromText('{ "dataDir": "D:\\\\x" }')).toEqual({ dataDir: "D:\\x" });
    expect(stackFromText("not json")).toEqual({});
  });
});
