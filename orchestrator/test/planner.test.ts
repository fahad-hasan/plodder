import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { makePlan, validatePlan, repairPlan, validateScope, renderPlan, scopeStage, planStage, followUpStage, validateQuestions, renderQuestions, resolveAnswers, SCOPE_SHAPE } from "../src/planner";
import type { Backend, Session, Turn } from "../src/opencode";

const scope = (over: any = {}) => ({
  goal: "Build a small browser racing game with power-ups and best-time scores.",
  domain: "browser 3D racing game", domain_slug: "browser-racing-game",
  brief: "# Browser racing games\n\n" + "Core loop: drive laps against the clock. ".repeat(20),
  features: ["laps", "timer", "power-ups", "high scores", "top speed"].map((name) => ({ name, priority: "must", reason: "named in the request" })),
  questions: [{ id: "q1", question: "How is the score computed?", why: "changes what gets built", options: ["fastest total time wins", "points per second"], recommended: "fastest total time wins" }],
  ...over,
});
const task = (id: string, over: any = {}) => ({ id, goal: `Do the ${id} part fully.`, covers: ["R1"], reads: [], writes: [`src/${id}.js`], tests: [`tests/${id}.test.js`], depends_on: [], done_when: "npx vitest run", ...over });
const plan = (over: any = {}) => ({
  summary: "A small racing game.", test_command: "npx vitest run",
  requirements: [{ id: "R1", text: "The car has a top speed of 60 units per second.", priority: "must", check: "unit" },
                 { id: "R2", text: "Best times are saved in localStorage and shown on the start screen.", priority: "must", check: "playtest" }],
  assumptions: ["score = fastest total time"], out_of_scope: ["multiplayer"], risks: ["steering feel"],
  contracts: [{ name: "car state", owner: "t1", users: ["t2"], text: "{ x, y, angle, speed } in world units" }],
  tasks: [task("t1"), task("t2", { covers: ["R2"], depends_on: ["t1"] })],
  ...over,
});

describe("scope checks", () => {
  test("a good scope passes", () => expect(validateScope(scope(), () => false)).toEqual([]));
  // plan 2026-12-16-guides-for-all-agents: the guide kind is optional and never refused (an unknown one counts as none)
  test("the scope may name a guide kind", () => {
    expect(validateScope(scope({ kind: "game" }), () => false)).toEqual([]);
    expect(validateScope(scope({ kind: "none" }), () => false)).toEqual([]);
    expect(validateScope(scope({ kind: "spaceship" }), () => false)).toEqual([]);
  });
  test("the scope shape asks for the kind, listing the guides", () => {
    expect(SCOPE_SHAPE).toContain('"kind"');
    const line = SCOPE_SHAPE.split("\n").find((l) => l.includes('"kind"'))!;
    for (const k of ["game", "web", "api", "cli", "none"]) expect(line).toContain(k);
  });
  test("a new domain needs a brief; an existing one does not", () => {
    expect(validateScope(scope({ brief: undefined }), () => false).join()).toContain("no brief");
    expect(validateScope(scope({ brief: undefined }), () => true)).toEqual([]);
  });
  test("the recommended option must be one of the options, and at most 6 questions", () => {
    expect(validateScope(scope({ questions: [{ id: "q1", question: "Which input method?", why: "changes what gets built", options: ["keys", "pad"], recommended: "touch" }] }), () => true).join()).toContain("recommended");
    const many = Array.from({ length: 7 }, (_, i) => ({ id: `q${i + 1}`, question: "Another question here?", options: ["a", "b"], recommended: "a" }));
    expect(validateScope(scope({ questions: many }), () => true).join()).toContain("0 to 6");
  });
});

