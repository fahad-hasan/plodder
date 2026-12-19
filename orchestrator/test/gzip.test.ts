import { describe, expect, test } from "bun:test";
import { gunzipSync } from "node:zlib";
import { compress } from "../../dashboard/gzip";

// Dashboard responses gzipped for browsers that accept it (plan 2026-12-19-dashboard-performance step 1): /api/now
// alone was 172 KB per 15 s poll over Tailscale on a phone.
const req = (enc = "gzip, deflate, br") => new Request("http://x/api/now", { headers: { "accept-encoding": enc } });
const big = JSON.stringify({ tasks: Array.from({ length: 200 }, (_, i) => ({ id: i, text: "Add more detail to the mountains ".repeat(5) })) });
const jsonRes = (body = big) => new Response(body, { headers: { "content-type": "application/json", "cache-control": "no-store" } });

describe("compress", () => {
  test("a large JSON answer is gzipped and reads back the same", async () => {
    const r = (await compress(req(), jsonRes()))!;
    expect(r.headers.get("content-encoding")).toBe("gzip");
    expect(r.headers.get("vary")).toContain("accept-encoding");
    expect(r.headers.get("cache-control")).toBe("no-store");
    expect(r.headers.get("content-type")).toBe("application/json");
    const raw = new Uint8Array(await r.arrayBuffer());
    expect(raw.length).toBeLessThan(big.length / 4);
    expect(gunzipSync(raw).toString()).toBe(big);
  });
  test("HTML and JavaScript too, keeping the status", async () => {
    for (const type of ["text/html; charset=utf-8", "text/javascript"]) {
      const r = (await compress(req(), new Response("<p>" + "x".repeat(5000), { status: 201, headers: { "content-type": type } })))!;
      expect(r.headers.get("content-encoding")).toBe("gzip");
      expect(r.status).toBe(201);
    }
  });
  test("left alone: no gzip in accept-encoding, small bodies, pictures, already encoded, no body", async () => {
    expect((await compress(req("identity"), jsonRes()))!.headers.get("content-encoding")).toBeNull();
    expect((await compress(req(), jsonRes('{"ok":true}')))!.headers.get("content-encoding")).toBeNull();
    expect((await compress(req(), new Response(new Uint8Array(5000), { headers: { "content-type": "image/png" } })))!.headers.get("content-encoding")).toBeNull();
    expect((await compress(req(), new Response(big, { headers: { "content-type": "application/json", "content-encoding": "br" } })))!.headers.get("content-encoding")).toBe("br");
    expect((await compress(req(), new Response(null, { status: 204 })))!.status).toBe(204);
    expect(await compress(req(), undefined)).toBeUndefined();
  });
  test("a HEAD request gets headers only", async () => {
    const r = (await compress(new Request("http://x/", { method: "HEAD", headers: { "accept-encoding": "gzip" } }), jsonRes()))!;
    expect(r.headers.get("content-encoding")).toBeNull();
  });
});
