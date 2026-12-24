// gpu-share.cjs: one test browser on the graphics card at a time, and only while the card has room; any other draws on
// the CPU. Two at once made Windows move 0.8 GB of the model to RAM and halved its writing speed (2026-12-24).
// stack.ps1 loads it into every Node process OpenCode starts (NODE_OPTIONS), so it works for puppeteer and playwright
// without a change to the project. It never blocks or fails a test: any error in here leaves the launch as it was.
const cp = require("node:child_process"), fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const LOCK = process.env.PLODDER_GPU_LOCK || path.join(os.tmpdir(), "plodder-gpu-browser.lock");
const ROOM = 0.75 * 1024 ** 3;   // a test browser used up to 0.6 GB of the card (RidgeRun's touch check, 2026-12-24)

/** Bytes free on the card by the dashboard's last sample (one every 5 s); null without a recent one. */
function free() {
  try {
    const fd = fs.openSync(process.env.PLODDER_CARD_LOG, "r");
    try {
      const size = fs.fstatSync(fd).size, buf = Buffer.alloc(Math.min(size, 4096));
      fs.readSync(fd, buf, 0, buf.length, size - buf.length);
      const s = JSON.parse(buf.toString("utf8").trim().split("\n").pop());
      return Date.now() - s.t < 30_000 && s.vram ? (+process.env.PLODDER_CARD_BYTES || 16 * 1024 ** 3) - s.vram : null;
    } finally { fs.closeSync(fd); }
  } catch { return null; }
}
const alive = pid => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === "EPERM"; } };
/** Takes the one slot; the slot of a browser that is gone (or an hour old: Windows reuses ids) is taken over. */
function take() {
  for (let i = 0; i < 2; i++) {
    try { fs.writeFileSync(LOCK, String(process.pid), { flag: "wx" }); return true; } catch (e) { if (e.code !== "EEXIST") throw e; }
    const pid = +fs.readFileSync(LOCK, "utf8");
    if (pid && alive(pid) && Date.now() - fs.statSync(LOCK).mtimeMs < 3_600_000) return false;
    fs.rmSync(LOCK, { force: true });
  }
  return false;
}
const give = pid => { try { if (+fs.readFileSync(LOCK, "utf8") === pid) fs.rmSync(LOCK, { force: true }); } catch {} };
const onCpu = args => args.filter(a => a !== "--enable-gpu" && a !== "--ignore-gpu-blocklist").map(a => a.startsWith("--use-angle=") ? "--use-angle=swiftshader" : a);

const spawn = cp.spawn;
cp.spawn = function (file, args, ...rest) {
  let mine = false;
  try {
    if (Array.isArray(args) && args.some(a => typeof a === "string" && a.startsWith("--use-angle=") && a !== "--use-angle=swiftshader")) {
      const f = free(), why = f !== null && f < ROOM ? `the graphics card has ${(f / 1024 ** 3).toFixed(1)} GB free` : (mine = take()) ? "" : "another test browser is on the graphics card";
      if (why) { args = onCpu(args); process.stderr.write(`[plodder] ${why}: this browser draws on the CPU (slower)\n`); }
    }
  } catch {}
  let child;
  try { child = spawn.call(this, file, args, ...rest); } catch (e) { if (mine) give(process.pid); throw e; }
  if (mine) {
    if (child.pid) { try { fs.writeFileSync(LOCK, String(child.pid)); } catch {} }
    const done = () => { give(child.pid); give(process.pid); };
    child.once("exit", done); child.once("error", done);
  }
  return child;
};
require("node:module").syncBuiltinESMExports();   // `import { spawn } from "node:child_process"` gets it too
