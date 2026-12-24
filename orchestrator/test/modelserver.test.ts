import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { strataPorts, strataSlot, strataTimings, strataMemParse, noStrataMem, modelLoads, loadedAt, offCard } from "../../dashboard/modelserver";

// Shapes as Strata 0.2.28 serves them (/slots, /metrics), 2026-12-08.
const raw = [{ id: 0, n_ctx: 98304, is_processing: true, n_prompt_tokens: 33054 }];
const metrics = {
  engine: { max_context: 98304 },
  live: { state: "generating", prompt_tokens: 33054, prompt_read: null, reused: 32843, generated: 6471 },
  totals: { requests: 20 },
  requests: [
    { id: "b", time: 1796686004.0, duration_s: 251.7, prompt_tokens: 32847, prompt_read: 19, output_tokens: 15102, prompt_ms: 162.4, decode_ms: 251530.1 },
    { id: "a", time: 1796685589.5, duration_s: 26.6, prompt_tokens: 14371, prompt_read: 4647, output_tokens: 2266, prompt_ms: 3576.0, decode_ms: 22976.6 },
  ],
};

describe("strata on the dashboard", () => {
  test("a busy Strata slot carries the token counts the dashboard reads", () => {
    const [s] = strataSlot(raw, metrics);
    expect(s).toMatchObject({ n_ctx: 98304, is_processing: true, id_task: 20, n_prompt_tokens: 33054, n_prompt_tokens_cache: 32843, n_prompt_tokens_processed: 211 });
    expect(s.next_token.n_decoded).toBe(6471);
  });
  test("the read part never counts the reused prompt twice (the 333k spike against a 197k limit, 2026-12-09)", () => {
    const busy = [{ id: 0, n_ctx: 196608, is_processing: true }];
    const [s] = strataSlot(busy, { live: { prompt_tokens: 168292, reused: 164494, prompt_read: 168292, generated: 562 }, totals: { requests: 5 } });
    expect(s.n_prompt_tokens_processed).toBe(3798);
    expect(s.n_prompt_tokens_cache + s.n_prompt_tokens_processed + s.next_token.n_decoded).toBeLessThanOrEqual(196608);
  });
  test("an idle slot reports nothing in progress", () => {
    const [s] = strataSlot([{ id: 0, n_ctx: 98304, is_processing: false }], metrics);
    expect(s).toMatchObject({ is_processing: false, n_prompt_tokens: 0, n_prompt_tokens_processed: 0 });
    expect(s.next_token.n_decoded).toBe(0);
  });
  test("finished requests become timings once, oldest first, ending at start + duration", () => {
    const seen = new Set<string>();
    const t = strataTimings(metrics.requests, seen);
    expect(t.map((x) => x.kind)).toEqual(["prompt", "eval", "prompt", "eval"]);
    const endA = (1796685589.5 + 26.6) * 1000;
    expect(t[1]).toEqual({ t: endA, kind: "eval", ms: 22976.6, tokens: 2266 });
    expect(t[0]).toEqual({ t: endA - 22976.6, kind: "prompt", ms: 3576.0, tokens: 4647 });
    expect(strataTimings(metrics.requests, seen)).toEqual([]);
  });
  test("Strata ports come from stack.json, a BOM allowed, each port once; a bad file gives none", () => {
    const d = mkdtempSync(join(tmpdir(), "ms-"));
    const f = join(d, "stack.json");
    const m = (id: string, port: number) => ({ id, name: id, strataBase: `launch-${id}`, port, context: 65536, outputLimit: 8192, vision: false });
    writeFileSync(f, "\uFEFF" + JSON.stringify({ defaultModel: "s", ports: { opencode: 4096, dashboard: 4097 }, models: [m("s", 8890), m("t", 8890), m("u", 8080)] }));
    expect(strataPorts(f)).toEqual([8890, 8080]);
    writeFileSync(f, JSON.stringify({ defaultModel: "s", ports: { opencode: 4096, dashboard: 4097 }, models: [{ ...m("s", 8890), effrot: 1 }] }));
    expect(strataPorts(f)).toEqual([]);
    expect(strataPorts(join(d, "missing.json"))).toEqual([]);
  });
});

