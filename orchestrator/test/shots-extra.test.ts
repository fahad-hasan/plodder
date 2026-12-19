import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { takeShots, type ShotsRunner } from "../src/shots";

// One-off views (plan 2026-12-19-screenshot-gallery-and-tool, Part 2): the Coder passes views in a JSON file instead of
// editing .harness/shots.json; they run with the project's prepare, several per page load, and nothing is written back.
let root = "", out = "";
let seen: { views: any; names: string[] } | null = null;
const runner: ShotsRunner = async (_url, viewsFile, _out, names) => {
  seen = { views: JSON.parse(readFileSync(viewsFile, "utf8")), names };
  return { ok: true, shots: names.map((n) => ({ name: n, file: join(out, `${n}.png`) })), failed: [], errors: [] };
};
const PROJECT_VIEWS = { prepare: "window.helper = 1;", viewport: { width: 640, height: 400 }, views: [{ name: "title", setup: "" }] };
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "shots-extra-")); out = join(root, "out");
  writeFileSync(join(root, "index.html"), "<!doctype html><p>hi</p>");
  mkdirSync(join(root, ".harness"));
  writeFileSync(join(root, ".harness", "shots.json"), JSON.stringify(PROJECT_VIEWS));
});
afterAll(() => rmSync(root, { recursive: true, force: true }));
const extraFile = (body: unknown) => { const f = join(root, `extra-${Math.random().toString(36).slice(2)}.json`); writeFileSync(f, JSON.stringify(body)); return f; };

describe("takeShots with one-off views", () => {
  test("only the one-off views run, with the project's prepare and viewport", async () => {
    seen = null;
    const r = await takeShots({ root, outDir: out, extra: extraFile([{ name: "close-a", setup: "cam(1)" }, { name: "close-b", setup: "cam(2)", wait: 100 }]), runner });
    expect(r.ok).toBe(true);
    expect(seen!.names).toEqual(["close-a", "close-b"]);
    expect(seen!.views.prepare).toBe("window.helper = 1;");
    expect(seen!.views.viewport).toEqual({ width: 640, height: 400 });
    expect(seen!.views.views.map((v: any) => v.name)).toEqual(["title", "close-a", "close-b"]);
  });
  test("a { views: [...] } object works too, and named project views can run alongside", async () => {
    seen = null;
    await takeShots({ root, outDir: out, names: ["title"], extra: extraFile({ views: [{ name: "close-c", setup: "" }] }), runner });
    expect(seen!.names).toEqual(["title", "close-c"]);
  });
  test("the project's views file is left as it was", async () => {
    await takeShots({ root, outDir: out, extra: extraFile([{ name: "close-d" }]), runner });
    expect(JSON.parse(readFileSync(join(root, ".harness", "shots.json"), "utf8"))).toEqual(PROJECT_VIEWS);
  });
  test("a one-off view with a project view's name, a bad name or bad JSON is refused, saying why", async () => {
    expect((await takeShots({ root, outDir: out, extra: extraFile([{ name: "title" }]), runner })).problems?.join(" ")).toContain("title");
    expect((await takeShots({ root, outDir: out, extra: extraFile([{ name: "Bad Name" }]), runner })).problems?.join(" ")).toContain("lowercase");
    const f = join(root, "broken.json"); writeFileSync(f, "{ nope");
    expect((await takeShots({ root, outDir: out, extra: f, runner })).problems?.join(" ")).toContain("not valid JSON");
  });
  test("works without a project views file", async () => {
    const bare = mkdtempSync(join(tmpdir(), "shots-bare-"));
    try {
      writeFileSync(join(bare, "index.html"), "<p>x</p>");
      seen = null;
      const r = await takeShots({ root: bare, outDir: join(bare, "o"), extra: extraFile([{ name: "only" }]), runner });
      expect(r.problems ?? []).toEqual([]);
      expect(seen!.names).toEqual(["only"]);
    } finally { rmSync(bare, { recursive: true, force: true }); }
  });
});
