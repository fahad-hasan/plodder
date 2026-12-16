// The guides module (plan 2026-12-16-guides-for-all-agents).
import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { guideKinds, projectKind, guidePart, declareKind } from "../src/guides";

let dir: string, root: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "guides-"));
  root = mkdtempSync(join(tmpdir(), "proj-"));
  writeFileSync(join(dir, "game.md"), "# Guide: game\r\n\r\n## Build (worker)\r\n\r\n- Time: scale by frame time.\r\n\r\n## Check (judge)\r\n\r\n- Play it.\r\n");
  writeFileSync(join(dir, "web.md"), "# Guide: web\n\n## Build (worker)\n\n- Forms work.\n");
  writeFileSync(join(dir, "notes.txt"), "not a guide");
});
afterEach(() => { rmSync(dir, { recursive: true, force: true }); rmSync(root, { recursive: true, force: true }); });

describe("guides", () => {
  test("guideKinds lists the .md guides", () => expect(guideKinds(dir).sort()).toEqual(["game", "web"]));
  test("guideKinds of a missing folder is empty", () => expect(guideKinds(join(dir, "nope"))).toEqual([]));

  test("guidePart gives the named part only, with a header naming it", () => {
    expect(guidePart(dir, "game", "Build")).toBe("BUILD GUIDE (opencode/guides/game.md, Build part; follow it):\n- Time: scale by frame time.");
    expect(guidePart(dir, "game", "Check")).toBe("CHECK GUIDE (opencode/guides/game.md, Check part; follow it):\n- Play it.");
  });

  test("guidePart gives nothing for a missing part, kind or bad name", () => {
    expect(guidePart(dir, "web", "Check")).toBe("");
    expect(guidePart(dir, "spaceship", "Build")).toBe("");
    expect(guidePart(dir, "../agents", "Build")).toBe("");
    expect(guidePart(dir, undefined, "Build")).toBe("");
  });

  test("projectKind reads .harness/project.json; missing or broken gives undefined", () => {
    expect(projectKind(root)).toBeUndefined();
    mkdirSync(join(root, ".harness"));
    writeFileSync(join(root, ".harness", "project.json"), "{not json");
    expect(projectKind(root)).toBeUndefined();
    writeFileSync(join(root, ".harness", "project.json"), JSON.stringify({ kind: "game" }));
    expect(projectKind(root)).toBe("game");
  });

  test("declareKind writes project.json for a known kind only, and never over the project's own file", () => {
    expect(declareKind(root, "none", dir)).toBe(false);
    expect(declareKind(root, "spaceship", dir)).toBe(false);
    expect(declareKind(root, undefined, dir)).toBe(false);
    expect(projectKind(root)).toBeUndefined();
    expect(declareKind(root, "game", dir)).toBe(true);
    expect(projectKind(root)).toBe("game");
    expect(declareKind(root, "web", dir)).toBe(false);
    expect(projectKind(root)).toBe("game");
  });
});
