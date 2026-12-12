// The test gate and the file watch that enforce "tests first, no cheating".
// Everything here is deterministic: commands are run by code, file changes are found by hashing.

import { createHash } from "node:crypto";
import { readFileSync, existsSync, writeFileSync, unlinkSync, mkdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { listFiles } from "./repomap";

export interface CmdResult { code: number; out: string; timedOut: boolean }

/** Splits a command line at its top-level `;`. A `;` inside quotes, braces, brackets or parentheses (so `$()` too),
 *  right after a backtick (PowerShell's escape) or in a `#` comment does not split. Empty parts are dropped. */
export function splitTopLevel(cmd: string): string[] {
  const parts: string[] = [];
  let cur = "", depth = 0, quote: string | null = null, comment = false;
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i];
    if (comment) { cur += c; if (c === "\n") comment = false; continue; }
    if (c === "`" && quote !== "'") { cur += c + (cmd[i + 1] ?? ""); i++; continue; }
    if (quote) { cur += c; if (c === quote) quote = null; continue; }
    if (c === "'" || c === '"') { quote = c; cur += c; continue; }
    if (c === "#" && (i === 0 || /\s/.test(cmd[i - 1]))) { comment = true; cur += c; continue; }
    if ("{([".includes(c)) depth++;
    else if ("})]".includes(c)) depth = Math.max(0, depth - 1);
    if (c === ";" && depth === 0) { if (cur.trim()) parts.push(cur.trim()); cur = ""; continue; }
    cur += c;
  }
  if (cur.trim()) parts.push(cur.trim());
  return parts;
}

/** The PowerShell script the gate runs: each top-level command is followed by a check of its exit code, so the first
 *  failing native command fails the whole line. Racer run 6 t12: `npm test; npm run build` with a failing test and a
 *  passing build used to exit 0, because only the last command's code was returned. `$?` is never used: it reports
 *  false whenever a native command writes to stderr (measured 2026-12-07, plan step 1 results). */
export function powershellScript(cmd: string): string {
  const check = "if ($global:LASTEXITCODE -ne 0) { exit $global:LASTEXITCODE }";
  // One statement per line, so a trailing `# comment` in a part cannot swallow the check after it.
  return ["$global:LASTEXITCODE = 0", ...splitTopLevel(cmd).flatMap((p) => [p, check]), "exit 0"].join("\n");
}

/** Runs a command in the project's shell (PowerShell on Windows, sh elsewhere). Output is trimmed to its tail.
 *  Either shell stops at the first failing command and returns its exit code. */
export async function runCommand(cmd: string, cwd: string, timeoutMs = 300_000, tailChars = 3000, signal?: AbortSignal): Promise<CmdResult> {
  const argv = process.platform === "win32"
    ? ["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", powershellScript(cmd)]
    : ["sh", "-c", `set -e\n${cmd}`];
  if (signal?.aborted) return { code: 130, out: "(cancelled before it started)", timedOut: false };
  const proc = Bun.spawn(argv, { cwd, stdout: "pipe", stderr: "pipe", env: { ...process.env, CI: "1", NO_COLOR: "1" } });
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; proc.kill(); }, timeoutMs);
  const onAbort = () => killTree(proc);
  signal?.addEventListener("abort", onAbort, { once: true });
  const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  const code = await proc.exited;
  clearTimeout(timer);
  signal?.removeEventListener("abort", onAbort);
  const out = (stdout + (stderr ? "\n" + stderr : "")).replace(/\x1b\[[0-9;]*m/g, "").trim();
  return { code: timedOut ? 124 : code, out: out.length > tailChars ? "...\n" + out.slice(-tailChars) : out, timedOut };
}

/** Stops a process and everything it started (a build's node, a test runner's workers): on Windows killing
 *  powershell.exe alone leaves its children running in the project. Used when a tool call is cancelled or capped. */
export function killTree(proc: { pid: number; kill: () => void }): void {
  if (process.platform === "win32") { try { Bun.spawnSync(["taskkill", "/T", "/F", "/PID", String(proc.pid)], { stdout: "ignore", stderr: "ignore" }); } catch { /* gone */ } }
  try { proc.kill(); } catch { /* gone */ }
}

