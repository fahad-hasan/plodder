// The product guides in opencode/guides (plan 2026-12-16-guides-for-all-agents): each has a "## Build" part for the
// agents that build and a "## Check" part for the agents that check. The harness hands an agent its part in the first
// message (the prompts' "read the guide" line was mostly skipped). The harness never guesses a kind: a project declares
// it in .harness/project.json, or the planner names it for a new build; no file, an unknown kind or a missing guide
// gives nothing.
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const GUIDES_DIR = join(import.meta.dir, "..", "..", "opencode", "guides");
const KIND = /^[a-z0-9-]+$/;

/** The kinds there is a guide for: the .md files in the folder. */
export function guideKinds(dir = GUIDES_DIR): string[] {
  try { return readdirSync(dir).filter((f) => f.endsWith(".md")).map((f) => f.slice(0, -3)).filter((k) => KIND.test(k)); }
  catch { return []; }
}

/** The kind the project declares in .harness/project.json, if any. */
export function projectKind(root: string): string | undefined {
  try {
    const kind = JSON.parse(readFileSync(join(root, ".harness", "project.json"), "utf8").replace(/^﻿/, ""))?.kind;
    return typeof kind === "string" && KIND.test(kind) ? kind : undefined;
  } catch { return undefined; }
}

/** One part of a kind's guide, with a header naming it; "" when there is none. */
export function guidePart(dir: string, kind: string | undefined, part: "Build" | "Check"): string {
  if (!kind || !KIND.test(kind)) return "";
  try {
    const text = readFileSync(join(dir, `${kind}.md`), "utf8").replace(/\r/g, "");
    const body = text.match(new RegExp(`^## ${part}[^\\n]*\\n([\\s\\S]*?)(?=^## |(?![\\s\\S]))`, "m"))?.[1].trim();
    return body ? `${part.toUpperCase()} GUIDE (opencode/guides/${kind}.md, ${part} part; follow it):\n${body}` : "";
  } catch { return ""; }
}

/** A new build's kind, as the planner named it: written to .harness/project.json when there is a guide for it and the
 *  project has no project.json of its own (the project's own file always wins). True when it wrote the file. */
export function declareKind(root: string, kind: unknown, dir = GUIDES_DIR): boolean {
  if (typeof kind !== "string" || !guideKinds(dir).includes(kind)) return false;
  const f = join(root, ".harness", "project.json");
  if (existsSync(f)) return false;
  mkdirSync(join(root, ".harness"), { recursive: true });
  writeFileSync(f, JSON.stringify({ kind }, null, 2) + "\n");
  return true;
}
