// The model server the stack runs now, for the dashboard and the queue service. Either llama.cpp (or Unsloth) on
// cfg.modelServer with Unsloth's API key, or a Strata model from llm-stack.json on its own port with no key
// (2026-12-08: with Strata loaded the dashboard said "Model server is down" and the queue read the slot as idle).
// Both answer /slots and /props in llama.cpp's shape; Strata's /slots has no token counts (its /metrics has them).
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

export interface ModelServer { base: string; kind: "llama" | "strata"; headers: Record<string, string> }

/** Ports of the Strata models in llm-stack.json (hidden ones too: a model left running is still the one serving). */
export function strataPorts(stackJson: string): number[] {
  try {
    const c = JSON.parse(readFileSync(stackJson, "utf8").replace(/^﻿/, ""));
    return [...new Set<number>((c.models ?? []).filter((m: any) => m?.backend === "strata" && m.port).map((m: any) => Number(m.port)))];
  } catch { return []; }
}

export function createResolver(o: { modelServer: string; keyDir: string; stackJson: string }) {
  let key = "", current: ModelServer | null = null;
  const readKey = (): string => {
    try {
      const f = readdirSync(o.keyDir).filter((n) => n.startsWith(".cli_api_key_cli")).map((n) => join(o.keyDir, n));
      f.sort((a, b) => Bun.file(b).lastModified - Bun.file(a).lastModified);
      return f.length ? readFileSync(f[0], "utf8").trim() : "";
    } catch { return ""; }
  };
  const llama = (): ModelServer => ({ base: o.modelServer, kind: "llama", headers: { Authorization: `Bearer ${key || (key = readKey())}` } });
  /** The server that answers /slots now (the last one that answered is asked first), or null when none does. */
  async function slots(): Promise<{ server: ModelServer; slots: any[] } | null> {
    const all = [llama(), ...strataPorts(o.stackJson).map((p): ModelServer => ({ base: `http://127.0.0.1:${p}`, kind: "strata", headers: {} }))];
    const order = current ? [...all.filter((s) => s.base === current!.base), ...all.filter((s) => s.base !== current!.base)] : all;
    for (const s of order) {
      try {
        const r = await fetch(`${s.base}/slots`, { headers: s.headers, signal: AbortSignal.timeout(2000) });
        if (r.status === 401 && s.kind === "llama") { key = ""; continue; }
        if (!r.ok) continue;
        current = s;
        return { server: s, slots: (await r.json()) as any[] };
      } catch { /* not this one */ }
    }
    current = null;
    return null;
  }
  return { slots, current: () => current };
}

/** Strata's /slots plus its /metrics "live" block, as one llama.cpp-shaped slot (token counts the dashboard reads).
 *  id_task is the count of finished requests, so it changes when a request ends. */
export function strataSlot(raw: any[], m: any): any[] {
  const s = raw?.[0] ?? {}, lv = m?.live ?? {}, busy = !!s.is_processing;
  const prompt = busy ? Number(lv.prompt_tokens ?? s.n_prompt_tokens ?? 0) : 0, reused = busy ? Number(lv.reused ?? 0) : 0;
  return [{
    id: 0, n_ctx: s.n_ctx ?? m?.engine?.max_context ?? 0, is_processing: busy, id_task: Number(m?.totals?.requests ?? 0),
    n_prompt_tokens: prompt, n_prompt_tokens_cache: reused,
    // capped at the part of the prompt that was not reused: a live prompt_read that counts the whole prompt made the
    // context chart show reused + whole prompt (about 333k against a 197k limit, 2026-12-09 17:20; the request was 168k)
    n_prompt_tokens_processed: busy ? Math.min(Number(lv.prompt_read ?? Infinity), Math.max(0, prompt - reused)) : 0,
    next_token: { n_decoded: busy ? Number(lv.generated ?? 0) : 0 },
  }];
}

/** Finished Strata requests (/metrics "requests", newest first; "time" is the start) as prompt and generation timings. */
export function strataTimings(requests: any[], seen: Set<string>): { t: number; kind: "prompt" | "eval"; ms: number; tokens: number }[] {
  const out: { t: number; kind: "prompt" | "eval"; ms: number; tokens: number }[] = [];
  for (const r of [...(requests ?? [])].reverse()) {
    if (!r?.id || seen.has(r.id) || typeof r.time !== "number") continue;
    seen.add(r.id);
    const end = (r.time + Number(r.duration_s ?? 0)) * 1000, dec = Number(r.decode_ms ?? 0);
    out.push({ t: end - dec, kind: "prompt", ms: Number(r.prompt_ms ?? 0), tokens: Number(r.prompt_read ?? 0) });
    out.push({ t: end, kind: "eval", ms: dec, tokens: Number(r.output_tokens ?? 0) });
  }
  return out;
}
