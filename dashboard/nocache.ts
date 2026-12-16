// No-cache proxy in front of a project server (plan 2026-12-16-servers-no-cache). Tailscale Serve and Share point here,
// so a browser never keeps an old copy of a project's files across a Coder's changes, whatever server the project runs.
// Every response gets Cache-Control: no-store, without ETag or Last-Modified; status, body and redirects pass as they
// are, and WebSocket upgrades (a dev server's live reload) are bridged to the project server.
// Run: bun nocache.ts <listen port> <target, e.g. http://127.0.0.1:5101>
import type { Server, ServerWebSocket } from "bun";

type Pipe = { path: string; protocols: string | null; up?: WebSocket; queue: (string | Buffer)[] };

export function startNoCacheProxy(listen: number, target: string): Server<Pipe> {
  const base = new URL(target);
  return Bun.serve<Pipe, never>({
    port: listen,
    hostname: "127.0.0.1",
    async fetch(req, server) {
      const url = new URL(req.url);
      if (req.headers.get("upgrade")?.toLowerCase() === "websocket") {
        const ok = server.upgrade(req, { data: { path: url.pathname + url.search, protocols: req.headers.get("sec-websocket-protocol"), queue: [] } });
        return ok ? undefined : new Response("websocket upgrade failed", { status: 400 });
      }
      const headers = new Headers(req.headers);
      headers.delete("host");
      headers.delete("if-none-match");
      headers.delete("if-modified-since");
      let res: Response;
      try {
        res = await fetch(new URL(url.pathname + url.search, base), {
          method: req.method, headers, body: ["GET", "HEAD"].includes(req.method) ? undefined : await req.arrayBuffer(),
          redirect: "manual", decompress: false,
        } as RequestInit);
      } catch (e) {
        return new Response(`the project server at ${target} did not answer: ${(e as Error).message}`, { status: 502, headers: { "Cache-Control": "no-store" } });
      }
      const out = new Headers(res.headers);
      out.set("Cache-Control", "no-store");
      out.delete("etag");
      out.delete("last-modified");
      out.delete("expires");
      return new Response(res.body, { status: res.status, statusText: res.statusText, headers: out });
    },
    websocket: {
      open(ws: ServerWebSocket<Pipe>) {
        const u = new URL(ws.data.path, base);
        u.protocol = base.protocol === "https:" ? "wss:" : "ws:";
        const up = ws.data.protocols ? new WebSocket(u, ws.data.protocols.split(",").map((p) => p.trim())) : new WebSocket(u);
        up.binaryType = "arraybuffer";
        ws.data.up = up;
        up.onopen = () => { for (const m of ws.data.queue.splice(0)) up.send(m); };
        up.onmessage = (e) => ws.send(typeof e.data === "string" ? e.data : new Uint8Array(e.data as ArrayBuffer));
        up.onclose = () => ws.close();
        up.onerror = () => ws.close();
      },
      message(ws: ServerWebSocket<Pipe>, m) {
        const up = ws.data.up;
        if (up && up.readyState === WebSocket.OPEN) up.send(m); else ws.data.queue.push(m);
      },
      close(ws: ServerWebSocket<Pipe>) { ws.data.up?.close(); },
    },
  });
}

if (import.meta.main) {
  const [listen, target] = process.argv.slice(2);
  if (!Number(listen) || !target) { console.error("usage: bun nocache.ts <listen port> <target url>"); process.exit(2); }
  const s = startNoCacheProxy(Number(listen), target);
  console.log(`[nocache] 127.0.0.1:${s.port} -> ${target}`);
}