describe("plan checks", () => {
  test("a good plan passes", () => expect(validatePlan(plan())).toEqual([]));
  test("every must requirement is covered by a task", () => {
    expect(validatePlan(plan({ tasks: [task("t1"), task("t2", { depends_on: ["t1"] })] })).join()).toContain("R2 is a must but no task covers it");
  });
  test("covers must name real requirements and cannot be empty", () => {
    expect(validatePlan(plan({ tasks: [task("t1", { covers: ["R9"] }), task("t2", { covers: ["R2"], depends_on: ["t1"] })] })).join()).toContain("unknown requirement R9");
    expect(validatePlan(plan({ tasks: [task("t1", { covers: [] }), task("t2", { covers: ["R1", "R2"], depends_on: ["t1"] })] })).join()).toContain("covers must list");
  });
  test("a contract user must depend on its owner", () => {
    expect(validatePlan(plan({ tasks: [task("t1"), task("t2", { covers: ["R2"] })] })).join()).toContain("must depend");
  });
  test("requirement checks are from the fixed list", () => {
    const p = plan(); p.requirements[0].check = "vibes";
    expect(validatePlan(p).join()).toContain("check must be one of");
  });
  test("the existing graph checks still apply", () => {
    expect(validatePlan(plan({ tasks: [task("t1", { depends_on: ["t2"] }), task("t2", { covers: ["R2"], depends_on: ["t1"] })] })).join()).toContain("cycle");
  });
});

class ScriptedPlanner implements Backend {
  replies: string[] = []; prompts: string[] = []; private out = "";
  constructor(private script: string[]) {}
  agents: string[] = [];
  async createSession(_dir?: string, agent?: string): Promise<Session> { if (agent) this.agents.push(agent); return { id: "p1" }; }
  async prompt(_s: Session, text: string) { this.prompts.push(text); this.out = this.script.shift() ?? ""; }
  async wait() {}
  async lastTurn(): Promise<Turn> { return { text: this.out, inputTokens: 1, outputTokens: 1, reasoningTokens: 0, toolCalls: 0 }; }
  async interrupt() {}
}
const json = (x: unknown) => "```json\n" + JSON.stringify(x) + "\n```";
const setup = () => {
  const dir = mkdtempSync(join(tmpdir(), "planner-"));
  mkdirSync(join(dir, "skills", "plan"), { recursive: true });
  writeFileSync(join(dir, "skills", "plan", "scope.md"), "SCOPE SKILL TEXT");
  writeFileSync(join(dir, "skills", "plan", "requirements.md"), "REQUIREMENTS SKILL TEXT");
  return dir;
};

describe("two-stage planning", () => {
  test("scope, then plan; a new brief is saved as a draft; recommended answers are used and passed on", async () => {
    const dir = setup();
    const b = new ScriptedPlanner([json(scope()), json(plan())]);
    const r = await makePlan({ backend: b, root: dir, request: "Build a racing game", testCommand: "none", repoMap: "", skillsDir: join(dir, "skills"), turn: async (s, t) => { await b.prompt(s, t); return b.lastTurn(); } });
    expect(b.prompts[0]).toContain("SCOPE SKILL TEXT");
    expect(b.prompts[1]).toContain("REQUIREMENTS SKILL TEXT");
    expect(b.prompts[1]).toContain("q1 How is the score computed? -> fastest total time wins (your recommendation");
    expect(r.answers.q1).toBe("fastest total time wins");
    expect(existsSync(join(dir, "skills", "domains", "browser-racing-game.draft.md"))).toBe(true);
    expect(r.markdown).toContain("| R2 | Best times are saved");
    expect(r.graph.tasks[1].covers).toEqual(["R2"]);
  });

  test("an existing brief is reused (its text goes into stage 2) and operator answers win", async () => {
    const dir = setup();
    mkdirSync(join(dir, "skills", "domains"), { recursive: true });
    writeFileSync(join(dir, "skills", "domains", "browser-racing-game.md"), "# Racing brief\nAPPROVED BRIEF BODY");
    const b = new ScriptedPlanner([json(scope({ brief: undefined })), json(plan())]);
    const r = await makePlan({ backend: b, root: dir, request: "Build a racing game", testCommand: "none", repoMap: "", skillsDir: join(dir, "skills"), answers: { q1: "points per second" }, turn: async (s, t) => { await b.prompt(s, t); return b.lastTurn(); } });
    expect(b.prompts[0]).toContain("- browser-racing-game: Racing brief");
    expect(b.prompts[1]).toContain("APPROVED BRIEF BODY");
    expect(b.prompts[1]).toContain("-> points per second (operator)");
    expect(r.briefPath).toBeUndefined();
  });

  test("an invalid stage is sent back with its problems", async () => {
    const dir = setup();
    const bad = plan({ tasks: [task("t1"), task("t2", { depends_on: ["t1"] })] });   // R2 uncovered
    const b = new ScriptedPlanner([json(scope()), json(bad), json(plan())]);
    await makePlan({ backend: b, root: dir, request: "Build a racing game", testCommand: "none", repoMap: "", skillsDir: join(dir, "skills"), turn: async (s, t) => { await b.prompt(s, t); return b.lastTurn(); } });
    expect(b.prompts[2]).toContain("R2 is a must but no task covers it");
  });

  test("the rendered plan lists questions with their answers and tasks as a checklist", () => {
    const md = renderPlan({ scope: scope() as any, answers: { q1: "fastest total time wins" }, plan: plan() as any, request: "Build a racing game" });
    expect(md).toContain("Answer: **fastest total time wins** (recommended)");
    expect(md).toContain("- [ ] **t2** (after t1)");
  });
});

