// A fake OpenCode server for the chain dry run (plan 2026-12-12-agent-chains, Task 8a). It serves the routes
// OpencodeClient (src/opencode.ts), the queue (dashboard/queue.ts) and the dashboard (dashboard/server.ts) call:
//   POST /api/session                           create {title, agent, location: {directory}} -> {data: {id}}
//   POST /api/session/<id>/prompt               {text}: the reply is scripted per agent id and lands after a delay
//   POST /api/experimental/session/<id>/wait    204 once the session is idle (503 after 20 s, the client retries)
//   GET  /api/session/<id>/message              ?order=desc|asc&limit=N -> {data: messages}
//   GET  /api/session                           ?limit&directory -> {data: sessions} (time.busy / time.idle marks)
//   POST /api/session/<id>/interrupt, /compact  recorded; an interrupt ends the turn in flight
//   GET  /api/agent                             {data: []}
//   GET  /api/model                             ?location[directory] -> {data: models with limit.context} (`models`)
// plus /_fake/behave (POST: a stalling Coder now works) and /_fake/state (GET: sessions, prompts, calls) for the UI run.
// Every call is recorded. Replies come from `script` (tests) or the default script, which reads directives in the
// session's first prompt: `dry:<agent id>=<value>`, e.g. `dry:judge-deepseek=2` (two findings), `dry:judge-local=nonotes`
// (a reply with no findings and no `none`), `dry:coder-local=stall` (empty turns that change nothing until /_fake/behave).
// Models come from the agent id through opencode/agents.json, so each session records the model its agent runs on;
// cloud models cost a fixed amount per assistant message (binary fractions, so sums are exact).

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export interface Reply {
  text?: string;                       // the final assistant text ("" = an empty turn)
  steps?: number;                      // assistant messages in the turn (default 2: a read tool call, then the text)
  write?: Record<string, string>;      // files written into the session's directory (relative paths)
  delayMs?: number;                    // when the turn ends (default 20 ms)
  hang?: boolean;                      // never ends until interrupted
  cost?: number;                       // cost per assistant message (default COST[model]); 0 = left for the price file
  error?: { type: string; message: string };   // the turn's last message ends with this error (finish "error", no text)
}
export interface PromptCall { session: string; title: string; agent: string; key: string; model: string; dir: string; text: string; turn: number; first: string }
export type Script = (c: PromptCall, fake: FakeOC) => Reply | undefined;
export interface FakeMessage { id: string; type: "user" | "assistant"; [k: string]: unknown }
export interface FakeSession {
  id: string; title: string; agent: string; key: string; model: string; providerID: string; modelID: string; known: boolean;
  modelRef?: string;   // the model the session was created on, "providerID/id", when the request named one (an effort entry)
  dir: string; created: number; updated: number; busy?: number; idle?: number;
  messages: FakeMessage[]; prompts: string[]; interrupts: number; compacts: number;
  pending?: ReturnType<typeof setTimeout> | "hang"; waiters: (() => void)[];
}
export interface FakeCall { at: number; method: string; path: string; body?: any; authorized: boolean }

const REGISTRY = JSON.parse(readFileSync(join(import.meta.dir, "..", "..", "opencode", "agents.json"), "utf8"));
/** USD per assistant message, by model key. */
export const COST: Record<string, number> = { local: 0, opus: 0.25, deepseek: 0.0625 };

/** `<key>-<model>` -> the agent's key, model key, and the provider/model id OpenCode would use for it. */
export function resolveAgent(id: string): { key: string; model: string; providerID: string; modelID: string; known: boolean } {
  const m = /^(.*)-(local|opus|deepseek)$/.exec(id);
  const a = m && REGISTRY.agents.find((x: any) => x.key === m[1]);
  if (!m || !a || !a.models?.[m[2]]) return { key: id, model: "", providerID: "", modelID: "", known: false };
  const over = a.models[m[2]].id ?? REGISTRY.models[m[2]]?.id;
  const [providerID, modelID] = m[2] === "local" ? ["llama", "local-coder"] : String(over ?? `${m[2]}/${m[2]}`).split("/");
  return { key: m[1], model: m[2], providerID, modelID, known: true };
}

/** `dry:<agent id>=<value>` directives in a text. */
export function directives(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of text.matchAll(/\bdry:([a-z-]+)=([\w-]+)/g)) out[m[1]] = m[2];
  return out;
}