// The memory split on Stats: each engine family writes its own lines.
test("memory split: the NemoChonk engine's lines", () => {
  const m = noStrataMem();
  strataMemParse(["[strata] 2026-12-22 21:38:27 engine started: strata-nemochonk.exe --serve --ctx 262144",
    "[ncx] trunk uploaded: 4.33 GiB in 4.1s",
    "[ncx] pinned RAM tier: 21.60 GiB allocation failed (out of memory); backing off",
    "[ncx] experts: POOL 2922 exact-size hot slots + 128 scratch x 3.19 MiB (7.06 GiB VRAM), pinned RAM 12.15 GiB, pageable RAM 7.59 GiB, seeded 2922 hot experts in 44.0s",
    "[ncx] READY: trunk 4.33 GiB + experts 7.06 GiB (pool) + state 1.59 GiB; GPU used 15.10 GiB of 15.98 GiB"].join("\r\n"), m);
  expect(m).toMatchObject({ gpuGiB: 7.06, slots: 2922, gpuWeightsGiB: 4.33, ramGiB: 12.15, ramMapped: true, ramPageableGiB: 7.59, kvGpuGiB: 1.59 });
});
test("memory split: the Qwen engine's lines, and a restart clears the old figures", () => {
  const m = noStrataMem();
  strataMemParse("expert cache 1500 slots, 9.50 GiB of VRAM\nresident RAM mode: 20.00 GiB of experts in RAM (page-locked)", m);
  expect(m).toMatchObject({ gpuGiB: 9.5, slots: 1500, ramGiB: 20, ramMapped: true, kvGpuGiB: null, ramPageableGiB: null });
  strataMemParse("2026-12-22 21:38:27 engine started: x", m);
  expect(m).toEqual({ ...noStrataMem(), startedAt: "2026-12-22 21:38:27" });
});

describe("which model a session ran on (stack.ps1's log; OpenCode calls each one \"local\")", () => {
  const log = ["==== worker start 2026-12-20 10:35:50 ====", "Strata: Qwen4 TC Q6_K serving on port 8890", "==== worker start 2026-12-21 06:44:27 ====",
    "Strata: already running Qwen4 TC IQ3_XXS", "==== worker start 2026-12-22 21:16:39 ====", "Strata: stopped Qwen4 TC IQ3_XXS", "Strata: NemoChonk Compact serving on port 8890"].join("\r\n");
  const at = (x: string) => new Date(x).getTime();
  test("a session keeps the model that was loaded when it started, not today's default", () => {
    const l = modelLoads(log);
    expect(loadedAt(l, at("2026-12-20T12:00:00"))).toBe("Qwen4 TC Q6_K");
    expect(loadedAt(l, at("2026-12-21T22:03:00"))).toBe("Qwen4 TC IQ3_XXS");
    expect(loadedAt(l, at("2026-12-22T22:08:00"))).toBe("NemoChonk Compact");
  });
  test("before the log starts, or without a log, no model is named", () => {
    expect(loadedAt(modelLoads(log), at("2026-12-19T09:00:00"))).toBeNull();
    expect(loadedAt(modelLoads(""), at("2026-12-22T09:00:00"))).toBeNull();
  });
});

// Windows moves part of the model off a full card and never brings it back: writing halves (2026-12-24, 18:28).
describe("part of the model off the card", () => {
  const G = 1024 ** 3, T = 1_000_000_000_000;
  /** One sample every 5 s from `T`, with the shared GPU memory in GiB. */
  const at = (gib: number[], from = 0) => gib.map((g, i) => ({ t: T + from + i * 5000, shared: g * G, modelUp: true }));
  const flat = (g: number, n: number) => Array(n).fill(g);
  test("a flat load is fine, and so are a test browser's few MB", () => expect(offCard(at([...flat(12.59, 20), ...flat(12.62, 20)]), T)).toBeNull());
  test("0.75 GiB more than after loading is reported", () => expect(offCard(at([...flat(12.59, 20), ...flat(13.34, 20)]), T)).toBeCloseTo(0.75, 2));
  test("one sample back on the card (Windows tries every few minutes) does not clear it", () => {
    expect(offCard(at([...flat(12.59, 20), ...flat(13.34, 20), 12.57]), T)).toBeCloseTo(0.75, 2);
  });
  test("one high sample alone is not reported", () => expect(offCard(at([...flat(12.59, 20), 13.4]), T)).toBeNull());
  test("back on the card for good: cleared", () => expect(offCard(at([...flat(12.59, 20), ...flat(13.34, 20), ...flat(12.59, 8)]), T)).toBeNull());
  test("samples from before this load, or while it loads, do not count", () => {
    const loading = at([0.04, 5, 9]).map((x) => ({ ...x, modelUp: false }));
    expect(offCard([...at(flat(0.33, 20), -200_000), ...loading, ...at(flat(12.59, 30), 15_000)], T)).toBeNull();
  });
  test("no answer when the start of this load was not sampled, or too few samples", () => {
    expect(offCard(at([...flat(13.3, 30)], 600_000), T)).toBeNull();
    expect(offCard(at(flat(12.59, 6)), T)).toBeNull();
  });
});
