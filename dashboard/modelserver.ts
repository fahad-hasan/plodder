// The model server the stack runs now, for the dashboard and the queue service: a Strata model from stack.json on its
// own port, no key (Strata only since plan 2026-12-19-plodder-takeover-plan). It answers /slots and /props in
// llama.cpp's shape; its /slots has no token counts (its /metrics has them).
import { readStack } from "../stack/stack";

export interface ModelServer { base: string; kind: "strata"; headers: Record<string, string> }

/** Ports of the models in stack.json (a model left running is still the one serving). */
export function strataPorts(stackJson: string): number[] {
  try {
    return [...new Set<number>((readStack(stackJson).stack?.models ?? []).map((m) => m.port))];
  } catch { return []; }
}

export function createResolver(o: { stackJson: string }) {
  let current: ModelServer | null = null;
  /** The server that answers /slots now (the last one that answered is asked first), or null when none does. */
  async function slots(): Promise<{ server: ModelServer; slots: any[] } | null> {
    const all = strataPorts(o.stackJson).map((p): ModelServer => ({ base: `http://127.0.0.1:${p}`, kind: "strata", headers: {} }));
    const order = current ? [...all.filter((s) => s.base === current!.base), ...all.filter((s) => s.base !== current!.base)] : all;
    for (const s of order) {
      try {
        const r = await fetch(`${s.base}/slots`, { headers: s.headers, signal: AbortSignal.timeout(2000) });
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

/** What the engine log says about where the model sits (read by server.ts strataMemory). */
export interface StrataMem { log: string; pack: string; startedAt: string; gpuGiB: number | null; slots: number | null; ramGiB: number | null;
  ramMapped: boolean | null; ssdGiB: number | null; kvPinnedGiB: number | null;
  /** NemoChonk's engine: experts in ordinary RAM beside the pinned ones, and the context's share of the card. */
  ramPageableGiB: number | null; kvGpuGiB: number | null;
  /** Non-expert weights the engine logs as it loads them: on the GPU, and mapped in host RAM (token embedding). */
  gpuWeightsGiB: number; hostWeightsGiB: number;
  /** The engram (PLE) table: its file, and whether the engine reads it straight from the file (no RAM copy). */
  plePath: string | null; pleDirect: boolean; pleRowsPerSec: number | null; hits: { h: number; l: number }[];
  /** How it drafts tokens: "DFlash2" (--draft dflash2 on its start line), "MTP" (its draft layer loaded), else null. */
  drafter: string | null }
export const noStrataMem = (): StrataMem => ({ log: "", pack: "", startedAt: "", gpuGiB: null, slots: null, ramGiB: null, ramMapped: null, ssdGiB: null, kvPinnedGiB: null, ramPageableGiB: null, kvGpuGiB: null,
  gpuWeightsGiB: 0, hostWeightsGiB: 0, plePath: null, pleDirect: false, pleRowsPerSec: null, hits: [], drafter: null });
export function strataMemParse(text: string, m: StrataMem) {
  for (const line of text.split(/\r?\n/)) {
    let x: RegExpExecArray | null;
    if (line.includes("engine started")) {
      Object.assign(m, noStrataMem(), { log: m.log, pack: /packs[\\/]([^\s\\/]+)/.exec(line)?.[1] ?? "", startedAt: /\d{4}-\d\d-\d\d \d\d:\d\d:\d\d/.exec(line)?.[0] ?? "",
        drafter: (x = /--draft\s+(\S+)/.exec(line)) ? (/^dflash2$/i.test(x[1]) ? "DFlash2" : x[1]) : null });
    } else if ((x = /expert cache (\d+) slots, ([\d.]+) GiB of VRAM/.exec(line))) { m.slots = +x[1]; m.gpuGiB = +x[2]; }
    else if ((x = /resident RAM mode: ([\d.]+) GiB of experts in RAM \(([^)]*)\)/.exec(line))) { m.ramGiB = +x[1]; m.ramMapped = /page-locked/.test(x[2]); }
    // NemoChonk's engine (shape "nemochonk", tag [ncx]) says the same in its own words.
    else if ((x = /experts: POOL (\d+) .*?\(([\d.]+) GiB VRAM\), pinned RAM ([\d.]+) GiB(?:, pageable RAM ([\d.]+) GiB)?/.exec(line))) { m.slots = +x[1]; m.gpuGiB = +x[2]; m.ramGiB = +x[3]; m.ramMapped = true; m.ramPageableGiB = x[4] ? +x[4] : null; }
    else if ((x = /trunk uploaded: ([\d.]+) GiB/.exec(line))) m.gpuWeightsGiB = +x[1];
    else if ((x = /READY: trunk .*\+ state ([\d.]+) GiB/.exec(line))) m.kvGpuGiB = +x[1];
    else if ((x = /([\d.]+) GiB of experts read from the files/.exec(line))) m.ssdGiB = +x[1];
    else if ((x = /the K\/V in ([\d.]+) GiB of pinned RAM/.exec(line))) m.kvPinnedGiB = +x[1];
    // GPU weights: dense projections, the packed decode copies, the hyper-connection and output-head packs, the MTP draft head.
    else if ((x = /native projection matrices, ([\d.]+) MiB of weights/.exec(line)) || (x = /matrices for decode \(\+([\d.]+) MiB\)/.exec(line))
      || (x = /packed the output head \([^)]*\+([\d.]+) MiB\)/.exec(line)) || (x = /^.*?([\d.]+) MiB of weights loaded from/.exec(line))
      || (x = /draft layer loaded[^,]*, ([\d.]+) MiB of VRAM/.exec(line))) { m.gpuWeightsGiB += +x[1] / 1024; if (/draft layer loaded/.test(line)) m.drafter ??= "MTP"; }
    else if ((x = /([\d.]+) GiB of Q8_0 hyper-connection projections/.exec(line))) m.gpuWeightsGiB += +x[1];
    else if ((x = /in mapped host memory \(([\d.]+) MiB/.exec(line))) m.hostWeightsGiB += +x[1] / 1024;
    else if ((x = /PLE on, table \d+ rows of (.+?)\s*$/.exec(line))) m.plePath = x[1];
    else if ((x = /PLE direct read probe: (\d+) rows\/s/.exec(line))) { m.pleDirect = true; m.pleRowsPerSec = +x[1]; }
    else if ((x = /decode expert cache hit rate: [\d.]+% \((\d+) hits \/ (\d+) lookups\)/.exec(line))) { m.hits.push({ h: +x[1], l: +x[2] }); if (m.hits.length > 20) m.hits.shift(); }
  }
}

/** When each model was loaded, from stack.ps1's log (local time). OpenCode calls every one of them "local". */
export function modelLoads(log: string): { t: number; name: string }[] {
  const out: { t: number; name: string }[] = [];
  let t = 0;
  for (const line of log.split(/\r?\n/)) {
    const w = /^==== worker start (\d{4}-\d\d-\d\d) (\d\d:\d\d:\d\d)/.exec(line);
    if (w) { t = new Date(`${w[1]}T${w[2]}`).getTime(); continue; }
    const m = /^Strata: (?:already running (.+?)|(.+?) serving on port \d+)\s*$/.exec(line);
    if (m && t) out.push({ t, name: m[1] ?? m[2] });
  }
  return out;
}
/** The model loaded at a time; null when the log does not reach back that far. */
export const loadedAt = (loads: { t: number; name: string }[], t: number) => loads.filter((x) => x.t <= t).at(-1)?.name ?? null;

const GIB = 1024 ** 3, BASE_N = 12, NOW_N = 5, OFF_CARD_GIB = 0.4;
const median = (a: number[]) => [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)];
/** GiB of the model that Windows moved off the card since it was loaded at `loadedAt`, or null. A loaded model's shared
 *  GPU memory is flat; when the card fills up, part of the model moves there and writing halves until a reload
 *  (NemoChonk 2026-12-24: 12.59 to 13.34 GiB, 32 to 17 tok/s). Windows moves it back for a few seconds every few
 *  minutes, so the last samples' median counts, not the last one. Null too when the load itself was not sampled. */
export function offCard(samples: { t: number; shared?: number; modelUp: boolean }[], loadedAt: number): number | null {
  const s = samples.filter((x) => x.t >= loadedAt && x.modelUp && x.shared != null);
  if (s.length < BASE_N + NOW_N || s[0].t > loadedAt + 5 * 60_000) return null;
  const up = (median(s.slice(-NOW_N).map((x) => x.shared!)) - median(s.slice(0, BASE_N).map((x) => x.shared!))) / GIB;
  return up > OFF_CARD_GIB ? up : null;
}
