import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { strataPorts, strataSlot, strataTimings } from "../../dashboard/modelserver";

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
    const m = (id: string, port: number) => ({ id, name: id, strataBase: `launch-${id}`, port, context: 65536, outputLimit: 8192, effort: "high", drafter: "off", vision: false, vramReserveMiB: 1536 });
    writeFileSync(f, "\uFEFF" + JSON.stringify({ defaultModel: "s", ports: { opencode: 4096, dashboard: 4097 }, models: [m("s", 8890), m("t", 8890), m("u", 8080)] }));
    expect(strataPorts(f)).toEqual([8890, 8080]);
    writeFileSync(f, JSON.stringify({ defaultModel: "s", ports: { opencode: 4096, dashboard: 4097 }, models: [{ ...m("s", 8890), effrot: 1 }] }));
    expect(strataPorts(f)).toEqual([]);
    expect(strataPorts(join(d, "missing.json"))).toEqual([]);
  });
});
