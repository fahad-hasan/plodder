import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isHidden, listDir, parseRef, projectDir, rawImage, readText, resolveIn } from "../../dashboard/files";

// A project folder with the things the Files tab must show, hide and refuse (plan 2026-12-16-plodder-files-tab, Task 1).
let root = "", proj = "", outside = "";
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "files-root-")));
  outside = realpathSync(mkdtempSync(join(tmpdir(), "files-outside-")));
  writeFileSync(join(outside, "secret.txt"), "outside");
  proj = join(root, "game");
  const files: Record<string, string | Buffer> = {
    "src/a.js": "console.log(1)\n", ".env": "K=1", ".env.local": "K=2", "._a.js": "junk", "node_modules/x.js": "x",
    ".git/HEAD": "ref", "secrets/k.txt": "k", "img/p.png": PNG, "bin.dat": Buffer.from([65, 0, 66]), "big.log": "y".repeat(1_200_000),
  };
  for (const [rel, body] of Object.entries(files)) { mkdirSync(join(proj, rel, ".."), { recursive: true }); writeFileSync(join(proj, rel), body); }
  mkdirSync(join(proj, "many"));
  for (let i = 0; i < 2100; i++) writeFileSync(join(proj, "many", `f${String(i).padStart(4, "0")}.txt`), "");
  symlinkSync(outside, join(proj, "out"));
});
afterAll(() => { rmSync(root, { recursive: true, force: true }); rmSync(outside, { recursive: true, force: true }); });

describe("isHidden", () => {
  for (const p of [".git/HEAD", "a\\node_modules\\b", ".env.local", "x/._y", "secrets/k", "service.json", "a/.DS_Store", ".env"])
    test(`hides ${p}`, () => expect(isHidden(p)).toBe(true));
  for (const p of ["src/env.js", "docs/environment.md", "", "src/secrets.js"])
    test(`shows ${p || "(root)"}`, () => expect(isHidden(p)).toBe(false));
});

// Final review: the hidden rules hold whatever the case, and Windows name tricks are refused.
describe("hidden by any spelling", () => {
  for (const p of [".ENV", ".Env.production", "NODE_MODULES/x", ".GIT/HEAD", "Secrets/k.txt", "SERVICE.JSON", "x/._Y"])
    test(`isHidden ${p}`, () => expect(isHidden(p)).toBe(true));
  for (const p of ["service.json.", "service.json ", "secrets.", ".git.", "service.json::$DATA", "a.txt:stream", "src/a.js."])
    test(`refuses the Windows trick ${JSON.stringify(p)}`, () => expect(isHidden(p)).toBe(true));
  test("a different case of .env does not open it", () => { expect(resolveIn(proj, ".ENV")).toBeNull(); expect(readText(proj, ".Env")).toBeNull(); });
  test("a .Env.production file is not listed", () => {
    writeFileSync(join(proj, ".Env.production"), "K=3");
    expect(listDir(proj, "")!.entries.map((e) => e.name)).not.toContain(".Env.production");
  });
});

describe("projectDir", () => {
  test("a folder inside a root gives its realpath", () => expect(projectDir([root], proj)).toBe(proj));
  test("a folder outside every root gives null", () => expect(projectDir([root], outside)).toBeNull());
  test("climbing out with .. gives null", () => expect(projectDir([root], join(root, "..", "etc"))).toBeNull());
  test("the root itself is not a project", () => expect(projectDir([root], root)).toBeNull());
  test("a missing folder gives null", () => expect(projectDir([root], join(root, "nope"))).toBeNull());
});

describe("resolveIn", () => {
  test("accepts either separator", () => expect(resolveIn(proj, "src\\a.js")).toBe(resolveIn(proj, "src/a.js")!));
  test("empty is the project itself", () => expect(resolveIn(proj, "")).toBe(proj));
  for (const p of ["../x", "/etc/passwd", "out/secret.txt", "out", ".env", "src/../../x", "nope.txt"])
    test(`refuses ${p}`, () => expect(resolveIn(proj, p)).toBeNull());
});

describe("listDir", () => {
  test("folders first, then files, hidden and escaping entries left out", () => {
    const r = listDir(proj, "")!;
    expect(r.entries.map((e) => e.name)).toEqual(["img", "many", "src", "big.log", "bin.dat"]);
    expect(r.entries[0].type).toBe("dir");
    expect(r.entries.find((e) => e.name === "big.log")!.size).toBe(1_200_000);
    expect(r.ref).toBe("worktree");
    expect(r.path).toBe("");
  });
  test("caps a folder at 2000 entries", () => {
    const r = listDir(proj, "many")!;
    expect(r.entries.length).toBe(2000);
    expect(r.more).toBe(100);
  });
  test("path in the result uses /", () => expect(listDir(proj, "src")!.path).toBe("src"));
  test("a hidden folder gives null", () => expect(listDir(proj, "node_modules")).toBeNull());
  test("a file gives null", () => expect(listDir(proj, "src/a.js")).toBeNull());
});

describe("readText", () => {
  test("a text file", () => {
    const r = readText(proj, "src\\a.js")!;
    expect(r).toMatchObject({ kind: "text", text: "console.log(1)\n", truncated: false, path: "src/a.js", size: 15, ref: "worktree" });
  });
  test("cut at 1,000,000 bytes", () => {
    const r = readText(proj, "big.log")!;
    expect(r.text!.length).toBe(1_000_000);
    expect(r.truncated).toBe(true);
    expect(r.size).toBe(1_200_000);
  });
  test("binary has no text", () => {
    const r = readText(proj, "bin.dat")!;
    expect(r.kind).toBe("binary");
    expect(r.text).toBeUndefined();
  });
  test("an image has no text", () => {
    const r = readText(proj, "img/p.png")!;
    expect(r.kind).toBe("image");
    expect(r.text).toBeUndefined();
  });
  test("a hidden file gives null", () => expect(readText(proj, ".env")).toBeNull());
  test("a folder gives null", () => expect(readText(proj, "src")).toBeNull());
});

describe("parseRef", () => {
  test("missing is the working tree", () => expect(parseRef(null)).toBe("worktree"));
  test("worktree", () => expect(parseRef("worktree")).toBe("worktree"));
  test("a commit is not supported yet", () => expect(parseRef("abc123")).toBeNull());
});

describe("rawImage", () => {
  test("an image gives its file and type", () => expect(rawImage(proj, "img/p.png")).toEqual({ file: join(proj, "img", "p.png"), type: "image/png" }));
  test("a text file gives null", () => expect(rawImage(proj, "src/a.js")).toBeNull());
  test("a hidden image gives null", () => { writeFileSync(join(proj, "secrets", "s.png"), PNG); expect(rawImage(proj, "secrets/s.png")).toBeNull(); });
});
