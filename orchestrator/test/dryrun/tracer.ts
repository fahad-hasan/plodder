// Preloaded into every dry-run process (BUN_OPTIONS=--preload=...): records any file-system call on a path named
// opencode.json, the file with the API keys that the chain runner, queue and dashboard must never read, in
// $DRYRUN_DIR/calls/trace.jsonl. Hooked: the node:fs calls below (sync, callback and promises), and Bun.file (by
// plain assignment: Bun.file is writable but not configurable, so Object.defineProperty throws). A hook that cannot be
// installed is recorded in $DRYRUN_DIR/calls/tracer-errors.jsonl, which the tests require to be empty. Not hooked:
// Bun.spawn of a reader (`cat opencode.json`), native addons; the static source check in dryrun.test.ts covers
// product code naming the file at all. The decoy opencode.json in the fake HOME is mode 000 as well, so an uncaught
// read also throws.

const fs = require("node:fs");
const { appendFileSync } = fs;
const root = process.env.DRYRUN_DIR;
const log = (file: string, x: object) => {
  if (!root) return;
  try { appendFileSync(`${root}/calls/${file}`, JSON.stringify({ pid: process.pid, argv: process.argv.slice(1, 3), ...x }) + "\n"); } catch { /* no calls folder */ }
};
const hit = (fn: string, p: unknown) => { if (/opencode\.json/i.test(String(p))) log("trace.jsonl", { fn, path: String(p) }); };
const hook = (obj: any, k: string, name: string) => {
  const orig = obj?.[k];
  if (typeof orig !== "function") { log("tracer-errors.jsonl", { hook: name, error: "not a function" }); return; }
  try {
    obj[k] = function (this: unknown, p: unknown, ...rest: unknown[]) { hit(name, p); return orig.call(this, p, ...rest); };
    if (obj[k] === orig) throw new Error("assignment did not take");
  } catch (e) { log("tracer-errors.jsonl", { hook: name, error: String(e) }); }
};
for (const k of ["readFileSync", "openSync", "existsSync", "statSync", "lstatSync", "accessSync", "readFile", "open", "stat", "access", "createReadStream", "copyFileSync", "cpSync"]) hook(fs, k, k);
for (const k of ["readFile", "open", "stat", "access"]) hook(fs.promises, k, `promises.${k}`);
hook(Bun, "file", "Bun.file");
export {};