describe("asking the operator between the stages", () => {
  test("questions are lettered with the recommendation marked", () => {
    const q = renderQuestions(scope() as any);
    expect(q).toContain("q1. How is the score computed?");
    expect(q).toContain("a) fastest total time wins  (recommended)");
    expect(q).toContain("b) points per second");
  });
  test("letters become option text; anything else is the operator's own answer; blanks are left out", () => {
    const sc = scope({ questions: [
      { id: "q1", question: "How is the score computed?", why: "changes what gets built", options: ["fastest total time wins", "points per second"], recommended: "fastest total time wins" },
      { id: "q2", question: "How many laps?", why: "changes what gets built", options: ["1", "3"], recommended: "3" },
      { id: "q3", question: "Which look?", why: "changes what gets built", options: ["prototype", "polished"], recommended: "polished" } ] }) as any;
    expect(resolveAnswers(sc, { q1: "b", q2: "5 laps, with a lap counter", q3: " " })).toEqual({ q1: "points per second", q2: "5 laps, with a lap counter" });
  });
  test("stage 2 later, in a fresh turn, resends the request, the scope and a brief written in stage 1", async () => {
    const dir = setup();
    const b = new ScriptedPlanner([json(scope()), json(plan())]);
    const o = { backend: b, root: dir, request: "Build a racing game", testCommand: "none", repoMap: "", skillsDir: join(dir, "skills"), turn: async (s: any, t: string) => { await b.prompt(s, t); return b.lastTurn(); } };
    const sr = await scopeStage(o);
    expect(sr.briefIsNew).toBe(true);
    const saved = JSON.parse(JSON.stringify(sr));            // what scope.json holds
    const r = await planStage({ ...o, answers: { q1: "points per second" } }, saved, false);
    expect(b.prompts[1]).toContain("REQUEST:\nBuild a racing game");
    expect(b.prompts[1]).toContain("SCOPE YOU WROTE IN STAGE 1");
    expect(b.prompts[1]).toContain("DOMAIN BRIEF (browser-racing-game)");
    expect(b.prompts[1]).toContain("-> points per second (operator)");
    expect(r.answers.q1).toBe("points per second");
  });
  test("in one go the brief just written is not sent twice", async () => {
    const dir = setup();
    const b = new ScriptedPlanner([json(scope()), json(plan())]);
    await makePlan({ backend: b, root: dir, request: "Build a racing game", testCommand: "none", repoMap: "", skillsDir: join(dir, "skills"), turn: async (s, t) => { await b.prompt(s, t); return b.lastTurn(); } });
    expect(b.prompts[1]).not.toContain("DOMAIN BRIEF");
    expect(b.prompts[1]).not.toContain("SCOPE YOU WROTE");
  });
});

