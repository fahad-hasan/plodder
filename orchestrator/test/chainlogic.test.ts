import { describe, expect, test } from "bun:test";
import { changedFiles, chainWarnings, pendingJobs, collapseRounds, countFindings, checkReport, reportLines, expandRounds, plannerMode, takesEffort, turnDecision, withAutoCoders, type Step } from "../src/chainlogic";

const judge = (model: any = "deepseek"): Step => ({ agent: "judge", model });
const coder = (model: any = "local"): Step => ({ agent: "coder", model });
const planner: Step = { agent: "planner", model: "opus" };
const approval: Step = { agent: "approval" };

describe("withAutoCoders", () => {
  test("a Coder follows Investigate, so it fixes from the report (plan 2026-12-15-investigate-agent)", () => {
    const inv: Step = { agent: "investigate", model: "opus" };
    expect(withAutoCoders([inv])).toEqual([inv, coder()]);
    expect(withAutoCoders([inv, coder()])).toEqual([inv, coder()]);
  });
  test("a Planner after a review plans from its report, so no Coder goes between (the Bug fix preset, operator 2026-12-25)", () => {
    const inv: Step = { agent: "investigate", model: "opus" };
    expect(withAutoCoders([inv, planner, coder(), judge("opus")])).toEqual([inv, planner, coder(), judge("opus"), coder()]);
    expect(withAutoCoders([judge(), planner, coder()])).toEqual([judge(), planner, coder()]);
  });
  test("judge gets a coder after it", () => {
    expect(withAutoCoders([judge()])).toEqual([judge(), coder()]);
  });
  test("a run of judges gets one coder at the end", () => {
    expect(withAutoCoders([judge("local"), judge("deepseek")])).toEqual([judge("local"), judge("deepseek"), coder()]);
  });
  test("quick-review then coder is unchanged", () => {
    const s: Step[] = [{ agent: "quick-review", model: "local" }, coder()];
    expect(withAutoCoders(s)).toEqual(s);
  });
  test("no judges: unchanged", () => {
    const s: Step[] = [planner, approval, coder()];
    expect(withAutoCoders(s)).toEqual(s);
  });
  test("does not mutate its input", () => {
    const s: Step[] = [judge()];
    withAutoCoders(s);
    expect(s.length).toBe(1);
  });
});

// Plan 2026-12-14-art-review-agent: Visual Review with rounds, a Coder built into each round.
// Plan 2026-12-25-switch-model-step: Switch model steps sit between other steps, so the step rules look past them.
describe("Switch model steps", () => {
  const sw: Step = { agent: "switch-model", model: "iq3", name: "Q IQ3" }, j: Step = { agent: "judge", model: "opus" }, c: Step = { agent: "coder", model: "local" };
  test("a Coder after a Judge and a switch is that Judge's Coder", () => expect(withAutoCoders([j, sw, c])).toEqual([j, sw, c]));
  test("an added Coder runs after the switch, on the new model", () => expect(withAutoCoders([j, sw])).toEqual([j, sw, c]));
  test("two Judges with a switch between them get one Coder", () => expect(withAutoCoders([j, sw, j])).toEqual([j, sw, j, c]));
  test("the Planner asks when an Approval follows, also with a switch between", () => {
    const p: Step = { agent: "planner", model: "opus" };
    expect(plannerMode([p, sw, { agent: "approval" }, c], 0)).toBe("ask");
    expect(plannerMode([p, sw, c], 0)).toBe("auto");
    expect(plannerMode([p, sw], 0)).toBe("ask");
  });
  test("a chain that opens with a switch then a Judge needs no request text", () => expect(chainWarnings([sw, j, c], { hasInput: false, hasText: false })).toEqual([]));
});

