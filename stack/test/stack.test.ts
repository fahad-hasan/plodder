import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readStack } from "../stack";
import { repoRoot } from "../paths";

// Plan 2026-12-19-plodder-takeover-plan, Task 3: one stack.json; one plain line per problem.
const REPO_STACK = join(repoRoot(), "stack.json");
const Q6 = "qwen4-35b-a3b-strata-thinkingcap-q6", IQ3 = "qwen4-35b-a3b-strata-thinkingcap-iq3";
const m = { id: Q6, name: "Qwen4 TC Q6_K", strataBase: "launch-tcap-q6-256k", port: 8890, context: 262144, outputLimit: 40960,
  effort: "xhigh", drafter: "dflash2", draftWindow: 5, draftConf: 0.65, vision: true, vramReserveMiB: 1536 };
const m2 = { ...m, id: IQ3, name: "Qwen4 TC IQ3_XXS", strataBase: "launch-gsq-rco-iq3_xxs-256k", effort: "high" };
const ok = { defaultModel: Q6, ports: { opencode: 4096, dashboard: 4097 }, models: [m, m2], drafters: { dflash2: { pack: "p", vocab: "v" } }, agents: { "harness-worker": { effort: "high", thinking: 6144 } } };
const dir = mkdtempSync(join(tmpdir(), "stack-test-"));
let n = 0;
const fileWith = (text: string) => { const f = join(dir, `s${n++}.json`); writeFileSync(f, text); return f; };
const errs = (o: unknown) => readStack(fileWith(JSON.stringify(o))).errors;
const withModel = (x: object) => ({ ...ok, models: [{ ...m, ...x }, m2] });

describe("stack.json", () => {
  test("the repo's stack.json has no problems", () => {
    const r = readStack(REPO_STACK);
    expect(r.errors).toEqual([]);
    expect(r.stack!.models.map((x) => x.name)).toEqual(["Qwen4 TC IQ3_XXS", "Qwen4 TC Q6_K"]);
  });
  test("a good file reads back", () => {
    const r = readStack(fileWith(JSON.stringify(ok)));
    expect(r.errors).toEqual([]);
    expect(r.stack!.defaultModel).toBe(Q6);
  });
  test("keys starting with _ are comments, anywhere", () => {
    expect(errs({ ...ok, _notes: ["x"], models: [{ ...m, _notes: "y" }, m2], agents: { _c: "z", "harness-worker": { effort: "low", _why: "w" } } })).toEqual([]);
  });
  test("a misspelt key", () => {
    expect(errs({ ...ok, models: [{ ...m, effrot: "high" }, m2] })).toEqual([`models[0] (${Q6}): unknown key "effrot"`]);
  });
  test("a bad effort", () => {
    expect(errs(withModel({ effort: "max" }))).toEqual([`models[0] (${Q6}): effort must be low, high or xhigh`]);
  });
  test("a bad drafter", () => {
    expect(errs(withModel({ drafter: "eagle" }))).toEqual([`models[0] (${Q6}): drafter must be dflash2, mtp or off`]);
  });
  test("a default that is not a model", () => {
    expect(errs({ ...ok, defaultModel: "nope" })).toEqual(['defaultModel "nope" is not a model id']);
  });
  test("a model on a service's port", () => {
    expect(errs(withModel({ port: 4096 }))).toEqual([`models[0] (${Q6}): port 4096 is the opencode port`]);
  });
  test("two models with one id", () => {
    expect(errs({ ...ok, models: [m, { ...m2, id: Q6 }] })).toEqual([`models[1] (${Q6}): id is used twice`]);
  });
  test("a missing key and a wrong type", () => {
    const { vision, ...noVision } = m;
    expect(errs({ ...ok, models: [noVision, { ...m2, context: "big" }] })).toEqual([`models[0] (${Q6}): vision is missing`, `models[1] (${IQ3}): context must be a whole number above 0`]);
  });
  test("an agent with a bad setting", () => {
    expect(errs({ ...ok, agents: { "coder-local": { effort: "max", thinking: -1 } } })).toEqual(['agents.coder-local: effort must be low, high or xhigh', 'agents.coder-local: thinking must be a whole number above 0']);
  });
  test("not JSON", () => {
    expect(readStack(fileWith("{ bad json")).errors[0]).toMatch(/^stack.json is not valid JSON: /);
  });
  test("no file", () => {
    expect(readStack(join(dir, "missing.json")).errors).toEqual([`stack.json not found at ${join(dir, "missing.json")}`]);
  });
});