describe("round 2 questions", () => {
  const q = (id: string, over: any = {}) => ({ id, question: "Which scenery matters most?", why: "decides which models get built", options: ["trees", "grandstand"], recommended: "trees", ...over });
  test("at most 3, ids not already used, and each says why it matters", () => {
    expect(validateQuestions([q("q2"), q("q3"), q("q4")], 3, ["q1"])).toEqual([]);
    expect(validateQuestions([q("q2"), q("q3"), q("q4"), q("q5")], 3, ["q1"]).join()).toContain("0 to 3");
    expect(validateQuestions([q("q1")], 3, ["q1"]).join()).toContain("not one of q1");
    expect(validateQuestions([q("q2", { why: "" })], 3, ["q1"]).join()).toContain('"why"');
  });
  test("the follow-up gets the request, the scope, the brief and the answers, and returns its questions", async () => {
    const dir = setup();
    writeFileSync(join(dir, "skills", "plan", "followup.md"), "FOLLOWUP SKILL TEXT");
    const b = new ScriptedPlanner([json({ questions: [q("q2")] })]);
    const o = { backend: b, root: dir, request: "Build a good-looking racing game", testCommand: "none", repoMap: "", skillsDir: join(dir, "skills"), turn: async (s: any, t: string) => { await b.prompt(s, t); return b.lastTurn(); } };
    const more = await followUpStage(o, { scope: scope() as any, session: { id: "p2" }, briefText: "BRIEF BODY", briefIsNew: true }, { q1: "points per second" });
    expect(more.map((x) => x.id)).toEqual(["q2"]);
    for (const part of ["FOLLOWUP SKILL TEXT", "Build a good-looking racing game", "BRIEF BODY", "-> points per second (operator)", "ids continue after q1"]) expect(b.prompts[0]).toContain(part);
  });
  test("an empty follow-up is fine", async () => {
    const dir = setup();
    const b = new ScriptedPlanner([json({ questions: [] })]);
    const o = { backend: b, root: dir, request: "x", testCommand: "none", repoMap: "", skillsDir: join(dir, "skills"), turn: async (s: any, t: string) => { await b.prompt(s, t); return b.lastTurn(); } };
    expect(await followUpStage(o, { scope: scope() as any, session: { id: "p2" }, briefText: "", briefIsNew: false }, {})).toEqual([]);
  });
  test("questions show why they matter", () => expect(renderQuestions(scope() as any)).toContain("Why it matters: changes what gets built"));
});

describe("mechanical repairs before the checks", () => {
  test("a contract user gets the missing link to its owner", () => {
    const p = plan({ tasks: [task("t1"), task("t2", { covers: ["R2"] })] });
    expect(repairPlan(p)).toEqual(['t2 now depends on t1 (it uses "car state")']);
    expect(validatePlan(p)).toEqual([]);
  });
  test("two tasks writing the same file are ordered, the later after the earlier", () => {
    const p = plan({ contracts: [], tasks: [task("t1"), task("t2", { covers: ["R2"], writes: ["src/t1.js"] })] });
    expect(repairPlan(p).join()).toContain("t2 now depends on t1 (both write src/t1.js)");
    expect(validatePlan(p)).toEqual([]);
  });
  test("no link that would make a cycle: the problem goes back to the planner instead", () => {
    // t1 depends on t2, and the contract says t1 owns what t2 uses: linking t2 -> t1 would be a cycle.
    const p = plan({ tasks: [task("t1", { depends_on: ["t2"] }), task("t2", { covers: ["R2"] })] });
    expect(repairPlan(p)).toEqual([]);
    expect(validatePlan(p).join()).toContain("must depend");
  });
  test("the setup task with no covers delivers the build requirement", () => {
    const p = plan();
    p.requirements.push({ id: "R3", text: "npm run dev starts the game on localhost.", priority: "must", check: "build" });
    p.tasks[0].covers = []; p.tasks[1].covers = ["R1", "R2", "R3"];
    expect(repairPlan(p)).toEqual(["t1 covers R3 (the setup task)"]);
  });
  test("a malformed plan is left for the checks to report", () => expect(repairPlan({ tasks: "nope" })).toEqual([]));
});