describe("expandRounds", () => {
  const vr = (rounds?: number): Step => ({ agent: "visual-review", model: "opus", ...(rounds === undefined ? {} : { rounds }) }) as Step;
  test("each round is a Visual Review and its Coder", () => {
    expect(expandRounds([{ agent: "planner", model: "opus" }, { agent: "coder", model: "local" }, vr(2)])).toEqual([
      { agent: "planner", model: "opus" }, { agent: "coder", model: "local" },
      { agent: "visual-review", model: "opus" }, { agent: "coder", model: "local" },
      { agent: "visual-review", model: "opus" }, { agent: "coder", model: "local" },
    ]);
  });
  test("no rounds given is one round", () => {
    expect(expandRounds([vr()])).toEqual([{ agent: "visual-review", model: "opus" }, { agent: "coder", model: "local" }]);
  });
  test("other steps pass through untouched, and auto Coders never add a second Coder after a Visual Review", () => {
    const s: Step[] = [{ agent: "judge", model: "opus" }, { agent: "approval" }];
    expect(expandRounds(s)).toEqual(s);
    expect(withAutoCoders(expandRounds([vr(1)]))).toEqual([{ agent: "visual-review", model: "opus" }, { agent: "coder", model: "local" }]);
    expect(withAutoCoders([vr(1)])).toEqual([vr(1)]);
  });
});

describe("chainWarnings", () => {
  const o = { hasInput: false, hasText: true };
  test("task coder without a plan", () => {
    expect(chainWarnings([{ agent: "task-coder", model: "local" }], o)).toContain("Task Coder has no plan before it");
  });
  test("task coder after a planner is fine", () => {
    expect(chainWarnings([planner, { agent: "task-coder", model: "local" }], o)).not.toContain("Task Coder has no plan before it");
  });
  test("approval first", () => {
    expect(chainWarnings([approval, coder()], o)).toContain("Approval is first");
  });
  test("two approvals in a row", () => {
    expect(chainWarnings([coder(), approval, approval], o)).toContain("two Approvals in a row");
  });
  test("never throws on empty", () => {
    expect(() => chainWarnings([], { hasInput: false, hasText: false })).not.toThrow();
  });
});

describe("turnDecision", () => {
  const base = { steps: 10, cap: 180, text: "all done", changed: true, idle: 0, turns: 1 };
  test("cap reached continues", () => {
    expect(turnDecision({ ...base, steps: 180 })).toEqual({ decision: "continue", idle: 0 });
  });
  test("question answers", () => {
    expect(turnDecision({ ...base, text: "Which one?  " }).decision).toBe("answer");
  });
  test("empty and unchanged continues with idle+1", () => {
    expect(turnDecision({ ...base, text: "", changed: false, idle: 1 })).toEqual({ decision: "continue", idle: 2 });
  });
  test("idle reaching 3 is stuck", () => {
    expect(turnDecision({ ...base, text: "", changed: false, idle: 2 })).toEqual({ decision: "stuck", idle: 3 });
  });
  test("a turn that ended in reasoning only continues, even when files changed (plan 2026-12-14-reasoning-only-ending)", () => {
    expect(turnDecision({ ...base, endedBare: true })).toEqual({ decision: "continue", idle: 0 });
  });
  test("bare endings that change nothing still end as stuck after 3", () => {
    expect(turnDecision({ ...base, endedBare: true, changed: false, idle: 2 })).toEqual({ decision: "stuck", idle: 3 });
  });
  test("normal text is done", () => {
    expect(turnDecision(base)).toEqual({ decision: "done", idle: 0 });
  });
  test("turn 60 is reported as computed", () => {
    expect(turnDecision({ ...base, turns: 60 }).decision).toBe("done");
  });
  test("null cap never continues on cap", () => {
    expect(turnDecision({ ...base, steps: 100000, cap: null }).decision).toBe("done");
  });
});

