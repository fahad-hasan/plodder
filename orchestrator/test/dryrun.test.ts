// Chain dry run (plan 2026-12-12-agent-chains, Task 8a; operator 2026-12-12: "dry run the change in different configs
// with fake model/sessions and have adequate tests"). The real chain.ts, queue.ts (+ queued.ts handler) and
// dashboard server.ts run as child processes against a fake OpenCode (fakeoc.ts), a fake `cli.ts plan` and a fake
// powershell.exe, all in one temp folder (dryrun/env.ts). Each config checks the final task state, the agent id of
// every step's sessions (`<key>-<model>`), that every session in the project belongs to a step, and that nothing
// touched opencode.json (a mode-000 decoy in the fake HOME, plus an fs tracer in every child process).
//   cd orchestrator && bun test test/dryrun.test.ts

import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { defaultReply } from "./fakeoc";
import { PRICES, REPO, startDryRun, type DryRun } from "./dryrun/env";

let d: DryRun;
beforeAll(async () => { d = await startDryRun({ dashboard: true }); }, 60_000);
afterAll(async () => { await d?.stop(); }, 30_000);

const T = 90_000;   // per config: a few chain.ts launches and fake turns
const S = (agent: string, model = "local") => ({ agent, model });
const APPROVAL = { agent: "approval" };
const PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
const Q = (id: string, question: string) => ({ id, question, options: ["Yes", "No", "Only on the main screen"], recommended: "Yes" });

const view = async () => d.q("/view");
const task = async (id: string) => (await view()).tasks.find((t: any) => t.id === id);
async function waitTask(id: string, pred: (t: any) => boolean, what: string, ms = 60_000): Promise<any> {
  const end = Date.now() + ms;
  let t: any;
  while (Date.now() < end) {
    t = await task(id);
    if (t && pred(t)) return t;
    await Bun.sleep(150);
  }
  throw new Error(`task ${id}: timed out waiting for ${what}; last state ${t?.state} ${t?.error ?? ""} ${t?.result ?? ""}`);
}
const isState = (...s: string[]) => (t: any) => s.includes(t.state);
async function add(project: string, steps: unknown[], text: string, extra: Record<string, unknown> = {}): Promise<any> {
  const r = await d.q("/add", { task: { dir: join(d.code, project), text, kind: "chain", steps, ...extra }, by: "dryrun" });
  if (!r.ok) throw new Error(`add: ${r.error}`);
  return r.task;
}
async function act(path: string, body: unknown) { const r = await d.q(path, body); if (!r.ok) throw new Error(`${path}: ${r.error}`); }
/** Runs `f` with the queue paused and always unpauses it, so a failure here never leaves the shared queue paused. */
async function paused<T>(f: () => Promise<T>): Promise<T> {
  await act("/pause", { paused: true });
  try { return await f(); } finally { await act("/pause", { paused: false }); }
}
const chain = async (id: string): Promise<{ chain: any; state: any; planLabel?: string }> => d.q(`/chain?id=${id}`);
const ses = (id: string) => d.fake.sessions.get(id)!;
const outputs = (project: string): any[] => JSON.parse(readFileSync(join(d.code, project, ".harness", "outputs.json"), "utf8"));
const cliCalls = (project: string) => d.jsonl("cli").filter((c) => c.argv[1] === join(d.code, project));
const psCalls = (project: string) => d.jsonl("ps").filter((c) => c.cwd === join(d.code, project));

/** Every step's sessions run as the agent id the step names (null: none, for an Approval or a step that never ran),
 *  and every session the fake saw in the project belongs to one of the chain's steps. */
async function expectAgents(id: string, project: string, want: (string | null)[]) {
  const { state } = await chain(id);
  want.forEach((w, i) => {
    const list: string[] = state.steps[i].sessions;
    if (w === null) expect({ step: i + 1, sessions: list }).toEqual({ step: i + 1, sessions: [] });
    else {
      expect({ step: i + 1, n: list.length > 0 }).toEqual({ step: i + 1, n: true });
      for (const s of list) expect({ step: i + 1, agent: ses(s)?.agent }).toEqual({ step: i + 1, agent: w });
    }
  });
  const mine = state.steps.flatMap((s: any) => s.sessions);
  return { mine, all: d.fake.inDir(join(d.code, project)).map((s) => s.id) };
}
async function expectOwnSessions(ids: string[], project: string) {
  const mine = (await Promise.all(ids.map(async (id) => (await chain(id)).state.steps.flatMap((s: any) => s.sessions)))).flat();
  expect([...mine].sort()).toEqual(d.fake.inDir(join(d.code, project)).map((s) => s.id).sort());
}

/** Nothing read opencode.json; every OpenCode call carried the fake service.json's password; every agent id exists. */
function expectClean() {
  expect(d.jsonl("trace")).toEqual([]);
  expect(d.jsonl("tracer-errors")).toEqual([]);   // every tracer hook (node:fs and Bun.file) was installed
  expect(statSync(d.decoy).mode & 0o777).toBe(0);
  expect(d.fake.calls.filter((c) => !c.authorized)).toEqual([]);
  expect([...d.fake.sessions.values()].filter((s) => !s.known).map((s) => s.agent)).toEqual([]);
}

test("1. Small change: Coder [done, 1 step]", async () => {
  d.project("c01");
  const t = await add("c01", [S("coder")], "Fix the typo in the title.");
  const end = await waitTask(t.id, isState("done", "failed"), "done");
  expect(end.state).toBe("done");
  expect(end.result).toBe("chain done (1 steps)");
  const { state } = await chain(t.id);
  expect(state.steps.map((s: any) => s.status)).toEqual(["done"]);
  await expectAgents(t.id, "c01", ["coder-local"]);
  await expectOwnSessions([t.id], "c01");
  expect(ses(state.steps[0].sessions[0]).prompts[0]).toStartWith("Fix the typo in the title.");
  expect(outputs("c01").map((o) => o.label)).toEqual(["Coder changes"]);
  expect(readFileSync(state.steps[0].output, "utf8")).toMatch(/Changed files:\n- src\/coder-local-ses_\d+-1\.txt/);
  expectClean();
}, T);

