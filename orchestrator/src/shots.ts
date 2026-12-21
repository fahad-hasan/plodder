// Screenshots from the project's own views file (plan 2026-12-16-shots-runner). The project says how to reach each view
// (JavaScript run in its page); the harness serves the project, opens it in the browser the end checks use (on the GPU)
// and saves one picture per view plus one sheet of them all. No game knowledge here, and no agent tool: the Coder runs
// `cli.ts shots` from its shell.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { buildForServe, isWebProject, serveStatic } from "./acceptance";
import { killTree } from "./gate";
import { SHOT_NAME } from "./chainlogic";

export const VIEWS_FILE = ".harness/shots.json";
const NAME = SHOT_NAME;

export const VIEWS_EXAMPLE = `{
  "viewport": { "width": 1280, "height": 800 },
  "prepare": "JavaScript run once in the page after it loads (await allowed), e.g. a fixed seed and a paused game",
  "views": [
    { "name": "town-center", "setup": "JavaScript that sets this view up: camera, game state (await allowed)", "wait": 700, "hideHud": "#hud" },
    { "name": "raid", "setup": "...", "fresh": true }
  ]
}
"wait" is ms after setup (default 500); "hideHud" a CSS selector hidden for this picture; "fresh" reloads the page and runs prepare first; "dpr" the browser deviceScaleFactor that view wants (default 1, e.g. 2 for a 2x screen).`;

export interface ShotsResult {
  ok: boolean;
  shots: { name: string; file: string }[];
  failed: { name: string; error: string }[];
  errors: string[];
  sheet?: string;
  renderer?: string;
  problems?: string[];
}
export type ShotsRunner = (url: string, viewsFile: string, outDir: string, names: string[], signal?: AbortSignal) => Promise<ShotsResult>;

/** Problems with a views file, written for the agent that keeps it. */
export function validateViews(x: any): string[] {
  if (typeof x !== "object" || x === null || Array.isArray(x)) return ["the views file must be one JSON object"];
  const e: string[] = [];
  if (x.viewport !== undefined && !(x.viewport?.width > 0 && x.viewport?.height > 0)) e.push("viewport needs a positive width and height");
  if (x.prepare !== undefined && typeof x.prepare !== "string") e.push("prepare must be JavaScript in a string");
  if (!Array.isArray(x.views) || !x.views.length) return [...e, "views must list at least one view"];
  const seen = new Set<string>();
  x.views.forEach((v: any, i: number) => {
    const n = v?.name;
    if (typeof n !== "string" || !NAME.test(n)) e.push(`view ${i + 1}: name "${n}" must be lowercase words joined by hyphens`);
    else if (seen.has(n)) e.push(`view "${n}" is listed twice`);
    else seen.add(n);
    if (v?.setup !== undefined && typeof v.setup !== "string") e.push(`view ${n ?? i + 1}: setup must be JavaScript in a string`);
    if (v?.wait !== undefined && !(typeof v.wait === "number" && v.wait >= 0)) e.push(`view ${n ?? i + 1}: wait must be a number of ms`);
    if (v?.hideHud !== undefined && typeof v.hideHud !== "string") e.push(`view ${n ?? i + 1}: hideHud must be a CSS selector`);
    if (v?.dpr !== undefined && !(typeof v.dpr === "number" && v.dpr > 0)) e.push(`view ${n ?? i + 1}: dpr must be a number above 0`);
  });
  return e;
}

const refused = (problems: string[]): ShotsResult => ({ ok: false, shots: [], failed: [], errors: [], problems });

/** Serves the project (built the way it declares, if it does) and takes the views named, or all of them.
 *  extra: a JSON file of one-off views (an array, or { "views": [...] }) taken with the project's prepare and viewport
 *  without changing its views file; then only those run, plus any named (plan 2026-12-19-screenshot-gallery-and-tool). */