describe("countFindings", () => {
  test("counts critical and major", () => {
    expect(countFindings("NOTES\n- [critical] a\n- [major] b\n- [minor] c")).toBe(2);
  });
  test("none is 0", () => {
    expect(countFindings("NOTES\nnone")).toBe(0);
  });
  test("no block is null", () => {
    expect(countFindings("I looked around")).toBeNull();
  });
  // Chain mxqt5vkl8h04 (2026-12-17): the cloud Judge wrote its none as a list item under a bold heading.
  test("none as a list item is 0", () => {
    expect(countFindings("**Judge notes**\n\n- none\n\nEvery path matches the plan.\n- **Typo.** minor")).toBe(0);
    expect(countFindings("NOTES\n* none\n")).toBe(0);
    expect(countFindings("NOTES\n1. `none`")).toBe(0);
  });
  test("a word starting with none in a list is not a none", () =>
    expect(countFindings("- nonetheless it works")).toBeNull());
  test("case-insensitive", () => {
    expect(countFindings("NOTES:\n- [Critical] a\n- [MAJOR] b")).toBe(2);
  });
  // Plan 2026-12-14-judge-reliability: finding lines count wherever they are; the count only decides "anything to fix".
  test("findings anywhere in the reply count", () => {
    expect(countFindings("Review text\nNOTES\n- [major] a\n\nThanks, bye\n- [critical] b")).toBe(2);
  });
  test("prose between the heading and the findings is not a false zero", () => {
    expect(countFindings("NOTES\nI traced the input path first.\n- [major] a\n- [critical] b")).toBe(2);
  });
  test("markdown headings and bold severities", () => {
    expect(countFindings("## NOTES\n- **[major]** a\n- `[critical]` b\n- [minor] c")).toBe(2);
    expect(countFindings("**NOTES**\n* [Major] a")).toBe(1);
  });
  test("NOTES: none is 0", () => {
    expect(countFindings("NOTES: none")).toBe(0);
    expect(countFindings("## NOTES\nnone.")).toBe(0);
  });
  // Live 2026-12-14 (judge-opus, chain mxmc79whnmyf): the findings, then a summary of what else was checked.
  test("findings first, then a summary: every finding line counts", () => {
    const reply = "- [major] seen: boss same size\n- [major] seen: red ghost\n\nNothing else turned up in the parts I traced:\n- Cancel with refund.\n- [critical] a third finding after the summary\n\n`npm test` passed 77/77.";
    expect(countFindings(reply)).toBe(3);
  });
  test("a summary first, findings after, no heading", () => {
    expect(countFindings("I traced the code.\n- [major] a")).toBe(1);
  });
  test("only minors is 0", () => {
    expect(countFindings("NOTES\n- [minor] x")).toBe(0);
  });
  // A cloud judge told to "reply with only the NOTES block" may leave the heading out (live 2026-12-12, judge-minimax).
  test("a bare none reply is 0", () => {
    expect(countFindings("none")).toBe(0);
    expect(countFindings("  `none`.\n")).toBe(0);
  });
  test("a reply of only finding lines counts them", () => {
    expect(countFindings("- [critical] a\n- [minor] b\n1. [major] c")).toBe(2);
  });
  test("prose with no finding and no none is null", () => {
    expect(countFindings("I checked it and it looks fine.")).toBeNull();
    expect(countFindings("None of the buttons work.")).toBeNull();
    expect(countFindings("")).toBeNull();
  });
});

describe("plannerMode", () => {
  test("followed by coder is auto", () => expect(plannerMode([planner, coder()], 0)).toBe("auto"));
  test("last step asks", () => expect(plannerMode([planner], 0)).toBe("ask"));
  test("followed by approval asks", () => expect(plannerMode([planner, approval, coder()], 0)).toBe("ask"));
});

describe("changedFiles", () => {
  test("modified, added, removed, unchanged and Windows paths", () => {
    const before = ["a.ts:10:1.5", "gone.ts:5:2", "same.ts:1:1", "D:\\x\\y.ts:10:1.5"];
    const after = ["a.ts:12:1.9", "new.ts:3:4", "same.ts:1:1", "D:\\x\\y.ts:11:1.5"];
    expect(changedFiles(before, after)).toEqual(["D:\\x\\y.ts", "a.ts", "gone.ts", "new.ts"]);
  });
  test("identical is empty", () => expect(changedFiles(["a:1:1"], ["a:1:1"])).toEqual([]));
});

