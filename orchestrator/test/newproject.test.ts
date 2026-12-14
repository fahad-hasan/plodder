import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createProject, folderError, slugify } from "../../dashboard/newproject";

describe("slugify", () => {
  test("lowercases and joins words with -", () => expect(slugify("Capybara Cove")).toBe("capybara-cove"));
  test("drops accents and other characters, trims", () => expect(slugify("  Café: Über *Racer* 2!  ")).toBe("cafe-uber-racer-2"));
  test("collapses runs of separators", () => expect(slugify("a -- b__c")).toBe("a-b-c"));
  test("cuts to 60 without a trailing -", () => {
    const s = slugify("word ".repeat(30));
    expect(s.length).toBeLessThanOrEqual(60);
    expect(s.endsWith("-")).toBe(false);
  });
  test("nothing usable gives empty", () => expect(slugify("!!! ***")).toBe(""));
});

describe("folderError", () => {
  test("a good slug passes", () => expect(folderError("capybara-cove-2")).toBeNull());
  test("empty", () => expect(folderError("")).not.toBeNull());
  test("upper case, spaces, dots, slashes and edge dashes are refused", () => {
    for (const f of ["Capy", "a b", ".git", "a/b", "a\\b", "..", "-a", "a-", "a--b"]) expect(folderError(f)).not.toBeNull();
  });
  test("over 60 characters", () => expect(folderError("a".repeat(61))).not.toBeNull());
  test("Windows reserved names", () => {
    for (const f of ["con", "nul", "aux", "prn", "com1", "lpt9"]) expect(folderError(f)).not.toBeNull();
    expect(folderError("console")).toBeNull();
  });
});

describe("createProject", () => {
  const setup = () => {
    const root = mkdtempSync(join(tmpdir(), "newproject-"));
    return { root, names: join(root, "names.json"), done: () => rmSync(root, { recursive: true, force: true }) };
  };

  test("creates the folder and saves the display name", () => {
    const t = setup();
    try {
      writeFileSync(t.names, JSON.stringify({ other: "Other" }));
      const r = createProject(t.root, "capybara-cove", "Capybara Cove", t.names);
      expect(r).toEqual({ path: join(t.root, "capybara-cove") });
      expect(existsSync(join(t.root, "capybara-cove"))).toBe(true);
      expect(JSON.parse(readFileSync(t.names, "utf8"))).toEqual({ other: "Other", "capybara-cove": "Capybara Cove" });
    } finally { t.done(); }
  });

  // Plan 2026-12-14-new-project-git: the form's "Initialize empty Git repository" (on by default).
  test("git on: runs git init in the new folder", () => {
    const t = setup();
    try {
      const calls: [string[], string][] = [];
      const r = createProject(t.root, "with-git", "With Git", t.names, { git: true, run: (args, cwd) => { calls.push([args, cwd]); return { ok: true }; } });
      expect(r).toEqual({ path: join(t.root, "with-git"), git: true });
      expect(calls).toEqual([[["git", "init"], join(t.root, "with-git")]]);
    } finally { t.done(); }
  });
  test("git off: no git", () => {
    const t = setup();
    try {
      let n = 0;
      expect(createProject(t.root, "no-git", "", t.names, { git: false, run: () => { n++; return { ok: true }; } })).toEqual({ path: join(t.root, "no-git") });
      expect(n).toBe(0);
    } finally { t.done(); }
  });
  test("git init failing keeps the folder and says why", () => {
    const t = setup();
    try {
      const r = createProject(t.root, "git-fails", "", t.names, { git: true, run: () => ({ ok: false, error: "git was not found" }) });
      expect(r).toEqual({ path: join(t.root, "git-fails"), git: false, gitError: "git was not found" });
      expect(existsSync(join(t.root, "git-fails"))).toBe(true);
    } finally { t.done(); }
  });
  test("an existing folder never gets git init", () => {
    const t = setup();
    try {
      mkdirSync(join(t.root, "taken"));
      let n = 0;
      expect("error" in createProject(t.root, "taken", "", t.names, { git: true, run: () => { n++; return { ok: true }; } })).toBe(true);
      expect(n).toBe(0);
    } finally { t.done(); }
  });
  test("the real runner makes a repository", () => {
    const t = setup();
    try {
      const r = createProject(t.root, "real-git", "", t.names, { git: true });
      expect(r).toEqual({ path: join(t.root, "real-git"), git: true });
      expect(existsSync(join(t.root, "real-git", ".git"))).toBe(true);
    } finally { t.done(); }
  });

  test("a name equal to the folder, or empty, writes no names.json entry", () => {
    const t = setup();
    try {
      createProject(t.root, "plain", "plain", t.names);
      createProject(t.root, "blank", "   ", t.names);
      expect(existsSync(t.names)).toBe(false);
    } finally { t.done(); }
  });

  test("an existing folder is refused and left alone", () => {
    const t = setup();
    try {
      mkdirSync(join(t.root, "taken"));
      writeFileSync(join(t.root, "taken", "keep.txt"), "x");
      expect(createProject(t.root, "taken", "Taken", t.names)).toEqual({ error: "a folder named taken already exists" });
      expect(readFileSync(join(t.root, "taken", "keep.txt"), "utf8")).toBe("x");
      expect(existsSync(t.names)).toBe(false);
    } finally { t.done(); }
  });

  test("a bad folder is refused before anything is written", () => {
    const t = setup();
    try {
      expect("error" in createProject(t.root, "../escape", "x", t.names)).toBe(true);
      expect(existsSync(join(t.root, "..", "escape"))).toBe(false);
    } finally { t.done(); }
  });

  test("an unreadable names.json is left as it is; the folder is still made", () => {
    const t = setup();
    try {
      writeFileSync(t.names, "{broken");
      expect(createProject(t.root, "still", "Still Made", t.names)).toEqual({ path: join(t.root, "still") });
      expect(readFileSync(t.names, "utf8")).toBe("{broken");
    } finally { t.done(); }
  });

  test("control characters are stripped from the name and it is cut to 60", () => {
    const t = setup();
    try {
      createProject(t.root, "long", "A\u0007" + "b".repeat(80), t.names);
      const n = JSON.parse(readFileSync(t.names, "utf8")).long;
      expect(n.startsWith("Ab")).toBe(true);
      expect(n.length).toBe(60);
    } finally { t.done(); }
  });
});
