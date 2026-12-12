// Judge & Fix helper (plan 2026-12-12-judge-fix-button): reads text out of OpenCode's API in UTF-8, so the job never
// parses the console stream (PowerShell re-encodes it through the code page).
//   bun judge_fix_api.ts notes <projectDir> <outFile>   the last answer of the newest session in that folder that is not
//                                                      a Judge & Fix session: the builder's own notes
//   bun judge_fix_api.ts text <sessionId> <outFile>     the last answer of one session
import { readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const svc = JSON.parse(readFileSync(join(homedir(), ".config", "opencode", "service.json"), "utf8"));
const H = { Authorization: "Basic " + btoa(`opencode:${svc.password}`) };
const BASE = process.env.OPENCODE_URL ?? "http://127.0.0.1:4096";
const get = async (path: string) => {
  const r = await fetch(BASE + path, { headers: H, signal: AbortSignal.timeout(30_000) });
  if (!r.ok) throw new Error(`GET ${path} -> ${r.status}`);
  return (await r.json()) as any;
};

async function lastAnswer(id: string): Promise<string> {
  const j = await get(`/api/session/${id}/message?order=desc&limit=50`);
  for (const m of j.data ?? []) {
    if (m.type !== "assistant") continue;
    const t = (m.content ?? []).filter((p: any) => p.type === "text").map((p: any) => p.text).join("\n").trim();
    if (t) return t;
  }
  return "";
}

const [cmd, arg, out] = process.argv.slice(2);
if (!cmd || !arg || !out) { console.error("usage: judge_fix_api.ts notes <dir> <out> | text <sessionId> <out>"); process.exit(2); }
const norm = (p: string) => p.replace(/\//g, "\\").replace(/\\+$/, "").toLowerCase();
let text = "";
if (cmd === "text") text = await lastAnswer(arg);
else if (cmd === "notes") {
  const ss = await get(`/api/session?limit=500&directory=${encodeURIComponent(arg)}`);
  const list = (Array.isArray(ss) ? ss : ss.data ?? [])
    .filter((s: any) => norm(s.location?.directory ?? s.directory ?? "") === norm(arg) && !/^Judge & Fix/i.test(s.title ?? ""))
    .sort((a: any, b: any) => (b.time?.updated ?? 0) - (a.time?.updated ?? 0));
  for (const s of list) { text = await lastAnswer(s.id); if (text) break; }
} else { console.error(`unknown command ${cmd}`); process.exit(2); }
writeFileSync(out, text, "utf8");
console.log(`${cmd}: ${text.length} characters -> ${out}`);
