// The continuous worker (`--worker continuous`, plan step 7): one worker session carries across tasks, so the model
// keeps what it learned. It is replaced only after a rollback (the session remembers code that is gone); a new session
// starts with a handover. Its size is OpenCode's business: automatic compaction near the context limit, as in the solo
// build (operator 2026-12-08: "drop the timeout and context limit"; the 40k reset started almost every run 10 milestone
// in a fresh session).
// The harness only guards (plan, governing rule 2): how to work is guidance in the agent's prompt (worker.md).

import type { Backend, Session, Turn } from "./opencode";
import type { Task } from "./graph";
import type { Requirement } from "./planner";

export const DESIGN_INLINE_MAX = 12_000;   // characters of design.md carried in a handover; the rest is read from the file
export const DESIGN_FILE = ".harness/design.md";

export interface DoneTask { id: string; goal: string; notes: string }

/** What a fresh session needs to carry on: the plan, the design, what each finished milestone left, and the repo map. */
export function handover(o: { summary: string; requirements?: Requirement[]; done: DoneTask[]; repoMap: string; design?: string }): string {
  return [
    "HANDOVER (you are continuing a build that earlier sessions started; the files on disk are the truth)",
    `PROJECT: ${o.summary}`,
    o.design ? `THE DESIGN (written by the worker in its design turn, .harness/design.md; build from it and keep it up to date):\n${o.design.length > DESIGN_INLINE_MAX ? o.design.slice(0, DESIGN_INLINE_MAX) + `\n(... ${o.design.length - DESIGN_INLINE_MAX} more characters: read .harness/design.md)` : o.design}` : "",
    o.requirements?.length ? `REQUIREMENTS:\n${o.requirements.map((r) => `- ${r.id} (${r.priority}): ${r.text}`).join("\n")}` : "",
    o.done.length ? `DONE SO FAR:\n${o.done.map((d) => `- ${d.id}: ${d.goal}${d.notes ? `\n  notes: ${d.notes.replace(/\n/g, " ")}` : ""}`).join("\n")}` : "DONE SO FAR: nothing yet",
    `REPO MAP:\n${o.repoMap || "(empty project)"}`,
  ].filter(Boolean).join("\n\n");
}

/** The message that starts a task. Everything about how to work is guidance; the harness checks only for breakage. */
export function taskMessage(o: { task: Task; planContext: string; testCommand: string; verify: string[]; earlier: string; files: string; stepsFile?: string; design?: boolean; tools?: boolean; harnessTools?: boolean }): string {
  const t = o.task;
  const command = t.done_when && !/^\s*none\s*$/i.test(t.done_when) ? t.done_when : "";
  // v3 (tools): "milestone" throughout, so the worker's own tasks (set_tasks) are never confused with it (run 9c), no
  // task card (its writes were empty) and no test-plan file.
  // Plain mode (operator 2026-12-09, plan 2026-12-09-bare-worker-judge-shell): the worker has no harness tools, so the
  // message names none.
  const ht = o.harnessTools !== false;
  // How to work, the design and the REPORT format are in worker.md; the message carries only what is this milestone's.
  if (o.tools) return [
    `MILESTONE ${t.id}: ${t.goal}${t.outcome ? `\nDONE WHEN: ${t.outcome.replace(/^done when /i, "")}` : ""}`,
    o.design ? `YOUR DESIGN: ${DESIGN_FILE}` : "",
    o.planContext,
    o.earlier ? `FROM EARLIER MILESTONES\n${o.earlier}` : "",
    o.files ? `FILES (current contents)\n${o.files}` : "",
    [
      ht ? "YOUR TASKS (so the controller can follow your work): before your first edit, call harness_set_tasks with this milestone's tasks (id, goal, depends_on), and harness_task_done as each one works." : "",
      command ? `This milestone's check: ${command}` : "",
      ht ? "To use the product as its user would: harness_playtest for a page (it serves the project and cleans up after itself), harness_run_checks for the project's checks." : "",
      o.verify.length ? `The project's checks that passed before must still pass: ${o.verify.join(" ; ")}${ht ? " (harness_run_checks runs exactly these)" : ""}.` : "",
      "End with the REPORT block.",
    ].filter(Boolean).join("\n"),
  ].filter(Boolean).join("\n\n");
  return [
    `TASK ${t.id}: ${t.goal}${t.outcome ? `\nDONE WHEN: ${t.outcome.replace(/^done when /i, "")}` : ""}`,
    o.design ? `YOUR DESIGN: ${DESIGN_FILE} (you wrote it; build this milestone from it, and update it when you change your mind).` : "",
    `TASK CARD\n${JSON.stringify(t, null, 2)}`,
    o.planContext,
    o.earlier ? `FROM EARLIER TASKS\n${o.earlier}` : "",
    o.files ? `FILES (current contents)\n${o.files}` : "",
    [
      o.tools ? `YOUR TASKS (required, so the controller can follow your work): before your first edit, call harness_set_tasks with this milestone's tasks (id, goal, depends_on), and harness_task_done as each one works.`
        : o.stepsFile ? `STEP LIST (required, so the controller can follow your work): before your first edit, write ${o.stepsFile} as JSON [{"id": 1, "title": "...", "status": "pending"}], and update each step's status (pending, in_progress, done) as you go.` : "",
      "HOW TO WORK (guidance; you decide the details):",
      `1. If the task has logic worth pinning, first write a short test plan to .harness/testplans/${t.id}.md (one line per item: "TPn: behaviour | example from the spec | check: unit or by running it").`,
      `2. Write the code. The card's "writes" are the files the plan expects; change others only when the goal needs it, and say why in your notes.`,
      `3. Write tests where the test plan says unit${t.tests.length ? ` (the plan suggests ${t.tests.join(", ")})` : ""}, naming the TP ids they check. Run ${command ? `the task's check: ${command}` : "whatever proves the task works (run the product itself where you can)"}.`,
      o.verify.length ? `The controller will then run the project's checks that passed before this task, and they must still pass: ${o.verify.join(" ; ")}${o.tools ? " (harness_run_checks runs exactly these)" : ""}` : "",
      "End with the REPORT block, including the three lines done:, changed: and next:.",
    ].filter(Boolean).join("\n"),
  ].filter(Boolean).join("\n\n");
}

