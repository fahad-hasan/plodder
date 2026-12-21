// Agents keep out of the harness (plan 2026-12-21-plodder-public-plan, Task 2). On 2026-12-21 a shot taker copied two
// harness files into its project, edited them there and copied them back over the harness checkout with the shell
// (the edit tool is refused outside the project; the shell is not). Nothing here blocks a write: before each agent
// turn the chain takes a snapshot of the harness checkout, and after the turn what the turn changed is put back, with
// the changed version kept beside the chain: tracked files (edits, deletions, renames, staging) and the generated agent
// prompts. Only reported, never deleted or undone: new files (unstaged if staged), stack.json (the operator edits it
// from the tray while jobs run), and a tracked file the snapshot had as deleted. data/ is not guarded: the harness
// writes there all the time.
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export type GitRun = (args: string[], cwd: string) => { code: number; out: string; err: string };

/** Ignored files the harness runs from: the effort map and the generated agent prompts (put back), and settings
 *  (reported only). */
const WATCHED_FILES = ["stack.json", "opencode/local-effort.json"];
const REPORT_ONLY = ["stack.json"];
const WATCHED_DIRS = ["opencode/generated"];

export interface HarnessSnap {
  head: string;
  /** Tracked files already changed at the snapshot: path -> content hash ("-" = missing). */
  dirty: Record<string, string>;
  /** Watched ignored files: path -> content hash. */
  watched: Record<string, string>;
  untracked: string[];
}
/** restored: put back. untracked: new files, left in place. left: changed but left in place (see the header). */
export interface HarnessCheck { restored: string[]; untracked: string[]; left: string[]; headMoved?: string }

const GIT_PATHS = ["C:\\Program Files\\Git\\cmd\\git.exe", "C:\\Program Files (x86)\\Git\\cmd\\git.exe"];
/** git's arguments: unquoted paths, and trust in the folder it runs in (Plodder's own checkout, which the elevated SSH
 *  session may own while the queue runs unelevated: git would refuse it as "dubious ownership"). */
export const gitArgv = (args: string[], cwd: string) => ["-c", "core.quotepath=false", "-c", `safe.directory=${cwd.replace(/\\/g, "/")}`, ...args];
export const realGit: GitRun = (args, cwd) => {
  for (const exe of ["git", ...(process.platform === "win32" ? GIT_PATHS : [])]) {
    try {
      const r = Bun.spawnSync([exe, ...gitArgv(args, cwd)], { cwd, stdout: "pipe", stderr: "pipe" });
      return { code: r.exitCode ?? 1, out: r.stdout.toString(), err: r.stderr.toString() };
    } catch { /* not found: the next one */ }
  }
  return { code: 127, out: "", err: "git not found" };
};

const hashOf = (f: string) => existsSync(f) ? createHash("sha1").update(readFileSync(f)).digest("hex") : "-";
const walk = (dir: string, rel: string): string[] => {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).flatMap((n) => { const p = join(dir, n), r = `${rel}/${n}`; return statSync(p).isDirectory() ? walk(p, r) : [r]; });
};
const watchedNow = (root: string) => [...WATCHED_FILES.filter((p) => existsSync(join(root, p))), ...WATCHED_DIRS.flatMap((d) => walk(join(root, d), d))];
const copyTo = (from: string, to: string) => { mkdirSync(dirname(to), { recursive: true }); copyFileSync(from, to); };

/** tracked: changed tracked paths (both sides of a rename); added: paths staged as new (not renames); untracked. */
function status(root: string, git: GitRun): { tracked: string[]; added: string[]; untracked: string[] } | { error: string } {
  const r = git(["status", "--porcelain=v1", "-z", "--untracked-files=all"], root);
  if (r.code) return { error: `git status: ${r.err.trim() || `exit ${r.code}`}` };
  const parts = r.out.split("\0").filter(Boolean), tracked: string[] = [], added: string[] = [], untracked: string[] = [];
  for (let i = 0; i < parts.length; i++) {
    const xy = parts[i].slice(0, 2), path = parts[i].slice(3);
    if (xy === "??") untracked.push(path);
    else if (/[RC]/.test(xy)) { tracked.push(path); if (parts[i + 1]) tracked.push(parts[i + 1]); i++; }   // the source path follows
    else if (xy[0] === "A") added.push(path);
    else tracked.push(path);
  }
  return { tracked, added, untracked };
}
function headOf(root: string, git: GitRun): string | { error: string } {
  const r = git(["rev-parse", "HEAD"], root);
  return r.code ? { error: `git rev-parse: ${r.err.trim() || `exit ${r.code}`}` } : r.out.trim();
}

