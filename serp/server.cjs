// serp: local web search for the harness planner (and anything else on this PC), backed by the Brave Search API.
//   GET http://127.0.0.1:4098/search?q=<words>[&n=8][&format=json]  -> markdown list: title, URL, snippet
//   GET /health                                                     -> "ok" (or "no key")
// The API key comes from BRAVE_API_KEY (environment or the harness .env) and is never logged or returned. One request at a time, at least 1.1 s apart (free plan: 1 per second), results
// cached on disk for 24 h. Listens on 127.0.0.1 only.
const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const PORT = Number(process.env.SERP_PORT || 4098);
// Runtime data: PLODDER_DATA (start.ps1 sets it from stack/Paths.ps1), else the repo's data folder.
const DATA = process.env.PLODDER_DATA || path.join(__dirname, "..", "data");
const CACHE = path.join(DATA, "serp-cache");
const GAP_MS = 1100, CACHE_MS = 24 * 3600e3;
fs.mkdirSync(CACHE, { recursive: true });

// Key: BRAVE_API_KEY from the process environment, else from data\.env (readable only by the operator's account). Read on every search, so rotating the key needs no restart.
function apiKey() {
  if (process.env.BRAVE_API_KEY) return process.env.BRAVE_API_KEY.trim();
  try {
    const line = fs.readFileSync(path.join(DATA, ".env"), "utf8").split(/\r?\n/).find((l) => /^\s*BRAVE_API_KEY\s*=/.test(l));
    return line ? line.replace(/^\s*BRAVE_API_KEY\s*=\s*/, "").replace(/^["']|["']$/g, "").trim() : "";
  } catch { return ""; }
}

const clean = (s) => String(s || "").replace(/<[^>]+>/g, "").replace(/&amp;/g, "&").replace(/&#x27;|&#39;/g, "'").replace(/&quot;/g, '"').replace(/\s+/g, " ").trim();

async function brave(q, n) {
  const key = apiKey();
  if (!key) throw new Error("no Brave API key (brave.key missing)");
  const r = await fetch(`https://api.search.brave.com/res/v1/web/search?q=${encodeURIComponent(q)}&count=${n}`, {
    headers: { Accept: "application/json", "X-Subscription-Token": key },
    signal: AbortSignal.timeout(15000),
  });
  if (!r.ok) throw new Error(`Brave API HTTP ${r.status}: ${(await r.text().catch(() => "")).replace(/\s+/g, " ").slice(0, 300)}`);
  const j = await r.json();
  return (j.web?.results ?? []).map((x) => ({ title: clean(x.title), url: x.url, snippet: clean(x.description).slice(0, 320) })).filter((x) => x.title && /^https?:/.test(x.url));
}

let last = 0, chain = Promise.resolve();
function search(q, n) {
  const run = chain.then(async () => {
    const file = path.join(CACHE, crypto.createHash("sha1").update(`${q}|${n}`).digest("hex") + ".json");
    if (fs.existsSync(file) && Date.now() - fs.statSync(file).mtimeMs < CACHE_MS) return { ...JSON.parse(fs.readFileSync(file, "utf8")), cached: true };
    const wait = last + GAP_MS - Date.now();
    if (wait > 0) await new Promise((res) => setTimeout(res, wait));
    last = Date.now();
    const res = { engine: "brave", query: q, results: (await brave(q, n)).slice(0, n) };
    fs.writeFileSync(file, JSON.stringify(res));
    return res;
  });
  chain = run.catch(() => {});
  return run;
}

function markdown(r) {
  const head = `# Search: ${r.query}\n\nEngine: ${r.engine}${r.cached ? " (cached)" : ""}\n`;
  if (!r.results.length) return head + "\nNo results.\n";
  return head + "\n" + r.results.map((x, i) => `${i + 1}. [${x.title}](${x.url})\n   ${x.snippet}`).join("\n") + "\n\nFetch a result's URL with webfetch to read it.\n";
}

http.createServer(async (req, res) => {
  const u = new URL(req.url, `http://127.0.0.1:${PORT}`);
  res.setHeader("content-type", "text/plain; charset=utf-8");
  if (u.pathname === "/health") { res.end(apiKey() ? "ok" : "no key"); return; }
  if (u.pathname !== "/search" || !u.searchParams.get("q")) { res.statusCode = 404; res.end("use /search?q=words"); return; }
  const q = u.searchParams.get("q").slice(0, 200), n = Math.min(10, Math.max(1, Number(u.searchParams.get("n")) || 8));
  try {
    const r = await search(q, n);
    const asJson = u.searchParams.get("format") === "json";
    res.setHeader("content-type", asJson ? "application/json" : "text/markdown; charset=utf-8");
    res.end(asJson ? JSON.stringify(r) : markdown(r));
    console.log(`${new Date().toISOString()} ${r.results.length} results${r.cached ? " (cached)" : ""}: ${q}`);
  } catch (e) {
    res.statusCode = 502;
    res.end(`search failed: ${e.message}`);
    console.log(`${new Date().toISOString()} failed (${e.message}): ${q}`);
  }
}).listen(PORT, "127.0.0.1", () => console.log(`serp (Brave Search API) on http://127.0.0.1:${PORT}`));