describe("cli.ts", () => {
  const cli = (args: string[], stack: string) => {
    const p = Bun.spawnSync([process.execPath, "run", join(repoRoot(), "stack", "cli.ts"), ...args], { env: { ...process.env, PLODDER_STACK: stack } });
    return { code: p.exitCode, out: p.stdout.toString().trim() };
  };
  test("check: ok", () => expect(cli(["check"], fileWith(JSON.stringify(ok)))).toEqual({ code: 0, out: "ok" }));
  test("check: one line per problem, exit 1", () => {
    expect(cli(["check"], fileWith(JSON.stringify({ ...ok, defaultModel: "nope", models: [{ ...m, effrot: 1 }, m2] }))))
      .toEqual({ code: 1, out: `models[0] (${Q6}): unknown key "effrot"\ndefaultModel "nope" is not a model id` });
  });
});

describe("drafters", () => {
  test("a dflash2 model needs the drafter files", () => {
    const { drafters, ...noDrafters } = ok;
    expect(errs(noDrafters)).toEqual([`models[0] (${Q6}): drafter dflash2 needs drafters.dflash2 (its pack and vocab files)`, `models[1] (${IQ3}): drafter dflash2 needs drafters.dflash2 (its pack and vocab files)`]);
  });
  test("an unknown drafter and a missing file", () => {
    expect(errs({ ...ok, drafters: { dflash2: { pack: "p" }, eagle: {} } })).toEqual(["drafters.dflash2: vocab is missing", 'drafters: unknown drafter "eagle"']);
  });
  test("draftTap is one word", () => expect(errs(withModel({ draftTap: "block input" }))).toEqual([`models[0] (${Q6}): draftTap must be one word (e.g. block-input)`]));
  // Final review I7: an agent id OpenCode does not have is refused (it would be skipped without a word on Restart).
  test("agents: an id not in opencode/agents.json is refused", () => {
    const repo = mkdtempSync(join(tmpdir(), "stack-agents-"));
    mkdirSync(join(repo, "opencode"));
    writeFileSync(join(repo, "opencode", "agents.json"), JSON.stringify({ agents: [{ key: "general", models: { local: {} } }, { key: "visual-review", models: { opus: {} } }], hidden: ["harness-worker"] }));
    const f = join(repo, "stack.json");
    writeFileSync(f, JSON.stringify({ ...ok, agents: { "harness-workr": { effort: "high" }, "general-local": { effort: "low" }, "harness-worker": { effort: "high" } } }));
    expect(readStack(f).errors).toEqual(['agents.harness-workr: not an agent (agents: general-local, harness-worker)']);
  });
  test("agents: the repo's stack.json names only real agents", () => {
    expect(readStack(REPO_STACK).errors).toEqual([]);
  });
  // Final review M14: a port must be one a server can listen on; the reply limit must fit in the context.
  test("a model port above 65535 is refused", () => {
    expect(errs(withModel({ port: 70000 }))).toEqual([`models[0] (${Q6}): port must be a whole number from 1 to 65535`]);
  });
  test("a service port above 65535 is refused", () => {
    expect(errs({ ...ok, ports: { opencode: 99999, dashboard: 4097 } })).toEqual(["ports: opencode must be a whole number from 1 to 65535"]);
  });
  test("an outputLimit larger than the context is refused", () => {
    expect(errs(withModel({ context: 32768, outputLimit: 40960 }))).toEqual([`models[0] (${Q6}): outputLimit (40960) must be below context (32768)`]);
  });
});
