// Agents keep out of the harness (plan 2026-12-21-plodder-public-plan, Task 2): a snapshot before each agent turn,
// everything the turn changed in the harness checkout put back after it, with a copy of the agent's version.
import { describe, expect, test, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, unlinkSync } from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { snapHarness, checkHarness, harnessDiffers, realGit, gitArgv } from "../src/harnessguard";

let root: string, work: string;
const put = (p: string, s: string) => { mkdirSync(dirname(join(root, p)), { recursive: true }); writeFileSync(join(root, p), s); };
const read = (p: string) => readFileSync(join(root, p), "utf8");
const git = (...a: string[]) => { const r = realGit(a, root); if (r.code) throw new Error(r.err); return r.out; };

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "guard-root-"));
  work = mkdtempSync(join(tmpdir(), "guard-work-"));
  git("init", "-q");
  git("config", "user.email", "t@example.com"); git("config", "user.name", "t");
  put(".gitignore", "data/\nstack.json\nopencode/generated/\nopencode/local-effort.json\n");
  put("acceptance/shots.cjs", "v1\n");
  put("orchestrator/src/shots.ts", "ts1\n");
  put("stack.json", '{"a":1}\n');
  put("opencode/generated/agents/coder.md", "prompt\n");
  git("add", "-A"); git("commit", "-q", "-m", "base");
});
afterEach(() => { rmSync(root, { recursive: true, force: true }); rmSync(work, { recursive: true, force: true }); });

const snap = () => { const s = snapHarness(root, realGit, join(work, "snap")); if (!s || "error" in s) throw new Error(JSON.stringify(s)); return s; };
const check = (s: ReturnType<typeof snap>, tag = "1") => { const r = checkHarness(root, realGit, s, join(work, "snap"), join(work, `edits-${tag}`)); if ("error" in r) throw new Error(r.error); return r; };

