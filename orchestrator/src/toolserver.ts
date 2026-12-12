// The harness tool server (plan harness-v3 Part B, step 4): MCP over stdio, written by hand (newline-delimited
// JSON-RPC 2.0; no SDK). OpenCode starts it from opencode.json's mcp.servers.harness (apply-config.ps1):
//   opencode.exe run <this file>   with BUN_BE_BUN=1 (Bun is built into opencode.exe) and HARNESS_POINTER set.
// Methods: initialize, notifications/initialized, tools/list, tools/call, ping. OpenCode 2.4.3 first tries
// `server/discover` (protocol 2026-07-28) and falls back to initialize on "method not found" (spike, 2026-12-07).
// The calling session arrives in tools/call's _meta["ai.opencode/sessionID"].

import { TOOLS, callTool, type ToolContext } from "./tools";
import { defaultPointerFile } from "./checks";

export const SERVER_INFO = { name: "harness", version: "3.0.0" };
const SUPPORTED = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];

type Msg = { jsonrpc?: string; id?: number | string | null; method?: string; params?: any };

/** Handles one JSON-RPC message; returns the reply, or null for a notification. */
export async function handle(m: Msg, ctx: Omit<ToolContext, "session">, signal?: AbortSignal): Promise<object | null> {
  const reply = (result: unknown) => ({ jsonrpc: "2.0", id: m.id, result });
  const error = (code: number, message: string) => ({ jsonrpc: "2.0", id: m.id ?? null, error: { code, message } });
  if (m.id === undefined || m.id === null) return null;                     // a notification: nothing to answer
  switch (m.method) {
    case "initialize": {
      const asked = m.params?.protocolVersion;
      return reply({ protocolVersion: SUPPORTED.includes(asked) ? asked : SUPPORTED[0], capabilities: { tools: { listChanged: false } }, serverInfo: SERVER_INFO,
        instructions: "Tools for the harness run going on now: they make the same checks the harness makes." });
    }
    case "ping": return reply({});
    case "tools/list": return reply({ tools: TOOLS });
    case "tools/call": {
      const name = m.params?.name;
      if (typeof name !== "string" || !TOOLS.some((t) => t.name === name)) return error(-32602, `unknown tool: ${name}`);
      const session = m.params?._meta?.["ai.opencode/sessionID"];
      const r = await callTool(name, m.params?.arguments ?? {}, { ...ctx, session: typeof session === "string" ? session : undefined, signal });
      return reply({ content: [{ type: "text", text: r.text }], isError: !!r.isError });
    }
    default: return error(-32601, `method not found: ${m.method}`);
  }
}

/** Reads JSON-RPC lines from stdin and writes replies to stdout. Calls run one after another, in order (OpenCode sends
 *  one message's calls at once; checkpoints and task lists are safer one at a time). notifications/cancelled aborts
 *  the named call: its commands, build and probe are killed, and a cancelled checkpoint saves nothing. */
export function serve(ctx: Omit<ToolContext, "session"> = { pointerFile: defaultPointerFile() }) {
  let buf = "", chain: Promise<void> = Promise.resolve();
  const live = new Map<string, AbortController>();
  const send = (o: object) => process.stdout.write(JSON.stringify(o) + "\n");
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (d: string) => {
    buf += d;
    for (let i = buf.indexOf("\n"); i >= 0; i = buf.indexOf("\n")) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line) continue;
      let m: Msg;
      try { m = JSON.parse(line); } catch { send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } }); continue; }
      if (m.method === "notifications/cancelled") { live.get(String(m.params?.requestId))?.abort(); continue; }
      const ac = new AbortController(), key = String(m.id);
      if (m.id !== undefined && m.id !== null) live.set(key, ac);
      chain = chain.then(async () => {
        const r = ac.signal.aborted ? null : await handle(m, ctx, ac.signal).catch((e) => ({ jsonrpc: "2.0", id: m.id ?? null, error: { code: -32603, message: String(e?.message ?? e) } }));
        live.delete(key);
        if (r && !ac.signal.aborted) send(r);                 // MCP: no reply to a cancelled request
      });
    }
  });
  process.stdin.on("end", () => { chain.then(() => process.exit(0)); });
}

if (import.meta.main) serve();
