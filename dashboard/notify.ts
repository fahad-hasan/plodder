// What Plodder notifies about (plan 2026-12-14-plodder-notifications): each chain step finishing, a chain ending
// (done, failed, stopped), a chain waiting on the operator (the Planner's questions, a plan to approve), and the model
// server, OpenCode or the queue service down for 2 minutes and back. Nothing for queueing, starting or giving approvals. Pure: the server polls, builds snapshots and sends what this returns.

export interface StepSnap { agent: string; status: string; minutes?: number; findings?: number | null; error?: string }
export interface TaskSnap { id: string; project: string; title: string; state: string; steps: StepSnap[]; minutes?: number; cost?: number | null; error?: string; questions?: number }
export interface Note { title: string; body: string; tag: string; task?: string }

const FINISHED = ["done", "failed", "cancelled"];
const mins = (m?: number) => { const r = Math.max(0, Math.round(m ?? 0)); return r < 60 ? `${r}m` : `${Math.floor(r / 60)}h ${r % 60}m`; };
const firstLine = (s?: string) => String(s ?? "").split(/\r?\n/).map((l) => l.trim()).find(Boolean) ?? "";

/** The notifications between two looks at the chains. `prev` null is the first look: it only records. */
export function taskNotes(prev: Map<string, TaskSnap> | null, cur: TaskSnap[], label: (agent: string) => string): Note[] {
  if (!prev) return [];
  const out: Note[] = [];
  for (const t of cur) {
    const p = prev.get(t.id);
    const was = (i: number) => p?.steps[i]?.status;
    const ended = FINISHED.includes(t.state) && !(p && FINISHED.includes(p.state));
    if (p && FINISHED.includes(p.state)) continue;
    // Waiting on the operator, once each time the chain starts waiting. The plan being ready says the Planner is done.
    if (t.state !== p?.state && (t.state === "questions" || t.state === "plan_ready")) {
      const n = t.questions ?? 0;
      out.push(t.state === "questions"
        ? { title: `${t.project}: Planner has ${n} question${n === 1 ? "" : "s"}`, body: `Answer them or accept the recommended answers. ${t.title}`, tag: `${t.id}-wait`, task: t.id }
        : { title: `${t.project}: plan ready for approval`, body: `Read the plan and approve it to start the next step. ${t.title}`, tag: `${t.id}-wait`, task: t.id });
      if (t.state === "plan_ready") continue;
    }
    // Steps finishing; the last step of a chain that ends now is said by the chain's own notification.
    t.steps.forEach((s, i) => {
      if (s.agent === "approval" || s.agent === "switch-model" || s.status !== "done" || was(i) === "done") return;
      if (ended && !t.steps.slice(i + 1).some((x) => x.status === "done")) return;
      const extra = s.findings != null ? `, ${s.findings} finding${s.findings === 1 ? "" : "s"}` : "";
      out.push({ title: `${t.project}: ${label(s.agent)} done`, body: `${mins(s.minutes)}${extra}. ${t.title}`, tag: `${t.id}-${i + 1}`, task: t.id });
    });
    if (!ended) continue;
    if (t.state === "done") {
      const cost = t.cost && t.cost >= 0.005 ? `, $${t.cost.toFixed(2)}` : "";
      out.push({ title: `${t.project}: chain done`, body: `${t.steps.length} step${t.steps.length === 1 ? "" : "s"}, ${mins(t.minutes)}${cost}. ${t.title}`, tag: `${t.id}-end`, task: t.id });
    } else if (t.state === "failed") {
      const f = t.steps.find((s) => s.status === "failed");
      const body = f ? `${label(f.agent)} failed: ${firstLine(f.error) || "no reason given"}` : firstLine(t.error) || "no reason given";
      out.push({ title: `${t.project}: chain failed`, body, tag: `${t.id}-end`, task: t.id });
    } else {
      out.push({ title: `${t.project}: chain stopped`, body: t.title, tag: `${t.id}-end`, task: t.id });
    }
  }
  return out;
}

/** Downs: a service not answering for `graceMs` is said once, and its return after that. `hold` (the queue is loading
 *  a model) restarts the clock, so a model switch is never a down. */
