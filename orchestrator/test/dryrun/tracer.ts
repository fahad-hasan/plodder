// Preloaded into every dry-run process (BUN_OPTIONS=--preload=...): records any file-system call on a path named
// opencode.json, the file with the API keys that the chain runner, queue and dashboard must never read, in
// $DRYRUN_DIR/calls/trace.jsonl. The decoy opencode.json in the fake HOME is mode 000 as well, so a read also throws.

const fs = require("node:fs");
const { appendFileSync } = fs;
const root = process.env.DRYRUN_DIR;
const hit = (fn: string, p: unknown) => {
  if (!root || !/opencode\.json/i.test(String(p))) return;
  try { appendFileSync(`${root}/calls/trace.jsonl`, JSON.stringify({ pid: process.pid, argv: process.argv.slice(1, 3), fn, path: String(p) }) + "\n"); } catch { /* no calls folder */ }
};
for (const k of ["readFileSync", "openSync", "existsSync", "statSync", "lstatSync", "accessSync", "readFile", "open", "stat", "access", "createReadStream", "copyFileSync", "cpSync"]) {
  const orig = fs[k];
  if (typeof orig !== "function") continue;
  fs[k] = function (this: unknown, p: unknown, ...rest: unknown[]) { hit(k, p); return orig.call(this, p, ...rest); };
}
const P = fs.promises;
for (const k of ["readFile", "open", "stat", "access"]) {
  const orig = P[k];
  if (typeof orig === "function") P[k] = function (this: unknown, p: unknown, ...rest: unknown[]) { hit(`promises.${k}`, p); return orig.call(this, p, ...rest); };
}
try {
  const file = Bun.file;
  Object.defineProperty(Bun, "file", { configurable: true, writable: true, value: (p: unknown, ...rest: unknown[]) => { hit("Bun.file", p); return (file as any)(p, ...rest); } });
} catch { /* Bun.file cannot be wrapped here: node:fs calls are still traced */ }
export {};
