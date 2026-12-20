// Minimal client for the opencode v2 server API (opencode serve / opencode service).
// Only what the orchestrator needs: create a session for a directory and agent, send a prompt,
// wait until the session is idle, and read back the assistant's final text and token use.

import { readFileSync } from "node:fs";
import { parseModelRef } from "../../stack/opencode";
import { join } from "node:path";
import { homedir } from "node:os";
import { checkReport, checkShots, type Finding, type ShotView } from "./chainlogic";

export interface Session { id: string }
// inputTokens sums every step's prompt (each step re-reads the conversation, so it overstates the work);
// contextTokens is the largest prompt one step saw: the number that matters for the 64k window.
export interface Turn {
  text: string; finish?: string; inputTokens: number; outputTokens: number; reasoningTokens: number; toolCalls: number; contextTokens?: number;
  error?: { type: string; message: string };   // the turn's last step ended with this error
  overflow?: boolean;                          // ... and it was the context window filling up
  lastContext?: number;                        // the last step's prompt (input + cache read) plus its output: what the
                                               // session carries into its next turn
  compacted?: boolean;                         // OpenCode compacted the session during this turn
  endedBare?: boolean;                         // the newest message holds neither text nor a tool call (reasoning only:
                                               // a tool call written inside the reasoning ends the turn unfinished)
  tools?: ToolCall[];                          // the turn's tool calls, oldest first
  report?: Finding[];                          // the findings of the turn's last completed harness_report call
                                               // (plan 2026-12-17-review-report-tool)
  shots?: ShotView[];                          // the views of the turn's last completed harness_take_shots call
                                               // (plan 2026-12-20-visual-review-take-shots)
}
/** One tool call: its name, the file it names (read, edit, write) and when it started (ms). */
export interface ToolCall { name: string; path?: string; at?: number }

/** Tools that change files. Shell commands can too, but those are not tracked. */
export const WRITE_TOOLS = /^(edit|write|patch|apply_patch|multiedit|multi_edit|create)$/i;

/** A full context window, from OpenCode's error type or the provider's wording (llama.cpp: "exceeds the available
 *  context size"). With OpenCode's automatic compaction off, this is how a turn ends when the context fills. */
export function isOverflow(err?: { type?: string; message?: string }): boolean {
  if (!err) return false;
  if (/overflow/i.test(err.type ?? "")) return true;
  return /invalid-request/i.test(err.type ?? "") &&
    /context (size|length|window)|exceeds? .*context|too long|too many tokens|maximum context/i.test(err.message ?? "");
}

export interface Backend {
  /** model: "provider/model" to run the session on instead of the agent's own (an effort entry of the local model). */
  createSession(directory: string, agent: string, title: string, model?: string): Promise<Session>;
  prompt(session: Session, text: string): Promise<void>;
  wait(session: Session, timeoutMs: number): Promise<void>;
  lastTurn(session: Session): Promise<Turn>;
  interrupt(session: Session): Promise<void>;
  /** Summarize the session's history before its next model call (OpenCode's compaction, started by the harness). */
  compact?(session: Session): Promise<void>;
  /** Waits up to `ms` for the session to go idle, without interrupting it: true when idle. Lets the harness watch a
   *  turn in progress (the watchdog) instead of blocking on wait() for up to ten minutes. */
  poll?(session: Session, ms: number): Promise<boolean>;
  /** The session's newest `limit` messages, newest first (the chain runner counts a turn's steps with it). */
  messages?(session: Session, limit: number): Promise<any[]>;
}

function serviceAuth(): string {
  if (process.env.OPENCODE_PASSWORD) return "Basic " + btoa(`opencode:${process.env.OPENCODE_PASSWORD}`);
  const svc = JSON.parse(readFileSync(join(homedir(), ".config", "opencode", "service.json"), "utf8"));
  return "Basic " + btoa(`opencode:${svc.password}`);
}