export class DownWatch {
  private since = new Map<string, number>();
  private told = new Map<string, number>();
  constructor(private graceMs = 120_000) {}
  update(name: string, up: boolean, now: number, hold = false): Note | null {
    const tag = `down-${name}`;
    if (up) {
      this.since.delete(name);
      const t = this.told.get(name);
      if (t === undefined) return null;
      this.told.delete(name);
      return { title: `${name} is back up`, body: `Down for ${mins((now - t) / 60_000)}.`, tag };
    }
    if (hold || !this.since.has(name)) { if (!this.told.has(name)) this.since.set(name, now); return null; }
    const s = this.since.get(name)!;
    if (this.told.has(name) || now - s < this.graceMs) return null;
    this.told.set(name, s);
    return { title: `${name} is down`, body: `Not answering for ${mins((now - s) / 60_000)}.`, tag };
  }
}

/** Plan 2026-12-20-chain-stall-alert: a running step whose session went quiet. */
export const STALL_QUIET_MS = 20 * 60_000;
export const STALL_REPEAT_MS = 60 * 60_000;
export interface Quiet { since: number; why: string }
/** The session a running step works in now: a Visual Review's shot taker while one works (plan
 *  2026-12-20-visual-review-take-shots; the review's own session sits idle meanwhile), else the step's newest. */
export const liveSessionOf = (step: { sessions?: string[]; shotTaker?: { sessions?: string[] } }): string | undefined =>
  step.shotTaker?.sessions?.at(-1) ?? step.sessions?.at(-1);
const sessBusy = (s: any) => (s?.time?.busy ?? 0) > (s?.time?.idle ?? 0);   // as server.ts isBusy: no idle mark yet is busy

/** Why a running step is quiet, and since when; null when it is working or not running. A wait the runner declared on
 *  a background job comes first; then an idle session; then a step that has not started a session. `sess` is the
 *  step's newest session from OpenCode's list. */
export function quietOf(step: { status: string; sessions?: string[]; started?: number; waitingJobs?: { commands: string[]; since: number }; shotTaker?: { waitingJobs?: { commands: string[]; since: number } } }, sess: any): Quiet | null {
  if (step.status !== "running") return null;
  const w = step.shotTaker?.waitingJobs ?? step.waitingJobs;   // a Visual Review's shot taker waits on its own jobs
  if (w?.commands?.length) return { since: w.since, why: `the step finished its turn; the chain waits for the background job${w.commands.length === 1 ? "" : "s"} ${w.commands.map((c) => `\`${c}\``).join(", ")}` };
  if (!step.sessions?.length) return step.started ? { since: step.started, why: "the step has not started a session" } : null;
  if (sess && !sessBusy(sess) && sess.time?.idle) return { since: sess.time.idle, why: "the session is idle and the chain has not moved on" };
  return null;
}

export interface StallIn { id: string; project: string; title: string; step: number; label: string; quiet: Quiet | null }

/** Stalls: quiet for quietMs is said once, again every repeatMs, and "moving again" when it ends or the chain moves to
 *  another step. `hold` (the queue is loading a model) says nothing and changes nothing. */
export class StallWatch {
  private told = new Map<string, { at: number; step: number; since: number; why: string }>();
  constructor(private quietMs = STALL_QUIET_MS, private repeatMs = STALL_REPEAT_MS) {}
  update(t: StallIn, now: number, hold = false): Note | null {
    if (hold) return null;
    const k = this.told.get(t.id), tag = `${t.id}-stall`;
    if (!t.quiet || (k && k.step !== t.step)) {
      if (!k) return null;
      this.told.delete(t.id);
      return { title: `${t.project}: ${t.label} moving again`, body: `After ${mins((now - k.since) / 60_000)}. ${t.title}`, tag, task: t.id };
    }
    const q = now - t.quiet.since;
    if (q < this.quietMs) return null;
    if (k) { k.why = t.quiet.why; if (now - k.at < this.repeatMs) return null; }
    this.told.set(t.id, { at: now, step: t.step, since: t.quiet.since, why: t.quiet.why });
    const why = t.quiet.why.charAt(0).toUpperCase() + t.quiet.why.slice(1);
    return { title: `${t.project}: ${t.label} stuck for ${mins(q / 60_000)}`, body: `${why}. ${t.title}`, tag, task: t.id };
  }
  /** The stalls said and not over, for the Now and Queue pages. */
  stuck(now: number): Record<string, { minutes: number; why: string; step: number }> {
    const out: Record<string, { minutes: number; why: string; step: number }> = {};
    for (const [id, k] of this.told) out[id] = { minutes: Math.round((now - k.since) / 60_000), why: k.why, step: k.step };
    return out;
  }
  /** Drops tasks no longer running (their end has its own notification). */
  forget(running: Set<string>) { for (const id of [...this.told.keys()]) if (!running.has(id)) this.told.delete(id); }
}
