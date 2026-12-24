// gpu-share.cjs: loaded into real Node processes; the "browser" is a script that prints its arguments.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const GiB = 1024 ** 3, hook = join(import.meta.dir, "..", "gpu-share.cjs");
let dir: string, env: Record<string, string>;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "gpu share "));   // a space in the path, as on many PCs
  writeFileSync(join(dir, "browser.cjs"), "console.log(JSON.stringify(process.argv.slice(2))); setTimeout(() => {}, +process.env.STAY || 0)");
  env = { ...process.env as Record<string, string>, NODE_OPTIONS: `--require "${hook}"`, PLODDER_GPU_LOCK: join(dir, "lock"), PLODDER_CARD_LOG: join(dir, "history.jsonl"), PLODDER_CARD_BYTES: String(16 * GiB) };
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));
const card = (usedGiB: number, ageS = 2) => writeFileSync(join(dir, "history.jsonl"), `{"t":1,"vram":1}\n${JSON.stringify({ t: Date.now() - ageS * 1000, vram: usedGiB * GiB })}\n`);
const GPU = ["--headless=new", "--ignore-gpu-blocklist", "--enable-gpu", "--use-angle=d3d11", "--enable-unsafe-swiftshader", "about:blank"];
const CPU = ["--headless=new", "--use-angle=swiftshader", "--enable-unsafe-swiftshader", "about:blank"];
/** Starts the fake browser from a Node script, the way puppeteer (import) and playwright (require) do. */
async function launch(args = GPU, how: "import" | "named" | "require" = "import", script = "") {
  const f = join(dir, `t${Math.random()}.${how === "require" ? "cjs" : "mjs"}`);
  const get = { import: "import cp from 'node:child_process'; const spawn = (...a) => cp.spawn(...a);", named: "import { spawn } from 'node:child_process';", require: "const cp = require('child_process'); const spawn = (...a) => cp.spawn(...a);" }[how];
  writeFileSync(f, `${get}\nconst run = a => new Promise(r => { let o = ''; const p = spawn(process.execPath, [${JSON.stringify(join(dir, "browser.cjs"))}, ...a], { env: { ...process.env, NODE_OPTIONS: '' } }); p.stdout.on('data', d => o += d); p.on('close', () => r(JSON.parse(o))); });\nconst A = ${JSON.stringify(args)};\n(async () => { ${script || "console.log(JSON.stringify([await run(A)]))"} })();`);
  const p = Bun.spawn(["node", f], { env, stdout: "pipe", stderr: "pipe" });
  const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]); await p.exited;
  return { runs: JSON.parse(out) as string[][], err };
}

test("room on the card and no other test browser: the arguments stay as they are", async () => {
  card(14.6);
  for (const how of ["import", "named", "require"] as const) { const r = await launch(GPU, how); expect(r.runs[0]).toEqual(GPU); expect(r.err).toBe(""); }
  expect(existsSync(env.PLODDER_GPU_LOCK!)).toBe(false);   // given back when the browser closed
});
test("too little room: draws on the CPU and says so", async () => {
  card(15.5); const r = await launch(); expect(r.runs[0]).toEqual(CPU); expect(r.err).toContain("draws on the CPU"); expect(r.err).toContain("0.5 GB free");
});
test("a second browser at the same time draws on the CPU, a later one gets the card", async () => {
  card(14); env.STAY = "400";
  const r = await launch(GPU, "import", "const two = await Promise.all([run(A), run(A)]); console.log(JSON.stringify([...two, await run(A)]))");
  expect(r.runs).toEqual([GPU, CPU, GPU]); expect(r.err).toContain("another test browser");
});
test("the slot of a browser that is gone is taken over", async () => {
  card(14); writeFileSync(env.PLODDER_GPU_LOCK!, "999999999"); expect((await launch()).runs[0]).toEqual(GPU);
});
test("no recent card reading: only the slot counts", async () => {
  card(15.9, 120); expect((await launch()).runs[0]).toEqual(GPU);
  rmSync(join(dir, "history.jsonl")); expect((await launch()).runs[0]).toEqual(GPU);
});
test("programs that did not ask for the card are left alone", async () => {
  card(15.9); for (const a of [["build", "--watch"], CPU]) { const r = await launch(a); expect(r.runs[0]).toEqual(a); expect(r.err).toBe(""); }
});
test("stack.ps1 hands the add-on to everything OpenCode starts", () => {
  const s = readFileSync(join(import.meta.dir, "..", "stack.ps1"), "utf8");
  expect(s).toContain("gpu-share.cjs"); expect(s).toContain("$env:NODE_OPTIONS"); expect(s).toContain("$env:PLODDER_CARD_LOG");
});
