import { describe, expect, test, setDefaultTimeout } from "bun:test";
setDefaultTimeout(120_000);
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync, cpSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { judge, isWebProject, fixTask, runAcceptance, buildCommand, validateAcceptance, apIds, runCommands, outputMatches, MIN_SPREAD, type ProbeResult } from "../src/acceptance";
import type { Graph } from "../src/graph";

const FIX = join(import.meta.dir, "fixtures");
const frame = (name: string, spread: number) => ({ name, file: `${name}.png`, mean: 100, spread, change: null });
// A probe run that saw a rendered page and no problems, on the PC's GPU.
const good = (over: Partial<ProbeResult> = {}): ProbeResult => ({
  ok: true, mode: "declared", errors: [], fps: 60, renderer: "ANGLE (AMD, AMD Radeon RX 7800 XT Direct3D11)",
  frames: [frame("loaded", 19.4), frame("started", 58)], started: null, expects: [], ...over,
});
const failed = (checks: ReturnType<typeof judge>) => checks.filter((c) => !c.ok && !c.advisory).map((c) => c.name);

describe("judging what the browser saw (always-applied checks plus declared expects)", () => {
  test("a clean page passes; no keyboard or frame-rate check unless declared", () => {
    expect(failed(judge(good()))).toEqual([]);
    expect(judge(good()).map((c) => c.name)).toEqual(["no errors", "not blank"]);
  });
  test("not blank: measured spreads on the PC (blank 0, dashboard 4.2, form 5.3, racer 19-58)", () => {
    expect(MIN_SPREAD).toBeGreaterThan(0);
    expect(failed(judge(good({ frames: [frame("loaded", 0), frame("started", 0)] })))).toEqual(["not blank"]);
    for (const s of [4.2, 5.3, 19.4]) expect(failed(judge(good({ frames: [frame("loaded", s)] })))).toEqual([]);
  });
  test("page errors fail; a start condition that never held fails as never started", () => {
    expect(failed(judge(good({ errors: ["page error: ReferenceError: prerenderMap is not defined"] })))).toEqual(["no errors"]);
    const c = judge(good({ started: { ok: false, condition: "window.__harness.state == \"running\"", actual: "unset", ap: "AP1" } }));
    expect(failed(c)).toEqual(["starts"]);
    expect(c.find((x) => x.name === "starts")!.detail).toContain("never started");
  });
  test("each declared expect is a check carrying its AP id; fps_min is advisory without a GPU", () => {
    const expects = [
      { step: "accelerate", ap: "AP2", kind: "dom" as const, expect: "#hud-speed > 20 at the end of the step", ok: false, actual: "0" },
      { step: "accelerate", ap: "AP5", kind: "fps" as const, expect: "at least 50 frames per second", ok: false, actual: "9" },
    ];
    const gpu = judge(good({ expects }));
    expect(failed(gpu)).toEqual(["expect AP2 (accelerate): #hud-speed > 20 at the end of the step", "expect AP5 (accelerate): at least 50 frames per second"]);
    const soft = judge(good({ expects, renderer: "ANGLE (Google, SwiftShader Device)" }));
    expect(failed(soft)).toEqual(["expect AP2 (accelerate): #hud-speed > 20 at the end of the step"]);
  });
  test("a probe that could not drive the page fails with its error", () => {
    expect(judge({ ok: false, errors: ["probe: net::ERR_CONNECTION_REFUSED"] })[0].detail).toContain("ERR_CONNECTION_REFUSED");
  });
});

