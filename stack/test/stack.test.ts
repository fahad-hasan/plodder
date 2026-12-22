import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readStack } from "../stack";
import { repoRoot } from "../paths";

// Plan 2026-12-19-plodder-takeover-plan, Task 3: one stack.json; one plain line per problem.
const REPO_STACK = join(repoRoot(), "stack.json");
const Q6 = "qwen4-35b-a3b-strata-thinkingcap-q6", IQ3 = "qwen4-35b-a3b-strata-thinkingcap-iq3";
const m = { id: Q6, name: "Qwen4 TC Q6_K", strataBase: "launch-tcap-q6-256k", port: 8890, context: 262144, outputLimit: 40960, vision: true };
const m2 = { ...m, id: IQ3, name: "Qwen4 TC IQ3_XXS", strataBase: "launch-gsq-rco-iq3_xxs-256k", port: 8891 };
const ok = { defaultModel: Q6, ports: { opencode: 4096, dashboard: 4097 }, models: [m, m2], agents: { "harness-worker": { effort: "high", thinking: 6144 } } };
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
  test("the repo's stack.example.json has no problems and names a projects root (plan 2026-12-21-plodder-public-plan)", () => {
    const r = readStack(join(repoRoot(), "stack.example.json"));
    expect(r.errors).toEqual([]);
    expect(r.stack!.projectsRoot).toBe("D:\\Code");
  });
  test("projectsRoot is a folder path when given", () => {
    expect(errs({ ...ok, projectsRoot: "D:\\Code" })).toEqual([]);
    expect(errs({ ...ok, projectsRoot: "" })).toEqual(["projectsRoot must be a folder path"]);
    expect(errs({ ...ok, projectsRoot: 3 })).toEqual(["projectsRoot must be a folder path"]);
  });
  test("a good file reads back", () => {
    const r = readStack(fileWith(JSON.stringify(ok)));
    expect(r.errors).toEqual([]);
    expect(r.stack!.defaultModel).toBe(Q6);
  });
  test("keys starting with _ are comments, anywhere", () => {
    expect(errs({ ...ok, _notes: ["x"], models: [{ ...m, _notes: "y" }, m2], agents: { _c: "z", "harness-worker": { effort: "low", _why: "w" } } })).toEqual([]);
  });
  test("dropOldThinking is true or false when given", () => {
    expect(errs({ ...ok, models: [{ ...m, dropOldThinking: true }, m2] })).toEqual([]);
    expect(errs({ ...ok, models: [{ ...m, dropOldThinking: "yes" }, m2] })).toEqual([`models[0] (${Q6}): dropOldThinking must be true or false`]);
  });
  test("a misspelt key", () => {
    expect(errs({ ...ok, models: [{ ...m, effrot: "high" }, m2] })).toEqual([`models[0] (${Q6}): unknown key "effrot"`]);
  });
  // Plan 2026-12-20-strata-standard-setup: Strata's own settings live in the Strata preset, not in stack.json.
  test("a setting Strata owns says where it lives now", () => {
    const now = (k: string) => `models[0] (${Q6}): ${k} is Strata's own setting now: give it when the model is set up (strata launch --save-preset), not in stack.json`;
    expect(errs(withModel({ effort: "xhigh", drafter: "dflash2", draftWindow: 5, draftConf: 0.65, draftTap: "block-input", vramReserveMiB: 1536 })))
      .toEqual(["effort", "drafter", "draftWindow", "draftConf", "draftTap", "vramReserveMiB"].map(now));
    expect(errs({ ...ok, drafters: { dflash2: { pack: "p", vocab: "v" } } }))
      .toEqual(["drafters is Strata's own setting now: give it when the model is set up (strata launch --save-preset), not in stack.json"]);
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
  // Plan 2026-12-20-strata-standard-setup: apply leaves Strata's launch files alone; it writes OpenCode's fragment for
  // the model being started, with the name that model's launch file says Strata serves it under.
  const launchDir = () => {
    const d = mkdtempSync(join(tmpdir(), "stack-launch-"));
    writeFileSync(join(d, "tcap-q6-256k.json"), JSON.stringify({ exe: "component:strata", model_name: "custom-q6" }));
    writeFileSync(join(d, "gsq-rco-iq3_xxs-256k.json"), JSON.stringify({ exe: "component:strata", model_name: "custom-iq3" }));
    return d;
  };
  const run = (args: string[], launch: string, data = mkdtempSync(join(tmpdir(), "stack-data-"))) => {
    const p = Bun.spawnSync([process.execPath, "run", join(repoRoot(), "stack", "cli.ts"), ...args],
      { env: { ...process.env, PLODDER_STACK: fileWith(JSON.stringify(ok)), PLODDER_DATA: data, PLODDER_STRATA_LAUNCH: launch } });
    return { code: p.exitCode, out: p.stdout.toString().trim(), data };
  };
  test("apply: the started model's served name, and no Strata file written", () => {
    const launch = launchDir(), before = readFileSync(join(launch, "gsq-rco-iq3_xxs-256k.json"), "utf8");
    const r = run(["apply", IQ3], launch);
    expect(r.code).toBe(0);
    expect(readdirSync(launch).sort()).toEqual(["gsq-rco-iq3_xxs-256k.json", "tcap-q6-256k.json"]);
    expect(readFileSync(join(launch, "gsq-rco-iq3_xxs-256k.json"), "utf8")).toBe(before);
    const local = JSON.parse(readFileSync(join(r.data, "generated", "opencode-stack.json"), "utf8")).provider.strata.models.local;
    expect([local.id, local.name]).toEqual(["custom-iq3", "Qwen4 TC IQ3_XXS"]);
  });
  test("apply --dry: a model with no launch file is refused, nothing written", () => {
    const launch = mkdtempSync(join(tmpdir(), "stack-launch-"));
    const r = run(["apply", Q6, "--dry"], launch);
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/^no Strata launch file for qwen4-35b-a3b-strata-thinkingcap-q6: /);
  });
  test("opencode: the default model, or the one named", () => {
    const launch = launchDir();
    const id = (args: string[]) => JSON.parse(run(args, launch).out).provider.strata.models.local.id;
    expect(id(["opencode"])).toBe("custom-q6");
    expect(id(["opencode", IQ3])).toBe("custom-iq3");
  });
  test("check: one line per problem, exit 1", () => {
    expect(cli(["check"], fileWith(JSON.stringify({ ...ok, defaultModel: "nope", models: [{ ...m, effrot: 1 }, m2] }))))
      .toEqual({ code: 1, out: `models[0] (${Q6}): unknown key "effrot"\ndefaultModel "nope" is not a model id` });
  });
});

describe("agents", () => {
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