export async function takeShots(o: { root: string; outDir: string; names?: string[]; extra?: string; runner?: ShotsRunner; signal?: AbortSignal }): Promise<ShotsResult> {
  const file = join(o.root, VIEWS_FILE);
  if (!existsSync(file) && !o.extra) return refused([`no ${VIEWS_FILE} in ${o.root}. Write one in this format:\n${VIEWS_EXAMPLE}`]);
  let views: any = { views: [] };
  if (existsSync(file)) {
    try { views = JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, "")); } catch (err: any) { return refused([`${VIEWS_FILE} is not valid JSON: ${err.message}`]); }
    const bad = validateViews(views);
    if (bad.length) return refused(bad.map((p) => `${VIEWS_FILE}: ${p}`));
  }
  let names = o.names ?? [];
  const known = new Set(views.views.map((v: any) => v.name));
  const unknown = names.filter((n) => !known.has(n));
  if (unknown.length) return refused(unknown.map((n) => `no view named "${n}" in ${VIEWS_FILE} (it has ${[...known].join(", ")})`));
  let viewsFile = file;
  if (o.extra) {
    let x: any;
    try { x = JSON.parse(readFileSync(o.extra, "utf8").replace(/^\uFEFF/, "")); } catch (err: any) { return refused([`${o.extra} is not valid JSON: ${err.message}`]); }
    const extra = Array.isArray(x) ? x : x?.views;
    if (!Array.isArray(extra) || !extra.length) return refused([`${o.extra}: give a list of views, or { "views": [...] }`]);
    const clash = extra.filter((v: any) => known.has(v?.name)).map((v: any) => v.name);
    if (clash.length) return refused(clash.map((n: string) => `${o.extra}: "${n}" is already a view in ${VIEWS_FILE}; give the one-off view another name`));
    const merged = { ...views, views: [...views.views, ...extra] };
    const bad = validateViews(merged);
    if (bad.length) return refused(bad.map((p) => `${o.extra}: ${p}`));
    names = [...names, ...extra.map((v: any) => v.name)];
    mkdirSync(o.outDir, { recursive: true });
    viewsFile = join(o.outDir, "views-used.json");
    writeFileSync(viewsFile, JSON.stringify(merged, null, 2));
  }
  if (!isWebProject(o.root)) return refused(["this is not a web project the harness can serve: no index.html and no build script in package.json"]);
  const b = await buildForServe(o.root, o.signal);
  if (!b.dir) return refused([b.problem ?? "nothing to serve"]);
  mkdirSync(o.outDir, { recursive: true });
  const srv = serveStatic(b.dir);
  try { return await (o.runner ?? nodeShots)(srv.url, viewsFile, o.outDir, names, o.signal); }
  finally { srv.stop(); }
}

/** The text the Coder reads. */
export function shotsReport(r: ShotsResult): string {
  if (r.problems?.length) return `Cannot take screenshots:\n- ${r.problems.join("\n- ")}`;
  return [
    r.sheet ? `Sheet (all views on one image): ${r.sheet}` : "",
    r.shots.length ? `Pictures:\n${r.shots.map((s) => `- ${s.name}: ${s.file}`).join("\n")}` : "No pictures were taken.",
    ...r.failed.map((f) => `FAILED ${f.name}: ${f.error}`),
    r.errors.length ? `Page errors:\n- ${r.errors.slice(0, 10).join("\n- ")}` : "",
    r.renderer ? `Renderer: ${r.renderer}` : "",
  ].filter(Boolean).join("\n");
}

/** The real runner: Node runs acceptance/shots.cjs with the harness's Playwright browsers (as nodeProbe does). */
export async function nodeShots(url: string, viewsFile: string, outDir: string, names: string[], signal?: AbortSignal): Promise<ShotsResult> {
  const dir = process.env.HARNESS_ACCEPTANCE_DIR ?? join(import.meta.dir, "..", "..", "acceptance");
  const node = Bun.which("node");
  if (!node) return refused(["node is not on PATH"]);
  if (!existsSync(join(dir, "shots.cjs"))) return refused([`${join(dir, "shots.cjs")} is missing`]);
  const proc = Bun.spawn([node, join(dir, "shots.cjs"), url, viewsFile, outDir, ...names], {
    cwd: dir, stdout: "pipe", stderr: "pipe",
    env: { ...process.env, PLAYWRIGHT_BROWSERS_PATH: process.env.PLAYWRIGHT_BROWSERS_PATH ?? join(dir, "browsers") },
  });
  const timer = setTimeout(() => killTree(proc), 300_000);
  const onAbort = () => killTree(proc);
  signal?.addEventListener("abort", onAbort, { once: true });
  const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  await proc.exited;
  clearTimeout(timer);
  signal?.removeEventListener("abort", onAbort);
  const line = out.trim().split("\n").filter((l) => l.startsWith("{")).at(-1);
  if (!line) return refused([`the screenshot runner gave no result: ${(err || out).slice(-400)}`]);
  return JSON.parse(line) as ShotsResult;
}