describe("acceptance.json", () => {
  test("every fixture is valid: racer builds, form, dashboard, CLI", () => {
    for (const f of ["racer-baseline.acceptance.json", "racer-run4.acceptance.json", "form-site/acceptance.json", "dashboard-site/acceptance.json", "cli-tool/acceptance.json"])
      expect(validateAcceptance(JSON.parse(readFileSync(join(FIX, f), "utf8")))).toEqual([]);
  });
  test("problems are named for the worker", () => {
    expect(validateAcceptance([])).toEqual(["acceptance.json must be one JSON object with a web and/or a commands block"]);
    const p = validateAcceptance({ web: { steps: [{ hold: "w", expect: [{ selector: "#a", harness: "x" }, { op: "~", value: 1, selector: "#b" }] }] }, commands: [{ run: "" }], extra: 1 });
    expect(p.join("\n")).toContain('unknown top-level key "extra"');
    expect(p.join("\n")).toContain("hold must be a list of key names");
    expect(p.join("\n")).toContain("exactly one thing");
    expect(p.join("\n")).toContain("op must be one of");
    expect(p.join("\n")).toContain("command 1: run must be a command");
  });
  test("AP ids are collected from steps, expects, visible items and commands", () => {
    expect([...apIds(JSON.parse(readFileSync(join(FIX, "racer-baseline.acceptance.json"), "utf8")))].sort()).toEqual(["AP1", "AP2", "AP3", "AP4", "AP5", "AP6"]);
    expect([...apIds(JSON.parse(readFileSync(join(FIX, "cli-tool/acceptance.json"), "utf8")))].sort()).toEqual(["AP1", "AP2"]);
  });
  test("output matching: plain text or /regex/", () => {
    expect(outputMatches("Hello, Ada!", "Hello, Ada")).toBe(true);
    expect(outputMatches("usage: node greet.js <name>", "/usage: node greet\\.js/")).toBe(true);
    expect(outputMatches("nope", "/^yes$/")).toBe(false);
  });
});

