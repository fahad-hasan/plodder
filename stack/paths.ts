// Where Plodder's files are (plan 2026-12-19-plodder-takeover-plan, Task 2). The code runs from the repo clone; the
// root is the folder holding stack.json, found upward from this file. Runtime data (queue, state, servers, logs,
// caches) lives in data/ under the root, git-ignored, unless PLODDER_DATA or stack.json's dataDir says otherwise.
// Machine paths (tools, another secrets folder) come from stack.json.
import { existsSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";

export function repoRoot(): string {
  for (let d = import.meta.dir; ; d = dirname(d)) {
    if (existsSync(join(d, "stack.json"))) return d;
    if (dirname(d) === d) return join(import.meta.dir, "..");
  }
}

/** stack.json's text as an object. A file that does not parse (a typo while editing) still yields its dataDir and
 *  secretsDir, read line by line, so the services keep their data and keys until it is fixed. */
export function stackFromText(text: string): any {
  try { return JSON.parse(text.replace(/^\uFEFF/, "")); } catch {}
  const out: Record<string, string> = {};
  for (const k of ["dataDir", "secretsDir"]) {
    const m = text.match(new RegExp(`"${k}"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)"`));
    if (m) try { out[k] = JSON.parse(`"${m[1]}"`); } catch {}
  }
  return out;
}

/** stack.json as written (no checks: Task 3's readStack does those); {} when missing. */
export function stackRaw(): any {
  try { return stackFromText(readFileSync(join(repoRoot(), "stack.json"), "utf8")); } catch { return {}; }
}

const fromRoot = (p: string) => (isAbsolute(p) || /^[A-Za-z]:[\\/]/.test(p) ? p : join(repoRoot(), p));

export function dataDir(): string {
  if (process.env.PLODDER_DATA) return process.env.PLODDER_DATA;
  const d = stackRaw().dataDir;
  return typeof d === "string" && d ? fromRoot(d) : join(repoRoot(), "data");
}
export const dataPath = (...parts: string[]) => join(dataDir(), ...parts);

/** The folder holding API keys: stack.json secretsDir, else data/secrets (never read by the assistant; only paths
 *  are passed around). */
export function secretsDir(): string { const s = stackRaw().secretsDir; return typeof s === "string" && s ? fromRoot(s) : dataPath("secrets"); }

/** A tool's executable: stack.json tools.<name> when that file exists, else the one on PATH, else null. */
export function toolPath(name: string): string | null {
  const t = stackRaw().tools?.[name];
  if (typeof t === "string" && existsSync(t)) return t;
  return Bun.which(name);
}
