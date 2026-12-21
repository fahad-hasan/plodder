// Screenshots from the project's views file (plan 2026-12-16-shots-runner).
import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, existsSync, readFileSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { validateViews, takeShots, shotsReport, nodeShots, VIEWS_FILE, type ShotsResult } from "../src/shots";
import { serveStatic } from "../src/acceptance";

let root: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "shots-")); });
afterEach(() => rmSync(root, { recursive: true, force: true }));
const put = (p: string, s: string) => { mkdirSync(dirname(join(root, p)), { recursive: true }); writeFileSync(join(root, p), s); };
const views = (v: unknown) => put(VIEWS_FILE, JSON.stringify(v));
const ok = (names: string[], outDir: string): ShotsResult => ({ ok: true, shots: names.map((n) => ({ name: n, file: join(outDir, `${n}.png`) })), failed: [], errors: [], sheet: join(outDir, "sheet.png"), renderer: "ANGLE (AMD)" });

describe("views file checks", () => {
  test("a view's dpr must be a number above 0", () => {
    expect(validateViews({ views: [{ name: "a", dpr: 2 }] })).toEqual([]);
    expect(validateViews({ views: [{ name: "a", dpr: 0 }] }).join()).toContain("dpr must be a number above 0");
    expect(validateViews({ views: [{ name: "a", dpr: "2" }] }).join()).toContain("dpr must be a number above 0");
  });
  test("a good file passes", () => expect(validateViews({ viewport: { width: 1280, height: 800 }, prepare: "x()", views: [{ name: "top", setup: "y()", wait: 500, hideHud: "#hud", fresh: true }] })).toEqual([]));
  test("names must be lowercase words with hyphens, and unique", () => {
    expect(validateViews({ views: [{ name: "Top View" }] }).join()).toContain("Top View");
    expect(validateViews({ views: [{ name: "../x" }] }).join()).toContain("../x");
    expect(validateViews({ views: [{ name: "a" }, { name: "a" }] }).join()).toContain("twice");
  });
  test("needs at least one view; wrong types are named", () => {
    expect(validateViews({ views: [] }).join()).toContain("at least one view");
    expect(validateViews({ views: [{ name: "a", setup: 3, wait: "x" }] }).join()).toMatch(/setup.*wait|wait.*setup/);
    expect(validateViews("nope").join()).toContain("JSON object");
  });
});

describe("takeShots", () => {
  test("no views file: a clear message with the format, and no runner call", async () => {
    let called = false;
    const r = await takeShots({ root, outDir: join(root, "out"), runner: async () => { called = true; return ok([], ""); } });
    expect(r.ok).toBe(false);
    expect(r.problems!.join()).toContain(VIEWS_FILE);
    expect(r.problems!.join()).toContain('"views"');
    expect(called).toBe(false);
  });

  test("serves the project and runs every view into the out folder", async () => {
    put("index.html", "<h1>hi</h1>");
    views({ views: [{ name: "top" }, { name: "side" }] });
    let seen: { url: string; file: string; out: string; names: string[]; page?: string } | undefined;
    const r = await takeShots({ root, outDir: join(root, "out"), runner: async (url, file, out, names) => {
      seen = { url, file, out, names, page: await (await fetch(url)).text() };
      return ok(["top", "side"], out);
    } });
    expect(r.ok).toBe(true);
    expect(seen!.page).toBe("<h1>hi</h1>");
    expect(seen!.file).toBe(join(root, VIEWS_FILE));
    expect(seen!.out).toBe(join(root, "out"));
    expect(seen!.names).toEqual([]);
    expect(existsSync(join(root, "out"))).toBe(true);
  });

  test("names pick views; an unknown name is refused before anything runs", async () => {
    put("index.html", "<h1>hi</h1>");
    views({ views: [{ name: "top" }, { name: "side" }] });
    let names: string[] = [];
    await takeShots({ root, outDir: join(root, "out"), names: ["side"], runner: async (_u, _f, out, n) => { names = n; return ok(n, out); } });
    expect(names).toEqual(["side"]);
    const r = await takeShots({ root, outDir: join(root, "out"), names: ["front"], runner: async () => { throw new Error("ran"); } });
    expect(r.problems!.join()).toContain('no view named "front"');
  });

  test("a project that is not a web project is refused", async () => {
    views({ views: [{ name: "top" }] });
    const r = await takeShots({ root, outDir: join(root, "out"), runner: async () => { throw new Error("ran"); } });
    expect(r.problems!.join()).toContain("index.html");
  });
});