/** Tracked files that differ from HEAD: the chain-start line, so leftovers from a stopped chain are seen. */
export function harnessDiffers(root: string, git: GitRun): string[] {
  if (!existsSync(join(root, ".git"))) return [];
  const s = status(root, git);
  return "error" in s ? [] : s.tracked.sort();
}

/** The harness as it is before a turn; copies of the files it may need to put back go to copyDir.
 *  null: not a git checkout (the guard is off). A git failure is an error, said in the log, not "off". */
export function snapHarness(root: string, git: GitRun, copyDir: string): HarnessSnap | { error: string } | null {
  if (!existsSync(join(root, ".git"))) return null;
  const head = headOf(root, git);
  if (typeof head !== "string") return head;
  const s = status(root, git);
  if ("error" in s) return s;
  rmSync(copyDir, { recursive: true, force: true });
  const keep = (p: string) => { const f = join(root, p); if (existsSync(f)) copyTo(f, join(copyDir, p)); return hashOf(f); };
  const dirty = Object.fromEntries([...s.tracked, ...s.added].map((p) => [p, keep(p)]));
  const watched = Object.fromEntries(watchedNow(root).map((p) => [p, keep(p)]));
  return { head, dirty, watched, untracked: s.untracked };
}

/** Puts back what changed since the snapshot. The agent's version of each restored file goes to
 *  <evidenceDir>/files/<path>, and changes to files that were clean go to <evidenceDir>/changes.patch. */
export function checkHarness(root: string, git: GitRun, snap: HarnessSnap, copyDir: string, evidenceDir: string): HarnessCheck | { error: string } {
  const head = headOf(root, git);
  if (typeof head !== "string") return head;
  const s = status(root, git);
  if ("error" in s) return s;
  const restored: string[] = [], fromHead: string[] = [], left: string[] = [], unstage: string[] = [];
  const keepAgent = (p: string) => { const f = join(root, p); if (existsSync(f)) copyTo(f, join(evidenceDir, "files", p)); };
  const putBack = (p: string, was: string) => {
    if (hashOf(join(root, p)) === was) return;
    if (was === "-" || !existsSync(join(copyDir, p)) || REPORT_ONLY.includes(p)) { left.push(p); return; }
    keepAgent(p);
    copyTo(join(copyDir, p), join(root, p));
    restored.push(p);
  };
  for (const p of new Set([...s.tracked, ...s.added, ...Object.keys(snap.dirty)])) {
    if (p in snap.dirty) putBack(p, snap.dirty[p]);
    else if (s.added.includes(p)) unstage.push(p);
    else { keepAgent(p); fromHead.push(p); }
  }
  if (unstage.length) {
    const r = git(["restore", "--staged", "--", ...unstage], root);
    if (r.code) return { error: `git restore --staged: ${r.err.trim() || `exit ${r.code}`}` };
  }
  if (fromHead.length) {
    mkdirSync(evidenceDir, { recursive: true });
    writeFileSync(join(evidenceDir, "changes.patch"), git(["diff", "HEAD", "--", ...fromHead], root).out);
    const r = git(["restore", "--source=HEAD", "--staged", "--worktree", "--", ...fromHead], root);
    if (r.code) return { error: `git restore: ${r.err.trim() || `exit ${r.code}`}` };
    restored.push(...fromHead);
  }
  // New files only: one that was already untracked at the snapshot (the operator's) is unstaged but not reported.
  const untracked = [...new Set([...s.untracked, ...unstage])].filter((p) => !snap.untracked.includes(p));
  for (const p of new Set([...Object.keys(snap.watched), ...watchedNow(root)])) {
    if (p in snap.watched) putBack(p, snap.watched[p]);
    else untracked.push(p);
  }
  return { restored: restored.sort(), untracked: untracked.sort(), left: left.sort(), ...(head !== snap.head ? { headMoved: `${snap.head.slice(0, 7)} -> ${head.slice(0, 7)}` } : {}) };
}
