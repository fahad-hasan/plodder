// Gzip for dashboard responses (plan 2026-12-19-dashboard-performance step 1): the phone polls /api/now (172 KB of
// JSON) every 15 s over Tailscale, and nothing was compressed. Text kinds only, over 1 KB, when the browser says it
// takes gzip; pictures, already-encoded bodies, empty bodies and HEAD requests pass as they are.
const TEXT = /^(application\/(json|javascript|manifest\+json)|text\/|image\/svg\+xml)/;

export async function compress(req: Request, res: Response | undefined): Promise<Response | undefined> {
  if (!res || !res.body || req.method === "HEAD") return res;
  if (!/\bgzip\b/.test(req.headers.get("accept-encoding") ?? "")) return res;
  if (res.headers.get("content-encoding") || !TEXT.test(res.headers.get("content-type") ?? "")) return res;
  const body = new Uint8Array(await res.arrayBuffer());
  const headers = new Headers(res.headers);
  if (body.length < 1024) return new Response(body, { status: res.status, statusText: res.statusText, headers });
  headers.set("content-encoding", "gzip");
  headers.append("vary", "accept-encoding");
  headers.delete("content-length");
  return new Response(Bun.gzipSync(body, { level: 6 }), { status: res.status, statusText: res.statusText, headers });
}
