// Pure chain rules. No Node/Bun imports and no side effects: the dashboard imports this file too.

export type ModelKey = "local" | "opus" | "minimax";
export type Step =
  | { agent: "planner" | "coder" | "task-coder" | "judge" | "quick-review" | "research" | "general"; model: ModelKey }
  | { agent: "approval" };

const isReview = (s: Step) => s.agent === "judge" || s.agent === "quick-review";

/** A Coder after the last of each run of judge/quick-review steps, unless a Coder already follows. */
export function withAutoCoders(steps: Step[]): Step[] {
  const out: Step[] = [];
  steps.forEach((s, i) => {
    out.push(s);
    const next = steps[i + 1];
    if (isReview(s) && !(next && isReview(next)) && !(next && next.agent === "coder")) {
      out.push({ agent: "coder", model: "local" });
    }
  });
  return out;
}

export function chainWarnings(steps: Step[], o: { hasInput: boolean; hasText: boolean }): string[] {
  const w: string[] = [];
  const list = Array.isArray(steps) ? steps : [];
  list.forEach((s, i) => {
    if (s.agent === "task-coder" && !o.hasInput && !list.slice(0, i).some((p) => p.agent === "planner")) {
      if (!w.includes("Task Coder has no plan before it")) w.push("Task Coder has no plan before it");
    }
  });
  // A Judge or Quick Review reads the code itself, so it needs no request text (the operator's findings are optional).
  const first = list.find((s) => s.agent !== "approval");
  const reads = first?.agent === "judge" || first?.agent === "quick-review";
  if (!o.hasText && !o.hasInput && !reads) w.push("The first step has no request text and no input");
  if (list[0]?.agent === "approval") w.push("Approval is first");
  if (list.some((s, i) => s.agent === "approval" && list[i + 1]?.agent === "approval")) w.push("two Approvals in a row");
  return w;
}

/** Ported from the direct2.ts runner. A null cap means no step cap, so a turn never continues on cap. */
export function turnDecision(o: {
  steps: number;
  cap: number | null;
  text: string;
  changed: boolean;
  idle: number;
  turns: number;
  endedBare?: boolean;
}): { decision: "continue" | "answer" | "done" | "stuck"; idle: number } {
  let decision: "continue" | "answer" | "done" | "stuck";
  if (o.cap !== null && o.steps >= o.cap) decision = "continue";
  // Reasoning only at the end (a tool call written inside the reasoning) is unfinished work, not an answer.
  else if (o.endedBare) decision = "continue";
  else if (/\?\s*$/.test(o.text)) decision = "answer";
  // An empty turn that changed nothing is a false finish, not the end; the idle guard ends it after 3 in a row.
  else if (!o.text && !o.changed) decision = "continue";
  else decision = "done";
  const idle = decision === "continue" && !o.changed ? o.idle + 1 : 0;
  if (idle >= 3) decision = "stuck";
  return { decision, idle };
}

const FINDING = /^(?:[-*]|\d+[.)])\s*\[(\w+)\]/;

/** Counts critical and major findings in the judges' NOTES block. null when there is no NOTES block.
 *  A reply that opens with finding lines, or is only "none", is the block without its heading. */
export function countFindings(reply: string): number | null {
  const lines = reply.split(/\r?\n/);
  let start = lines.findIndex((l) => /^\s*NOTES\b/.test(l));
  if (start < 0) {
    const body = lines.map((l) => l.trim()).filter(Boolean);
    if (!body.length) return null;
    if (body.length === 1 && /^[`*_"]*none[`*_".]*$/i.test(body[0])) return 0;
    if (!FINDING.test(body[0])) return null;   // counting below stops at the first line that is not a finding
    start = -1;
  }
  let n = 0;
  for (const raw of lines.slice(start + 1)) {
    const l = raw.trim();
    if (!l) continue;
    if (/^none\b/i.test(l)) continue;
    const m = FINDING.exec(l);
    if (!m) break;
    if (/^(critical|major)$/i.test(m[1])) n++;
  }
  return n;
}

/** The planner asks questions when nothing automatic follows it (next is an Approval, or it is last). */
export function plannerMode(steps: Step[], i: number): "ask" | "auto" {
  const next = steps[i + 1];
  return !next || next.agent === "approval" ? "ask" : "auto";
}

/** Paths from two tree() listings (`path:size:mtimeMs`) that were added, removed or modified; each once, sorted. */
export function changedFiles(before: string[], after: string[]): string[] {
  // Strip the last two `:` segments; the path itself may contain `:` (Windows `D:\...`).
  const parse = (e: string) => {
    const j = e.lastIndexOf(":", e.lastIndexOf(":") - 1);
    return j < 0 ? ([e, ""] as const) : ([e.slice(0, j), e.slice(j)] as const);
  };
  const b = new Map(before.map(parse));
  const a = new Map(after.map(parse));
  const out: string[] = [];
  for (const [p, sig] of a) if (b.get(p) !== sig) out.push(p);
  for (const p of b.keys()) if (!a.has(p)) out.push(p);
  return out.sort();
}
