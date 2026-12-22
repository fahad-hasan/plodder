// Harness dashboard (Plodder): a view of harness runs and the model stack, for a browser or a phone over Tailscale,
// plus the task queue, which only the PC's Tailscale owner can change. The queue runs in its own process (queued.ts,
// task PlodderQueue, 127.0.0.1:4099); this server checks who asks and forwards.
// It reads each project's .harness/runs/<id>/{state.json,events.jsonl} and asks the opencode service which
// harness sessions are working right now. The only thing it writes is names.json next to this file: display names
// for projects (rename in the page). Project folders and run files are never touched.
// Run: bun run dashboard\server.ts from the Plodder repo   (task HarnessDashboard starts it at logon)
// Config (optional): dashboard.json next to this file: { "port": 4097, "roots": ["D:/Code"], "opencode": "http://127.0.0.1:4096" }.
// Without it the roots are stack.json's projectsRoot (plan 2026-12-21-plodder-public-plan), none when that is unset.

import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, statSync, writeFileSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { basename, dirname, join } from "node:path";
import { createResolver, strataSlot, strataTimings } from "./modelserver";
import { chainCost, chainSessionIds, transpileTs } from "./chaincost";
import { createProject } from "./newproject";
import { listDir, parseRef, projectDir, rawImage, readText, recentImages } from "./files";
import { thumbPng } from "./thumbs";
import { compress } from "./gzip";
import { parseServers, realOps, Runner } from "./servers";
import { sshUserFor } from "./sshlink";
import { DownWatch, StallWatch, liveSessionOf, quietOf, taskNotes, type Note, type StallIn, type TaskSnap } from "./notify";
import { newVapidKeys, sendPush, validSub, type PushSub, type VapidKeys } from "./webpush";

import { dataPath, projectsRootOf, repoRoot, secretsDir, stackRaw } from "../stack/paths";
import { readStack } from "../stack/stack";
import { splitModelId } from "../stack/opencode";
import { servedNameOf, strataLaunchDir } from "../stack/strata";

const here = import.meta.dir;
const startedAt = Date.now();
const cfgFile = join(here, "dashboard.json");
const stackPorts = readStack(join(repoRoot(), "stack.json")).stack?.ports;
const projectsRoot = projectsRootOf(stackRaw(), repoRoot());
const cfg = { port: stackPorts?.dashboard ?? 4097, roots: projectsRoot ? [projectsRoot] : [] as string[], opencode: `http://127.0.0.1:${stackPorts?.opencode ?? 4096}`,
  stackJson: join(repoRoot(), "stack.json"), agentIds: join(here, "..", "opencode", "generated", "agent-ids.json"),
  opencodeJson: join(homedir(), ".config", "opencode", "opencode.json"), openrouterKey: join(secretsDir(), "openrouter.key"),
  vramTotal: 16 * 1024 ** 3, historyHours: 6, queuePort: 4099, ...(existsSync(cfgFile) ? JSON.parse(readFileSync(cfgFile, "utf8")) : {}) };

// Project servers' state and logs live in data\\servers, so they outlive a dashboard restart.
const serverRunner = new Runner(process.env.PLODDER_SERVERS_DIR || dataPath("servers"), realOps());

function readJson(p: string): any { try { return JSON.parse(readFileSync(p, "utf8")); } catch { return null; } }
const normPath = (s: any) => String(s ?? "").replace(/\//g, "\\").replace(/\\+$/, "").toLowerCase();

/** Projects with harness runs: direct children of each root that have .harness/runs. */
function projects(): { name: string; dir: string }[] {
  const out: { name: string; dir: string }[] = [];
  for (const root of cfg.roots) {
    let names: string[] = [];
    try { names = readdirSync(root); } catch { continue; }
    for (const name of names) {
      const dir = join(root, name);
      if (existsSync(join(dir, ".harness", "runs"))) out.push({ name, dir });
    }
  }
  return out;
}

// ---- display names (names.json: { "<folder name>": "<display name>" }) ----
const namesFile = dataPath("dashboard", "names.json");
const names = (): Record<string, string> => readJson(namesFile) ?? {};

/** Sets or clears (empty name) a project's display name. */
/** Project folders: the non-hidden direct children of each root (what a task can be added to). */
function projectFolders(): string[] {
  const out: string[] = [];
  for (const root of cfg.roots) { try { for (const n of readdirSync(root, { withFileTypes: true })) if (n.isDirectory() && !n.name.startsWith(".")) out.push(join(root, n.name)); } catch { /* missing root */ } }
  return out;
}

// Any project folder, not only one with old cli.ts runs: chains replaced those (plan 2026-12-18-project-rename-back).
function rename(project: string, name: string): string | null {
  if (!project || !projectFolders().some((d) => basename(d) === project)) return "no such project";
  const clean = name.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 60);
  const all = names();
  if (clean && clean !== project) all[project] = clean; else delete all[project];
  writeFileSync(namesFile, JSON.stringify(all, null, 2));
  return null;
}

function runIds(dir: string): string[] {
  const runs = join(dir, ".harness", "runs");
  try { return readdirSync(runs).filter((d) => existsSync(join(runs, d, "state.json"))).sort().reverse(); } catch { return []; }
}

function summary(st: any) {
  const recs = Object.values(st?.tasks ?? {}) as any[];
  const count = (s: string) => recs.filter((r) => r.state === s).length;
  return { total: recs.length, done: count("done"), failed: count("failed"), running: count("running"), blocked: count("blocked") };
}

// ---- opencode sessions (cached a few seconds; the page polls every 5 s) ----
let auth = "";
function authHeader(): string {
  if (auth) return auth;
  const svc = readJson(join(homedir(), ".config", "opencode", "service.json"));
  if (svc?.password) auth = "Basic " + Buffer.from(`opencode:${svc.password}`).toString("base64");
  return auth;
}

const cache = new Map<string, { at: number; data: any[] }>();
const thumbCache = new Map<string, Buffer>();   // gallery thumbnails (plan 2026-12-19-screenshot-gallery-and-tool), oldest dropped past 400
let ocUp = false;
/** A session is working while its last busy mark is newer than its last idle mark. A session still in its first
 *  turn has no idle mark yet (OpenCode only sets it when the turn ends), so a missing idle counts as 0. */
const isBusy = (s: any) => (s?.time?.busy ?? 0) > (s?.time?.idle ?? 0);

async function sessions(directory = ""): Promise<any[]> {
  const hit = cache.get(directory);
  if (hit && Date.now() - hit.at < 4000) return hit.data;
  let data: any[] = [];
  try {
    const url = `${cfg.opencode}/api/session?limit=500${directory ? `&directory=${encodeURIComponent(directory)}` : ""}`;
    const r = await fetch(url, { headers: { Authorization: authHeader() }, signal: AbortSignal.timeout(5000) });
    ocUp = r.ok;
    if (r.ok) data = ((await r.json()) as any).data ?? [];
  } catch { ocUp = false; /* opencode down: the page says sessions are unavailable */ }
  cache.set(directory, { at: Date.now(), data });
  return data;
}

// ---- per-step metrics from opencode messages (cached per session until the session changes) ----
interface Step {
  at: number; end: number; ttft: number; genMs: number;
  out: number; uncached: number; cached: number; ctx: number;
  thinkChars: number; otherChars: number;
  tools: { name: string; brief: string; status: string; tail: string }[]; text: string; thinkTail: string;
}
/** Cloud use in a session (plan 2026-12-11-cloud-planner-openrouter): tokens and cost of the messages answered by a
 *  model with a price in opencode.json. Cost is OpenCode's own per-message cost when it set one, else tokens times the
 *  configured price (USD per million); checked against OpenRouter's bill: within 1 %. */
interface CloudPart { provider: string; model: string; cost: number; input: number; cached: number; output: number; reasoning: number; calls: number }
interface CloudUse { cost: number; input: number; cached: number; output: number; reasoning: number; calls: number; models: string[];
  byModel: CloudPart[]; byDay: Record<string, Record<string, number>> }   // byDay: provider -> local date (YYYY-MM-DD) -> USD
interface SessionSteps { steps: Step[]; live: { since: number; doing: string } | null; models: string[]; cloud: CloudUse | null;
  /** The model that answered last, "provider/id". */ model?: string }
/** One step's speeds: writing (tokens over writing time, steps with at least 1 s of it) and prompt reading (fresh
 *  tokens over the time to first token, steps that read more than 200 fresh tokens; the same rule as agg()).
 *  A step with no context recorded was cut off (run 11: the old turn timeout) and has no speed to show. */
function stepSpeeds(x: Step): { gen: number | null; pr: number | null } {
  if (!(x.ctx > 0)) return { gen: null, pr: null };
  return { gen: x.genMs >= 1000 ? x.out / (x.genMs / 1000) : null, pr: x.uncached > 200 && x.ttft > 0 ? x.uncached / (x.ttft / 1000) : null };
}
const stepCache = new Map<string, { updated: number; at: number; data: SessionSteps }>();

// ---- Project totals (plan 2026-12-12-plodder-project-page): every session, all time ----
/** Every OpenCode session, following the list's cursor (one page is 500; 643 sessions on 2026-12-12). */
let allCache: { at: number; data: any[] } | null = null;
async function allSessions(): Promise<any[]> {
  if (allCache && Date.now() - allCache.at < 30_000) return allCache.data;
  const out: any[] = [];
  try {
    let cursor = "";
    for (let page = 0; page < 40; page++) {
      const r = await fetch(`${cfg.opencode}/api/session?limit=500${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`, { headers: { Authorization: authHeader() }, signal: AbortSignal.timeout(10000) });
      if (!r.ok) break;
      const j = (await r.json()) as any, d = j.data ?? [];
      out.push(...d);
      if (d.length < 500 || !j.cursor?.next) break;
      cursor = j.cursor.next;
    }
  } catch { /* opencode down: keep what was read */ }
  if (out.length || !allCache) allCache = { at: Date.now(), data: out };
  return allCache.data;
}
/** One session's numbers, kept on disk by id and last-update time so a restart does not recount them. */
interface SessSum { updated: number; stats: ReturnType<typeof agg>; models: string[]; cloud: number }
const sumFile = dataPath("dashboard", "cache", "session-sums.json");
const sums: Record<string, SessSum> = (() => { try { return JSON.parse(readFileSync(sumFile, "utf8")); } catch { return {}; } })();
let sumsDirty = false, counting = false;
const sumQueue = new Map<string, any>();
function sumOf(s: any): SessSum | null {
  const h = sums[s.id];
  if (h && h.updated === (s.time?.updated ?? 0) && !isBusy(s)) return h;
  if (!sumQueue.has(s.id)) sumQueue.set(s.id, s);
  if (!counting) void countSums();
  return h ?? null;   // an older count stands in until the new one lands
}
async function countSums() {
  counting = true;
  try {
    while (sumQueue.size) {
      const batch = [...sumQueue.values()].slice(0, 3);
      await Promise.all(batch.map(async (s) => {
        sumQueue.delete(s.id);
        try {
          const kept = stepCache.has(s.id), sp = await sessionSteps(s);
          sums[s.id] = { updated: s.time?.updated ?? 0, stats: agg(sp.steps), models: sp.models, cloud: sp.cloud?.cost ?? 0 };
          sumsDirty = true;
          // Old sessions counted only for the totals do not stay in memory with all their steps.
          if (!kept && !isBusy(s) && (s.time?.updated ?? 0) < Date.now() - 7 * 86400_000) stepCache.delete(s.id);
        } catch { /* opencode busy or down: counted on a later request */ }
      }));
      if (sumsDirty) { mkdirSync(dirname(sumFile), { recursive: true }); writeFileSync(sumFile, JSON.stringify(sums)); sumsDirty = false; }
    }
  } finally { counting = false; }
}
const inflight = new Map<string, Promise<SessionSteps>>();