describe("commands (CLIs, libraries, services): no browser", () => {
  test("the CLI fixture: exit codes and output match; a wrong expectation is a failing check", async () => {
    const root = mkdtempSync(join(tmpdir(), "cli-"));
    try {
      cpSync(join(FIX, "cli-tool"), root, { recursive: true });
      expect(isWebProject(root)).toBe(false);
      const r = await runAcceptance({ root, outDir: root, probe: async () => { throw new Error("no browser for a CLI"); } });
      expect(r.applies).toBe(true);
      expect(r.ok).toBe(true);
      expect(r.checks.map((c) => c.ap)).toEqual(["AP1", "AP2"]);
      const bad = await runCommands(root, [{ ap: "AP9", run: "node greet.js Bob", exit: 0, stdout: "Hello, Ada!" }]);
      expect(bad[0].ok).toBe(false);
      expect(bad[0].detail).toContain("stdout does not contain");
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
  test("nothing declared and not a web project: acceptance does not apply (the test suite is all there is)", async () => {
    const root = mkdtempSync(join(tmpdir(), "none-"));
    try {
      writeFileSync(join(root, "lib.py"), "def add(a, b):\n    return a + b\n");
      expect((await runAcceptance({ root, outDir: root })).applies).toBe(false);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
  test("an invalid acceptance.json is reported, not run", async () => {
    const root = mkdtempSync(join(tmpdir(), "inv-"));
    try {
      writeFileSync(join(root, "acceptance.json"), "{ \"commands\": [ { \"run\": 3 } ] }");
      const r = await runAcceptance({ root, outDir: root });
      expect(r.ok).toBe(false);
      expect(r.checks[0].name).toBe("acceptance.json");
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});

describe("the fix task", () => {
  const g: Graph = { summary: "racer", test_command: "npx vitest run", tasks: [
    { id: "t1", goal: "setup the project", reads: [], writes: ["package.json"], tests: ["tests/smoke.test.js"], depends_on: [], done_when: "npx vitest run tests/smoke.test.js" },
    { id: "t9", goal: "wire the game", reads: [], writes: ["src/main.js"], tests: ["tests/wiring.test.js"], depends_on: ["t1"], done_when: "npx vitest run tests/wiring.test.js" },
  ] };
  const r = { applies: true, ok: false, checks: [{ name: "no errors", ok: false, detail: "page error: TypeError: car is undefined at src/game/world.js:12" }, { name: "frame rate", ok: false, advisory: true, detail: "9 fps" }] };
  test("names the evidence, edits the files in the errors and the wiring task's, and has its own test", () => {
    const t = fixTask(g, r, 1, [{ id: "R2", text: "drive", priority: "must", check: "playtest" }]);
    expect(t.id).toBe("t10");
    expect(t.goal).toContain("car is undefined");
    expect(t.goal).not.toContain("9 fps");                 // advisory checks are not asked to be fixed
    expect(t.writes).toEqual(["src/game/world.js", "src/main.js"]);
    expect(t.tests).toEqual(["tests/acceptance-fix-1.test.js"]);
    expect(t.done_when).toBe("npx vitest run tests/acceptance-fix-1.test.js");
    expect(t.depends_on).toEqual(["t1", "t9"]);
    expect(t.covers).toEqual(["R2"]);
  });
  test("numbers itself after split tasks too (t9.2 -> t10)", () => {
    const gs: Graph = { ...g, tasks: [g.tasks[0], { ...g.tasks[1], id: "t9.2" }] };
    expect(fixTask(gs, r, 1).id).toBe("t10");
  });
});

describe("running it", () => {
  test("a plain index.html is served and probed, and the declared web block is passed to the probe", async () => {
    const root = mkdtempSync(join(tmpdir(), "acc-"));
    try {
      expect(isWebProject(root)).toBe(false);
      expect((await runAcceptance({ root, outDir: root })).applies).toBe(false);
      writeFileSync(join(root, "index.html"), "<h1>hello game</h1>");
      mkdirSync(join(root, "src"));
      writeFileSync(join(root, "src", "main.js"), "console.log(1)");
      writeFileSync(join(root, "acceptance.json"), JSON.stringify({ web: { steps: [{ name: "look", wait: 10, expect: [{ selector: "h1" }] }] } }));
      let page = "", script = "", given = "";
      const r = await runAcceptance({ root, outDir: root, probe: async (url, _out, file) => {
        given = file ?? "";
        page = await (await fetch(url)).text();
        script = (await fetch(url + "src/main.js")).headers.get("content-type") ?? "";
        expect((await fetch(url + "../../etc/passwd")).status).toBeGreaterThanOrEqual(400);
        return good();
      } });
      expect(page).toContain("hello game");
      expect(given).toBe(join(root, "acceptance.json"));
      expect(script).toContain("javascript");
      expect(r.applies && r.ok).toBe(true);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});

describe("how to build", () => {
  test("only the project's own build script; nothing guessed", () => {
    const root = mkdtempSync(join(tmpdir(), "bld-"));
    try {
      writeFileSync(join(root, "package.json"), JSON.stringify({ scripts: { build: "vite build" } }));
      expect(buildCommand(root)).toBe("npm run build");
      writeFileSync(join(root, "package.json"), "\uFEFF" + JSON.stringify({ scripts: { start: "vite" }, devDependencies: { vite: "^7" } }));
      expect(buildCommand(root)).toBeNull();          // no guessed tools: a Vite project without a build script is served as is
      writeFileSync(join(root, "package.json"), JSON.stringify({ scripts: { test: "vitest run" } }));
      expect(buildCommand(root)).toBeNull();
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});

// Plan 2026-12-09-judge-motion: the real probe records strips and the page's published state. Needs node and the
// harness's Playwright browsers (the PC); skipped where they are missing.
const probeReady = !!Bun.which("node") && existsSync(join(import.meta.dir, "..", "..", "acceptance", "node_modules", "playwright"));
describe("motion evidence (real probe)", () => {
  test.skipIf(!probeReady)("a moving step gets a strip and a timeline of the page's state; a frame-rate step gets no strip; a static page that publishes nothing gets neither", async () => {
    const root = mkdtempSync(join(tmpdir(), "motion-"));
    try {
      writeFileSync(join(root, "index.html"), `<!doctype html><body style="margin:0;background:#fff"><div id="n" style="position:absolute;top:100px;left:0;width:400px;height:400px;background:#000"></div><script>
        window.__harness = { count: 0, mode: "idle", error: null, nested: { level: 1 }, items: [1, 2], step() { return 1; } };
        setInterval(() => { window.__harness.count++; document.getElementById("n").style.left = ((window.__harness.count * 40) % 900) + "px"; }, 100);
        addEventListener("keydown", () => { window.__harness.mode = "held"; });
      </script></body>`);
      writeFileSync(join(root, "acceptance.json"), JSON.stringify({ web: { steps: [
        { name: "hold a key", hold: ["ArrowUp"], ms: 1200 },
        { name: "short wait", wait: 100 },
        { name: "measure fps", wait: 1000, expect: [{ fps_min: 1 }] },
      ] } }));
      const r = await runAcceptance({ root, outDir: root, web: true });
      const fr = (n: string) => r.probe!.frames!.find((f) => f.name === n)!;
      const held = fr("hold a key");
      expect(held.strip).toBe(held.file.replace(/\.png$/, ".strip.png"));
      expect(existsSync(join(root, held.strip!))).toBe(true);
      expect(held.timeline!.inputs).toContain("hold ArrowUp 1200 ms");
      const s = held.timeline!.samples;
      expect(s.length).toBeGreaterThanOrEqual(4);
      expect(Number(s.at(-1)!.s.count)).toBeGreaterThan(Number(s[0].s.count));
      expect(s.at(-1)!.s.mode).toBe("held");
      expect(s[0].s["nested.level"]).toBe(1);
      expect(s[0].s["items.length"]).toBe(2);
      expect(s[0].s.error).toBeNull();
      expect(r.probe!.harness).toEqual({ functions: ["step"], fields: ["count", "mode", "error", "nested", "items"] });
      expect(held.motion).toBeGreaterThanOrEqual(1.5);
      expect(Object.keys(s[0].s)).not.toContain("step");
      expect(fr("short wait").strip).toBeUndefined();
      expect(fr("short wait").timeline).toBeDefined();
      expect(fr("measure fps").strip).toBeUndefined();
      expect(r.probe!.errors).toEqual([]);
      // a static page without window.__harness: no timeline, and no strip (its full-size screenshot stays, text readable)
      writeFileSync(join(root, "index.html"), `<!doctype html><body><h1>Usage this week</h1><table><tr><td>Mon</td><td>180</td></tr></table></body>`);
      const r2 = await runAcceptance({ root, outDir: join(root, "two"), web: true });
      const h2 = r2.probe!.frames!.find((f) => f.name === "hold a key")!;
      expect(h2.timeline).toBeUndefined();
      expect(h2.strip).toBeUndefined();
      expect(h2.motion).toBeLessThan(1.5);
      expect(r2.probe!.harness).toBeNull();
      // the judge's own steps (try): run in place of acceptance.json, which stays untouched
      const r3 = await runAcceptance({ root, outDir: join(root, "three"), web: true, steps: [{ click: "h1", wait: 100 }] });
      expect(r3.probe!.frames!.map((f) => f.name)).toEqual(["loaded", "started", "step 1"]);   // not the project's "hold a key"
      expect(r2.probe!.errors).toEqual([]);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});

describe("steps given directly (the judge's try tool)", () => {
  test("names missing step names, checks with the acceptance rules, refuses an empty list", async () => {
    const { stepsSpec } = await import("../src/acceptance");
    expect(stepsSpec([{ press: ["Enter"] }, { name: "go", wait: 10 }]).spec).toEqual({ web: { steps: [{ press: ["Enter"], name: "step 1" }, { name: "go", wait: 10 }] } });
    expect(stepsSpec([{ press: "Enter" }]).problems[0]).toContain("press must be a list");
    expect(stepsSpec([]).problems).toEqual(["steps must be a non-empty list of steps"]);
    expect(stepsSpec(undefined).problems).toEqual(["steps must be a non-empty list of steps"]);
  });
});