/** The default script: Coders write a file and say what they did, reviewers reply with a NOTES block. */
export function defaultReply(c: PromptCall, fake: FakeOC): Reply {
  const v = directives(c.first)[c.agent];
  if (c.key === "coder" || c.key === "task-coder") {
    if (v === "stall" && !fake.behave) return { text: "" };
    const f = `src/${c.agent}-${c.session}-${c.turn}.txt`;
    return { text: `Done (${c.agent} turn ${c.turn}): wrote ${f}.`, write: { [f]: `turn ${c.turn}\n` }, ...(v === "slow" ? { delayMs: 12_000 } : {}) };
  }
  if (c.key === "judge" || c.key === "quick-review" || c.key === "visual-review") {
    if (v === "nonotes") return { text: "I read the code and it looks fine to me." };
    const n = Number(v ?? 0) || 0;
    const lines = Array.from({ length: n }, (_, k) => `- [${k % 2 ? "major" : "critical"}] ${c.agent} finding ${k + 1}: something is broken in src/app.js`);
    return { text: `Review by ${c.agent}.\n\nNOTES\n${n ? lines.join("\n") : "none"}` };
  }
  if (c.key === "planner") return { text: `Plan written by ${c.agent}.` };
  return { text: `Answer from ${c.agent}: 42.` };
}

export class FakeOC {
  readonly sessions = new Map<string, FakeSession>();
  readonly calls: FakeCall[] = [];
  script?: Script;
  /** Folder ("" without one) -> "provider/model" -> context limit (GET /api/model); null: the folder is gone (404). */
  models: Record<string, Record<string, number> | null> = {};
  behave = false;
  private server: ReturnType<typeof Bun.serve>;
  private seq = 0;
  private last = 0;
  constructor(readonly password: string, port = 0) {
    this.server = Bun.serve({ hostname: "127.0.0.1", port, idleTimeout: 60, fetch: (req) => this.handle(req) });
  }
  get port(): number { return this.server.port!; }
  get url(): string { return `http://127.0.0.1:${this.port}`; }
  stop() { for (const s of this.sessions.values()) if (s.pending && s.pending !== "hang") clearTimeout(s.pending); this.server.stop(true); }

  /** A strictly increasing clock, so an idle mark is always newer than the busy mark before it. */
  private now(): number { this.last = Math.max(Date.now(), this.last + 1); return this.last; }
  private id(p: string) { return `${p}_${(++this.seq).toString().padStart(4, "0")}`; }

  /** Sessions in a project folder, oldest first. */
  inDir(dir: string): FakeSession[] { return [...this.sessions.values()].filter((s) => s.dir === dir).sort((a, b) => a.created - b.created); }
  /** Cloud cost of a session: the sum of its assistant messages' cost. */
  costOf(id: string): number { return (this.sessions.get(id)?.messages ?? []).reduce((a, m: any) => a + (m.cost ?? 0), 0); }