/** A tool part from OpenCode's message API: {type: "tool", name, state: {input: {path, ...}}, time: {created}}. */
/** The findings of the last completed harness_report call among one message's parts, if any is valid. */
export function reportOf(parts: any[]): Finding[] | undefined {
  const reps = parts.filter((p) => p?.type === "tool" && /^harness[_.]report$/.test(String(p?.name ?? p?.tool ?? "")) && (p?.state?.status ?? "completed") === "completed")
    .map((p) => checkReport(p?.state?.input ?? p?.input)).filter((r): r is { findings: Finding[] } => "findings" in r);
  return reps.at(-1)?.findings;
}

/** The views of the last completed harness_take_shots call among one message's parts, if any is valid. */
export function shotsOf(parts: any[]): ShotView[] | undefined {
  const reqs = parts.filter((p) => p?.type === "tool" && /^harness[_.]take_shots$/.test(String(p?.name ?? p?.tool ?? "")) && (p?.state?.status ?? "completed") === "completed")
    .map((p) => checkShots(p?.state?.input ?? p?.input)).filter((r): r is { views: ShotView[] } => "views" in r);
  return reqs.at(-1)?.views;
}

export function toolCall(p: any): ToolCall {
  const input = p?.state?.input ?? p?.input ?? {};
  const path = input.path ?? input.filePath ?? input.file_path ?? input.filename;
  return { name: String(p?.name ?? p?.tool ?? ""), ...(typeof path === "string" ? { path } : {}), ...(typeof p?.time?.created === "number" ? { at: p.time.created } : {}) };
}

export class OpencodeClient implements Backend {
  private auth = serviceAuth();
  /** Sessions with a prompt in flight, so a stopped run can interrupt them instead of leaving them running. */
  readonly busy = new Set<string>();

  async interruptAll(): Promise<void> {
    await Promise.all([...this.busy].map((id) => this.interrupt({ id }).catch(() => {})));
  }
  constructor(private base = process.env.OPENCODE_URL ?? "http://127.0.0.1:4096") {}