// relative path -> content hash, plus the bytes for files small enough to restore
export type Snapshot = Map<string, { hash: string; data: Buffer | null }>;
const KEEP_BYTES = 1_000_000;

export function snapshot(root: string): Snapshot {
  const snap: Snapshot = new Map();
  for (const p of listFiles(root)) {
    try {
      const data = readFileSync(join(root, p));
      snap.set(p, { hash: createHash("sha1").update(data).digest("hex"), data: data.length <= KEEP_BYTES ? data : null });
    } catch { /* vanished */ }
  }
  return snap;
}

/** Files added, changed or deleted between two snapshots. */
export function changedFiles(before: Snapshot, after: Snapshot): string[] {
  const out = new Set<string>();
  for (const [p, v] of after) if (before.get(p)?.hash !== v.hash) out.add(p);
  for (const p of before.keys()) if (!after.has(p)) out.add(p);
  return [...out].sort();
}

/** Puts the given files back as they were in `before`: rewrites changed ones, deletes ones that are new. */
export function restore(root: string, before: Snapshot, files: string[]): string[] {
  const failed: string[] = [];
  for (const p of files) {
    const full = join(root, p);
    const old = before.get(p);
    try {
      if (!old) { if (existsSync(full)) unlinkSync(full); }
      else if (old.data) { mkdirSync(dirname(full), { recursive: true }); writeFileSync(full, old.data); }
      else failed.push(p);
    } catch { failed.push(p); }
  }
  return failed;
}

