// What Plodder notifies about (plan 2026-12-14-plodder-notifications): each chain step finishing, a chain ending
// (done, failed, stopped), a chain waiting on the operator (the Planner's questions, a plan to approve), and the model
// server, OpenCode or the queue service down for 2 minutes and back. Nothing for queueing, starting or giving approvals. Pure: the server polls, builds snapshots and sends what this returns.

export interface StepSnap { agent: string; status: string; minutes?: number; findings?: number | null; error?: string }
export interface TaskSnap { id: string; project: string; title: string; state: string; steps: StepSnap[]; minutes?: number; cost?: number | null; error?: string; questions?: number }
export interface Note { title: string; body: string; tag: string; task?: string }

const FINISHED = ["done", "failed", "cancelled"];
const mins = (m?: number) => `${Math.max(0, Math.round(m ?? 0))} min`;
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
      if (s.agent === "approval" || s.status !== "done" || was(i) === "done") return;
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
