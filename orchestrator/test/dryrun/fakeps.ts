// A stand-in `powershell.exe` for the chain dry run on the Mac (plan 2026-12-12-agent-chains, Task 8a). The sh shim
// env.ts writes in front of it exits at once for `-File` (the dashboard's sysmon.ps1); this handles chain.ts's cloud
// Judge call, `-Command "& 'judge_pack.ps1' -Project '<dir>' -Out '<pack>' -Spec @('<a>','<b>') [-Notes '<f>']"`:
// it writes a small pack to -Out holding the spec and notes files, as the real pack would, and records its argv in
// $DRYRUN_DIR/calls/ps.jsonl.

import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const argv = process.argv.slice(2);
const root = process.env.DRYRUN_DIR!;
mkdirSync(join(root, "calls"), { recursive: true });
appendFileSync(join(root, "calls", "ps.jsonl"), JSON.stringify({ at: Date.now(), argv, cwd: process.cwd() }) + "\n");
const cmd = argv[argv.indexOf("-Command") + 1] ?? "";
const q = "'((?:[^']|'')*)'";
const one = (name: string) => { const m = new RegExp(`-${name} ${q}`).exec(cmd); return m ? m[1].replace(/''/g, "'") : undefined; };
const out = one("Out");
if (!out) { console.error("fake powershell: no -Out in the command"); process.exit(1); }
const specs = [...(/-Spec @\(([^)]*)\)/.exec(cmd)?.[1] ?? "").matchAll(new RegExp(q, "g"))].map((m) => m[1].replace(/''/g, "'"));
const notes = one("Notes");
const read = (f: string) => (existsSync(f) ? readFileSync(f, "utf8") : "(missing)");
writeFileSync(out, [`FAKE PACK of ${one("Project")}`, ...specs.map((f) => `== SPEC ${f} ==\n${read(f)}`), ...(notes ? [`== NOTES ${notes} ==\n${read(notes)}`] : []), "== SOURCE ==\nsrc/app.js: console.log('hi')"].join("\n\n"));