describe("shotsReport", () => {
  test("lists the sheet, each picture, failed views and page errors", () => {
    const t = shotsReport({ ok: false, shots: [{ name: "top", file: "o/top.png" }], failed: [{ name: "side", error: "g is undefined" }], errors: ["TypeError: x"], sheet: "o/sheet.png", renderer: "ANGLE (AMD)" });
    expect(t).toContain("Sheet (all views on one image): o/sheet.png");
    expect(t).toContain("- top: o/top.png");
    expect(t).toContain("FAILED side: g is undefined");
    expect(t).toContain("Page errors:\n- TypeError: x");
    expect(t).toContain("Renderer: ANGLE (AMD)");
  });
  test("problems come first and alone", () => expect(shotsReport({ ok: false, shots: [], failed: [], errors: [], problems: ["no views file"] })).toBe("Cannot take screenshots:\n- no views file"));
});

// The real runner (acceptance/shots.cjs) in a real headless browser, when one is installed here.
const PW = process.env.PLAYWRIGHT_CORE || join(homedir(), ".npm/_npx/9833c18b2d85bc59/node_modules/playwright-core");
const CHROME = process.env.CHROME_PATH || join(homedir(), "Library/Caches/ms-playwright/chromium_headless_shell-1248/chrome-headless-shell-mac-arm64/chrome-headless-shell");
const haveBrowser = existsSync(PW) && existsSync(CHROME);
describe.skipIf(!haveBrowser)("shots.cjs in a browser", () => {
  test("prepare once, each view's setup, a picture per view and a sheet; a failing view is named and the rest still run", async () => {
    put("site/index.html", `<body style="margin:0"><div id="hud">HUD</div><div id="box" style="width:100%;height:100vh"></div>
      <script>window.game = { color: "white" }; window.paint = (c) => { document.getElementById("box").style.background = c; };</script></body>`);
    const vf = join(root, "views.json");
    writeFileSync(vf, JSON.stringify({ viewport: { width: 320, height: 200 }, prepare: "window.game.color = 'rgb(200, 30, 30)';",
      views: [{ name: "red", setup: "paint(window.game.color);", hideHud: "#hud" }, { name: "broken", setup: "nope();" }, { name: "blue", setup: "await new Promise((r) => setTimeout(r, 50)); paint('blue');", wait: 10 }] }));
    const srv = serveStatic(join(root, "site"));
    const prev = { pw: process.env.PLAYWRIGHT_CORE, ch: process.env.CHROME_PATH };
    process.env.PLAYWRIGHT_CORE = PW; process.env.CHROME_PATH = CHROME;
    try {
      const out = join(root, "out");
      const r = await nodeShots(srv.url, vf, out, []);
      expect(r.shots.map((s) => s.name)).toEqual(["red", "blue"]);
      expect(r.failed.map((f) => f.name)).toEqual(["broken"]);
      expect(r.failed[0].error).toContain("nope");
      expect(r.ok).toBe(false);
      for (const f of ["red.png", "blue.png", "sheet.png"]) expect(statSync(join(out, f)).size).toBeGreaterThan(200);
      expect(r.sheet).toBe(join(out, "sheet.png"));
      const only = await nodeShots(srv.url, vf, join(root, "out2"), ["blue"]);
      expect(only.ok).toBe(true);
      expect(only.shots.map((s) => s.name)).toEqual(["blue"]);
      expect(existsSync(join(root, "out2", "red.png"))).toBe(false);
    } finally {
      srv.stop();
      process.env.PLAYWRIGHT_CORE = prev.pw; process.env.CHROME_PATH = prev.ch;
      if (prev.pw === undefined) delete process.env.PLAYWRIGHT_CORE;
      if (prev.ch === undefined) delete process.env.CHROME_PATH;
    }
  }, 60_000);
});
