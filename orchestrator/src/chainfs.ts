// File helpers shared by the chain runner (chain.ts) and the queue's chain helpers (dashboard/chainq.ts).

import { existsSync, readdirSync, renameSync, statSync } from "node:fs";
import { join } from "node:path";
import type { Output } from "./chain";

/** Codes Windows gives for a moment when antivirus or the search indexer holds a file that is being replaced. */
const BRIEF = new Set(["EPERM", "EBUSY", "EACCES"]);

/** renameSync, tried again up to 5 times ~50 ms apart when it fails with EPERM, EBUSY or EACCES. Any other error, or
 *  the last of those, is thrown. `rename` and `sleep` are for tests. */
export function renameRetry(from: string, to: string, o: { rename?: (a: string, b: string) => void; sleep?: (ms: number) => void } = {}) {
  const rename = o.rename ?? renameSync, sleep = o.sleep ?? ((ms: number) => Bun.sleepSync(ms));
  for (let k = 0; ; k++) {
    try { rename(from, to); return; }
    catch (e: any) { if (k >= 5 || !BRIEF.has(e?.code)) throw e; sleep(50); }
  }
}

const pad = (x: number) => String(x).padStart(2, "0");
const day = (ms: number) => { const d = new Date(ms); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };

/** The project's plans made outside chains, oldest first: `.harness/plans/<name>/plan.md` ("Plan (<date>)") and the
 *  build plans of the old Feature kinds, `.harness/runs/<run>/plan.md` ("Build plan (<date>)"); each only with a
 *  plan.json beside it. The date and order come from plan.json's modified time. */
export function projectPlans(dir: string): Output[] {
  const out: (Output & { ms: number })[] = [];
  for (const [sub, idp, label] of [["plans", "plan", "Plan"], ["runs", "run", "Build plan"]] as const) {
    const base = join(dir, ".harness", sub);
    if (!existsSync(base)) continue;
    for (const n of readdirSync(base)) {
      const md = join(base, n, "plan.md"), pj = join(base, n, "plan.json");
      if (!existsSync(md) || !existsSync(pj)) continue;
      const ms = statSync(pj).mtimeMs;
      out.push({ id: `${idp}-${n}`, label: `${label} (${day(ms)})`, kind: "plan", task: "", step: 0, agent: "planner", model: "", at: new Date(ms).toISOString(), path: md, ms });
    }
  }
  return out.sort((a, b) => a.ms - b.ms).map(({ ms, ...o }) => o);
}
