import { describe, expect, test } from "bun:test";
import { execSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { dataDir, dataPath, repoRoot } from "../paths";

// Plan 2026-12-19-plodder-takeover-plan, Task 2: code finds the repo root; runtime data lives in data/.
describe("paths", () => {
  test("the repo root is the folder holding stack.json", () => {
    expect(readFileSync(join(repoRoot(), "stack.json"), "utf8").length).toBeGreaterThan(0);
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
