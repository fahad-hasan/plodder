// The TIMELINE: a step's published page state (probe.cjs stateSnap) in plain words, for the judge, the reviewer and the
// judge's try tool (plans 2026-12-09-judge-motion and 2026-12-09-judge-hands). Field names are the project's; the words
// are generic.
import type { StepTimeline } from "./acceptance";

export const TIMELINE_MAX_CHARS = 6_000;  // the TIMELINE block in the judge's and the reviewer's message

export const fmt = (v: unknown) => typeof v === "number" ? String(Math.round(v * 100) / 100) : typeof v === "string" ? JSON.stringify(v) : String(v);

type StateValue = number | string | boolean | null;
const ABSENT = "(absent)";

/** One field of a step's timeline in plain words, without reading meaning into its name: "a -> b (rising)",
 *  "a (unchanged)", "a -> b (flat after +1.2 s)", "x -> y -> z (changed 3 times, min, max)", text and empty values as
 *  runs with times. Whole numbers are compared exactly (counts, ids, timestamps); a decimal that moves within 1% of its
 *  size (60.01 vs 60) is `small`: listed with its range, never counted as the step doing something. `flat` is true when
 *  the field changed and then stayed put for the last 40% of the step (at least 0.5 s). */
export function describeField(pts: { t: number; v: StateValue }[], tEnd: number): { text: string; flat: boolean; changed: boolean; small?: boolean } {
  const vals = pts.map((p) => p.v);
  const changes = vals.slice(1).filter((v, i) => v !== vals[i]).length;
  if (!changes) return { text: `${fmt(vals[0])} (unchanged)`, flat: false, changed: false };
  const numeric = vals.every((v) => typeof v === "number");
  if (numeric) {
    const n = vals as number[], lo = Math.min(...n), hi = Math.max(...n);
    if (!n.every(Number.isInteger) && hi - lo <= 0.01 * Math.max(...n.map(Math.abs))) return { text: `${fmt(lo)}..${fmt(hi)}`, flat: false, changed: false, small: true };
  }
  const lastChangeIdx = vals.map((v, i) => (i && v !== vals[i - 1] ? i : -1)).reduce((x, y) => Math.max(x, y), -1);
  const tLast = pts[lastChangeIdx].t;
  const flatTail = tEnd - tLast >= Math.max(0.5, 0.4 * tEnd);
  if (numeric) {
    const n = vals as number[], lo = Math.min(...n), hi = Math.max(...n);
    const up = n.every((v, i) => !i || v >= n[i - 1]), down = n.every((v, i) => !i || v <= n[i - 1]);
    const pick = [0, 0.25, 0.5, 0.75, 1].map((q) => n[Math.round(q * (n.length - 1))]).filter((v, i, arr) => !i || v !== arr[i - 1]);
    const span = `min ${fmt(lo)}, max ${fmt(hi)}`;
    const trend = flatTail ? `flat after +${tLast.toFixed(1)} s${up || down ? "" : `, ${span}`}` : up ? "rising" : down ? "falling" : `changed ${changes} times, ${span}`;
    return { text: `${pick.map(fmt).join(" -> ")} (${trend})`, flat: flatTail, changed: true };
  }
  const runs: string[] = [];
  pts.forEach((p, i) => { if (!i || p.v !== pts[i - 1].v) runs.push(`${fmt(p.v)}${i ? ` at +${p.t.toFixed(1)} s` : ""}`); });
  const shown = runs.length > 6 ? [...runs.slice(0, 3), `... ${runs.length - 5} more ...`, ...runs.slice(-2)] : runs;
  return { text: shown.join(" -> ") + (flatTail ? ` (then unchanged from +${tLast.toFixed(1)} s)` : ""), flat: flatTail, changed: true };
}

/** Every field of a step's timeline, described. A sample without the field reads "(absent)", so a value that appears
 *  or goes away shows as a change. */
export function stepFields(tl: StepTimeline) {
  const tEnd = tl.samples.at(-1)!.t;
  const keys = [...new Set(tl.samples.flatMap((s) => Object.keys(s.s)))];
  return keys.map((k) => ({ k, ...describeField(tl.samples.map((s) => ({ t: s.t, v: k in s.s ? s.s[k] : ABSENT })), tEnd) }));
}
const applied = (tl: StepTimeline) => tl.inputs !== "none" && !/^wait \d+ ms$/.test(tl.inputs);

/** True when the step applied inputs (not only a wait) and some published field changed and then stopped changing for
 *  the last part of the step. That is a step where the input visibly did something and then came to rest: a finished
 *  save, a loaded list, or something that got stuck. It only orders what the judge sees; the judge decides which it is.
 *  A field that never changed is not counted (many fields are meant to stay put during a step). */
export function settled(tl?: StepTimeline): boolean {
  if (!tl?.samples.length || !applied(tl)) return false;
  return stepFields(tl).some((d) => d.changed && d.flat);
}

/** The TIMELINE block: for each step whose page published state, what the step did and how each published field moved
 *  (plan 2026-12-09-judge-motion). Field names are the project's; the words are generic. Capped at maxChars, keeping
 *  first the steps that applied inputs and then settled, then the ones that applied inputs and changed no field at all
 *  (a control that does nothing), then the steps where most fields changed; the kept steps are listed in run order.
 *  Empty when no step has a timeline. */
export function timelineBlock(frames: { name: string; timeline?: StepTimeline }[], maxChars = TIMELINE_MAX_CHARS): string {
  const steps = frames.map((f, i) => ({ f, i })).filter((x) => x.f.timeline?.samples.length).map(({ f, i }) => {
    const tl = f.timeline!, tEnd = tl.samples.at(-1)!.t;
    const fields = stepFields(tl);
    const moved = fields.filter((x) => x.changed), small = fields.filter((x) => x.small), still = fields.filter((x) => !x.changed && !x.small);
    const lines = [`step "${f.name}" (inputs: ${tl.inputs}; ${tEnd.toFixed(1)} s, ${tl.samples.length} samples):`, ...moved.map((x) => `  ${x.k}: ${x.text}`)];
    if (small.length) lines.push(`  within 1%: ${small.map((x) => `${x.k} ${x.text}`).join(", ")}`);
    if (still.length) lines.push(`  unchanged: ${still.map((x) => `${x.k}=${fmt(tl.samples[0].s[x.k] ?? ABSENT)}`).join(", ")}`);
    const score = (settled(tl) ? 1000 : 0) + (applied(tl) && !moved.length ? 500 : 0) + moved.length;
    return { i, text: lines.join("\n"), score };
  });
  if (!steps.length) return "";
  const keep = new Set<number>(); let used = 0;
  for (const s of [...steps].sort((x, y) => y.score - x.score)) { if (used + s.text.length + 1 > maxChars) continue; keep.add(s.i); used += s.text.length + 1; }
  const kept = steps.filter((s) => keep.has(s.i));
  const left = steps.length - kept.length;
  return `TIMELINE (the page's own published state, read before each step's inputs, about every 0.25 s while the step ran, and at its end; field names are the project's):\n${kept.map((s) => s.text).join("\n")}${left ? `\n(${left} more steps with a timeline left out for length)` : ""}`;
}