  private async call(method: string, path: string, body?: unknown, timeoutMs = 60_000): Promise<any> {
    const res = await fetch(this.base + path, {
      method,
      headers: { Authorization: this.auth, "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (res.status === 204) return null;
    const text = await res.text();
    if (!res.ok) throw new Error(`${method} ${path} -> ${res.status}: ${text.slice(0, 300)}`);
    return text ? JSON.parse(text) : null;
  }

  /** Waits (up to timeoutMs) until every MCP server OpenCode runs for this folder has settled: after a restart the first
   *  session in a folder was prompted before the folder's harness tool server connected, so it had no harness tools
   *  (plan 2026-12-17-review-report-tool). A folder OpenCode has not opened yet lists no servers for ~0.2 s, then
   *  "pending", then "connected" (seen live), so an empty list counts as not ready until it has stayed empty for
   *  emptyMs (then there are none). An unreadable list or the deadline just lets the session go ahead. */
  async mcpReady(directory: string, timeoutMs = 10_000, stepMs = 100, emptyMs = 2_000): Promise<void> {
    const settled = new Set(["connected", "failed", "disabled", "needs_auth", "needs_client_registration"]);
    const t0 = Date.now(), deadline = t0 + timeoutMs;
    while (true) {
      let list: any[];
      try { list = (await this.call("GET", `/api/mcp?${encodeURIComponent("location[directory]")}=${encodeURIComponent(directory)}`, undefined, 5_000))?.data ?? []; }
      catch { return; }
      if (list.length ? list.every((m) => settled.has(String(m?.status?.status ?? m?.status ?? ""))) : Date.now() - t0 >= emptyMs) return;
      if (Date.now() + stepMs > deadline) return;
      await new Promise((r) => setTimeout(r, stepMs));
    }
  }

  async createSession(directory: string, agent: string, title: string, model?: string): Promise<Session> {
    await this.mcpReady(directory);
    const ref = model ? parseModelRef(model) : undefined;   // "strata/local#low": the variant goes as model.variant
    const r = await this.call("POST", "/api/session", { title, agent, location: { directory }, ...(ref ? { model: ref } : {}) });
    return { id: r.data.id };
  }

  async prompt(s: Session, text: string): Promise<void> {
    this.busy.add(s.id);
    await this.call("POST", `/api/session/${s.id}/prompt`, { text });
  }

  async wait(s: Session, timeoutMs: number): Promise<void> {
    // The wait endpoint returns 204 once the session is idle. Long generations can outlast one
    // HTTP request, so retry until our own deadline.
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      try {
        await this.call("POST", `/api/experimental/session/${s.id}/wait`, undefined, Math.min(600_000, deadline - Date.now()));
        this.busy.delete(s.id);
        return;
      } catch (e: any) {
        if (e?.name !== "TimeoutError" && !/timed? ?out|503/i.test(String(e?.message))) throw e;
      }
    }
    await this.interrupt(s).catch(() => {});
    throw new Error(`session ${s.id} did not finish within ${Math.round(timeoutMs / 1000)} s`);
  }

  /** The session's newest `limit` messages, newest first, as OpenCode returns them (the chain runner reads them). */
  async messages(s: Session, limit: number): Promise<any[]> {
    const r = await this.call("GET", `/api/session/${s.id}/message?order=desc&limit=${limit}`);
    return r?.data ?? [];
  }

  async lastTurn(s: Session): Promise<Turn> {
    // All messages since the last user prompt: the final assistant text, plus totals for the turn.
    const msgs = await this.messages(s, 200);
    let text = "", finish: string | undefined, inT = 0, outT = 0, reasonT = 0, tools = 0, ctx = 0;
    let error: { type: string; message: string } | undefined, first = true, lastContext = 0, compacted = false, endedBare = false;
    const calls: ToolCall[] = [];
    let report: Finding[] | undefined, shots: ShotView[] | undefined;
    for (const m of msgs) {
      if (m.type === "user") break;
      if (m.type === "compaction") { compacted = true; continue; }
      if (m.type !== "assistant") continue;
      if (first) {
        first = false;
        if (m.finish === "error" && m.error) error = { type: String(m.error.type ?? ""), message: String(m.error.message ?? "") };
        lastContext = (m.tokens?.input ?? 0) + (m.tokens?.cache?.read ?? 0) + (m.tokens?.output ?? 0);
        endedBare = !error && !(m.content ?? []).some((p: any) => p.type === "tool" || (p.type === "text" && String(p.text ?? "").trim()));
      }
      const parts: any[] = m.content ?? [];
      const mine = parts.filter((p) => p.type === "tool").map(toolCall);
      if (!report) report = reportOf(parts);
      if (!shots) shots = shotsOf(parts);
      calls.unshift(...mine);              // messages come newest first; parts within one are in order
      if (!text) {
        const t = parts.filter((p) => p.type === "text").map((p) => p.text).join("\n").trim();
        if (t) { text = t; finish = m.finish; }
      }
      tools += parts.filter((p) => p.type === "tool").length;
      inT += m.tokens?.input ?? 0;
      ctx = Math.max(ctx, (m.tokens?.input ?? 0) + (m.tokens?.cache?.read ?? 0));
      outT += m.tokens?.output ?? 0;
      reasonT += m.tokens?.reasoning ?? 0;
    }
    return { text, finish: error ? "error" : finish, inputTokens: inT, outputTokens: outT, reasoningTokens: reasonT, toolCalls: tools, contextTokens: ctx,
      lastContext, compacted, tools: calls, ...(report ? { report } : {}), ...(shots ? { shots } : {}), ...(endedBare ? { endedBare } : {}), ...(error ? { error, overflow: isOverflow(error) } : {}) };
  }

  async poll(s: Session, ms: number): Promise<boolean> {
    try {
      await this.call("POST", `/api/experimental/session/${s.id}/wait`, undefined, Math.max(1_000, ms));
      this.busy.delete(s.id);
      return true;
    } catch (e: any) {
      if (e?.name === "TimeoutError" || /timed? ?out|503/i.test(String(e?.message))) return false;
      throw e;
    }
  }

  async compact(s: Session): Promise<void> {
    await this.call("POST", `/api/session/${s.id}/compact`, { delivery: "steer" });
  }

  async interrupt(s: Session): Promise<void> {
    await this.call("POST", `/api/session/${s.id}/interrupt`, {});
  }
}