describe("fix round 1", () => {
  test("numbered findings count", () => {
    expect(countFindings("NOTES\n1. [critical] a\n2) [minor] b")).toBe(1);
  });
  test("no request text and no input warns", () => {
    const w = "The first step has no request text and no input";
    expect(chainWarnings([coder()], { hasInput: false, hasText: false })).toContain(w);
    expect(chainWarnings([coder()], { hasInput: true, hasText: false })).not.toContain(w);
    expect(chainWarnings([coder()], { hasInput: false, hasText: true })).not.toContain(w);
  });
  test("a Judge or Quick Review first needs no request text (final fix wave)", () => {
    const w = "The first step has no request text and no input", none = { hasInput: false, hasText: false };
    expect(chainWarnings([judge(), coder()], none)).not.toContain(w);
    expect(chainWarnings([{ agent: "quick-review", model: "local" }, coder()], none)).not.toContain(w);
    expect(chainWarnings([approval, judge("local"), coder()], none)).not.toContain(w);
    expect(chainWarnings([planner, judge()], none)).toContain(w);
  });
});

describe("collapseRounds (plan 2026-12-14-queue-edit)", () => {
  const vr = (rounds?: number) => ({ agent: "visual-review", model: "opus", ...(rounds ? { rounds } : {}) }) as Step;
  test("is the inverse of expandRounds for the chains the form makes", () => {
    for (const steps of [
      [{ agent: "planner", model: "opus" }, { agent: "coder", model: "local" }, vr(1), { agent: "judge", model: "local" }, { agent: "coder", model: "local" }],
      [vr(2), { agent: "approval" }, vr(3)],
      [{ agent: "coder", model: "local" }, vr(5), { agent: "coder", model: "local" }],
    ] as Step[][]) expect(collapseRounds(expandRounds(steps))).toEqual(steps);
  });
  test("leaves steps that are not round pairs alone", () => {
    const steps = [vr(), { agent: "judge", model: "local" }, { agent: "coder", model: "local" }] as Step[];
    expect(collapseRounds(steps)).toEqual(steps);
  });
});

describe("pendingJobs (plan 2026-12-15-background-shell-step-end)", () => {
  const bg = (id: string) => ({ type: "assistant", content: [{ type: "tool", name: "shell", state: { status: "completed", metadata: { status: "running", shellID: id } } }] });
  const result = (id: string) => ({ type: "synthetic", metadata: { source: "shell", shellID: id, jobID: id, state: "completed" } });
  test("a background shell with no result yet is pending", () => {
    expect(pendingJobs([{ type: "idle" }, { type: "assistant", content: [{ type: "text", text: "waiting" }] }, bg("sh_1")])).toEqual(["sh_1"]);
  });
  test("its synthetic result clears it", () => {
    expect(pendingJobs([{ type: "assistant", content: [] }, result("sh_1"), { type: "idle" }, bg("sh_1")])).toEqual([]);
  });
  test("an ordinary shell call is never pending", () => {
    expect(pendingJobs([{ type: "assistant", content: [{ type: "tool", name: "shell", state: { status: "completed", metadata: { status: "completed", exit: 0 } } }] }])).toEqual([]);
  });
  test("only the job without a result is left", () => {
    expect(pendingJobs([bg("sh_2"), result("sh_1"), bg("sh_1")])).toEqual(["sh_2"]);
  });
  test("odd input does not throw", () => {
    expect(pendingJobs(undefined as any)).toEqual([]);
    expect(pendingJobs([null, {}, { type: "assistant" }])).toEqual([]);
  });
});