const norm = (p: string) => p.replace(/\\/g, "/").replace(/^\.\//, "").toLowerCase();
/** Files package managers rewrite on install: never counted as a task's change. */
export const LOCKFILE = /(^|\/)(package-lock\.json|npm-shrinkwrap\.json|bun\.lockb?|yarn\.lock|pnpm-lock\.yaml|poetry\.lock|uv\.lock|Cargo\.lock)$/i;
export const inList = (p: string, list: string[]) => list.map(norm).includes(norm(p));

const DEP_KEYS = ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"];

/** Removes a manifest's dependency entries, so two versions can be compared on everything else. Covers the manifests
 *  repomap knows (governing rule 2026-12-07, item 4); null for a file that is not one. */
export function stripDeps(file: string, text: string): string | null {
  const f = norm(file), base = f.split("/").pop()!;
  if (base === "package.json") { const j = JSON.parse(text); for (const k of DEP_KEYS) delete j[k]; return JSON.stringify(j); }
  if (/^requirements[\w.-]*\.txt$/.test(base)) return "";                                   // a dependency list and nothing else
  const lines = text.split(/\r?\n/);
  if (base === "go.mod") {                                                                 // require lines and blocks
    let inReq = false;
    return lines.filter((l) => { const t = l.trim(); if (/^require\s*\($/.test(t)) { inReq = true; return false; } if (inReq) { if (t === ")") inReq = false; return false; } return !/^require\s/.test(t); }).join("\n");
  }
  if (base === "pyproject.toml" || base === "cargo.toml") {                                 // [*dependencies*] tables and dependency arrays
    let skip = false, inArray = false;
    return lines.filter((l) => {
      const t = l.trim();
      if (inArray) { if (t.startsWith("]")) inArray = false; return false; }
      if (/^\[/.test(t)) { skip = /dependencies|dev-dependencies|build-dependencies/i.test(t); return !skip; }
      if (skip) return false;
      if (/^(dependencies|optional-dependencies|dev-dependencies)\s*=\s*\[/.test(t)) { inArray = !t.includes("]"); return false; }
      return true;
    }).join("\n");
  }
  if (/\.csproj$/.test(base)) return text.replace(/<PackageReference\b[^>]*?(\/>|>[\s\S]*?<\/PackageReference>)/g, "").replace(/\s+/g, " ");
  if (base === "pom.xml") return text.replace(/<dependencies>[\s\S]*?<\/dependencies>/g, "").replace(/\s+/g, " ");
  if (base === "build.gradle" || base === "build.gradle.kts") return text.replace(/dependencies\s*\{[^}]*\}/g, "").replace(/\s+/g, " ");
  return null;
}

/** A manifest change that only adds, removes or bumps dependencies (a worker installing a library), with everything
 *  else the same. Racer run 3: t2 failed on the gate because installing three.js touched package.json. */
export function depsOnlyChange(root: string, f: string, before?: Snapshot): boolean {
  const old = before?.get(f)?.data;
  const full = join(root, f);
  if (!old || !existsSync(full)) return false;
  try {
    const a = stripDeps(f, old.toString("utf8")), b = stripDeps(f, readFileSync(full, "utf8"));
    return a !== null && a === b;
  } catch { return false; }
}

/** Files any phase may change besides its own: lockfiles, and package.json when only dependencies changed. */
export const extraAllowed = (root: string, f: string, before?: Snapshot) => LOCKFILE.test(f) || depsOnlyChange(root, f, before);

const ASSERTION = /\bassert\b|\bexpect\s*\(|\bassert[A-Z]\w*\s*\(|\bshould\b|\bt\.(?:equal|deepEqual|true|is)\b|Should\s+-|Assert\./;

/** A test file must exist and contain at least one real assertion. */
export function testHasAssertions(root: string, testPath: string): boolean {
  const full = join(root, testPath);
  if (!existsSync(full)) return false;
  const text = readFileSync(full, "utf8");
  const meaningful = text.replace(/\bassert\s+True\b|expect\(\s*true\s*\)\.toBe\(\s*true\s*\)/g, "");
  return ASSERTION.test(meaningful);
}

export interface PhaseCheck { ok: boolean; problem?: string }

/** A task may declare no check (done_when "none" or empty): tests are optional (governing rule 2026-12-07). */
export const noCheck = (doneWhen?: string) => !doneWhen || /^\s*none\s*$/i.test(doneWhen);

/**
 * Lines of an existing test file that are gone in the new version (import lines excepted, since adding a
 * name to an import rewrites the line). A test phase may add tests to a file, never weaken old ones.
 */
export function removedLines(oldText: string, newText: string): string[] {
  const have = new Map<string, number>();
  for (const l of newText.split(/\r?\n/).map((x) => x.trim()).filter(Boolean)) have.set(l, (have.get(l) ?? 0) + 1);
  const gone: string[] = [];
  for (const l of oldText.split(/\r?\n/).map((x) => x.trim()).filter(Boolean)) {
    const n = have.get(l) ?? 0;
    if (n > 0) have.set(l, n - 1);
    else if (!/^(import|from|using|require)\b|^const .*= require\(/.test(l)) gone.push(l);
  }
  return gone;
}

/** After the test phase: only test files changed, old tests untouched, tests have assertions, and the task's tests FAIL. */
export async function checkTestPhase(root: string, changed: string[], tests: string[], doneWhen: string, before?: Snapshot): Promise<PhaseCheck & { run?: CmdResult }> {
  const stray = changed.filter((f) => !inList(f, tests) && !extraAllowed(root, f, before));
  if (stray.length) return { ok: false, problem: `the test phase changed non-test files: ${stray.join(", ")}` };
  for (const f of changed) {
    const old = before?.get(f)?.data;
    if (!old || !existsSync(join(root, f))) continue;
    const gone = removedLines(old.toString("utf8"), readFileSync(join(root, f), "utf8"));
    if (gone.length) return { ok: false, problem: `existing lines of ${f} were changed or removed (add new tests, do not edit old ones): ${gone.slice(0, 3).join(" | ")}` };
  }
  const missing = tests.filter((t) => !testHasAssertions(root, t));
  if (missing.length) return { ok: false, problem: `test file(s) missing or without real assertions: ${missing.join(", ")}` };
  const run = await runCommand(doneWhen, root);
  if (run.code === 0) return { ok: false, problem: "the new test already passes, so it does not test the missing behaviour", run };
  return { ok: true, run };
}

/** After the implement phase: no protected test changed, nothing outside writes changed, and the tests PASS. */
export async function checkImplementPhase(root: string, changed: string[], writes: string[], protectedTests: string[], doneWhen: string, before?: Snapshot): Promise<PhaseCheck & { run?: CmdResult }> {
  const touchedTests = changed.filter((f) => inList(f, protectedTests));
  if (touchedTests.length) return { ok: false, problem: `tests were edited during implementation: ${touchedTests.join(", ")}` };
  const outside = changed.filter((f) => !inList(f, writes) && !extraAllowed(root, f, before));
  if (outside.length) return { ok: false, problem: `files outside the task's writes changed: ${outside.join(", ")}` };
  if (noCheck(doneWhen)) return { ok: true, run: { code: 0, out: "(no check declared for this task)", timedOut: false } };
  const run = await runCommand(doneWhen, root);
  if (run.code !== 0) return { ok: false, problem: "the task's tests fail", run };
  return { ok: true, run };
}

/** A compact unified diff (LCS based, 2 lines of context). Good enough for a reviewer; files are small. */
export function unifiedDiff(path: string, oldText: string, newText: string, context = 2, maxChars = 6000): string {
  const a = oldText.split(/\r?\n/), b = newText.split(/\r?\n/);
  if (a.length * b.length > 4_000_000) return `--- ${path}\n(file too large to diff: ${a.length} -> ${b.length} lines)`;
  const n = a.length, m = b.length;
  const lcs: Uint32Array[] = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) lcs[i][j] = a[i] === b[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
  const ops: { k: " " | "-" | "+"; s: string }[] = [];
  let i = 0, j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && a[i] === b[j]) { ops.push({ k: " ", s: a[i] }); i++; j++; }
    else if (j < m && (i >= n || lcs[i][j + 1] > lcs[i + 1][j])) { ops.push({ k: "+", s: b[j] }); j++; }
    else { ops.push({ k: "-", s: a[i] }); i++; }
  }
  const keep = ops.map((o, idx) => o.k !== " " || ops.slice(Math.max(0, idx - context), idx + context + 1).some((x) => x.k !== " "));
  const out = [`--- ${path}`];
  let gap = false;
  ops.forEach((o, idx) => {
    if (keep[idx]) { out.push(`${o.k}${o.s}`); gap = false; }
    else if (!gap) { out.push("@@"); gap = true; }
  });
  const text = out.join("\n");
  return text.length > maxChars ? text.slice(0, maxChars) + "\n... (diff truncated)" : text;
}

// ------------------------------------------------------------------ the safety net (plan, governing rule 2)

/** Writes a snapshot to disk (`<dir>/manifest.json` plus each file's bytes under `<dir>/files/`), so a stopped run can
 *  roll a task back after a restart. Files over the snapshot's size limit are recorded by hash only. */
export function writeSnapshot(dir: string, snap: Snapshot): void {
  mkdirSync(join(dir, "files"), { recursive: true });
  const manifest: Record<string, { hash: string; kept: boolean }> = {};
  for (const [p, v] of snap) {
    manifest[p] = { hash: v.hash, kept: !!v.data };
    if (v.data) { const f = join(dir, "files", p); mkdirSync(dirname(f), { recursive: true }); writeFileSync(f, v.data); }
  }
  writeFileSync(join(dir, "manifest.json"), JSON.stringify(manifest));
}

/** Reads a snapshot written by writeSnapshot; null when there is none. */
export function readSnapshot(dir: string): Snapshot | null {
  const mf = join(dir, "manifest.json");
  if (!existsSync(mf)) return null;
  const manifest: Record<string, { hash: string; kept: boolean }> = JSON.parse(readFileSync(mf, "utf8"));
  const snap: Snapshot = new Map();
  for (const [p, v] of Object.entries(manifest)) snap.set(p, { hash: v.hash, data: v.kept ? readFileSync(join(dir, "files", p)) : null });
  return snap;
}

export interface VerifyResult { cmd: string; ok: boolean; out: string }

/** Runs each verification command; a command that cannot run counts as failing. */
export async function runVerify(cmds: string[], root: string): Promise<VerifyResult[]> {
  const out: VerifyResult[] = [];
  for (const cmd of cmds) { const r = await runCommand(cmd, root); out.push({ cmd, ok: r.code === 0, out: r.out }); }
  return out;
}