/** The worker's first turn in continuous mode (v3 Part A): one long think about the whole build, written down. */
export function designMessage(o: { summary: string; planMarkdown: string; brief?: string; repoMap: string; verify: string[]; guide?: string }): string {
  return [
    "DESIGN TURN. Before any milestone, think the whole build through once and write the design. The plan below says what the user gets; how to build it is yours.",
    `PROJECT: ${o.summary}`,
    `THE PLAN (approved scope, requirements and milestones)\n${o.planMarkdown}`,
    o.brief ? `DOMAIN BRIEF (research the planner did)\n${o.brief}` : "",
    o.guide ?? "",
    `REPO MAP:\n${o.repoMap || "(empty project)"}`,
    o.verify.length ? `Checks that pass now and must keep passing: ${o.verify.join(" ; ")}` : "",
    [
      `Write ${DESIGN_FILE}: the structure and files, the main data shapes and how the parts talk to each other, the techniques to use, how each milestone will be built on the last, how you will check each one works, and how tuning values get chosen (sensible first values, tuned by running).`,
      "Take the time this needs: this turn has no rush, and every milestone after it builds from what you write. Do not write product code in this turn; looking at the repo and installing nothing is fine.",
      "End with the REPORT block (changed: .harness/design.md).",
    ].join("\n"),
  ].filter(Boolean).join("\n\n");
}

/** The continuous worker's agent: a hidden OpenCode agent the harness drives (plan 2026-12-12-agent-chains). */
export const WORKER_AGENT = "harness-worker";

/** Holds the session across tasks; decides at each task boundary whether to keep it. */
export class WorkerSession {
  session?: Session;
  lastContext = 0;
  private stale = false;           // a rollback happened: the session remembers code that is gone
  constructor(private backend: Backend, private root: string, private agent = WORKER_AGENT) {}

  /** At a task boundary: the session to use, and whether it is new (then the first message carries a handover). */
  async begin(title: string): Promise<{ session: Session; fresh: boolean; reason?: string }> {
    let reason: string | undefined;
    if (!this.session) reason = "first task";
    else if (this.stale) reason = "after a rollback";
    if (!reason) return { session: this.session!, fresh: false };
    this.session = await this.backend.createSession(this.root, this.agent, title);
    this.lastContext = 0;
    this.stale = false;
    return { session: this.session, fresh: true, reason };
  }

  rolledBack() { this.stale = true; }

  after(turn: Turn) { this.lastContext = turn.lastContext ?? turn.contextTokens ?? 0; }
}
