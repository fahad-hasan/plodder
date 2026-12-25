// Plodder queue service: the task queue (queue.ts) in its own process, so a dashboard restart never touches the queue
// and a queue change restarts only the queue (operator 2026-12-07: "The queue should be separate process not the
// dashboard web process"). It owns queue\queue.json, watches OpenCode and the model's slots itself, starts jobs
// through the scheduled task PlodderQueueJob as before, and listens on 127.0.0.1 only. The dashboard checks who may
// change the queue (the PC's Tailscale owner or this PC) and forwards to it.
// Run: bun run dashboard\queued.ts from the Plodder repo   (task PlodderQueue starts it at logon, start-queue.ps1)
// Config: dashboard.json next to this file, the same file the dashboard reads; "queuePort" (default 4099; 4098 is the search service).

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createResolver, modelLoads } from "./modelserver";
import { createQueue } from "./queue";
import { dataDir, dataPath, projectsRootOf, repoRoot, stackRaw } from "../stack/paths";
import { readStack } from "../stack/stack";

const here = import.meta.dir;
const cfgFile = join(here, "dashboard.json");
const stackPorts = readStack(join(repoRoot(), "stack.json")).stack?.ports;
// Roots: stack.json's projectsRoot, as the dashboard (plan 2026-12-21-plodder-public-plan); none when unset.
const projectsRoot = projectsRootOf(stackRaw(), repoRoot());
const cfg = { roots: projectsRoot ? [projectsRoot] : [] as string[], opencode: `http://127.0.0.1:${stackPorts?.opencode ?? 4096}`, queuePort: 4099,
  stackJson: join(repoRoot(), "stack.json"), ...(existsSync(cfgFile) ? JSON.parse(readFileSync(cfgFile, "utf8")) : {}) };

let auth = "";
function authHeader(): string {
  if (auth) return auth;
  try {
    const svc = JSON.parse(readFileSync(join(homedir(), ".config", "opencode", "service.json"), "utf8"));
    if (svc?.password) auth = "Basic " + Buffer.from(`opencode:${svc.password}`).toString("base64");
  } catch { /* no service file yet */ }
  return auth;
}

/** A session is working while its last busy mark is newer than its last idle mark (same rule as the dashboard). */
const isBusy = (s: any) => (s?.time?.busy ?? 0) > (s?.time?.idle ?? 0);

let cached: { at: number; data: any[] } = { at: 0, data: [] };
async function sessions(): Promise<any[]> {
  if (Date.now() - cached.at < 4000) return cached.data;
  let data: any[] = [];
  try {
    const r = await fetch(`${cfg.opencode}/api/session?limit=500`, { headers: { Authorization: authHeader() }, signal: AbortSignal.timeout(5000) });
    if (r.ok) data = ((await r.json()) as any).data ?? [];
  } catch { /* OpenCode down: no sessions, the idle rule waits */ }
  cached = { at: Date.now(), data };
  return data;
}

// The model slot, sampled every 2 s: the Strata model from stack.json (modelserver.ts),
// so a Strata model at work is busy, not idle (the API key stays on this machine).
let slotBusy = false;
const server = createResolver(cfg);
async function sampleSlots() {
  try { slotBusy = !!(await server.slots())?.slots.some((x) => x.is_processing); } catch { slotBusy = false; }
}
/** The model stack.ps1 last brought up, by its log (as the dashboard names sessions' models); null when it cannot say. */
const lastLoaded = () => { try { return modelLoads(readFileSync(dataPath("logs", "llm-stack.log"), "utf8")).at(-1)?.name ?? null; } catch { return null; } };
const json = (x: unknown, status = 200) => new Response(JSON.stringify(x), { status, headers: { "Content-Type": "application/json" } });

type Queue = ReturnType<typeof createQueue>;
/** The queue's HTTP face, for the dashboard only (bound to 127.0.0.1). Exported for tests, with a fake queue. */
export const handler = (queue: Queue) => async (req: Request): Promise<Response> => {
  const url = new URL(req.url), p = url.pathname, q = (k: string) => url.searchParams.get(k) ?? "";
  if (req.method === "GET") {
    if (p === "/view") return json(queue.view());
    if (p === "/plan") { const md = queue.plan(q("id")); return md == null ? json({ error: "no plan" }, 404) : json({ markdown: md }); }
    if (p === "/log") return json({ log: queue.log(q("id")) });
    if (p === "/outputs") return json(queue.outputs(q("dir")));
    if (p === "/output") { const o = queue.output(q("id"), q("step")); return "text" in o ? json(o) : json({ error: o.error }, o.status); }
    if (p === "/job") { const j = queue.job(q("id")); return j ? json(j) : json({ error: "that job has started or is gone" }, 404); }
    if (p === "/chain") { const c = queue.chain(q("id")); return c ? json(c) : json({ error: "no such chain" }, 404); }
    return json({ error: "not found" }, 404);
  }
  if (req.method !== "POST") return json({ error: "method" }, 405);
  let body: any;
  try { body = await req.json(); } catch { return json({ error: "bad body" }, 400); }
  let err: string | null = null;
  if (p === "/add") { const t = queue.add(body?.task, String(body?.by ?? "")); if (typeof t === "string") err = t; else { queue.tick(); return json({ ok: true, task: t }); } }
  else if (p === "/edit") { const t = queue.edit(String(body?.id ?? ""), body?.task, String(body?.by ?? "")); if (typeof t === "string") err = t; else { queue.tick(); return json({ ok: true, task: t }); } }
  else if (p === "/cancel") err = await queue.cancel(String(body?.id ?? ""));
  else if (p === "/answer") err = queue.answer(String(body?.id ?? ""), body?.answers ?? {});
  else if (p === "/message") err = queue.message(String(body?.id ?? ""), body?.text);
  else if (p === "/approve") err = queue.approve(String(body?.id ?? ""), body?.note);
  else if (p === "/retry") err = queue.retry(String(body?.id ?? ""));
  else if (p === "/pause") queue.pause(!!body?.paused);
  else if (p === "/stop") err = await queue.stop();
  else if (p === "/restart") { const t = queue.restart(String(body?.id ?? "")); if (typeof t === "string") err = t; else { queue.tick(); return json({ ok: true, task: t }); } }
  else if (p === "/stack") err = await queue.stack(body?.action, body?.model, body?.name);   // plan 2026-12-19-plodder-model-controls
  else return json({ error: "unknown action" }, 404);
  return err ? json({ error: err }, 400) : json({ ok: true });
};

if (import.meta.main) {
  setInterval(sampleSlots, 2000);
  sampleSlots();
  const queue = createQueue({ harnessDir: repoRoot(), dataDir: dataDir(), roots: cfg.roots, opencode: cfg.opencode, authHeader, sessions, isBusy, slotBusy: () => slotBusy, lastLoaded });
  Bun.serve({ hostname: "127.0.0.1", port: cfg.queuePort, fetch: handler(queue) });
  console.log(`${new Date().toISOString()} queue service on 127.0.0.1:${cfg.queuePort}`);
}