test("2. Feature: Planner(deepseek) > Approval > Coder > Judge(deepseek) > Coder, 2 question rounds, approve with a note", async () => {
  d.project("c02");
  d.fixture("c02", { rounds: [[Q("q1", "Show a reset button?"), Q("q2", "Confirm before reset?")], [Q("q3", "Where does it go?")]] });
  const t = await add("c02", [S("planner", "deepseek"), APPROVAL, S("coder"), S("judge", "deepseek"), S("coder")], "Add a reset button. dry:judge-deepseek=2");
  let w = await waitTask(t.id, isState("questions", "failed", "done"), "round 1 questions");
  expect(w.state).toBe("questions");
  expect(w.questions.map((q: any) => q.id)).toEqual(["q1", "q2"]);
  await act("/answer", { id: t.id, answers: { q1: "b" } });
  w = await waitTask(t.id, (x) => (x.state === "questions" && x.questions?.[0]?.id === "q3") || ["failed", "done", "plan_ready"].includes(x.state), "round 2 questions");
  expect(w.questions.map((q: any) => q.id)).toEqual(["q3"]);
  await act("/answer", { id: t.id, answers: { q3: "Only on the main screen" } });
  w = await waitTask(t.id, isState("plan_ready", "failed", "done"), "the approval");
  expect(w.state).toBe("plan_ready");
  expect(w.step).toBe(2);
  const plan = await d.q(`/plan?id=${t.id}`);
  expect(plan.markdown).toContain("Written by planner-deepseek");
  await act("/approve", { id: t.id, note: "Keep the reset button small." });
  const end = await waitTask(t.id, isState("done", "failed"), "done");
  expect(end.state).toBe("done");

  const { state } = await chain(t.id);
  expect(state.steps.map((s: any) => s.status)).toEqual(["done", "done", "done", "done", "done"]);
  expect(state.steps[0].answers).toEqual([{ q1: "b", q2: "Yes" }, { q3: "Only on the main screen" }]);
  expect(state.steps[1]).toMatchObject({ approved: true, note: "Keep the reset button small." });
  // the planner: --ask, then --continue per answered round, always as planner-deepseek
  const calls = cliCalls("c02");
  expect(calls.map((c) => (c.argv.includes("--ask") ? "ask" : c.argv.includes("--continue") ? "continue" : "other"))).toEqual(["ask", "continue", "continue"]);
  for (const c of calls) expect(c.argv.slice(-2)).toEqual(["--agent", "planner-deepseek"]);
  expect(calls.map((c) => c.answers ?? null)).toEqual([null, { q1: "b", q2: "Yes" }, { q3: "Only on the main screen" }]);
  // the note reaches step 3 and every later step (plan 2026-12-18-chain-messages)
  const coder3 = ses(state.steps[2].sessions[0]), coder5 = ses(state.steps[4].sessions[0]);
  expect(coder3.prompts[0]).toContain("Note from the operator: Keep the reset button small.");
  expect(coder3.prompts[0]).toContain("Input (Feature plan: Plan for c02)");
  expect(coder5.prompts[0]).toContain("Note from the operator: Keep the reset button small.");
  // the judge's 2 findings: step 5 runs with both
  expect(state.steps[3].findings).toBe(2);
  expect(coder5.prompts[0]).toContain("judge-deepseek finding 1");
  expect(coder5.prompts[0]).toContain("judge-deepseek finding 2");
  expect(ses(state.steps[3].sessions[0]).prompts[0]).toContain("PACK:\nFAKE PACK of");
  expect(psCalls("c02").length).toBe(1);
  await expectAgents(t.id, "c02", ["planner-deepseek", null, "coder-local", "judge-deepseek", "coder-local"]);
  expect(state.steps[0].sessions.length).toBe(3);   // one per cli.ts call
  await expectOwnSessions([t.id], "c02");
  expect(outputs("c02").map((o) => o.label).sort()).toEqual(["Coder changes", "Coder changes", "Feature plan: Plan for c02", "Judge findings"]);
  expectClean();
}, T);

test("3. Feature (auto): no Approval, judge none [done; step 5 skipped; planner ran --accept-recommendations]", async () => {
  d.project("c03");
  d.fixture("c03", { rounds: [[Q("q1", "Show a reset button?")]] });
  const t = await add("c03", [S("planner", "deepseek"), S("coder"), S("judge", "deepseek"), S("coder")], "Add a reset button. dry:judge-deepseek=0");
  const end = await waitTask(t.id, isState("done", "failed", "questions", "plan_ready"), "done");
  expect(end.state).toBe("done");
  const { state } = await chain(t.id);
  expect(state.steps.map((s: any) => s.status)).toEqual(["done", "done", "done", "skipped"]);
  expect(state.steps[3].note).toBe("nothing to fix");
  expect(state.steps[2].findings).toBe(0);
  const calls = cliCalls("c03");
  expect(calls.length).toBe(1);
  expect(calls[0].argv).toContain("--accept-recommendations");
  expect(calls[0].argv).not.toContain("--ask");
  expect(calls[0].argv.slice(-2)).toEqual(["--agent", "planner-deepseek"]);
  // the cloud judge got the coder's notes in its pack
  const ps = psCalls("c03");
  expect(ps.length).toBe(1);
  expect(ps[0].argv.at(-1)).toContain("-Notes '");
  await expectAgents(t.id, "c03", ["planner-deepseek", "coder-local", "judge-deepseek", null]);
  await expectOwnSessions([t.id], "c03");
  expectClean();
}, T);