const short = (v: unknown, n: number) => { const t = typeof v === "string" ? v : v == null ? "" : JSON.stringify(v); return t.length > n ? t.slice(0, n) + "..." : t; };
/** A path inside a project, without the project's folder (D:\\Code\\racer\\src\\a.js -> src\\a.js). */
const underProject = (p: string) => {
  for (const r of cfg.roots) {
    const root = r.replace(/\//g, "\\").replace(/\\+$/, "") + "\\", seg = p.replace(/\//g, "\\");
    if (seg.toLowerCase().startsWith(root.toLowerCase())) { const rest = seg.slice(root.length), i = rest.indexOf("\\"); if (i > 0) return p.slice(root.length + i + 1); }
  }
  return p;
};
function toolBrief(input: any): string {
  if (!input || typeof input !== "object") return short(input, 120);
  for (const k of ["command", "filePath", "path", "pattern", "url", "query"]) if (input[k]) return short(underProject(String(input[k])), 120);
  return short(input, 120);
}
function toolTail(content: any): string {
  let t = "";
  if (typeof content === "string") t = content;
  else if (Array.isArray(content)) t = content.map((c) => (typeof c === "string" ? c : c?.text ?? "")).join("\n");
  t = t.trim();
  return t.length > 300 ? "..." + t.slice(-300) : t;
}

/** OpenCode's configured models (opencode.json provider blocks), re-read at most once a minute: name and price. */
let ocCfg: { at: number; models: Map<string, { name: string; cost: any }> } | null = null;
function ocModel(provider: string, id: string): { name: string; cost: any } | null {
  if (!ocCfg || Date.now() - ocCfg.at > 60_000) {
    const models = new Map<string, { name: string; cost: any }>();
    const j = readJson(cfg.opencodeJson);
    for (const [pid, p] of Object.entries<any>(j?.provider ?? {})) for (const [mid, m] of Object.entries<any>(p?.models ?? {})) models.set(`${pid}/${mid}`, { name: m?.name ?? mid, cost: m?.cost ?? null });
    ocCfg = { at: Date.now(), models };
  }
  return ocCfg.models.get(`${provider}/${id}`) ?? (provider ? null : [...ocCfg.models.entries()].find(([k]) => k.endsWith("/" + id))?.[1] ?? null);
}
/** A model's context limit as OpenCode has it for that folder (a project's own opencode.json can add models). The list
 *  is asked at most once a minute per folder, every 3 s while the model is missing from it (OpenCode lists nothing just
 *  after a start). A model renamed since gets the limit of its provider's only model; null when nothing fits. */
const limitCache = new Map<string, { at: number; limits: Map<string, number> }>();
async function ctxLimit(model: string | undefined, directory: string): Promise<number | null> {
  if (!model) return null;
  const find = (l?: Map<string, number>) => {
    if (!l) return null;
    const same = [...l].filter(([k]) => k.startsWith(model.split("/")[0] + "/"));
    return l.get(model) || (same.length === 1 ? same[0][1] : 0) || null;
  };
  let c = limitCache.get(directory);
  if (!c || Date.now() - c.at > (find(c.limits) ? 60_000 : 3000)) {
    let limits = c?.limits ?? new Map<string, number>();
    try {
      const ask = (query: string) => fetch(`${cfg.opencode}/api/model${query}`, { headers: { Authorization: authHeader() }, signal: AbortSignal.timeout(5000) });
      let r = await ask(`?location%5Bdirectory%5D=${encodeURIComponent(directory)}`);
      if (r.status === 404) r = await ask("");   // the folder is gone
      if (r.ok) limits = new Map((((await r.json()) as any).data ?? []).map((m: any) => [`${m.providerID}/${m.id}`, m.limit?.context ?? 0]));
    } catch { /* OpenCode down: the last list stays */ }
    limitCache.set(directory, c = { at: Date.now(), limits });
  }
  return find(c.limits);
}
/** OpenRouter's billed spend for the key (GET /api/v1/key), asked at most once a minute. The key is read here from its
 *  file and never leaves the server. null when no key file is set up. */
let cloudCache: { at: number; data: any } | null = null;
async function cloudSpend(): Promise<any> {
  if (cloudCache && Date.now() - cloudCache.at < 60_000) return cloudCache.data;
  let key = "";
  try { key = readFileSync(cfg.openrouterKey, "utf8").trim(); } catch {}
  if (!key) return (cloudCache = { at: Date.now(), data: null }).data;
  let data: any;
  try {
    const r = await fetch("https://openrouter.ai/api/v1/key", { headers: { Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(8000) });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const d = ((await r.json()) as any).data ?? {}, b = d.effective_budget ?? {};
    data = { ok: true, today: d.usage_daily ?? 0, week: d.usage_weekly ?? 0, month: d.usage_monthly ?? 0, total: d.usage ?? 0,
      limit: b.limit_usd ?? d.limit ?? null, remaining: b.remaining_usd ?? d.limit_remaining ?? null, reset: b.reset_interval ?? d.limit_reset ?? "", resetsAt: b.resets_at ?? null, at: Date.now() };
  } catch (e: any) { data = { ...(cloudCache?.data ?? {}), ok: false, error: String(e?.message ?? e).slice(0, 120), at: Date.now() }; }
  return (cloudCache = { at: Date.now(), data }).data;
}
/** Spend per cloud provider from OpenCode's messages (tokens x price): today and the last 7 days, the window Plodder
 *  reads sessions in. The separate breakdown for providers whose bill Plodder cannot read (a normal Anthropic key has
 *  no usage API; that needs an admin key). Re-added at most once a minute. */
let estCache: { at: number; data: any } | null = null;
async function cloudEstimate(): Promise<any> {
  if (estCache && Date.now() - estCache.at < 60_000) return estCache.data;
  const now = Date.now(), week = now - 7 * 86400_000, today = new Date(now).toLocaleDateString("en-CA");
  const recent = (await sessions()).filter((x) => (x.time?.updated ?? 0) >= week).slice(0, 300);
  const per = await Promise.all(recent.map(sessionSteps));
  const out: Record<string, { today: number; week: number; sessions: number }> = {};
  for (const sp of per) for (const [prov, days] of Object.entries(sp.cloud?.byDay ?? {})) {
    const o = out[prov] ??= { today: 0, week: 0, sessions: 0 };
    o.sessions++;
    for (const [d, v] of Object.entries(days)) { if (new Date(d + "T00:00:00").getTime() >= week - 86400_000) o.week += v; if (d === today) o.today += v; }
  }
  return (estCache = { at: Date.now(), data: Object.entries(out).map(([provider, v]) => ({ provider, ...v })) }).data;
}
function parseSteps(messages: any[]): SessionSteps {
  const steps: Step[] = [];
  let live: SessionSteps["live"] = null;
  const models: string[] = [];   // every model that answered in this session, first use first (operator 2026-12-11)
  let cloud: CloudUse | null = null, model = "", modelAt = -1;
  for (const m of messages) {
    if (m.type !== "assistant") continue;
    if (m.model?.id && (m.time?.created ?? 0) >= modelAt) { model = `${m.model.providerID ?? ""}/${m.model.id}`; modelAt = m.time?.created ?? 0; }
    if (m.model?.id && !models.includes(m.model.id)) models.push(m.model.id);
    const parts: any[] = Array.isArray(m.content) ? m.content : [];
    const tools = parts.filter((p) => p.type === "tool").map((p) => ({ name: p.name, brief: toolBrief(p.state?.input), status: p.state?.status ?? "", tail: toolTail(p.state?.content) }));
    const t = m.time ?? {};
    if (!t.completed) {
      const streaming = tools.find((x) => x.status === "streaming" || x.status === "running");
      live = { since: t.firstToken ?? t.created, doing: streaming ? `${streaming.name}${streaming.brief ? " " + streaming.brief : ""}` : t.firstToken ? "thinking" : "reading the prompt" };
      continue;
    }
    const priced = m.model?.id ? ocModel(m.model.providerID ?? "", m.model.id) : null;
    if ((m.cost ?? 0) > 0 || priced?.cost) {
      const k = m.tokens ?? {}, c = priced?.cost ?? {}, inp = k.input ?? 0, cch = k.cache?.read ?? 0, o = k.output ?? 0, r = k.reasoning ?? 0;
      const calc = (inp * (c.input ?? 0) + cch * (c.cache_read ?? c.input ?? 0) + (k.cache?.write ?? 0) * (c.cache_write ?? c.input ?? 0) + (o + r) * (c.output ?? 0)) / 1e6;
      cloud ??= { cost: 0, input: 0, cached: 0, output: 0, reasoning: 0, calls: 0, models: [], byModel: [], byDay: {} };
      const usd = (m.cost ?? 0) > 0 ? m.cost : calc, prov = m.model.providerID ?? "";
      cloud.cost += usd; cloud.input += inp; cloud.cached += cch; cloud.output += o; cloud.reasoning += r; cloud.calls++;
      if (!cloud.models.includes(m.model.id)) cloud.models.push(m.model.id);
      let part = cloud.byModel.find((x) => x.provider === prov && x.model === m.model.id);
      if (!part) cloud.byModel.push(part = { provider: prov, model: m.model.id, cost: 0, input: 0, cached: 0, output: 0, reasoning: 0, calls: 0 });
      part.cost += usd; part.input += inp; part.cached += cch; part.output += o; part.reasoning += r; part.calls++;
      const day = new Date(t.completed).toLocaleDateString("en-CA");
      (cloud.byDay[prov] ??= {})[day] = (cloud.byDay[prov][day] ?? 0) + usd;
    }
    const think = parts.filter((p) => p.type === "reasoning").map((p) => p.text ?? "").join("\n");
    const text = parts.filter((p) => p.type === "text").map((p) => p.text ?? "").join("\n").trim();
    const toolChars = parts.filter((p) => p.type === "tool").reduce((a, p) => a + JSON.stringify(p.state?.input ?? "").length, 0);
    const tk = m.tokens ?? {}, out = (tk.output ?? 0) + (tk.reasoning ?? 0), uncached = tk.input ?? 0, cached = tk.cache?.read ?? 0;
    const first = t.firstToken ?? t.created, endGen = t.streamed ?? t.completed;
    steps.push({
      at: t.created, end: t.completed, ttft: Math.max(0, first - t.created), genMs: Math.max(0, endGen - first),
      out, uncached, cached, ctx: uncached + cached + out, thinkChars: think.length, otherChars: text.length + toolChars,
      tools, text: short(text, 400), thinkTail: think.length > 600 ? "..." + think.slice(-600) : think,
    });
  }
  steps.sort((a, b) => a.at - b.at);
  return { steps, live, models, cloud, model };
}
/** A served model id as a label from stack.json: OpenCode calls the model "local" (the default model's name), and each
 *  model's Strata name (its launch file's model_name, stack/strata.ts) is that model's name (a name with brackets shows
 *  the first part of them as its short label); unknown ids show as they are. */
let stackNames: { at: number; map: Map<string, string> } | null = null;
function modelTags(ids: string[]): { id: string; label: string; name: string }[] {
  if (!stackNames || Date.now() - stackNames.at > 60_000) {
    const map = new Map<string, string>();
    const st = readStack(cfg.stackJson).stack, live = st?.models.find((m) => m.id === st.defaultModel);
    for (const m of st?.models ?? []) try { map.set(servedNameOf(strataLaunchDir(), m), m.name); } catch {}
    if (live) map.set("local", live.name);
    stackNames = { at: Date.now(), map };
  }
  // Harness roles run variants of the served model: "local#<level>[-think<N>]" (older sessions: "local-effort-<level>...").
  return ids.map((id) => {
    const { base, extra } = splitModelId(id);
    const stack = stackNames!.map.get(base), short = stack ? /\(([^,)]+)/.exec(stack)?.[1]?.trim() ?? stack : base;   // a name without brackets is its own label
    if (stack) return { id, name: stack + (extra ? ` (${extra})` : ""), label: short + (extra ? ` ${extra}` : "") };
    const oc = ocModel("", id);   // a cloud model: its opencode.json name, brackets dropped for the chip
    return oc ? { id, name: oc.name, label: oc.name.replace(/\s*\(.*\)\s*$/, "") || id } : { id, name: id, label: id };
  });
}

async function sessionSteps(s: any): Promise<SessionSteps> {
  const updated = s.time?.updated ?? 0;
  const hit = stepCache.get(s.id);
  if (hit && hit.updated === updated && !(isBusy(s))) return hit.data;
  if (hit && hit.updated === updated && Date.now() - hit.at < 4000) return hit.data;
  if (inflight.has(s.id)) return inflight.get(s.id)!;
  const p = (async () => {
    try {
      // The API serves at most 200 messages a page; follow the cursor for longer sessions.
      const msgs: any[] = [];
      let cursor = "";
      for (let page = 0; page < 10; page++) {
        const r = await fetch(`${cfg.opencode}/api/session/${s.id}/message?limit=200${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`, { headers: { Authorization: authHeader() }, signal: AbortSignal.timeout(10000) });
        if (!r.ok) throw new Error(`messages HTTP ${r.status}`);
        const j = (await r.json()) as any;
        msgs.push(...(j.data ?? []));
        if ((j.data ?? []).length < 200 || !j.cursor?.next) break;
        cursor = j.cursor.next;
      }
      const data = parseSteps(msgs);
      stepCache.set(s.id, { updated, data, at: Date.now() });
      return data;
    } catch { return hit?.data ?? { steps: [], live: null, models: [], cloud: null }; }
    finally { inflight.delete(s.id); }
  })();
  inflight.set(s.id, p);
  return p;
}

/** Totals over a set of steps: weighted speeds, context, thinking share, and busy time (union of step intervals). */
function agg(steps: Step[], from = 0, to = Infinity) {
  const st = steps.filter((x) => x.end >= from && x.at <= to);
  const sum = (f: (x: Step) => number) => st.reduce((a, x) => a + f(x), 0);
  const genS = sum((x) => x.genMs) / 1000, pp = st.filter((x) => x.uncached > 200 && x.ttft > 0);
  const ppS = pp.reduce((a, x) => a + x.ttft, 0) / 1000;
  const iv = st.map((x) => [Math.max(x.at, from), Math.min(x.end, to)]).sort((a, b) => a[0] - b[0]);
  let busy = 0, cur: number[] | null = null;
  for (const [a, b] of iv) { if (!cur || a > cur[1]) { if (cur) busy += cur[1] - cur[0]; cur = [a, b]; } else cur[1] = Math.max(cur[1], b); }
  if (cur) busy += cur[1] - cur[0];
  const chars = sum((x) => x.thinkChars + x.otherChars);
  return {
    steps: st.length, generated: sum((x) => x.out), genTps: genS > 0 ? sum((x) => x.out) / genS : 0,
    promptTps: ppS > 0 ? pp.reduce((a, x) => a + x.uncached, 0) / ppS : 0,
    ttftAvg: st.length ? sum((x) => x.ttft) / st.length : 0,
    ctxAvg: st.length ? sum((x) => x.ctx) / st.length : 0, ctxPeak: Math.max(0, ...st.map((x) => x.ctx)),
    thinking: chars ? sum((x) => x.thinkChars) / chars : 0, busyMs: busy,
    // Prompt cache: tokens llama-server reused from its cache vs read fresh, and the time spent before first tokens.
    cachedTok: sum((x) => x.cached), freshTok: sum((x) => x.uncached),
    cacheRate: sum((x) => x.cached + x.uncached) ? sum((x) => x.cached) / sum((x) => x.cached + x.uncached) : 0,
    promptMs: sum((x) => x.ttft),
  };
}

// ---- live slot state from llama-server /slots, sampled every 2 s (the API key stays on this machine) ----
const samples: { t: number; slots: any[] }[] = [];
/** Context a slot is using and the prompt part of it. Newer llama.cpp builds count generated tokens inside
 *  n_prompt_tokens (it equals cache + processed + decoded); older ones did not. Both are right with this. */
function slotCtx(s: any): { ctx: number; prompt: number } {
  const n = s?.n_prompt_tokens ?? 0, read = (s?.n_prompt_tokens_cache ?? 0) + (s?.n_prompt_tokens_processed ?? 0), d = nDecoded(s);
  return { ctx: Math.max(n, read + d), prompt: d > 0 ? read : n };
}
/** Tokens generated so far by a slot's current request. Newer llama.cpp builds report next_token as a one-item list. */
function nDecoded(s: any): number {
  const nt = Array.isArray(s?.next_token) ? s.next_token[0] : s?.next_token;
  return nt?.n_decoded ?? 0;
}
let modelUp = false;
// The Strata model from stack.json on its own port (modelserver.ts).
const server = createResolver(cfg);

// ---- Strata's own memory figures (plan 2026-12-11-dashboard-model-label) ----
// Windows' shared GPU counter only sees RAM that Strata maps for the GPU (XS maps its RAM experts, XL does not), so the
// Machine card shows what the live engine's log says instead: where the experts are and how often the GPU cache hits.
// The newest %LOCALAPPDATA%\Strata\launch\*.engine.log is the live engine; it is read from the last "engine started"
// on, and after that only the bytes added since the last look.
interface StrataMem { log: string; pack: string; startedAt: string; gpuGiB: number | null; slots: number | null; ramGiB: number | null;
  ramMapped: boolean | null; ssdGiB: number | null; kvPinnedGiB: number | null;
  /** Non-expert weights the engine logs as it loads them: on the GPU, and mapped in host RAM (token embedding). */
  gpuWeightsGiB: number; hostWeightsGiB: number;
  /** The engram (PLE) table: its file, and whether the engine reads it straight from the file (no RAM copy). */
  plePath: string | null; pleDirect: boolean; pleRowsPerSec: number | null; hits: { h: number; l: number }[];
  /** How it drafts tokens: "DFlash2" (--draft dflash2 on its start line), "MTP" (its draft layer loaded), else null. */
  drafter: string | null }
let strataMem: (StrataMem & { size: number }) | null = null;
function strataMemParse(text: string, m: StrataMem) {
  for (const line of text.split(/\r?\n/)) {
    let x: RegExpExecArray | null;
    if (line.includes("engine started")) {
      Object.assign(m, { pack: /packs[\\/]([^\s\\/]+)/.exec(line)?.[1] ?? "", startedAt: /\d{4}-\d\d-\d\d \d\d:\d\d:\d\d/.exec(line)?.[0] ?? "",
        gpuGiB: null, slots: null, ramGiB: null, ramMapped: null, ssdGiB: null, kvPinnedGiB: null, gpuWeightsGiB: 0, hostWeightsGiB: 0, plePath: null, pleDirect: false, pleRowsPerSec: null, hits: [],
        drafter: (x = /--draft\s+(\S+)/.exec(line)) ? (/^dflash2$/i.test(x[1]) ? "DFlash2" : x[1]) : null });
    } else if ((x = /expert cache (\d+) slots, ([\d.]+) GiB of VRAM/.exec(line))) { m.slots = +x[1]; m.gpuGiB = +x[2]; }
    else if ((x = /resident RAM mode: ([\d.]+) GiB of experts in RAM \(([^)]*)\)/.exec(line))) { m.ramGiB = +x[1]; m.ramMapped = /page-locked/.test(x[2]); }
    else if ((x = /([\d.]+) GiB of experts read from the files/.exec(line))) m.ssdGiB = +x[1];
    else if ((x = /the K\/V in ([\d.]+) GiB of pinned RAM/.exec(line))) m.kvPinnedGiB = +x[1];
    // GPU weights: dense projections, the packed decode copies, the hyper-connection and output-head packs, the MTP draft head.
    else if ((x = /native projection matrices, ([\d.]+) MiB of weights/.exec(line)) || (x = /matrices for decode \(\+([\d.]+) MiB\)/.exec(line))
      || (x = /packed the output head \([^)]*\+([\d.]+) MiB\)/.exec(line)) || (x = /^.*?([\d.]+) MiB of weights loaded from/.exec(line))
      || (x = /draft layer loaded[^,]*, ([\d.]+) MiB of VRAM/.exec(line))) { m.gpuWeightsGiB += +x[1] / 1024; if (/draft layer loaded/.test(line)) m.drafter ??= "MTP"; }
    else if ((x = /([\d.]+) GiB of Q8_0 hyper-connection projections/.exec(line))) m.gpuWeightsGiB += +x[1];
    else if ((x = /in mapped host memory \(([\d.]+) MiB/.exec(line))) m.hostWeightsGiB += +x[1] / 1024;
    else if ((x = /PLE on, table \d+ rows of (.+?)\s*$/.exec(line))) m.plePath = x[1];
    else if ((x = /PLE direct read probe: (\d+) rows\/s/.exec(line))) { m.pleDirect = true; m.pleRowsPerSec = +x[1]; }
    else if ((x = /decode expert cache hit rate: [\d.]+% \((\d+) hits \/ (\d+) lookups\)/.exec(line))) { m.hits.push({ h: +x[1], l: +x[2] }); if (m.hits.length > 20) m.hits.shift(); }
  }
}
function strataMemory(): (Omit<StrataMem, "hits"> & { hitRate: number | null; hitRequests: number; pleGiB: number | null }) | null {
  try {
    const dir = join(process.env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local"), "Strata", "launch");
    const logs = readdirSync(dir).filter((n) => n.endsWith(".engine.log")).map((n) => ({ p: join(dir, n), st: statSync(join(dir, n)) }));
    if (!logs.length) return null;
    logs.sort((a, b) => b.st.mtimeMs - a.st.mtimeMs);
    const { p, st } = logs[0];
    const fresh = !strataMem || strataMem.log !== p || st.size < strataMem.size;
    const from = fresh ? 0 : strataMem!.size;
    if (fresh) strataMem = { log: p, pack: "", startedAt: "", gpuGiB: null, slots: null, ramGiB: null, ramMapped: null, ssdGiB: null, kvPinnedGiB: null, gpuWeightsGiB: 0, hostWeightsGiB: 0, plePath: null, pleDirect: false, pleRowsPerSec: null, hits: [], drafter: null, size: 0 };
    if (st.size > from) {
      const fd = openSync(p, "r");
      try {
        const buf = Buffer.alloc(st.size - from); readSync(fd, buf, 0, buf.length, from);
        let text = buf.toString("utf8");
        if (fresh) { const i = text.lastIndexOf("engine started"); if (i >= 0) text = text.slice(text.lastIndexOf("\n", i) + 1); }
        strataMemParse(text, strataMem!);
      } finally { closeSync(fd); }
      strataMem!.size = st.size;
    }
    const m = strataMem!, H = m.hits.reduce((a, x) => a + x.h, 0), L = m.hits.reduce((a, x) => a + x.l, 0);
    const { hits, size, ...rest } = m;
    let pleGiB: number | null = null;
    try { if (rest.plePath) pleGiB = statSync(rest.plePath).size / 1024 ** 3; } catch { /* table moved: size unknown */ }
    return { ...rest, log: p.split(/[\\/]/).pop() ?? "", hitRate: L ? H / L : null, hitRequests: hits.length, pleGiB };
  } catch { return null; }
}
const strataSeen = new Set<string>();
async function sampleSlots() {
  try {
    const got = await server.slots();
    if (!got) { modelUp = false; return; }
    modelUp = true;
    if (got.server.base !== propsFrom) readProps();               // another backend: its name and context now, not in a minute
    let slots = got.slots;
    if (got.server.kind === "strata") {
      // Strata's /slots has no token counts and it writes no print_timing lines: both come from its /metrics.
      const m = (await (await fetch(`${got.server.base}/metrics`, { signal: AbortSignal.timeout(2000) })).json()) as any;
      slots = strataSlot(slots, m);
      const done = strataTimings(m.requests ?? [], strataSeen).filter((x) => x.t >= Date.now() - HISTORY_MS);
      if (done.length) {
        timings.push(...done); timings.sort((a, b) => a.t - b.t);
        if (done.some((x) => x.kind === "eval")) live = null;   // that request is in the timings now: do not count it twice
      }
    }
    samples.push({ t: Date.now(), slots });
    while (samples.length && samples[0].t < Date.now() - 30_000) samples.shift();
  } catch { modelUp = false; }
}
setInterval(sampleSlots, 2000);
sampleSlots();

// The request the slot is working on now. The server log only gets a request's timings when it ends, so without this
// a long step shows as idle while it runs and then appears all at once, spread evenly over its duration.
let live: { task: number; start: number; genStart: number; decoded: number } | null = null;
function trackLive() {
  const s = samples.at(-1)?.slots?.[0], now = samples.at(-1)?.t ?? Date.now();
  if (!s?.is_processing) { live = null; return; }
  const task = s.id_task ?? -1, decoded = nDecoded(s);
  if (!live || live.task !== task || decoded < live.decoded) live = { task, start: now, genStart: 0, decoded: 0 };
  if (decoded > 0 && !live.genStart) live.genStart = now;
  live.decoded = decoded;
}
setInterval(trackLive, 2000);
/** Synthetic timings for the running request (prompt reading so far, generation so far). */
function liveTimings(): typeof timings {
  if (!live) return [];
  const now = Date.now(), out: typeof timings = [];
  const pEnd = live.genStart || now;
  if (pEnd > live.start) out.push({ t: pEnd, kind: "prompt", ms: pEnd - live.start, tokens: 0 });
  if (live.genStart && now > live.genStart) out.push({ t: now, kind: "eval", ms: now - live.genStart, tokens: live.decoded });
  return out;
}

function slotsNow() {
  const last = samples.at(-1);
  if (!last) return [];
  return last.slots.map((s: any) => {
    const decoded = nDecoded(s);
    // Live speed: tokens decoded over the last ~10 s of the same request.
    const old = samples.find((x) => x.t >= last.t - 10_000 && x.slots.find((y: any) => y.id === s.id && y.id_task === s.id_task));
    const o = old?.slots.find((y: any) => y.id === s.id);
    const dt = old ? (last.t - old.t) / 1000 : 0;
    // Short requests (tool-call steps) rarely span two samples: fall back to the server log's last 2 minutes.
    const own = s.is_processing && o && o !== s && dt > 0 ? Math.max(0, (decoded - (nDecoded(o))) / dt) : 0;
    const tps = s.is_processing ? (own || serverSpeeds(Date.now() - 120_000).genTps) : 0;
    const processed = s.n_prompt_tokens_processed ?? 0, { ctx, prompt } = slotCtx(s);
    return {
      id: s.id, nCtx: s.n_ctx, processing: !!s.is_processing, decoded, tps, ctx, prompt,
      readingPrompt: !!s.is_processing && decoded === 0, promptDone: prompt ? Math.min(1, (processed + (s.n_prompt_tokens_cache ?? 0)) / prompt) : 0, cachedPrompt: s.n_prompt_tokens_cache ?? 0,
    };
  });
}

// ---- server-side speeds: finished requests from Strata's /metrics (sampled with the slots), exact and unaffected by
// queueing in OpenCode ----
const HISTORY_MS = cfg.historyHours * 3600_000;
const timings: { t: number; kind: "prompt" | "eval"; ms: number; tokens: number }[] = [];
function serverSpeeds(from: number) {
  const pick = (k: string) => timings.filter((x) => x.kind === k && x.t >= from);
  const rate = (xs: typeof timings) => { const ms = xs.reduce((a, x) => a + x.ms, 0); return ms > 0 ? xs.reduce((a, x) => a + x.tokens, 0) / (ms / 1000) : 0; };
  const pr = pick("prompt"), ev = pick("eval"), lv = liveTimings().filter((x) => x.t >= from);
  // Busy: time the slot spent reading prompts or generating, over the range (one slot, so no overlap), including the
  // request still running. Speeds use finished requests only.
  const busyMs = [...pr, ...ev, ...lv].reduce((a, x) => a + Math.min(x.ms, x.t - from), 0);
  return { promptTps: rate(pr), genTps: rate(ev), requests: ev.length, promptTokens: pr.reduce((a, x) => a + x.tokens, 0), busy: Math.min(1, busyMs / Math.max(1, Date.now() - from)) };
}

// ---- stack history: one sample every ~5 s (system counters from sysmon.ps1 + model slot state), kept 6 h on disk ----
interface Sample { t: number; vram?: number; shared?: number; cpu?: number; ramUsed?: number; ramTotal?: number; llamaCpu?: number | null; llamaUp?: number; llamaMem?: number; modelUp: boolean; ocUp: boolean; proc: boolean; ctx: number; nCtx: number }
const historyFile = dataPath("dashboard", "history.jsonl");
let history: Sample[] = [];
try {
  const cut = Date.now() - HISTORY_MS;
  history = readFileSync(historyFile, "utf8").split("\n").filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter((x) => x && x.t >= cut);
  writeFileSync(historyFile, history.map((x) => JSON.stringify(x)).join("\n") + (history.length ? "\n" : ""));
} catch { /* first start */ }
let lastSys: any = null;

function addSample(sys: any) {
  lastSys = sys;
  const slot = samples.at(-1)?.slots?.[0];
  const decoded = nDecoded(slot);
  const x: Sample = { ...sys, modelUp, ocUp, proc: !!slot?.is_processing, ctx: slot?.is_processing ? slotCtx(slot).ctx : 0, nCtx: slot?.n_ctx ?? 0 };
  history.push(x);
  while (history.length && history[0].t < Date.now() - HISTORY_MS) history.shift();
  try { appendFileSync(historyFile, JSON.stringify(x) + "\n"); } catch { /* disk full: keep in memory */ }
}

function startSysmon() {
  const proc = Bun.spawn(["powershell.exe", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", join(here, "sysmon.ps1")], { stdout: "pipe", stderr: "ignore" });
  (async () => {
    const dec = new TextDecoder();
    let buf = "";
    for await (const chunk of proc.stdout as any) {
      buf += dec.decode(chunk);
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
        if (line.startsWith("{")) { try { addSample(JSON.parse(line)); } catch { /* partial line */ } }
      }
    }
  })().finally(() => setTimeout(startSysmon, 5000));       // restart the sampler if it dies
}
startSysmon();

let props: any = null, propsFrom = "";
let agentCache: { at: number; list: any[] } | null = null;   // OpenCode agents (their instructions), refreshed each minute
async function readProps() {
  try {
    const s = server.current();
    if (!s) return;
    propsFrom = s.base;
    const r = await fetch(`${s.base}/props`, { headers: s.headers, signal: AbortSignal.timeout(3000) });
    if (r.ok) { const p = (await r.json()) as any; props = { alias: p.model_alias, path: p.model_path, slots: p.total_slots, build: p.build_info, nCtx: p.default_generation_settings?.n_ctx }; }
  } catch { /* model down */ }
}
setInterval(readProps, 60_000);
readProps();

/** Bucketed history for the charts: speeds and busy time from server timings, averages from samples. */
function historyBuckets(rangeMs: number) {
  const now = Date.now(), from = now - rangeMs;
  const bucket = Math.max(15_000, Math.round(rangeMs / 120 / 15_000) * 15_000);
  const n = Math.ceil(rangeMs / bucket), start = now - n * bucket;
  const pts = Array.from({ length: n }, (_, i) => ({ t: start + i * bucket, genTok: 0, genMs: 0, prTok: 0, prMs: 0, liveMs: 0, k: 0, vram: 0, shared: 0, cpu: 0, llamaCpu: 0, lk: 0, ram: 0, ctx: 0, up: 0 }));
  for (const x of [...timings, ...liveTimings()]) {
    const a = x.t - x.ms, b = x.t;
    if (b < start) continue;
    for (let i = Math.max(0, Math.floor((a - start) / bucket)); i < n && start + i * bucket < b; i++) {
      const ba = start + i * bucket, o = Math.min(b, ba + bucket) - Math.max(a, ba);
      if (o <= 0) continue;
      const share = x.ms > 0 ? x.tokens * (o / x.ms) : 0;
      if (x.kind === "eval") { pts[i].genTok += share; pts[i].genMs += o; }
      else if (x.tokens === 0) pts[i].liveMs += o;                       // prompt still being read: busy, no speed yet
      else { pts[i].prTok += share; pts[i].prMs += o; }
    }
  }
  for (const x of history) {
    if (x.t < start) continue;
    const p = pts[Math.min(n - 1, Math.floor((x.t - start) / bucket))];
    p.k++; p.vram += x.vram ?? 0; p.shared += x.shared ?? 0; p.cpu += x.cpu ?? 0; p.ram += x.ramUsed ?? 0; p.ctx = Math.max(p.ctx, x.ctx ?? 0); p.up += x.modelUp ? 1 : 0;
    if (x.llamaCpu != null) { p.llamaCpu += x.llamaCpu; p.lk++; }
  }
  return {
    from, bucketMs: bucket, vramTotal: cfg.vramTotal, ramTotal: lastSys?.ramTotal ?? null, nCtx: props?.nCtx ?? samples.at(-1)?.slots?.[0]?.n_ctx ?? 65536,
    points: pts.map((p) => { const span = Math.max(1000, Math.min(bucket, now - p.t)); return {   // the newest bucket is still filling
      t: p.t,
      gen: p.genMs >= 1000 ? p.genTok / (p.genMs / 1000) : null,          // tok/s while generating
      prompt: p.prMs >= 300 && p.prTok >= 200 ? p.prTok / (p.prMs / 1000) : null,
      busy: Math.min(1, (p.genMs + p.prMs + p.liveMs) / span),
      tpm: p.genTok / (span / 60_000),                                    // tokens generated per minute
      ctx: p.k ? p.ctx : null,
      vram: p.k ? p.vram / p.k : null, shared: p.k ? p.shared / p.k : null,
      cpu: p.k ? p.cpu / p.k : null, llamaCpu: p.lk ? p.llamaCpu / p.lk : null, ram: p.k ? p.ram / p.k : null,
      up: p.k ? p.up / p.k : null,
    }; }),
  };
}

/** Harness sessions of one run: "harness: <task> <phase>", created while the run was going. */
function runSessions(all: any[], st: any) {
  const from = Date.parse(st.created) - 60_000;
  const to = st.finished ? Date.parse(st.finished) + 60_000 : Infinity;
  return all
    .filter((s) => typeof s.title === "string" && s.title.startsWith("harness: "))
    .filter((s) => s.time?.created >= from && s.time?.created <= to)
    .map((s) => {
      const m = /^harness: (\S+)(?: (.+))?$/.exec(s.title)!;
      const busy = s.time?.busy ?? 0, idle = s.time?.idle ?? 0;
      return {
        id: s.id, title: s.title, task: m[1], phase: m[2] ?? m[1], agent: s.agent,
        active: busy > 0 && busy > idle, created: s.time?.created, updated: s.time?.updated,
        generated: (s.tokens?.output ?? 0) + (s.tokens?.reasoning ?? 0), input: s.tokens?.input ?? 0,
        cacheRead: s.tokens?.cache?.read ?? 0, outcome: s.outcome ?? null,
      };
    })
    .sort((a, b) => a.created - b.created);
}

function events(file: string, max = 600): any[] {
  if (!existsSync(file)) return [];
  const lines = readFileSync(file, "utf8").split("\n").filter(Boolean);
  return lines.slice(-max).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
}

// ---- continuous (v2) runs: turns, safety-net events and step lists (plan 2026-12-07-harness-v2, dashboard amendment) ----
// A continuous run writes {"type": "turn", "at", "edge": "start"|"end", task, kind, session, attempt, ...} lines to
// events.jsonl (end adds tokens, outcome, context, note) plus rollback, regression, watchdog, deadline and finding
// lines. Phased runs write none of these, so their response stays as it was.
const SAFETY = new Set(["rollback", "regression", "watchdog", "deadline", "finding"]);
interface V2Turn {
  task: string | null; kind: string; session: string; attempt: number; start: number; end: number | null;
  running: boolean; outcome: string | null; tokens: { output: number; reasoning: number; input: number } | null;
  context: number; note: { done: string; changed: string; next: string } | null;
}

/** Every new-format line of a run (the whole file: the 600-line event tail is not enough for a long run). */
function typedEvents(file: string): any[] {
  if (!existsSync(file)) return [];
  const out: any[] = [];
  for (const l of readFileSync(file, "utf8").split("\n")) {
    if (!l.startsWith('{"type"')) continue;
    try { out.push(JSON.parse(l)); } catch { /* a line still being written */ }
  }
  return out;
}

const str = (v: unknown, n: number) => short(typeof v === "string" ? v : v == null ? "" : String(v), n);

/** Start and end lines paired per session (one turn at a time per session). A start with no end is the turn running
 *  now; when the run has finished or stopped, or a newer start on the same session follows, it was interrupted. */
function v2Turns(evs: any[], closedAt: number | null): V2Turn[] {
  const open = new Map<string, V2Turn>(), turns: V2Turn[] = [];
  const close = (t: V2Turn, at: number, outcome: string) => { t.end = Math.max(t.start, at); t.running = false; t.outcome = outcome; };
  for (const e of evs) {
    if (e.type !== "turn") continue;
    const at = Date.parse(e.at), session = String(e.session ?? ""), task = e.task == null ? null : String(e.task), kind = String(e.kind ?? "work");
    if (!Number.isFinite(at)) continue;
    if (e.edge === "start") {
      const prev = open.get(session);
      if (prev) close(prev, at, "interrupted");
      const t: V2Turn = { task, kind, session, attempt: Number(e.attempt ?? 1), start: at, end: null, running: true, outcome: null, tokens: null, context: 0, note: null };
      open.set(session, t); turns.push(t);
      continue;
    }
    let t = open.get(session);
    if (!t || t.task !== task || t.kind !== kind) {   // an end without its start (a cut file): a zero-length turn
      t = { task, kind, session, attempt: Number(e.attempt ?? 1), start: at, end: at, running: false, outcome: null, tokens: null, context: 0, note: null };
      turns.push(t);
    }
    open.delete(session);
    t.end = Math.max(t.start, at); t.running = false; t.outcome = String(e.outcome ?? "done");
    const tk = e.tokens ?? {};
    t.tokens = { output: Number(tk.output) || 0, reasoning: Number(tk.reasoning) || 0, input: Number(tk.input) || 0 };
    t.context = Number(e.context) || 0;
    if (e.note && typeof e.note === "object") t.note = { done: str(e.note.done, 400), changed: str(e.note.changed, 400), next: str(e.note.next, 400) };
  }
  if (closedAt != null) for (const t of open.values()) close(t, closedAt, "interrupted");
  return turns;
}

/** The safety net's own lines, trimmed for the page. */
function v2Safety(evs: any[]) {
  return evs.filter((e) => SAFETY.has(e.type) && Number.isFinite(Date.parse(e.at))).map((e) => ({
    type: e.type as string, at: Date.parse(e.at), task: e.task == null ? null : String(e.task),
    session: e.session ? String(e.session) : null, reason: str(e.reason, 400), command: str(e.command, 200),
    detail: str(e.detail, 600), idleMin: Number(e.idleMin) || 0, action: str(e.action, 300), source: str(e.source, 40),
    text: str(e.text, 600), files: Array.isArray(e.files) ? e.files.slice(0, 20).map((f: unknown) => str(f, 160)) : [],
  }));
}

/** Each session's step list, <run>/steps/<session>.json ([{id, title, status}]), as the worker last wrote it. */
/** The worker's harness tool calls with a duration (the event is written when the call ends: it ran from end - ms to
 *  end), so a task's bar can show its testing and checks inside the turn (operator 2026-12-09: the bars were all work). */
function v2Tools(typed: any[]): { task: string | null; session: string | null; name: string; end: number; ms: number; ok: boolean; note: string }[] {
  return typed.filter((e) => e.type === "tool" && typeof e.ms === "number" && e.ms > 0 && ["try", "playtest", "run_checks", "task_done"].includes(e.name))
    .map((e) => ({ task: e.task ?? null, session: e.session ?? null, name: String(e.name), end: Date.parse(e.at), ms: e.ms, ok: !!e.ok, note: str(e.note ?? "", 160) }))
    .filter((e) => Number.isFinite(e.end));
}

/** The v3 worker's own task list per milestone (worker-tasks.json, written by harness_set_tasks / task_done), in the
 *  step-list shape the task cards read. */
function v2WorkerTasks(runDir: string): Record<string, { id: string; title: string; status: string }[]> {
  const j = readJson(join(runDir, "worker-tasks.json")), out: Record<string, { id: string; title: string; status: string }[]> = {};
  if (!j || typeof j !== "object") return out;
  for (const [m, v] of Object.entries(j as Record<string, any>)) {
    if (!Array.isArray(v?.tasks)) continue;
    out[m] = v.tasks.slice(0, 60).filter((s: any) => s && typeof s === "object")
      .map((s: any, i: number) => ({ id: str(s.id ?? i + 1, 40), title: str(s.goal ?? "", 200), status: s.state === "done" ? "done" : "pending" }));
  }
  return out;
}

function v2Steps(runDir: string): Record<string, { id: string; title: string; status: string }[]> {
  const out: Record<string, { id: string; title: string; status: string }[]> = {};
  const dir = join(runDir, "steps");
  let files: string[] = [];
  try { files = readdirSync(dir).filter((n) => /^[\w.-]+\.json$/.test(n)); } catch { return out; }
  for (const n of files) {
    const j = readJson(join(dir, n));
    const list = Array.isArray(j) ? j : Array.isArray(j?.steps) ? j.steps : null;
    if (!list) continue;
    out[n.replace(/\.json$/, "")] = list.slice(0, 60).filter((s: any) => s && typeof s === "object").map((s: any, i: number) => ({
      id: str(s.id ?? i + 1, 20), title: str(s.title ?? s.content ?? "", 200),
      status: ["pending", "in_progress", "done"].includes(s.status) ? s.status : s.status === "completed" ? "done" : "pending",
    }));
  }
  return out;
}

/** The row a turn belongs to: its task, or "plan" / "checks" for the run-level turns (planning, end checks). */
const turnRow = (t: V2Turn) => t.task ?? (t.kind === "plan" ? "plan" : t.kind === "design" ? "design" : "checks");

function findRun(project: string | null, id: string | null) {
  const p = projects().find((x) => x.name === project);
  if (!p || !id || !runIds(p.dir).includes(id)) return null;
  return { p, runDir: join(p.dir, ".harness", "runs", id) };
}

// ---- task queue and who may change it ----
/** Folders where an OpenCode session is working now. */
async function busyDirs(): Promise<Set<string>> {
  try { return new Set((await sessions()).filter(isBusy).map((x) => normPath(x.location?.directory ?? x.directory))); } catch { return new Set(); }
}

/** A run that was cancelled, killed or crashed never writes that it stopped, so it looked "working" forever (run 6,
 *  2026-12-07). It counts as stopped, at its state file's last write, when no session is working in its folder and
 *  either that write is over 25 min old (longer than a 20 min turn plus a gate) or a queue task for the folder was
 *  cancelled or failed after it. */
function stoppedAt(dir: string, runDir: string, st: any, busy: Set<string>): number | null {
  if (!st || st.finished || busy.has(normPath(dir))) return null;
  let m = 0;
  try { m = statSync(join(runDir, "state.json")).mtimeMs; } catch { return null; }
  // Runs from 2026-12-07 on write a heartbeat every 30 s while their process lives: stale for 2 min = stopped.
  try { const hb = statSync(join(runDir, "heartbeat")).mtimeMs; return Date.now() - hb > 2 * 60_000 ? Math.round(Math.max(m, hb)) : null; } catch { /* older run: below */ }
  const ended = queue.view().tasks.some((t: any) => normPath(t.dir) === normPath(dir) && ["cancelled", "failed"].includes(t.state) && (t.finished ?? 0) >= m - 60_000);
  return Date.now() - m > 25 * 60_000 || ended ? Math.round(m) : null;
}

// ---- the task queue: its own process (queued.ts); its view is polled every 2 s so pages read it without waiting ----
const queueUrl = `http://127.0.0.1:${cfg.queuePort}`;
const QUEUE_DOWN = { paused: false, status: "queue service not answering (task PlodderQueue)", idleSince: null, order: [], models: [], loaded: "default", loading: null, tasks: [], down: true };
let queueView: any = QUEUE_DOWN;
async function pollQueue() {
  try { const r = await fetch(`${queueUrl}/view`, { signal: AbortSignal.timeout(3000) }); queueView = r.ok ? await r.json() : QUEUE_DOWN; } catch { queueView = QUEUE_DOWN; }
}
setInterval(pollQueue, 2000);
pollQueue();
async function queueCall(path: string, body?: unknown): Promise<{ status: number; data: any }> {
  try {
    const r = await fetch(`${queueUrl}${path}`, body === undefined ? { signal: AbortSignal.timeout(10_000) }
      : { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(30_000) });
    return { status: r.status, data: await r.json() };
  } catch { return { status: 503, data: { error: "the queue service is not answering (task PlodderQueue)" } }; }
}
const queue = { view: () => queueView };
let owner = "";   // the PC's Tailscale login, from `tailscale status --json`
function readOwner() {
  try {
    const out = Bun.spawnSync(["tailscale", "status", "--json"], { stdout: "pipe", stderr: "ignore" });
    const st = JSON.parse(out.stdout.toString());
    owner = st?.User?.[String(st?.Self?.UserID)]?.LoginName ?? owner;
  } catch { /* tailscale missing: only direct local requests may change the queue */ }
}
readOwner();
setInterval(readOwner, 10 * 60_000);
/** Who is asking: requests through Tailscale Serve carry Tailscale-User-Login; a request without it reached the
 *  local port directly (from this PC). Only the owner, or this PC, may change the queue. */
function who(req: Request): { login: string; canEdit: boolean } {
  const login = req.headers.get("tailscale-user-login") ?? "";
  const host = (req.headers.get("host") ?? "").toLowerCase();
  const viaProxy = !!(login || req.headers.get("x-forwarded-for") || req.headers.get("tailscale-user-name")) || !/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(host);
  if (!viaProxy) return { login: "this PC", canEdit: true };
  return { login, canEdit: !!owner && login.toLowerCase() === owner.toLowerCase() };
}

const kfmt = (n: number | undefined) => (n ? `${Math.round(n / 1024)}k` : "?");
/** The Stats header's model line, e.g. "Qwen4 TC Q6_K · 256K · DFlash2" (operator 2026-12-19: the model's name, not the
 *  served one): the stack name, the context, and the live Strata engine's drafter; a part nobody reports is left out. */
function modelLine(served: string): string {
  const n = props?.nCtx ?? slotsNow()[0]?.nCtx, d = server.current()?.kind === "strata" ? strataMemory()?.drafter : null;
  return [modelTags([served])[0].name, n ? `${Math.round(n / 1024)}K` : "", d ?? ""].filter(Boolean).join(" · ");
}
/** stack.json's models as the tray lists them, or its problems (one line each) when the file is bad. */
function stackModels(): { models: { id: string; name: string; live: boolean }[]; live: string | null; errors: string[] } {
  const { stack, errors } = readStack(cfg.stackJson);
  if (!stack) return { models: [], live: null, errors };
  return { models: stack.models.map((m) => ({ id: m.id, name: m.name, live: m.id === stack.defaultModel })), live: stack.defaultModel, errors: [] };
}
const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });

// Every response passes through compress() (plan 2026-12-19-dashboard-performance step 1).
async function handle(req: Request, bunServer: any): Promise<Response | undefined> {   // bunServer, not `server`: that name is the model-server resolver, used by /api/stats
  const url = new URL(req.url);
  if (url.pathname === "/" || url.pathname === "/index.html") {
    // The projects roots go into the page, so it can group folders by project before any request returns.
    const html = readFileSync(join(here, "index.html"), "utf8").replace("const ROOTS = [];", () => `const ROOTS = ${JSON.stringify(cfg.roots)};`);
    return new Response(html, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
  }
  // PWA files: manifest, service worker (must be served from the root to control the whole page) and icons. Icons are
  // no-cache and linked with ?v=N: with max-age a day and fixed names, a reinstall kept the old icon (2026-12-06).
  const STATIC: Record<string, string> = { "/manifest.webmanifest": "application/manifest+json", "/sw.js": "text/javascript", "/mascot.js": "text/javascript",
    // highlight.js 11.13.0 (BSD-3-Clause) for the Files tab's code colouring, loaded on the first file view.
    "/vendor/hljs/highlight.min.js": "text/javascript", "/vendor/hljs/powershell.min.js": "text/javascript" };
  if (STATIC[url.pathname]) return new Response(Bun.file(join(here, url.pathname.slice(1))), { headers: { "content-type": STATIC[url.pathname], "cache-control": "no-cache" } });
  if (url.pathname === "/favicon.ico") return new Response(Bun.file(join(here, "icons", "icon-192.png")), { headers: { "content-type": "image/png", "cache-control": "no-cache" } });
  // Fonts (plan 2026-12-19-dashboard-performance step 3): file names carry a hash, so they can be kept for a year.
  if (url.pathname === "/vendor/fonts/fonts.css") return new Response(Bun.file(join(here, "vendor", "fonts", "fonts.css")), { headers: { "content-type": "text/css", "cache-control": "no-cache" } });
  const font = url.pathname.match(/^\/vendor\/fonts\/([\w-]+\.woff2)$/);
  if (font && existsSync(join(here, "vendor", "fonts", font[1]))) return new Response(Bun.file(join(here, "vendor", "fonts", font[1])), { headers: { "content-type": "font/woff2", "cache-control": "public, max-age=31536000, immutable" } });
  const icon = url.pathname.match(/^\/icons\/([\w-]+\.(png|svg))$/);
  if (icon && existsSync(join(here, "icons", icon[1]))) return new Response(Bun.file(join(here, "icons", icon[1])), { headers: { "content-type": icon[2] === "svg" ? "image/svg+xml" : "image/png", "cache-control": "no-cache" } });
  if (url.pathname === "/api/rename") {
    // POST only, with a custom header: a cross-site page cannot send that header without a CORS preflight,
    // which this server never answers, so only the dashboard itself can rename.
    if (req.method !== "POST" || req.headers.get("x-harness") !== "1") return json({ error: "POST from the dashboard only" }, 403);
    let body: any;
    try { body = await req.json(); } catch { return json({ error: "bad body" }, 400); }
    const err = rename(String(body?.project ?? ""), String(body?.name ?? ""));
    return err ? json({ error: err }, 400) : json({ ok: true });
  }
  if (url.pathname === "/api/names") return json(names());
  if (url.pathname === "/api/projects/new") {
    // A new empty project folder under the first root, with its display name (plan 2026-12-12-new-project-button).
    // Same guard as the queue: the dashboard's own header, and the owner or this PC.
    if (req.method !== "POST" || req.headers.get("x-harness") !== "1") return json({ error: "POST from the dashboard only" }, 403);
    const w = who(req);
    if (!w.canEdit) return json({ error: `only the PC's owner can create projects (you are ${w.login || "unknown"})` }, 403);
    let body: any;
    try { body = await req.json(); } catch { return json({ error: "bad body" }, 400); }
    // "Initialize empty Git repository" is on unless the form says no (plan 2026-12-14-new-project-git).
    if (!cfg.roots.length) return json({ error: "Set projectsRoot in stack.json (the folder your projects live in), then restart the dashboard." }, 400);
    const r = createProject(cfg.roots[0], String(body?.folder ?? ""), String(body?.name ?? ""), namesFile, { git: body?.git !== false });
    return "error" in r ? json(r, 400) : json({ ok: true, ...r, path: r.path.replace(/\//g, "\\") });
  }
  if (url.pathname === "/api/agents") {
    // The agent registry (keyless by design: opencode.json holds the keys, this file never does).
    const f = join(here, "..", "opencode", "agents.json");
    if (!existsSync(f)) return json({ error: "agents.json missing" }, 404);
    // generated: the (agent, model) ids apply-config made (no keys), so the page offers no cloud agent that has no key
    // (plan 2026-12-21-plodder-setup-plan). Missing: every pair counts as made.
    const reg = JSON.parse(readFileSync(f, "utf8").replace(/^\uFEFF/, ""));
    try { if (existsSync(cfg.agentIds)) reg.generated = JSON.parse(readFileSync(cfg.agentIds, "utf8").replace(/^\uFEFF/, "")); } catch { /* served without it */ }
    return new Response(JSON.stringify(reg), { headers: { "content-type": "application/json", "cache-control": "no-cache" } });
  }
  if (url.pathname === "/sshlink.js") {
    // The SSH button's rules (plan 2026-12-17-plodder-ssh-button), one pure file the page imports as an ES module.
    return new Response(transpileTs(readFileSync(join(here, "sshlink.ts"), "utf8")), { headers: { "content-type": "text/javascript", "cache-control": "no-cache" } });
  }
  if (url.pathname === "/chainlogic.js") {
    // The chain rules are one pure TypeScript file shared with the orchestrator; the page imports it as an ES module.
    const f = join(here, "..", "orchestrator", "src", "chainlogic.ts");
    if (!existsSync(f)) return new Response("not found", { status: 404 });
    return new Response(transpileTs(readFileSync(f, "utf8")), { headers: { "content-type": "text/javascript", "cache-control": "no-cache" } });
  }
  // The queue cards' chains and costs in one request (plan 2026-12-19-dashboard-performance step 2): opening the Queue
  // view asked once per chain for each, 112 requests on the live queue, six at a time over Tailscale.
  if (url.pathname === "/api/queue/chains") {
    const ids = (k: string) => (url.searchParams.get(k) ?? "").split(",").filter(Boolean).slice(0, 200);
    const tasks = queueView?.tasks ?? [];
    const chains: Record<string, unknown> = {}, costs: Record<string, unknown> = {};
    const jobs = [
      ...ids("chain").map((id) => async () => { const r = await queueCall(`/chain?id=${encodeURIComponent(id)}`); if (r.status === 200) chains[id] = r.data; }),
      ...ids("cost").map((id) => async () => { const t = tasks.find((x: any) => x.id === id); if (t) costs[id] = await costOfTask(t); }),
    ];
    for (let i = 0; i < jobs.length; i += 8) await Promise.all(jobs.slice(i, i + 8).map((j) => j().catch(() => {})));
    return json({ chains, costs });
  }
  if (url.pathname === "/api/chain-cost") {
    const t = (queueView?.tasks ?? []).find((x: any) => x.id === url.searchParams.get("id"));
    if (!t) return json({ error: "no such task" }, 404);
    return json(await costOfTask(t));
  }
  if (url.pathname === "/api/push/key") return json({ publicKey: pushData().keys.publicKey, devices: pushData().subs.length });
  if (url.pathname.startsWith("/api/push/")) {
    // Notifications (plan 2026-12-14-plodder-notifications): same guard as the queue.
    if (req.method !== "POST" || req.headers.get("x-harness") !== "1") return json({ error: "POST from the dashboard only" }, 403);
    const w = who(req);
    if (!w.canEdit) return json({ error: `only the PC's owner can turn on notifications (you are ${w.login || "unknown"})` }, 403);
    let body: any;
    try { body = await req.json(); } catch { return json({ error: "bad body" }, 400); }
    const d = pushData(), action = url.pathname.slice("/api/push/".length);
    if (action === "subscribe") {
      if (!validSub(body?.subscription)) return json({ error: "not a push subscription" }, 400);
      const sub: PushSub = { endpoint: body.subscription.endpoint, keys: { p256dh: body.subscription.keys.p256dh, auth: body.subscription.keys.auth } };
      d.subs = [...d.subs.filter((x) => x.endpoint !== sub.endpoint), sub].slice(-20);
      savePush(d);
      return json({ ok: true, devices: d.subs.length });
    }
    if (action === "unsubscribe") { d.subs = d.subs.filter((x) => x.endpoint !== String(body?.endpoint ?? "")); savePush(d); return json({ ok: true, devices: d.subs.length }); }
    if (action === "test") {
      const sub = d.subs.find((x) => x.endpoint === String(body?.endpoint ?? ""));
      if (!sub) return json({ error: "this device has no notifications turned on" }, 404);
      const r = await sendPush(sub, { title: "Plodder", body: "Notifications work on this device.", tag: "test" }, d.keys);
      if (r.gone) { d.subs = d.subs.filter((x) => x !== sub); savePush(d); }
      return r.ok ? json({ ok: true }) : json({ error: `the push service refused it (${r.status || "no answer"})` }, 502);
    }
    return json({ error: "unknown action" }, 404);
  }
  if (url.pathname === "/api/whoami") {
    // sshUser: the Windows user for the SSH button, given to the owner only (plan 2026-12-17-plodder-ssh-button).
    const w = who(req);
    return json({ ...w, owner: owner ? owner.replace(/^(.).*(@.*)$/, "$1...$2") : "", sshUser: sshUserFor(w.canEdit, userInfo().username) });
  }
  if (url.pathname === "/api/queue") return json({ ...queue.view(), canEdit: who(req).canEdit, now: Date.now() });
  if (url.pathname === "/api/queue/plan" || url.pathname === "/api/queue/log" || url.pathname === "/api/queue/outputs" || url.pathname === "/api/queue/chain" || url.pathname === "/api/queue/output" || url.pathname === "/api/queue/job") {
    const r = await queueCall(`${url.pathname.slice("/api/queue".length)}${url.search}`);
    return json(r.data, r.status);
  }
  if (url.pathname.startsWith("/api/queue/")) {
    // Changes: POST with the dashboard's own header (a cross-site page cannot send it without a CORS preflight,
    // which this server never answers) and from the owner's Tailscale login or this PC.
    if (req.method !== "POST" || req.headers.get("x-harness") !== "1") return json({ error: "POST from the dashboard only" }, 403);
    const w = who(req);
    if (!w.canEdit) return json({ error: `only the PC's owner can change the queue (you are ${w.login || "unknown"})` }, 403);
    let body: any;
    try { body = await req.json(); } catch { return json({ error: "bad body" }, 400); }
    const action = url.pathname.slice("/api/queue/".length);
    if (!["add", "edit", "cancel", "answer", "approve", "pause", "retry", "message", "stack"].includes(action)) return json({ error: "unknown action" }, 404);
    // Model controls (plan 2026-12-19-plodder-model-controls): only a model stack.json lists can be started.
    if (action === "stack" && body?.action === "start") {
      const m = stackModels().models.find((x) => x.id === body?.model);
      if (!m) return json({ error: "no such model in stack.json" }, 400);
      body = { action: "start", model: m.id, name: m.name };
    }
    const r = await queueCall(`/${action}`, action === "add" ? { task: body, by: w.login } : action === "edit" ? { id: body?.id, task: body?.task, by: w.login } : body);
    await pollQueue();
    return json(r.data, r.status);
  }
  // The models the tray offers, from stack.json (plan 2026-12-19-plodder-model-controls).
  if (url.pathname === "/api/stack") return json({ ...stackModels(), canEdit: who(req).canEdit });
  if (url.pathname === "/api/now") {
    // The top bar and the phone's Now page: what is working this second, the model slot, and the queue.
    const all = await sessions();
    const busy = all.filter(isBusy).sort((a, b) => (b.time?.busy ?? 0) - (a.time?.busy ?? 0)).slice(0, 6);
    const per = await Promise.all(busy.map(sessionSteps));
    const working = busy.map((x, i) => ({ id: x.id, title: x.title ?? "", agent: x.agent ?? "", dir: x.location?.directory ?? x.directory ?? "",
      created: x.time?.created ?? 0, doing: per[i].live?.doing ?? "working", since: per[i].live?.since ?? null, steps: per[i].steps.length, harness: /^harness:/.test(x.title ?? "") }));
    return json({ modelUp, ocUp, stalls: stalls.stuck(Date.now()), slot: slotsNow()[0] ?? null, nCtx: props?.nCtx ?? 65536, model: props?.alias ? props.alias.split("/").pop() : "", working, queue: { ...queue.view(), canEdit: who(req).canEdit }, now: Date.now() });
  }
  if (url.pathname === "/api/folders") {
    // Project folders a task can be added to: the direct children of each root.
    return json(projectFolders().map((d) => d.replace(/\//g, "\\")).sort((a, b) => a.localeCompare(b)));
  }
  if (url.pathname.startsWith("/api/files/")) {
    // The Files tab (plan 2026-12-16-plodder-files-tab): read-only and owner-only, a project below the roots, hidden
    // paths refused. ref is the working tree only for now; a commit id comes later with the same answers.
    if (!who(req).canEdit) return json({ error: "owner only" }, 403);
    const ref = parseRef(url.searchParams.get("ref"));
    if (!ref) return json({ error: "only the working tree for now" }, 400);
    const proj = projectDir(cfg.roots, url.searchParams.get("dir") ?? ""), rel = url.searchParams.get("path") ?? "";
    const route = url.pathname.slice("/api/files/".length);
    if (proj && route === "list") { const r = listDir(proj, rel); if (r) return json(r); }
    if (proj && route === "read") { const r = readText(proj, rel); if (r) return json(r); }
    // The screenshot gallery (plan 2026-12-19-screenshot-gallery-and-tool): pictures saved since `since` (ms).
    if (proj && route === "recent") return json(recentImages(proj, Number(url.searchParams.get("since")) || 0));
    // A small copy for the gallery's grid and strip (plan 2026-12-19-screenshot-gallery-and-tool), kept in memory by
    // file and time; anything it cannot shrink is served as it is.
    if (proj && route === "thumb") {
      const r = rawImage(proj, rel);
      if (r) {
        const w = Math.min(640, Math.max(64, Number(url.searchParams.get("w")) || 320)), st = statSync(r.file), k = `${r.file}|${st.mtimeMs}|${w}`;
        let t = thumbCache.get(k);
        if (!t && r.type === "image/png" && st.size < 40_000_000) { t = thumbPng(readFileSync(r.file), w) ?? undefined; if (t) { thumbCache.set(k, t); if (thumbCache.size > 400) thumbCache.delete(thumbCache.keys().next().value!); } }
        const headers = { "cache-control": "private, max-age=86400", "x-content-type-options": "nosniff", "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'" };
        return t ? new Response(t, { headers: { ...headers, "content-type": "image/png" } }) : new Response(Bun.file(r.file), { headers: { ...headers, "content-type": r.type } });
      }
    }
    if (proj && route === "raw") {
      const r = rawImage(proj, rel);
      if (r) return new Response(Bun.file(r.file), { headers: { "content-type": r.type, "cache-control": "no-cache", "x-content-type-options": "nosniff",
        "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'" } });
    }
    return json({ error: "not found" }, 404);
  }
  if (url.pathname === "/api/servers" || url.pathname.startsWith("/api/servers/")) {
    // Project servers (plan 2026-12-16-plodder-servers): owner-only; the list is re-read from the project's servers.json
    // on every request, so the project decides what can run.
    const route = url.pathname.slice("/api/servers".length).replace(/^\//, "");
    // A Restart can take several seconds on Windows; lift Bun's 10 s idle limit for these requests.
    (bunServer as any)?.timeout?.(req, 60);
    const action = /^(start|stop|restart|share|unshare)$/.test(route) ? route : null;
    if (action && (req.method !== "POST" || req.headers.get("x-harness") !== "1")) return json({ error: "POST from the dashboard only" }, 403);
    if (!who(req).canEdit) return json({ error: "owner only" }, 403);
    const body: any = action ? await req.json().catch(() => ({})) : null;
    const proj = projectDir(cfg.roots, String((body ? body.dir : url.searchParams.get("dir")) ?? ""));
    if (!proj || (route !== "" && route !== "log" && !action)) return json({ error: "not found" }, 404);
    const file = join(proj, "servers.json");
    const hasFile = existsSync(file);
    const { servers, errors } = parseServers(hasFile ? readFileSync(file, "utf8") : null);
    // Entries that still run but left servers.json (renamed, removed, or the file broke) stay visible and stoppable.
    const lost = serverRunner.orphans(proj, servers.map((d) => d.name));
    if (route === "") {
      const states = await serverRunner.list(proj, [...servers, ...lost]);
      return json({ servers: states.map((x, i) => (i >= servers.length ? { ...x, orphan: true } : x)), errors, hasFile });
    }
    const name = body ? body.name : url.searchParams.get("name");
    const def = servers.find((d) => d.name === name) ?? (action === "stop" || action === "unshare" || route === "log" ? lost.find((d) => d.name === name) : undefined);
    if (!def) return json({ error: "not found" }, 404);
    if (route === "log") return json({ text: serverRunner.log(proj, def.name) });
    if (action === "start") return json(await serverRunner.start(proj, def, { replace: body?.replace === true }));   // replace: stop what holds the port
    return json(await serverRunner[action as "start" | "stop" | "restart" | "share" | "unshare"](proj, def));
  }
  if (url.pathname === "/api/runs") {
    const out = [], label = names(), busy = await busyDirs();
    for (const p of projects()) {
      for (const id of runIds(p.dir)) {
        const st = readJson(join(p.dir, ".harness", "runs", id, "state.json"));
        if (!st) continue;
        const current = Object.entries(st.tasks ?? {}).filter(([, r]: any) => r.state === "running").map(([k]) => k);
        out.push({ project: p.name, dir: p.dir, label: label[p.name] ?? p.name, id, request: st.request, created: st.created, finished: st.finished ?? null, outcome: st.outcome ?? null, stopped: stoppedAt(p.dir, join(p.dir, ".harness", "runs", id), st, busy), current, ...summary(st) });
      }
    }
    out.sort((a, b) => String(b.created).localeCompare(String(a.created)));
    return json(out);
  }
  if (url.pathname === "/api/run") {
    const f = findRun(url.searchParams.get("project"), url.searchParams.get("id"));
    if (!f) return json({ error: "no such run" }, 404);
    const st = readJson(join(f.runDir, "state.json"));
    const all = await sessions(f.p.dir);
    const stopped = stoppedAt(f.p.dir, f.runDir, st, new Set(all.filter(isBusy).length ? [normPath(f.p.dir)] : []));
    const images = readdirSync(f.runDir).filter((n) => /\.(png|jpe?g)$/i.test(n));
    const rs = runSessions(all, st);
    const raw = new Map(all.map((x) => [x.id, x]));
    const per = await Promise.all(rs.map((x) => sessionSteps(raw.get(x.id))));
    const taskSteps: Record<string, Step[]> = {};
    rs.forEach((x, i) => { (taskSteps[x.task] ??= []).push(...per[i].steps); Object.assign(x, { stats: agg(per[i].steps), live: per[i].live }); });
    let taskStats = Object.fromEntries(Object.entries(taskSteps).map(([k, v]) => [k, agg(v)]));
    const feed = rs.map((x, i) => ({ x, i })).filter(({ x }) => x.active).map(({ x, i }) => ({
      session: x.id, task: x.task, phase: x.phase, live: per[i].live,
      steps: per[i].steps.slice(-12).reverse().map(({ at, end, out, genMs, ctx, tools, text, thinkTail, ttft }) => ({ at, end, out, genMs, ctx, tools, text, thinkTail, ttft })),
    }));
    // Continuous runs: one worker session serves several tasks, so titles no longer say which task a step was for.
    // The turn lines do: per-task stats come from each session's steps inside that task's turns.
    let v2: any = null;
    const typed = st?.mode === "continuous" || st?.worker === "continuous" ? typedEvents(join(f.runDir, "events.jsonl")) : [];
    if (typed.some((e) => e.type === "turn")) {
      const closedAt = st?.finished ? Date.parse(st.finished) : stopped;
      const turns = v2Turns(typed, Number.isFinite(closedAt as number) ? closedAt : null);
      const ids = [...new Set(turns.map((t) => t.session))];
      const bySess = new Map<string, Step[]>();
      await Promise.all(ids.map(async (id) => { const s = raw.get(id); if (s) bySess.set(id, (await sessionSteps(s)).steps); }));
      const now = Date.now(), rows: Record<string, Step[]> = {};
      for (const t of turns) {
        const from = t.start - 2000, to = (t.end ?? now) + 2000;
        (rows[turnRow(t)] ??= []).push(...(bySess.get(t.session) ?? []).filter((x) => x.end >= from && x.at <= to));
      }
      taskStats = Object.fromEntries(Object.entries(rows).map(([k, v]) => [k, agg([...new Set(v)].sort((a, b) => a.at - b.at))]));
      for (const fd of feed) {   // label the live feed with the turn the session is in now
        const t = turns.filter((x) => x.session === fd.session).at(-1);
        if (t) { fd.task = turnRow(t); fd.phase = t.kind; }
      }
      v2 = { turns, safety: v2Safety(typed), steps: v2Steps(f.runDir), tools: v2Tools(typed), workerTasks: v2WorkerTasks(f.runDir) };
    }
    return json({ project: f.p.name, label: names()[f.p.name] ?? f.p.name, id: url.searchParams.get("id"), state: st, stopped, events: events(join(f.runDir, "events.jsonl")), sessions: rs, sessionsAvailable: all.length > 0, images, taskStats, runStats: agg(per.flatMap((p) => p.steps)), feed,
      // Every step of the run's sessions, for the run charts: context and speeds, by session and agent role.
      chart: rs.flatMap((x, i) => per[i].steps.map((y) => ({ at: y.at, s: i, role: String(x.agent || x.phase || "").replace(/-v\d+$/, ""), ctx: y.ctx, ...stepSpeeds(y) }))).sort((a, b) => a.at - b.at),
      nCtx: await ctxLimit(per.filter((p) => p.model).sort((a, b) => (a.steps.at(-1)?.at ?? 0) - (b.steps.at(-1)?.at ?? 0)).at(-1)?.model, f.p.dir) ?? props?.nCtx ?? null, ...(v2 ? { v2 } : {}), now: Date.now() });
  }
  if (url.pathname === "/api/cloud") return json({ ...(await cloudSpend()), now: Date.now() });
  if (url.pathname === "/api/stats") {
    const range = Math.min(HISTORY_MS, Math.max(300_000, Number(url.searchParams.get("range") ?? 3600) * 1000 || 3600_000));
    const now = Date.now(), from = now - range;
    const everything = await sessions();
    const recent = everything.filter((x) => (x.time?.updated ?? 0) >= from || isBusy(x));
    const all = (await Promise.all(recent.map(sessionSteps))).flatMap((p) => p.steps);
    const working = everything.filter((x) => isBusy(x)).length;
    const sysFresh = lastSys && now - lastSys.t < 20_000;
    const services = [
      { name: "Model server", up: modelUp, detail: props?.alias ? modelLine(props.alias.split("/").pop()!) : "", since: lastSys?.llamaUp ? now - lastSys.llamaUp * 1000 : null },
      { name: "OpenCode", up: ocUp, detail: `${working} session${working === 1 ? "" : "s"} working` },
      { name: "System sampler", up: !!sysFresh, detail: sysFresh ? "every 5 s" : "no recent sample" },
      { name: "Dashboard", up: true, detail: "", since: startedAt },
    ];
    return json({ range, hour: agg(all, from, now), server: serverSpeeds(from), slots: slotsNow(), modelUp, ocUp, sys: lastSys, vramTotal: cfg.vramTotal, props, services, sessionsSeen: recent.length, now,
      strata: server.current()?.kind === "strata" ? strataMemory() : null, cloud: await cloudSpend(), cloudEst: await cloudEstimate() });
  }
  if (url.pathname === "/api/session/prompts") {
    // What the session was asked: every user message, oldest first, and the agent's own instructions.
    const id = url.searchParams.get("id") ?? "";
    const x = (await sessions()).find((y) => y.id === id);
    if (!x) return json({ error: "no such session" }, 404);
    const r = await fetch(`${cfg.opencode}/api/session/${id}/message?order=asc&limit=200`, { headers: { Authorization: authHeader() }, signal: AbortSignal.timeout(8000) });
    const msgs: any[] = r.ok ? ((await r.json()) as any).data ?? [] : [];
    const prompts = msgs.filter((m) => m.type === "user").slice(0, 30).map((m) => {
      const text = String(m.text ?? (Array.isArray(m.content) ? m.content.filter((p: any) => p.type === "text").map((p: any) => p.text).join("\n") : ""));
      return { at: m.time?.created ?? 0, chars: text.length, text: text.length > 80_000 ? text.slice(0, 80_000) + "\n... (cut at 80,000 characters)" : text };
    });
    if (!agentCache || Date.now() - agentCache.at > 60_000) {
      try {
        const a = await fetch(`${cfg.opencode}/api/agent?directory=${encodeURIComponent(x.location?.directory ?? "")}`, { headers: { Authorization: authHeader() }, signal: AbortSignal.timeout(5000) });
        agentCache = { at: Date.now(), list: a.ok ? ((await a.json()) as any).data ?? [] : [] };
      } catch { agentCache = { at: Date.now(), list: [] }; }
    }
    const agent = agentCache.list.find((a: any) => a.id === x.agent);
    return json({ id, agent: x.agent ?? "", system: agent?.system ?? "", prompts });
  }
  if (url.pathname === "/api/session") {
    // One OpenCode session: stats, what it is doing now, and its recent steps (thinking and tool output included).
    const id = url.searchParams.get("id") ?? "";
    const x = (await sessions()).find((y) => y.id === id);
    if (!x) return json({ error: "no such session" }, 404);
    const sp = await sessionSteps(x);
    return json({
      id: x.id, title: x.title ?? "", agent: x.agent ?? "", dir: x.location?.directory ?? x.directory ?? "",
      created: x.time?.created ?? 0, updated: x.time?.updated ?? 0, busy: isBusy(x), harness: /^harness:/.test(x.title ?? ""),
      live: sp.live, stats: agg(sp.steps), models: modelTags(sp.models), cloud: sp.cloud,
      steps: sp.steps.slice(-20).reverse().map(({ at, end, out, genMs, ctx, tools, text, thinkTail, ttft }) => ({ at, end, out, genMs, ctx, tools, text, thinkTail, ttft })),
      // Every step, compact, for the charts: timing, size and how much of the output was thinking.
      chart: sp.steps.map((x) => ({ at: x.at, end: x.end, genEnd: x.at + x.ttft + x.genMs, ttft: x.ttft, genMs: x.genMs, out: x.out, ctx: x.ctx, ...stepSpeeds(x), think: x.thinkChars + x.otherChars ? x.thinkChars / (x.thinkChars + x.otherChars) : 0 })),
      nCtx: await ctxLimit(sp.model, x.location?.directory ?? x.directory ?? "") ?? props?.nCtx ?? 65536, now: Date.now(),
    });
  }
  if (url.pathname === "/api/project-totals") {
    // Model working time per folder, every session ever (the project cards' total). busyMs: time inside steps.
    const nd = (p: string) => String(p || "").toLowerCase().replace(/\//g, "\\").replace(/\\+$/, "");
    const byDir: Record<string, { busyMs: number; sessions: number; counted: number; generated: number; cloud: number }> = {};
    for (const x of await allSessions()) {
      const d = (byDir[nd(x.location?.directory ?? x.directory ?? "")] ??= { busyMs: 0, sessions: 0, counted: 0, generated: 0, cloud: 0 });
      d.sessions++;
      const m = sumOf(x);
      if (m) { d.counted++; d.busyMs += m.stats.busyMs; d.generated += m.stats.generated; d.cloud += m.cloud; }
    }
    return json({ now: Date.now(), counting: sumQueue.size, byDir });
  }
  if (url.pathname === "/api/sessions") {
    // Every OpenCode session, any folder, active within the range or working now: harness runs and plain sessions alike.
    const hours = Math.min(24 * 7, Math.max(1, Number(url.searchParams.get("hours") ?? 24) || 24));
    const now = Date.now(), from = now - hours * 3600_000;
    // dir: one folder only (a run's or a folder's detail view: not limited by the project list's time filter)
    const nd = (p: string) => String(p || "").toLowerCase().replace(/\//g, "\\").replace(/\\+$/, "");
    const dirQ = url.searchParams.get("dir");
    // The range picks the folders (active in it or working now); a folder it picks carries all its sessions of the last
    // 7 days, so a run's card still lists its planner after the hour has passed (operator 2026-12-09).
    const dirOf = (x: any) => nd(x.location?.directory ?? x.directory ?? "");
    const allQ = !!dirQ && url.searchParams.get("all") === "1";   // a project page: every session in the folder and below, all time
    const inDir = (x: any) => !dirQ || dirOf(x) === nd(dirQ) || (allQ && dirOf(x).startsWith(nd(dirQ) + "\\"));
    const week = (allQ ? await allSessions() : await sessions()).filter((x) => inDir(x) && (allQ || (x.time?.updated ?? 0) >= now - 7 * 86400_000 || isBusy(x)));
    const picked = new Set(week.filter((x) => (x.time?.updated ?? 0) >= from || isBusy(x)).map(dirOf));
    const all = week.filter((x) => allQ || picked.has(dirOf(x)))
      .sort((a, b) => (Number(isBusy(b)) - Number(isBusy(a))) || (b.time?.updated ?? 0) - (a.time?.updated ?? 0));
    // Step stats need each session's messages (cached per session until it changes); the newest 80 get them.
    const per = await Promise.all(all.map((x, i) => i < 80 ? sessionSteps(x) : Promise.resolve(null)));
    const list = all.map((x, i) => ({
      id: x.id, title: x.title ?? "", agent: x.agent ?? "", dir: x.location?.directory ?? x.directory ?? "",
      created: x.time?.created ?? 0, updated: x.time?.updated ?? 0, busy: isBusy(x),
      harness: /^harness:/.test(x.title ?? ""), live: per[i]?.live ?? null,
      stats: per[i] ? agg(per[i]!.steps) : allQ ? sumOf(x)?.stats ?? null : null,
      models: per[i] ? modelTags(per[i]!.models) : allQ && sumOf(x) ? modelTags(sumOf(x)!.models) : [],
      cloud: per[i]?.cloud ?? (allQ && sumOf(x)?.cloud ? { cost: sumOf(x)!.cloud } : null),
    }));
    const groups: Record<string, any> = {};
    for (const x of list) (groups[x.dir] ??= { dir: x.dir, sessions: [], working: 0, updated: 0, hasRuns: existsSync(join(x.dir, ".harness", "runs")) }).sessions.push(x);
    for (const g of Object.values(groups)) { g.working = g.sessions.filter((x: any) => x.busy).length; g.updated = Math.max(...g.sessions.map((x: any) => x.updated)); }
    const out = Object.values(groups).sort((a: any, b: any) => (b.working - a.working) || b.updated - a.updated);
    return json({ hours, now, ocUp, working: list.filter((x) => x.busy).length, total: list.length, counting: allQ ? sumQueue.size : 0, groups: out });
  }
  if (url.pathname === "/api/history") {
    const range = Math.min(HISTORY_MS, Math.max(300_000, Number(url.searchParams.get("range") ?? 3600) * 1000 || 3600_000));
    return json(historyBuckets(range));
  }
  if (url.pathname === "/api/image") {
    const f = findRun(url.searchParams.get("project"), url.searchParams.get("id"));
    const name = url.searchParams.get("name") ?? "";
    if (!f || !/^[\w.-]+\.(png|jpe?g)$/i.test(name) || !existsSync(join(f.runDir, name))) return new Response("not found", { status: 404 });
    return new Response(Bun.file(join(f.runDir, name)));
  }
  return new Response("not found", { status: 404 });
}

Bun.serve({
  hostname: "127.0.0.1",
  port: cfg.port,
  async fetch(req, bunServer) { return compress(req, await handle(req, bunServer)); },
});

// ---- notifications (plan 2026-12-14-plodder-notifications) ----
// Keys and devices live in the harness state folder (not secrets: the key signs pushes and logs in nowhere).
const pushFile = (cfg as any).pushFile || dataPath("state", "push.json");
let pushCache: { keys: VapidKeys; subs: PushSub[] } | null = null;
function pushData() {
  if (pushCache) return pushCache;
  const d = readJson(pushFile);
  pushCache = d?.keys?.publicKey ? { keys: d.keys, subs: Array.isArray(d.subs) ? d.subs : [] } : { keys: newVapidKeys(), subs: [] };
  if (!d?.keys?.publicKey) savePush(pushCache);
  return pushCache;
}
function savePush(d: { keys: VapidKeys; subs: PushSub[] }) { pushCache = d; mkdirSync(dirname(pushFile), { recursive: true }); writeFileSync(pushFile, JSON.stringify(d, null, 1)); }
async function costOfTask(t: any) {
  // The sessions come from the chain's state.json too: the task lists them only when a launch ends.
  const c = await queueCall(`/chain?id=${encodeURIComponent(t.id)}`).catch(() => null);
  const ids = chainSessionIds(c?.status === 200 ? c.data?.state : null, t.sessions);
  const all = await sessions();
  const byId = new Map(all.map((s) => [s.id, s]));
  return chainCost(ids, (id) => { const s = byId.get(id); return s ? sumOf(s) : sums[id] ?? null; });
}
const agentLabel = (key: string) => (readJson(join(here, "..", "opencode", "agents.json"))?.agents ?? []).find((a: any) => a.key === key)?.label ?? key.replace(/^./, (c) => c.toUpperCase());
const projectName = (dir: string) => { const f = basename(String(dir).replace(/\\/g, "/")); return names()[f] ?? f; };
const shortT = (s: string) => { const one = String(s ?? "").split(/\n/)[0].trim(); return one.length > 70 ? one.slice(0, 69).replace(/\s+\S*$/, "") + "..." : one; };
let lastSnaps: Map<string, TaskSnap> | null = null;
const downs = new DownWatch(120_000);
const stalls = new StallWatch();   // plan 2026-12-20-chain-stall-alert
let notifying = false;
async function notifyTick() {
  if (notifying) return;
  notifying = true;
  try {
    const now = Date.now(), notes: Note[] = [];
    if (!queueView.down) {
      const snaps: TaskSnap[] = [], quiet: StallIn[] = [];
      for (const t of (queueView.tasks ?? []).filter((x: any) => x.kind === "chain")) {
        const p = lastSnaps?.get(t.id);
        const live = ["running", "questions", "plan_ready"].includes(t.state) || (p && !["done", "failed", "cancelled"].includes(p.state)) || (!p && lastSnaps && now - (t.finished ?? 0) < 60_000);
        if (!live && p) { snaps.push({ ...p, state: t.state }); continue; }
        let steps = (t.chain ?? []).map((c: any) => ({ agent: c.agent, status: "pending" }));
        if (live) {
          const c = await queueCall(`/chain?id=${encodeURIComponent(t.id)}`);
          const st = c.status === 200 ? c.data?.state : null;
          if (st?.steps) steps = st.steps.map((s: any, i: number) => ({ agent: t.chain?.[i]?.agent ?? "step", status: s.status, minutes: s.minutes, findings: s.findings, error: s.error }));
          if (t.state === "running" && st?.steps) {
            // A running step gone quiet (plan 2026-12-20-chain-stall-alert): the step's newest session from OpenCode.
            const i = st.steps.findIndex((s: any) => s.status === "running");
            const sid = i >= 0 ? liveSessionOf(st.steps[i]) : undefined;
            const sess = sid ? (await sessions(t.dir).catch(() => [])).find((x: any) => x.id === sid) : undefined;
            quiet.push({ id: t.id, project: projectName(t.dir), title: shortT(t.title ?? t.text), step: i + 1, label: agentLabel(t.chain?.[i]?.agent ?? "step"),
              quiet: i >= 0 && (!sid || sess) ? quietOf(st.steps[i], sess) : null });
          }
        }
        const ended = ["done", "failed", "cancelled"].includes(t.state) && p && !["done", "failed", "cancelled"].includes(p.state);
        const cost = ended && t.state === "done" ? (await costOfTask(t).catch(() => null))?.cost ?? null : undefined;
        snaps.push({ id: t.id, project: projectName(t.dir), title: shortT(t.title ?? t.text), state: t.state, steps, error: t.error,
          minutes: t.finished && t.started ? (t.finished - t.started) / 60_000 : undefined, cost, questions: t.questions?.length });
      }
      notes.push(...taskNotes(lastSnaps, snaps, agentLabel));
      lastSnaps = new Map(snaps.map((x) => [x.id, x]));
      for (const x of quiet) { const n = stalls.update(x, now, !!queueView.loading); if (n) notes.push(n); }
      stalls.forget(new Set(quiet.map((x) => x.id)));
    }
    for (const [name, up, hold] of [["The model server", modelUp, !!queueView.loading], ["OpenCode", ocUp, false], ["The queue service", !queueView.down, false]] as const) {
      const n = downs.update(name, up, now, hold);
      if (n) notes.push(n);
    }
    const d = pushData();
    for (const n of notes) {
      console.log(`notify: ${n.title}: ${n.body}`);
      for (const sub of [...d.subs]) {
        const r = await sendPush(sub, { ...n, url: n.task ? `/?task=${encodeURIComponent(n.task)}#queue` : "/#now" }, d.keys);
        if (r.gone) { d.subs = d.subs.filter((x) => x !== sub); savePush(d); }
        else if (!r.ok) console.log(`notify: push failed (${r.status}) for one device`);
      }
    }
  } catch (e) { console.log(`notify: ${(e as Error).message}`); }
  finally { notifying = false; }
}
setTimeout(() => { notifyTick(); setInterval(notifyTick, 15_000); }, 20_000);   // after the first health checks

console.log(`harness dashboard on http://127.0.0.1:${cfg.port} (roots: ${cfg.roots.join(", ") || "none: set projectsRoot in stack.json"})`);