  private async handle(req: Request): Promise<Response> {
    const url = new URL(req.url), p = url.pathname;
    let body: any;
    if (req.method === "POST") { const t = await req.text(); try { body = t ? JSON.parse(t) : undefined; } catch { body = t; } }
    const authorized = req.headers.get("authorization") === "Basic " + btoa(`opencode:${this.password}`);
    if (!p.startsWith("/_fake/")) this.calls.push({ at: Date.now(), method: req.method, path: p + url.search, body, authorized });
    const json = (x: unknown, status = 200) => new Response(JSON.stringify(x), { status, headers: { "content-type": "application/json" } });
    if (p === "/_fake/behave" && req.method === "POST") { this.behave = true; return json({ ok: true }); }
    if (p === "/_fake/state") return json({ behave: this.behave, calls: this.calls.length, sessions: [...this.sessions.values()].map(({ pending, waiters, messages, ...s }) => ({ ...s, cost: this.costOf(s.id), messages: messages.length })) });
    if (!authorized) return json({ error: "unauthorized" }, 401);

    if (p === "/api/session" && req.method === "POST") {
      const r = resolveAgent(String(body?.agent ?? ""));
      const t = this.now();
      const s: FakeSession = { id: this.id("ses"), title: String(body?.title ?? ""), agent: String(body?.agent ?? ""), ...r, dir: String(body?.location?.directory ?? ""),
        created: t, updated: t, messages: [], prompts: [], interrupts: 0, compacts: 0, waiters: [],
        ...(body?.model ? { modelRef: `${body.model.providerID}/${body.model.id}` } : {}) };
      this.sessions.set(s.id, s);
      return json({ data: { id: s.id } });
    }
    if (p === "/api/session" && req.method === "GET") {
      const dir = url.searchParams.get("directory");
      const list = [...this.sessions.values()].filter((s) => !dir || s.dir === dir).sort((a, b) => b.updated - a.updated)
        .map((s) => ({ id: s.id, title: s.title, agent: s.agent, location: { directory: s.dir }, time: { created: s.created, updated: s.updated, ...(s.busy ? { busy: s.busy } : {}), ...(s.idle ? { idle: s.idle } : {}) } }));
      return json({ data: list.slice(0, Number(url.searchParams.get("limit") ?? 500)) });
    }
    if (p === "/api/agent") return json({ data: [] });
    // Models per folder, as OpenCode answers: a folder's own opencode.json only counts with location[directory].
    if (p === "/api/model" && this.models[url.searchParams.get("location[directory]") ?? ""] === null) return json({ _tag: "LocationNotFoundError" }, 404);
    if (p === "/api/model") return json({ data: Object.entries(this.models[url.searchParams.get("location[directory]") ?? ""] ?? {}).map(([k, context]) => ({ providerID: k.split("/")[0], id: k.split("/").slice(1).join("/"), limit: { context } })) });
    const m = /^\/api\/(experimental\/)?session\/([^/]+)\/(prompt|wait|message|interrupt|compact)$/.exec(p);
    const s = m ? this.sessions.get(m[2]) : undefined;
    if (!m || !s) return json({ error: "not found" }, 404);
    const action = m[3];
    if (action === "prompt") { this.prompt(s, String(body?.text ?? "")); return new Response(null, { status: 204 }); }
    if (action === "wait") {
      if (!s.pending) return new Response(null, { status: 204 });
      const done = await new Promise<boolean>((res) => { const t = setTimeout(() => res(false), 20_000); s.waiters.push(() => { clearTimeout(t); res(true); }); });
      return done ? new Response(null, { status: 204 }) : json({ error: "timed out" }, 503);
    }
    if (action === "message") {
      const desc = url.searchParams.get("order") === "desc";
      const list = desc ? [...s.messages].reverse() : s.messages;
      return json({ data: list.slice(0, Number(url.searchParams.get("limit") ?? 200)) });
    }
    if (action === "interrupt") {
      s.interrupts++;
      if (s.pending) {
        if (s.pending !== "hang") clearTimeout(s.pending);
        const t = this.now();
        s.messages.push({ id: this.id("msg"), type: "assistant", finish: "error", error: { type: "MessageAbortedError", message: "aborted" }, model: { providerID: s.providerID, id: s.modelID }, tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }, cost: 0, time: { created: t, completed: t }, content: [] });
        this.settle(s);
      }
      return json({ ok: true });
    }
    s.compacts++;
    return json({ ok: true });
  }

  private prompt(s: FakeSession, text: string) {
    s.prompts.push(text);
    const t = this.now();
    s.messages.push({ id: this.id("msg"), type: "user", time: { created: t }, content: [{ type: "text", text }] });
    s.busy = t; s.updated = t;
    const call: PromptCall = { session: s.id, title: s.title, agent: s.agent, key: s.key, model: s.model, dir: s.dir, text, turn: s.prompts.length, first: s.prompts[0] };
    const r = this.script?.(call, this) ?? defaultReply(call, this);
    if (r.hang) { s.pending = "hang"; return; }
    s.pending = setTimeout(() => this.finish(s, r), r.delayMs ?? 20);
  }

  private finish(s: FakeSession, r: Reply) {
    for (const [rel, text] of Object.entries(r.write ?? {})) { const f = join(s.dir, rel); mkdirSync(dirname(f), { recursive: true }); writeFileSync(f, text); }
    const n = Math.max(1, r.steps ?? 2);
    for (let k = 0; k < n; k++) {
      const t = this.now(), last = k === n - 1;
      const content = last ? (r.text && !r.error ? [{ type: "text", text: r.text }] : []) : [{ type: "tool", name: "read", state: { status: "completed", input: { filePath: join(s.dir, "src", "app.js") }, content: "..." }, time: { created: t } }];
      const end = last && r.error ? { finish: "error", error: r.error } : { finish: last ? "stop" : "tool-calls" };
      s.messages.push({ id: this.id("msg"), type: "assistant", ...end, model: { providerID: s.providerID, id: s.modelID },
        tokens: { input: 1000, output: 100, reasoning: 20, cache: { read: 500, write: 0 } }, cost: r.cost ?? COST[s.model] ?? 0,
        time: { created: t, firstToken: t, streamed: t, completed: t }, content });
    }
    this.settle(s);
  }

  private settle(s: FakeSession) {
    s.pending = undefined;
    s.idle = this.now(); s.updated = s.idle;
    const w = s.waiters.splice(0);
    for (const f of w) f();
  }
}

export function startFakeOC(o: { password: string; port?: number; script?: Script }): FakeOC {
  const f = new FakeOC(o.password, o.port ?? 0);
  if (o.script) f.script = o.script;
  return f;
}