test("4. Planner(local) alone [questions > answered > done, Plan v1]; then Planner(opus) carrying it forward [Plan v2]", async () => {
  d.project("c04", { "README.md": "# empty project\n" });
  d.fixture("c04", { rounds: [[Q("q1", "Single player?")]], summary: "Counter game" });
  const t1 = await add("c04", [S("planner")], "Plan a counter game.");
  const w = await waitTask(t1.id, isState("questions", "failed", "done"), "questions");
  expect(w.state).toBe("questions");
  await act("/answer", { id: t1.id, answers: { q1: "a" } });
  const e1 = await waitTask(t1.id, isState("done", "failed"), "done");
  expect(e1.state).toBe("done");
  const o1 = outputs("c04");
  expect(o1.map((o) => [o.label, o.kind])).toEqual([["Plan v1", "plan"]]);
  await expectAgents(t1.id, "c04", ["planner-local"]);
  for (const c of cliCalls("c04")) expect(c.argv.slice(-2)).toEqual(["--agent", "planner-local"]);

  d.fixture("c04", { rounds: [], summary: "Counter game v2" });
  const t2 = await add("c04", [S("planner", "opus")], "Add a high score table.", { continuesFrom: o1[0].id });
  const e2 = await waitTask(t2.id, isState("done", "failed", "questions"), "done");
  expect(e2.state).toBe("done");
  expect(e2.continuesFrom).toBe(o1[0].path);
  const labels = outputs("c04").map((o) => o.label);
  expect(labels).toEqual(["Plan v1", "Plan v2"]);
  const calls2 = cliCalls("c04").slice(2);
  expect(calls2.map((c) => c.argv.slice(-2).join(" "))).toEqual(["--agent planner-opus", "--agent planner-opus"]);
  expect(calls2[0].request).toContain(`Input (Plan v1): ${o1[0].path}`);
  expect(calls2[0].request).toContain("Written by planner-local (fake planner).");
  expect(calls2[0].request).toContain(`Plan of record: ${o1[0].path}`);
  const { state } = await chain(t2.id);
  expect(state.planOfRecord).toEndWith("1-planner/plan.md");
  await expectAgents(t2.id, "c04", ["planner-opus"]);
  await expectOwnSessions([t1.id, t2.id], "c04");
  expectClean();
}, T);

test("5. Operator's example: Planner > Coder > Quick Review(none) > Coder > Judge(1) > Coder [step 4 skipped, 6 ran]", async () => {
  d.project("c05");
  const t = await add("c05", [S("planner"), S("coder"), S("quick-review"), S("coder"), S("judge", "deepseek"), S("coder")], "Add dark mode. dry:quick-review-local=0 dry:judge-deepseek=1");
  const end = await waitTask(t.id, isState("done", "failed", "questions", "plan_ready"), "done");
  expect(end.state).toBe("done");
  const { state } = await chain(t.id);
  expect(state.steps.map((s: any) => s.status)).toEqual(["done", "done", "done", "skipped", "done", "done"]);
  expect(state.steps[2].findings).toBe(0);
  expect(state.steps[4].findings).toBe(1);
  expect(ses(state.steps[5].sessions[0]).prompts[0]).toContain("judge-deepseek finding 1");
  expect(cliCalls("c05")[0].argv).toContain("--accept-recommendations");
  expect(cliCalls("c05")[0].argv.slice(-2)).toEqual(["--agent", "planner-local"]);
  await expectAgents(t.id, "c05", ["planner-local", "coder-local", "quick-review-local", null, "judge-deepseek", "coder-local"]);
  await expectOwnSessions([t.id], "c05");
  expectClean();
}, T);

test("6. Judge(local) > Judge(deepseek) > Coder [one Coder; the second judge sees the first's findings; the coder gets both]", async () => {
  d.project("c06");
  const t = await add("c06", [S("judge"), S("judge", "deepseek"), S("coder")], "Check the scoring. dry:judge-local=1 dry:judge-deepseek=1");
  const end = await waitTask(t.id, isState("done", "failed"), "done");
  expect(end.state).toBe("done");
  const { state } = await chain(t.id);
  expect(state.steps.map((s: any) => s.status)).toEqual(["done", "done", "done"]);
  const j2 = ses(state.steps[1].sessions[0]).prompts[0], coder = ses(state.steps[2].sessions[0]).prompts[0];
  expect(j2).toContain("EARLIER FINDINGS");
  expect(j2).toContain("judge-local finding 1");
  expect(coder).toContain("judge-local finding 1");
  expect(coder).toContain("judge-deepseek finding 1");
  expect(psCalls("c06")[0].argv.at(-1)).not.toContain("-Notes");
  expect(d.fake.inDir(join(d.code, "c06")).filter((s) => s.key === "coder").length).toBe(1);
  await expectAgents(t.id, "c06", ["judge-local", "judge-deepseek", "coder-local"]);
  await expectOwnSessions([t.id], "c06");
  expectClean();
}, T);