describe("harness guard", () => {
  test("a tracked file the turn changed is put back, with the agent's version kept", () => {
    const s = snap();
    put("acceptance/shots.cjs", "agent\n");
    const r = check(s);
    expect(r.restored).toEqual(["acceptance/shots.cjs"]);
    expect(read("acceptance/shots.cjs")).toBe("v1\n");
    expect(readFileSync(join(work, "edits-1", "files", "acceptance/shots.cjs"), "utf8")).toBe("agent\n");
    expect(readFileSync(join(work, "edits-1", "changes.patch"), "utf8")).toContain("+agent");
  });

  test("a staged edit is put back too", () => {
    const s = snap();
    put("acceptance/shots.cjs", "agent\n"); git("add", "acceptance/shots.cjs");
    expect(check(s).restored).toEqual(["acceptance/shots.cjs"]);
    expect(read("acceptance/shots.cjs")).toBe("v1\n");
    expect(git("status", "--porcelain")).toBe("");
  });

  test("a deleted tracked file comes back", () => {
    const s = snap();
    unlinkSync(join(root, "orchestrator/src/shots.ts"));
    expect(check(s).restored).toEqual(["orchestrator/src/shots.ts"]);
    expect(read("orchestrator/src/shots.ts")).toBe("ts1\n");
  });

  test("a file already changed before the turn keeps that change; only the turn's edit to it is undone", () => {
    put("acceptance/shots.cjs", "operator\n");
    const s = snap();
    expect(check(s).restored).toEqual([]);
    put("acceptance/shots.cjs", "agent\n");
    expect(check(s).restored).toEqual(["acceptance/shots.cjs"]);
    expect(read("acceptance/shots.cjs")).toBe("operator\n");
  });

  test("generated prompts are put back from the snapshot copy; stack.json is only reported (the operator edits it from the tray)", () => {
    const s = snap();
    put("stack.json", '{"a":2}\n');
    put("opencode/generated/agents/coder.md", "evil\n");
    const r = check(s);
    expect(r.restored).toEqual(["opencode/generated/agents/coder.md"]);
    expect(r.left).toEqual(["stack.json"]);
    expect(read("stack.json")).toBe('{"a":2}\n');
    expect(read("opencode/generated/agents/coder.md")).toBe("prompt\n");
  });

  test("a rename puts both sides back", () => {
    const s = snap();
    git("mv", "acceptance/shots.cjs", "acceptance/moved.cjs");
    const r = check(s);
    expect(r.restored).toEqual(["acceptance/moved.cjs", "acceptance/shots.cjs"]);
    expect(read("acceptance/shots.cjs")).toBe("v1\n");
    expect(existsSync(join(root, "acceptance/moved.cjs"))).toBe(false);
    expect(git("status", "--porcelain")).toBe("");
  });

  test("a newly staged file (the agent's, or one that was untracked before) is unstaged and left in place, never deleted", () => {
    put("dashboard/dashboard.json", "{}");
    const s = snap();
    put("orchestrator/src/new.ts", "n\n");
    git("add", "dashboard/dashboard.json", "orchestrator/src/new.ts");
    const r = check(s);
    expect(r.restored).toEqual([]);
    expect(r.untracked).toEqual(["orchestrator/src/new.ts"]);
    expect(read("dashboard/dashboard.json")).toBe("{}");
    expect(read("orchestrator/src/new.ts")).toBe("n\n");
    expect(git("diff", "--cached", "--name-only")).toBe("");
  });

  test("a tracked file deleted before the turn and recreated by it is left and reported, not called restored", () => {
    unlinkSync(join(root, "orchestrator/src/shots.ts"));
    const s = snap();
    put("orchestrator/src/shots.ts", "agent\n");
    const r = check(s);
    expect(r.restored).toEqual([]);
    expect(r.left).toEqual(["orchestrator/src/shots.ts"]);
  });

  test("a new untracked file is reported, never deleted", () => {
    const s = snap();
    put("orchestrator/src/extra.ts", "x\n");
    const r = check(s);
    expect(r.untracked).toEqual(["orchestrator/src/extra.ts"]);
    expect(existsSync(join(root, "orchestrator/src/extra.ts"))).toBe(true);
  });

  test("an agent commit is reported as a moved HEAD", () => {
    const s = snap();
    put("acceptance/shots.cjs", "agent\n"); git("commit", "-q", "-am", "agent");
    const r = check(s);
    expect(r.headMoved).toBeTruthy();
  });

  test("nothing changed: nothing to report", () => {
    const s = snap();
    const r = check(s);
    expect(r).toEqual({ restored: [], untracked: [], left: [] });
  });

  test("ignored runtime data (data/) is not guarded", () => {
    const s = snap();
    put("data/queue/x.json", "{}");
    expect(check(s)).toEqual({ restored: [], untracked: [], left: [] });
  });

  test("not a git checkout: null, so the guard is off", () => {
    const plain = mkdtempSync(join(tmpdir(), "guard-plain-"));
    try { expect(snapHarness(plain, realGit, join(work, "snap"))).toBeNull(); } finally { rmSync(plain, { recursive: true, force: true }); }
  });

  test("git is told to trust the harness folder (the queue is not elevated; the clone may be owned by Administrators)", () => {
    expect(gitArgv(["status"], "D:\\Code\\plodder")).toEqual(["-c", "core.quotepath=false", "-c", "safe.directory=D:/Code/plodder", "status"]);
  });

  test("a git failure is an error, not 'off'", () => {
    const broken = (_a: string[], _c: string) => ({ code: 128, out: "", err: "fatal: detected dubious ownership" });
    expect(snapHarness(root, broken, join(work, "snap"))).toEqual({ error: expect.stringContaining("dubious ownership") });
  });

  test("harnessDiffers lists the files that differ from HEAD (for the chain-start line)", () => {
    expect(harnessDiffers(root, realGit)).toEqual([]);
    put("acceptance/shots.cjs", "left over\n");
    expect(harnessDiffers(root, realGit)).toEqual(["acceptance/shots.cjs"]);
  });
});