describe("plan size note (continuous mode, operator 2026-12-07)", () => {
  const big = () => plan({ tasks: Array.from({ length: 9 }, (_, i) => task(`t${i + 1}`, { covers: ["R1", "R2"], depends_on: i ? [`t${i}`] : [] })) });
  const opts = (b: ScriptedPlanner, dir: string) => ({ backend: b, root: dir, request: "Build a racing game", testCommand: "none", repoMap: "", skillsDir: join(dir, "skills"), lenient: true, turn: async (s: any, t: string) => { await b.prompt(s, t); return b.lastTurn(); } });
  test("a plan over 5 tasks is sent back once; a smaller answer is used", async () => {
    const dir = setup();
    const b = new ScriptedPlanner([json(scope()), json(big()), json(plan())]);
    const r = await makePlan(opts(b, dir));
    expect(b.prompts.length).toBe(3);
    expect(b.prompts[2]).toContain("Your plan has 9 tasks");
    expect(r.plan.tasks.length).toBe(2);
  });
  test("the planner may keep its plan, and an unusable answer keeps the first plan", async () => {
    const dir = setup();
    const keep = new ScriptedPlanner([json(scope()), json(big()), json(big())]);
    expect((await makePlan(opts(keep, dir))).plan.tasks.length).toBe(9);
    const junk = new ScriptedPlanner([json(scope()), json(big()), "no json here"]);
    expect((await makePlan(opts(junk, dir))).plan.tasks.length).toBe(9);
    expect(junk.prompts.length).toBe(3);
  });
  test("a plan of 5 tasks or fewer is not sent back, and phased mode never is", async () => {
    const dir = setup();
    const small = new ScriptedPlanner([json(scope()), json(plan())]);
    await makePlan(opts(small, dir));
    expect(small.prompts.length).toBe(2);
    const phased = new ScriptedPlanner([json(scope()), json(big())]);
    await makePlan({ ...opts(phased, dir), lenient: false });
    expect(phased.prompts.length).toBe(2);
  });
});