test("7. Task Coder on a 3-task plan.json [3 prompts in one session, in order]", async () => {
  const dir = d.project("c07");
  const pd = join(dir, ".harness", "plans", "p1");
  mkdirSync(pd, { recursive: true });
  const tasks = [1, 2, 3].map((k) => ({ id: `T${k}`, goal: `Goal ${k}`, done_when: `Check ${k}` }));
  writeFileSync(join(pd, "plan.json"), JSON.stringify({ summary: "Three tasks", requirements: [], tasks }));
  writeFileSync(join(pd, "plan.md"), "# Three tasks\n");
  const t = await add("c07", [S("task-coder")], "Build the plan.", { continuesFrom: "plan-p1" });
  const end = await waitTask(t.id, isState("done", "failed"), "done");
  expect(end.state).toBe("done");
  const { state } = await chain(t.id);
  expect(state.steps[0].sessions.length).toBe(1);
  const prompts = ses(state.steps[0].sessions[0]).prompts;
  expect(prompts.length).toBe(3);
  expect(prompts[0]).toStartWith("Build the plan.");
  expect(prompts[0]).toContain("TASK T1 (1 of 3): Goal 1\nDone when: Check 1");
  expect(prompts[1]).toBe("TASK T2 (2 of 3): Goal 2\nDone when: Check 2");
  expect(prompts[2]).toBe("TASK T3 (3 of 3): Goal 3\nDone when: Check 3");
  expect(readFileSync(state.steps[0].output, "utf8")).toMatch(/## Task T1[\s\S]*## Task T2[\s\S]*## Task T3[\s\S]*Changed files:/);
  await expectAgents(t.id, "c07", ["task-coder-local"]);
  expectClean();
}, T);

test("8. A Coder that stalls [failed at step 1, stuck]; Retry with the fake behaving [step 1 again, done]", async () => {
  d.project("c08");
  const t = await add("c08", [S("coder")], "Rename the button. dry:coder-local=stall");
  const f = await waitTask(t.id, isState("failed", "done"), "the failure");
  expect(f.state).toBe("failed");
  expect(f.error).toContain("failed at step 1: stuck");
  let { state } = await chain(t.id);
  expect(state.steps[0].sessions.length).toBe(1);
  const stuck = ses(state.steps[0].sessions[0]);
  expect(stuck.prompts.length).toBe(3);   // the first message, then "continue" twice: 3 empty turns
  expect(stuck.prompts.slice(1)).toEqual(["continue", "continue"]);
  d.fake.behave = true;
  try {
    await act("/retry", { id: t.id });
    const end = await waitTask(t.id, isState("done", "failed"), "done after retry");
    expect(end.state).toBe("done");
    ({ state } = await chain(t.id));
    expect(state.steps[0].sessions.length).toBe(2);
    expect(stuck.prompts.length).toBe(3);
    expect(ses(state.steps[0].sessions[1]).prompts.length).toBe(1);
    expect(state.steps[0].status).toBe("done");
    expect(state.steps[0].error).toBeUndefined();
  } finally { d.fake.behave = false; }
  await expectAgents(t.id, "c08", ["coder-local"]);
  await expectOwnSessions([t.id], "c08");
  expectClean();
}, T);

test("9. A Judge reply without NOTES [failed; the following Coder pending]", async () => {
  d.project("c09");
  const t = await add("c09", [S("judge"), S("coder")], "Check it. dry:judge-local=nonotes");
  const f = await waitTask(t.id, isState("failed", "done"), "the failure");
  expect(f.state).toBe("failed");
  expect(f.error).toContain("failed at step 1: the reply has no findings and no `none`");
  const { state } = await chain(t.id);
  expect(state.steps.map((s: any) => s.status)).toEqual(["failed", "pending"]);
  expect(existsSync(join(d.code, "c09", ".harness", "outputs.json"))).toBe(false);
  await expectAgents(t.id, "c09", ["judge-local", null]);
  await expectOwnSessions([t.id], "c09");
  expectClean();
}, T);

test("10. Kill chain.ts mid-turn and relaunch [no second prompt for the in-flight turn; finished steps not rerun]", async () => {
  const dir = d.project("c10");
  const cdir = join(dir, ".harness", "chains", "k10");
  mkdirSync(cdir, { recursive: true });
  const file = join(cdir, "chain.json");
  writeFileSync(file, JSON.stringify({ task: "k10", dir, request: "Two coders.", images: [], steps: [S("coder"), S("coder")] }));
  d.fake.script = (c, f) => (c.title.includes("chain k10 step 2") ? { ...defaultReply(c, f), delayMs: 4000 } : undefined);
  const run = () => Bun.spawn([process.execPath, "run", join(REPO, "orchestrator", "src", "chain.ts"), file], { env: d.env, cwd: dir, stdout: "pipe", stderr: "pipe" });
  const stateOf = () => JSON.parse(readFileSync(join(cdir, "state.json"), "utf8"));
  try {
    const p1 = run();
    let second = "";
    const end = Date.now() + 30_000;
    while (Date.now() < end) {
      const s2 = d.fake.inDir(dir).find((s) => s.title.includes("step 2"));
      if (s2 && d.fake.calls.some((c) => c.path.startsWith(`/api/experimental/session/${s2.id}/wait`)) && existsSync(join(cdir, "state.json")) && stateOf().steps[1]?.sent) { second = s2.id; break; }
      await Bun.sleep(50);
    }
    expect(second).not.toBe("");
    p1.kill("SIGKILL");
    await p1.exited;
    const mid = stateOf();
    expect(mid.steps[0].status).toBe("done");
    expect(mid.steps[1]).toMatchObject({ status: "running", sent: true, sessions: [second] });
    expect(ses(second).pending).toBeDefined();   // the turn is still going on the server
    const p2 = run();
    expect(await p2.exited).toBe(0);
    const st = stateOf();
    expect(st.result).toBe("done");
    expect(st.steps.map((s: any) => s.status)).toEqual(["done", "done"]);
    expect(st.steps[1].sessions).toEqual([second]);
    expect(ses(second).prompts.length).toBe(1);
    const all = d.fake.inDir(dir);
    expect(all.length).toBe(2);
    expect(ses(st.steps[0].sessions[0]).prompts.length).toBe(1);
    for (const s of all) expect(s.agent).toBe("coder-local");
    expect(readFileSync(join(cdir, "turns.jsonl"), "utf8").trim().split("\n").length).toBe(2);
  } finally { d.fake.script = undefined; }
  expectClean();
}, T);

test("11. Two tasks in one project, the first waiting at Approval, plus one in another project", async () => {
  d.project("c11a");
  d.project("c11b");
  const [a, b, c] = await paused(async () => {
    const a = await add("c11a", [S("coder"), APPROVAL, S("coder")], "First change in A.");
    await Bun.sleep(10);
    const b = await add("c11a", [S("coder")], "Second change in A.");
    await Bun.sleep(10);
    return [a, b, await add("c11b", [S("coder")], "A change in B.")];
  });
  expect((await waitTask(a.id, isState("plan_ready", "failed", "done"), "A's approval")).state).toBe("plan_ready");
  expect((await waitTask(c.id, isState("done", "failed"), "C done")).state).toBe("done");
  // B is held behind A's approval: still queued, nothing ran in it
  await Bun.sleep(1500);
  const v = await view();
  expect(v.tasks.find((t: any) => t.id === b.id).state).toBe("queued");
  expect(v.status).toBe("held: c11a waits for you");
  expect(v.order).toEqual([b.id]);
  expect(d.fake.inDir(join(d.code, "c11a")).length).toBe(1);
  const approvedAt = Date.now();
  await act("/approve", { id: a.id });
  expect((await waitTask(a.id, isState("done", "failed"), "A done")).state).toBe("done");
  expect((await waitTask(b.id, isState("done", "failed"), "B done")).state).toBe("done");
  const ca = (await chain(a.id)).state, cb = (await chain(b.id)).state, cc = (await chain(c.id)).state;
  const created = (id: string) => ses(id).created;
  expect(created(cc.steps[0].sessions[0])).toBeLessThan(approvedAt);
  expect(created(cb.steps[0].sessions[0])).toBeGreaterThan(approvedAt);
  expect(created(cb.steps[0].sessions[0])).toBeGreaterThan(created(ca.steps[2].sessions[0]));
  await expectAgents(a.id, "c11a", ["coder-local", null, "coder-local"]);
  await expectAgents(b.id, "c11a", ["coder-local"]);
  await expectAgents(c.id, "c11b", ["coder-local"]);
  await expectOwnSessions([a.id, b.id], "c11a");
  await expectOwnSessions([c.id], "c11b");
  expectClean();
}, T);

test("12. Stop at an Approval [cancelled; outputs so far kept in outputs.json]", async () => {
  d.project("c12");
  const t = await add("c12", [S("coder"), APPROVAL, S("coder")], "Make the change, then wait.");
  expect((await waitTask(t.id, isState("plan_ready", "failed", "done"), "the approval")).state).toBe("plan_ready");
  await act("/cancel", { id: t.id });
  const end = await waitTask(t.id, isState("cancelled"), "cancelled");
  expect(end.state).toBe("cancelled");
  await Bun.sleep(1500);   // the queue never launches it again
  expect((await task(t.id)).state).toBe("cancelled");
  const { state } = await chain(t.id);
  expect(state).toMatchObject({ result: "stopped", stopped: true });
  expect(state.steps.map((s: any) => s.status)).toEqual(["done", "waiting", "pending"]);
  expect(outputs("c12").map((o) => [o.id, o.label])).toEqual([[`${t.id}-1`, "Coder changes"]]);
  expect(existsSync(outputs("c12")[0].path)).toBe(true);
  await expectAgents(t.id, "c12", ["coder-local", null, null]);
  await expectOwnSessions([t.id], "c12");
  expectClean();
}, T);

test("13. The carried-forward input file is deleted before the run [step 1 failed: input file not found]", async () => {
  const dir = d.project("c13");
  const pd = join(dir, ".harness", "plans", "p1");
  mkdirSync(pd, { recursive: true });
  writeFileSync(join(pd, "plan.json"), JSON.stringify({ summary: "Old", requirements: [], tasks: [] }));
  writeFileSync(join(pd, "plan.md"), "# Old\n");
  const t = await paused(async () => {
    const t = await add("c13", [S("coder")], "Build on the old plan.", { continuesFrom: "plan-p1" });
    rmSync(join(pd, "plan.md"));
    return t;
  });
  expect(t.continuesFrom).toBe(join(pd, "plan.md"));
  const f = await waitTask(t.id, isState("failed", "done"), "the failure");
  expect(f.state).toBe("failed");
  expect(f.error).toContain(`failed at step 1: input file not found: ${join(pd, "plan.md")}`);
  const { state } = await chain(t.id);
  expect(state.steps[0]).toMatchObject({ status: "failed", sessions: [] });
  expect(d.fake.inDir(dir)).toEqual([]);
  expectClean();
}, T);

test("14. Images on the task [every step's prompt lists the image paths]", async () => {
  d.project("c14");
  const t = await add("c14", [S("planner", "deepseek"), S("coder"), S("judge", "deepseek"), S("coder")], "Match the screenshots. dry:judge-deepseek=1", { images: [PNG, PNG] });
  expect(t.images.length).toBe(2);
  const end = await waitTask(t.id, isState("done", "failed", "questions"), "done");
  expect(end.state).toBe("done");
  const { state, chain: cf } = await chain(t.id);
  expect(cf.images).toEqual(t.images);
  // The steps get copies inside the chain's folder (OpenCode refuses reads outside the project); the originals stay.
  const copies = t.images.map((p: string) => join(cf.dir, ".harness", "chains", t.id, "images", basename(p)));
  for (const c of copies) expect(existsSync(c)).toBe(true);
  const block = `Images (the operator's screenshots):\n${copies.map((p: string) => `- ${p}`).join("\n")}`;
  expect(cliCalls("c14")[0].request).toContain(block);
  for (const i of [1, 2, 3]) expect({ step: i + 1, has: ses(state.steps[i].sessions[0]).prompts[0].includes(block) }).toEqual({ step: i + 1, has: true });
  for (const p of t.images) expect(existsSync(p)).toBe(true);
  await expectAgents(t.id, "c14", ["planner-deepseek", "coder-local", "judge-deepseek", "coder-local"]);
  await expectOwnSessions([t.id], "c14");
  expectClean();
}, T);

test("15. Cloud steps [model per session from the agent id; /api/chain-cost sums the fake costs and matches each session]", async () => {
  d.project("c15");
  const t = await add("c15", [S("planner", "opus"), S("coder"), S("judge", "deepseek"), S("coder"), S("research", "deepseek")], "Add sound. dry:judge-deepseek=1");
  const end = await waitTask(t.id, isState("done", "failed", "questions"), "done");
  expect(end.state).toBe("done");
  const { state } = await chain(t.id);
  await expectAgents(t.id, "c15", ["planner-opus", "coder-local", "judge-deepseek", "coder-local", "research-deepseek"]);
  // the model each session ran on, from its agent id (opencode/agents.json)
  const models = state.steps.map((s: any) => s.sessions.map((id: string) => `${ses(id).providerID}/${ses(id).modelID}`));
  expect(models).toEqual([["anthropic/claude-opus-5-5"], ["llama/local-coder"], ["openrouter/deepseek-flash-medium"], ["llama/local-coder"], ["openrouter/deepseek-flash-low"]]);
  const perStep = state.steps.map((s: any) => s.sessions.reduce((a: number, id: string) => a + d.fake.costOf(id), 0));
  expect(perStep).toEqual([0.5, 0, 0.125, 0, 0.125]);   // 2 assistant messages a turn: Opus 0.25, DeepSeek 0.0625 each
  const total = perStep.reduce((a: number, b: number) => a + b, 0);
  expect(end.sessions).toEqual(state.steps.flatMap((s: any) => s.sessions));
  // the dashboard: /api/chain-cost (counted in the background, so asked until it lands) and the session page's API
  const base = `http://127.0.0.1:${d.dashPort}`;
  let cost: any;
  const until = Date.now() + 40_000;
  while (Date.now() < until) {
    const r = await fetch(`${base}/api/chain-cost?id=${t.id}`);
    if (r.ok) { cost = await r.json(); if (cost.cost === total) break; }
    await Bun.sleep(500);
  }
  expect(cost?.cost).toBe(total);
  expect(cost.sessions.map((s: any) => s.id)).toEqual(end.sessions);
  for (const s of cost.sessions) {
    const page: any = await (await fetch(`${base}/api/session?id=${s.id}`)).json();
    expect({ id: s.id, chain: s.cost, page: page.cloud?.cost ?? 0 }).toEqual({ id: s.id, chain: d.fake.costOf(s.id), page: d.fake.costOf(s.id) });
  }
  expectClean();
}, T);

test("16. A cloud session whose messages cost 0 [/api/chain-cost prices its tokens from the dashboard's price file]", async () => {
  // OpenRouter messages can arrive with cost 0; server.ts parseSteps then prices tokens x the model's cost from its
  // configured opencode.json. Here that is the dry run's prices-oc.json (PRICES), never the real file.
  const dir = d.project("c16");
  d.fake.script = (c, f) => (c.dir === dir && c.agent === "research-deepseek" ? { ...defaultReply(c, f), cost: 0 } : undefined);
  try {
    const t = await add("c16", [S("research", "deepseek")], "What does the scoring do?");
    const end = await waitTask(t.id, isState("done", "failed"), "done");
    expect(end.state).toBe("done");
    await expectAgents(t.id, "c16", ["research-deepseek"]);
    const id = end.sessions[0], s = ses(id);
    expect(`${s.providerID}/${s.modelID}`).toBe("openrouter/deepseek-flash-low");
    expect(d.fake.costOf(id)).toBe(0);
    // tokens x price per message (USD per million), as parseSteps: input, cache read, cache write, output + reasoning
    const p = PRICES.provider.openrouter.models["deepseek-flash-low"].cost;
    const msgs = s.messages.filter((m: any) => m.type === "assistant") as any[];
    const want = msgs.reduce((a, m) => a + (m.tokens.input * p.input + m.tokens.cache.read * p.cache_read + m.tokens.cache.write * p.input + (m.tokens.output + m.tokens.reasoning) * p.output) / 1e6, 0);
    expect(msgs.length).toBe(2);
    expect(want).toBeGreaterThan(0);
    const base = `http://127.0.0.1:${d.dashPort}`;
    let cost: any;
    const until = Date.now() + 40_000;
    while (Date.now() < until) {
      const r = await fetch(`${base}/api/chain-cost?id=${t.id}`);
      if (r.ok) { cost = await r.json(); if (cost.cost > 0) break; }
      await Bun.sleep(500);
    }
    expect(cost?.cost).toBeCloseTo(want, 12);
    expect(cost.sessions).toHaveLength(1);
    const page: any = await (await fetch(`${base}/api/session?id=${id}`)).json();
    expect(page.cloud?.cost).toBeCloseTo(want, 12);
  } finally { d.fake.script = undefined; }
  expectClean();
}, T);

// ---- final fix wave (whole-branch review of the agent chains) ----

test("17. Judge(local) finds nothing [the Coder still fixes the operator's findings; with no text it is skipped]", async () => {
  d.project("c17a"); d.project("c17b");
  const a = await add("c17a", [S("judge"), S("coder")], "The jump button does nothing on level 2.");
  const b = await add("c17b", [S("judge"), S("coder")], "");
  const ea = await waitTask(a.id, isState("done", "failed"), "done");
  const eb = await waitTask(b.id, isState("done", "failed"), "done");
  expect([ea.state, eb.state]).toEqual(["done", "done"]);
  const sa = (await chain(a.id)).state, sb = (await chain(b.id)).state;
  expect(sa.steps.map((s: any) => [s.status, s.findings ?? null])).toEqual([["done", 0], ["done", null]]);
  expect(sb.steps.map((s: any) => s.status)).toEqual(["done", "skipped"]);
  // the judge and the coder both get the text as the operator's findings, not as a spec
  const judge = ses(sa.steps[0].sessions[0]).prompts[0], coder = ses(sa.steps[1].sessions[0]).prompts[0];
  expect(judge).toContain("Operator's findings (seen while using the product; treat them as real):\nThe jump button does nothing on level 2.");
  expect(judge).not.toContain("SPEC (the request):\nThe jump button");
  expect(coder).toContain("Operator's findings (seen while using the product; treat them as real):\nThe jump button does nothing on level 2.");
  await expectAgents(a.id, "c17a", ["judge-local", "coder-local"]);
  await expectAgents(b.id, "c17b", ["judge-local", null]);
  await expectOwnSessions([a.id], "c17a");
  await expectOwnSessions([b.id], "c17b");
  expectClean();
}, T);

test("18. A cloud step whose model errors [failed at step 1 with the model's message after one prompt, not stuck]", async () => {
  const dir = d.project("c18");
  d.fake.script = (c) => (c.dir === dir && c.agent === "research-deepseek" ? { error: { type: "APIError", message: "No endpoints found for deepseek/m4-bogus" } } : undefined);
  try {
    const t = await add("c18", [S("research", "deepseek"), S("coder")], "What does the scoring do?");
    const f = await waitTask(t.id, isState("failed", "done"), "the failure");
    expect(f.state).toBe("failed");
    expect(f.error).toContain("failed at step 1: model error: No endpoints found for deepseek/m4-bogus");
    const { state } = await chain(t.id);
    expect(state.steps.map((s: any) => s.status)).toEqual(["failed", "pending"]);
    expect(ses(state.steps[0].sessions[0]).prompts.length).toBe(1);
    await expectAgents(t.id, "c18", ["research-deepseek", null]);
    await expectOwnSessions([t.id], "c18");
  } finally { d.fake.script = undefined; }
  expectClean();
}, T);

test("19. /api/chain-cost while a cloud step runs [its session and its first turn's cost show before the step ends]", async () => {
  const dir = d.project("c19");
  // Turn 1 ends in a question (so the runner sends a second turn); turn 2 takes 15 s.
  d.fake.script = (c, f) => (c.dir === dir && c.agent === "research-deepseek"
    ? (c.turn === 1 ? { text: "Shall I read the tests as well?" } : { ...defaultReply(c, f), delayMs: 15_000 }) : undefined);
  try {
    const t = await add("c19", [S("research", "deepseek")], "What does the scoring do?");
    const base = `http://127.0.0.1:${d.dashPort}`;
    let cost: any, running: any;
    const until = Date.now() + 14_000;
    while (Date.now() < until) {
      running = await task(t.id);
      const r = await fetch(`${base}/api/chain-cost?id=${t.id}`);
      if (r.ok) { cost = await r.json(); if (cost.cost === 0.125) break; }
      await Bun.sleep(300);
    }
    expect(running.state).toBe("running");
    expect(running.sessions ?? []).toEqual([]);           // the queue task lists none until the launch ends
    expect(cost.cost).toBe(0.125);                         // turn 1: 2 assistant messages at $0.0625
    expect(cost.sessions.length).toBe(1);
    const end = await waitTask(t.id, isState("done", "failed"), "done");
    expect(end.state).toBe("done");
    expect(cost.sessions[0].id).toBe(end.sessions[0]);
  } finally { d.fake.script = undefined; }
  expectClean();
}, T);

test("20. A build plan from the old Feature (auto) in .harness/runs [listed as Build plan (<date>); Task Coder builds it; the card names it]", async () => {
  const dir = d.project("c20");
  mkdirSync(join(dir, ".harness", "runs", "run-1"), { recursive: true });
  writeFileSync(join(dir, ".harness", "runs", "run-1", "plan.md"), "# Build plan\nAdd a pause key.\n");
  writeFileSync(join(dir, ".harness", "runs", "run-1", "plan.json"), JSON.stringify({ summary: "Add a pause key.", requirements: [],
    tasks: [{ id: "P1", goal: "Pause on P", done_when: "P pauses" }] }));
  const outs = await d.q(`/outputs?dir=${encodeURIComponent(dir)}`);
  expect(outs.map((o: any) => o.label)).toEqual([expect.stringMatching(/^Build plan \(\d{4}-\d\d-\d\d\)$/)]);
  const t = await add("c20", [S("task-coder")], "Build it.");
  const end = await waitTask(t.id, isState("done", "failed"), "done");
  expect(end.state).toBe("done");
  const c = await chain(t.id);
  expect(c.state.planOfRecord).toBe(join(dir, ".harness", "runs", "run-1", "plan.md"));
  expect(c.planLabel).toBe(outs[0].label);
  expect(ses(c.state.steps[0].sessions[0]).prompts[0]).toContain("TASK P1 (1 of 1): Pause on P");
  await expectAgents(t.id, "c20", ["task-coder-local"]);
  await expectOwnSessions([t.id], "c20");
  expectClean();
}, T);

// The Stats page's own request. e14c38c named the fetch handler's second argument `server`, which hid the model-server
// resolver of the same name, so /api/stats threw "server.current is not a function" (500) and Stats never loaded (2026-12-17).
test("21. A session's context limit is that of the model it ran on, in its own folder [not the live local model's]", async () => {
  const dir = d.project("c21");
  const t = await add("c21", [S("research", "deepseek"), S("coder")], "What does the scoring do?");
  const end = await waitTask(t.id, isState("done", "failed"), "done");
  expect(end.state).toBe("done");
  const page = async (id: string) => (await (await fetch(`http://127.0.0.1:${d.dashPort}/api/session?id=${id}`)).json()) as any;
  const limits = () => Promise.all(end.sessions.map(async (id: string) => (await page(id)).nCtx));
  const settle = async (want: number[]) => { const until = Date.now() + 8000; let got = await limits(); while (Date.now() < until && String(got) !== String(want)) { await Bun.sleep(300); got = await limits(); } expect(got).toEqual(want); };
  await limits();   // asked while OpenCode lists nothing yet (it just started): not remembered for long
  d.fake.models[dir] = { "llama/renamed": 131072, "openrouter/deepseek-flash-low": 1000000, "openrouter/other": 200000 };
  await settle([1000000, 131072]);   // the local model was renamed since: its provider's one model answers for it
  const gone = d.project("c21gone");   // a folder deleted since: OpenCode's list without a folder
  const g = await add("c21gone", [S("coder")], "Add a jump.");
  end.sessions = (await waitTask(g.id, isState("done", "failed"), "done")).sessions;
  d.fake.models[gone] = null; d.fake.models[""] = { "llama/local-coder": 262144 };
  await settle([262144]);
  expectClean();
}, T);

test("/api/stats answers with the services list", async () => {
  const r = await fetch(`http://127.0.0.1:${d.dashPort}/api/stats?range=3600`);
  expect(r.status).toBe(200);
  const s: any = await r.json();
  expect(s.services.map((x: any) => x.name)).toEqual(["Model server", "OpenCode", "System sampler", "Dashboard"]);
  expect("strata" in s).toBe(true);
});

// Rename used to accept only folders with old cli.ts runs (.harness/runs); chains replaced those, so no project could
// be renamed any more (plan 2026-12-18-project-rename-back). Any project folder under a root can be renamed now.
test("/api/rename names a project folder that has no harness runs", async () => {
  mkdirSync(join(d.code, "norun-proj"), { recursive: true });
  const post = (body: any) => fetch(`http://127.0.0.1:${d.dashPort}/api/rename`, { method: "POST", headers: { "content-type": "application/json", "x-harness": "1" }, body: JSON.stringify(body) });
  const r = await post({ project: "norun-proj", name: "No Runs" });
  expect(r.status).toBe(200);
  expect((await (await fetch(`http://127.0.0.1:${d.dashPort}/api/names`)).json())["norun-proj"]).toBe("No Runs");
  // Empty resets to the folder name.
  expect((await post({ project: "norun-proj", name: "" })).status).toBe(200);
  expect("norun-proj" in (await (await fetch(`http://127.0.0.1:${d.dashPort}/api/names`)).json())).toBe(false);
  // Still refused: a folder that is not there, a path, a hidden folder.
  mkdirSync(join(d.code, ".hidden-proj"), { recursive: true });
  for (const project of ["missing-proj", "../escape", "norun-proj/sub", ".hidden-proj", ""]) expect((await post({ project, name: "X" })).status).toBe(400);
});

test("no product source names opencode.json, outside comments (except server.ts's configured price file)", () => {
  // The tracer sees node:fs and Bun.file at run time; this check covers any read path at all, run or not. The one
  // allowed mention is server.ts's default `opencodeJson` (prices for cloud cost, a dashboard.json setting): in the
  // dry run it points at <tmp>/prices-oc.json, so the real file is never read there either.
  const ALLOWED = 'opencodeJson: join(homedir(), ".config", "opencode", "opencode.json")';
  const files = [...new Bun.Glob("orchestrator/src/**/*.ts").scanSync(REPO), ...new Bun.Glob("dashboard/*.ts").scanSync(REPO)];
  expect(files.length).toBeGreaterThan(20);
  const found: string[] = [];
  for (const f of files) {
    // Line comments first (a `//` at a line start or after a space, so URLs stay), then block comments (blanked, so
    // line numbers hold); the other order would let `plan/*.md` in a line comment open a "block comment".
    const code = readFileSync(join(REPO, f), "utf8").split("\n").map((l) => l.replace(/(^|\s)\/\/.*$/, "$1")).join("\n")
      .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " "));
    code.split("\n").forEach((bare, i) => {
      if (!/opencode\.json/i.test(bare)) return;
      if (f === "dashboard/server.ts" && bare.includes(ALLOWED)) return;
      found.push(`${f}:${i + 1}: ${bare.trim()}`);
    });
  }
  expect(found).toEqual([]);
});

test("a setup that fails partway stops what it started and removes its temp folder", async () => {
  const before = new Set(readdirSync(tmpdir()).filter((n) => n.startsWith("plodder-dryrun-")));
  let msg = "";
  try { await startDryRun({ failAt: "queue" }); } catch (e: any) { msg = String(e?.message); }
  const tmp = /\((\/[^)]+)\)/.exec(msg)?.[1] ?? "";
  expect(msg).toContain("setup failed on purpose");
  expect(existsSync(tmp)).toBe(false);
  expect(readdirSync(tmpdir()).filter((n) => n.startsWith("plodder-dryrun-") && !before.has(n))).toEqual([]);
  expect(Bun.spawnSync(["pgrep", "-f", tmp], { stdout: "pipe" }).stdout.toString().trim()).toBe("");
}, 30_000);

test("the dry run touched nothing outside its temp folder", () => {
  expect(existsSync(join(REPO, "dashboard", "dashboard.json"))).toBe(false);
  expect(existsSync(join(REPO, "dashboard", "cache"))).toBe(false);
  expect(existsSync(join(REPO, "queue"))).toBe(false);
  expectClean();
});
