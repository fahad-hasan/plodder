// New project (plan 2026-12-12-new-project-button): a display name plus a folder under the dashboard's first root.
// Pure enough to test without the server (server.ts starts a server on import).
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/;

/** A folder name suggested from a display name: lowercase, accents dropped, other characters as one `-`, at most 60. */
export function slugify(name: string): string {
  return String(name ?? "").normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase()
    .replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60).replace(/-+$/, "");
}

/** Why a folder name is refused, or null when it is fine. */
export function folderError(folder: string): string | null {
  const f = String(folder ?? "");
  if (!f) return "give the project a folder name";
  if (f.length > 60) return "the folder name is over 60 characters";
  if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(f)) return "the folder name may use lowercase letters, numbers and single dashes between them";
  if (RESERVED.test(f)) return `${f} is a name Windows reserves`;
  return null;
}

export type Runner = (args: string[], cwd: string) => { ok: boolean; error?: string };

/** Runs a command in a folder; ok when it exits 0 (plan 2026-12-14-new-project-git). */
const runCmd: Runner = (args, cwd) => {
  const r = spawnSync(args[0], args.slice(1), { cwd, encoding: "utf8", timeout: 30_000, windowsHide: true });
  if (r.error) return { ok: false, error: (r.error as any).code === "ENOENT" ? `${args[0]} was not found` : String(r.error.message) };
  return r.status === 0 ? { ok: true } : { ok: false, error: (r.stderr || r.stdout || `exit ${r.status}`).trim().slice(0, 300) };
};

/** Creates `<root>\<folder>` (never an existing one), saves the display name in names.json when it differs, and with
 *  `git` runs `git init` in it. A git failure keeps the folder: the project exists, `gitError` says why git did not. */
export function createProject(root: string, folder: string, name: string, namesFile: string, opts: { git?: boolean; run?: Runner } = {}):
  { path: string; git?: boolean; gitError?: string } | { error: string } {
  const bad = folderError(folder);
  if (bad) return { error: bad };
  const path = join(root, folder);
  try { mkdirSync(path); }
  catch (e: any) { return { error: e?.code === "EEXIST" ? `a folder named ${folder} already exists` : `could not create the folder: ${e?.code ?? e}` }; }
  const clean = String(name ?? "").replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 60);
  if (clean && clean !== folder) {
    let all: Record<string, string> | null = {};
    try { if (existsSync(namesFile)) all = JSON.parse(readFileSync(namesFile, "utf8")); } catch { all = null; }   // unreadable: never overwrite the other names
    if (all && typeof all === "object") { all[folder] = clean; writeFileSync(namesFile, JSON.stringify(all, null, 2)); }
  }
  if (!opts.git) return { path };
  const g = (opts.run ?? runCmd)(["git", "init"], path);
  return g.ok ? { path, git: true } : { path, git: false, gitError: g.error ?? "git init failed" };
}