// plan 2026-12-15-coder-effort-dropdown
describe("effort", () => {
  test("only local Planners, Coders, Task Coders and Judges, and Visual Reviews, take an effort", () => {
    expect(takesEffort({ agent: "coder", model: "local" })).toBe(true);
    expect(takesEffort({ agent: "task-coder", model: "local" })).toBe(true);
    expect(takesEffort({ agent: "visual-review", model: "opus" })).toBe(true);
    expect(takesEffort({ agent: "coder", model: "opus" })).toBe(false);
    expect(takesEffort({ agent: "judge", model: "local" })).toBe(true);
    expect(takesEffort({ agent: "planner", model: "local" })).toBe(true);
    expect(takesEffort({ agent: "judge", model: "opus" })).toBe(false);
    expect(takesEffort({ agent: "planner", model: "opus" })).toBe(false);
    expect(takesEffort({ agent: "quick-review", model: "local" })).toBe(false);
    expect(takesEffort({ agent: "approval" })).toBe(false);
  });
  test("a Visual Review's effort goes to its Coder rounds and comes back on collapse", () => {
    const flat = expandRounds([{ agent: "visual-review", model: "opus", rounds: 2, effort: "low" }]);
    expect(flat).toEqual([
      { agent: "visual-review", model: "opus" }, { agent: "coder", model: "local", effort: "low" },
      { agent: "visual-review", model: "opus" }, { agent: "coder", model: "local", effort: "low" },
    ]);
    expect(collapseRounds(flat)).toEqual([{ agent: "visual-review", model: "opus", rounds: 2, effort: "low" }]);
  });
  test("no effort stays no effort", () => {
    expect(expandRounds([{ agent: "visual-review", model: "opus" }])).toEqual([{ agent: "visual-review", model: "opus" }, { agent: "coder", model: "local" }]);
  });
  test("rounds with different Coder efforts do not merge", () => {
    const steps: Step[] = [{ agent: "visual-review", model: "opus" }, { agent: "coder", model: "local", effort: "low" }, { agent: "visual-review", model: "opus" }, { agent: "coder", model: "local", effort: "xhigh" }];
    expect(collapseRounds(steps)).toEqual([{ agent: "visual-review", model: "opus", rounds: 1, effort: "low" }, { agent: "visual-review", model: "opus", rounds: 1, effort: "xhigh" }]);
  });
});

// Plan 2026-12-17-review-report-tool: the findings a review sends through harness_report.
describe("checkReport", () => {
  test("an empty list is none", () => expect(checkReport({ findings: [] })).toEqual({ findings: [] }));
  test("keeps the fields and lower-cases the severity", () =>
    expect(checkReport({ findings: [{ severity: "Major", title: " The jump does nothing ", where: "src/input.js:12", detail: "Space is not bound." }] }))
      .toEqual({ findings: [{ severity: "major", title: "The jump does nothing", where: "src/input.js:12", detail: "Space is not bound." }] }));
  test("findings sent as JSON text are read", () =>
    expect(checkReport({ findings: '[{"severity":"minor","title":"A typo"}]' })).toEqual({ findings: [{ severity: "minor", title: "A typo" }] }));
  test("no findings list is a problem", () => expect("problems" in checkReport({})).toBe(true));
  test("a bad severity and an empty title are named", () => {
    const r = checkReport({ findings: [{ severity: "high", title: "x" }, { severity: "major", title: "" }] });
    expect("problems" in r && r.problems.join(" ")).toMatch(/finding 1.*severity/);
    expect("problems" in r && r.problems.join(" ")).toMatch(/finding 2.*title/);
  });
});

describe("reportLines", () => {
  test("none for no findings", () => expect(reportLines([])).toBe("none"));
  test("one finding line each, read back by countFindings", () => {
    const s = reportLines([{ severity: "critical", title: "Crash on load", where: "src/main.js:4", detail: "x is undefined" }, { severity: "minor", title: "Typo" }]);
    expect(s).toBe("- [critical] Crash on load (src/main.js:4): x is undefined\n- [minor] Typo");
    expect(countFindings(s)).toBe(1);
  });
});