describe("v3 Part A: the planner faces the operator (continuous mode)", () => {
  const opts = (b: ScriptedPlanner, dir: string, lenient: boolean) => ({ backend: b, root: dir, request: "Build a racing game", testCommand: "none", repoMap: "", skillsDir: join(dir, "skills"), lenient, turn: async (s: any, t: string) => { await b.prompt(s, t); return b.lastTurn(); } });
  const milestones = { summary: "A racing game.", requirements: plan().requirements, assumptions: ["a"], out_of_scope: ["b"], risks: ["c"],
    tasks: [{ id: "t1", goal: "A car drives around a simple track.", outcome: "done when the user can drive a lap", covers: ["R1"], depends_on: [] },
            { id: "t2", goal: "Laps are timed and best times kept.", outcome: "done when the user sees a best time after a lap", covers: ["R2"], depends_on: ["t1"] }] };
  test("scope drills into the idea; stage 2 asks for milestones in user terms, without the task-card skill", async () => {
    const dir = setup();
    const b = new ScriptedPlanner([json(scope()), json(milestones)]);
    const r = await makePlan(opts(b, dir, true));
    expect(b.prompts[0]).toContain("TURN 1 OF 2: SCOPE AND QUESTIONS");
    expect(b.prompts[0]).not.toContain("SCOPE SKILL TEXT");     // the rules live in planner.md, not in the turn
    expect(b.prompts[0]).not.toContain("TEST COMMAND");
    expect(b.prompts[1]).toContain("TURN 2 OF 2: THE PLAN.");
    expect(b.prompts[1]).toContain("recommended, not confirmed");
    expect(b.prompts[0]).not.toContain("BRIEF");                 // no domain briefs in continuous mode (operator 2026-12-09)
    expect(b.prompts[0]).not.toContain('"brief"');
    expect(b.prompts[0]).toContain("Features: at most 15");
    expect(b.prompts[1]).not.toContain("DOMAIN BRIEF");                          // read in turn 1, not resent
    expect(b.prompts[1]).not.toContain('"check"');
    expect(b.agents).toEqual(["planner-local"]);
    expect(b.prompts[1]).toContain('"outcome": "done when the user can ..."');
    expect(b.prompts[1]).not.toContain("REQUIREMENTS SKILL TEXT");
    expect(r.plan.tasks[0].done_when).toBe("none");
    expect((r.plan.tasks[0] as any).outcome).toContain("drive a lap");
    expect(r.markdown).toContain("## Milestones");
    expect(r.markdown).toContain("Done when the user can drive a lap");
    expect(r.markdown).not.toContain("## Contracts");
    expect(b.prompts[1]).toContain('"pitfalls"');
    expect(r.briefText).toBeUndefined();                          // nothing for the worker's design turn
    expect(existsSync(join(dir, "skills", "domains", "browser-racing-game.draft.md"))).toBe(false);   // the scope's brief is not saved
  });
  test("plan uses the agent it is given", async () => {
    const dir = setup();
    const b = new ScriptedPlanner([json(scope()), json(milestones)]);
    await makePlan({ ...opts(b, dir, true), agent: "planner-opus" });
    expect(b.agents[0]).toBe("planner-opus");
  });
  test("continuous mode: an existing brief is not offered, and pitfalls reach the plan markdown", async () => {
    const dir = setup();
    mkdirSync(join(dir, "skills", "domains"), { recursive: true });
    writeFileSync(join(dir, "skills", "domains", "browser-racing-game.md"), "# Racing brief\nAPPROVED BRIEF BODY");
    const b = new ScriptedPlanner([json(scope({ brief: undefined })), json({ ...milestones, pitfalls: ["the car clips through walls: keep it on the track"] })]);
    const r = await makePlan(opts(b, dir, true));
    expect(b.prompts.join("\n")).not.toContain("APPROVED BRIEF BODY");
    expect(b.prompts[0]).not.toContain("browser-racing-game: ");
    expect(r.markdown).toContain("## Pitfalls to avoid");
    expect(r.markdown).toContain("- the car clips through walls: keep it on the track");
  });
  test("phased mode keeps its prompts and shape", async () => {
    const dir = setup();
    const b = new ScriptedPlanner([json(scope()), json(plan())]);
    const r = await makePlan(opts(b, dir, false));
    expect(b.prompts[0]).not.toContain("TURN 1 OF 2");
    expect(b.prompts[0]).toContain("SCOPE SKILL TEXT");
    expect(b.agents).toEqual(["planner-local"]);
    expect(b.prompts[1]).toContain("REQUIREMENTS SKILL TEXT");
    expect(r.markdown).toContain("## Tasks");
  });
});

test("planner.md is a product requirements planner (operator review 2026-12-09)", () => {
  // The Mac tree keeps prompts in harness/opencode/agents; staging and the live copy keep them beside the orchestrator.
  const where = [join(import.meta.dir, "..", "..", "opencode", "agents"), join(import.meta.dir, "..", "agents"), join(import.meta.dir, "..", "..", "opencode", "agents")].find((d) => existsSync(join(d, "planner.md")));
  if (!where) throw new Error("planner.md not found");
  const md = readFileSync(join(where, "planner.md"), "utf8");
  for (const s of ["Your plan is a product requirements document", "Leave the technical design to the worker", "A fact you can look up is never a question",
    "Never ask about, or choose, the technology", "unless the operator already specified a technology or framework", "the essential and common features,", "production-ready software: complete, robust and finished", "Leave nice-to-have extras out unless the request asks for them", "Pitfalls:", "Keep replies brief and precise", "Milestones go in the \"tasks\" list", "call it once before you reply"]) expect(md).toContain(s);
  for (const s of ["4 searches", "the brief's", "domain brief", "Decide, do not deliberate"]) expect(md).not.toContain(s);   // operator review 2026-12-09
  expect(md).not.toMatch(/game|racing|player|polished|\u2014/i);
});

test("cli.ts reads --worker once (opt() removes what it reads; run 9b ran phased when it was read twice)", () => {
  const src = readFileSync(join(import.meta.dir, "..", "src", "cli.ts"), "utf8");
  expect(src.match(/opt\("--worker"\)/g)?.length).toBe(1);
});
