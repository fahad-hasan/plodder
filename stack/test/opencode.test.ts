import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { readStack, type Stack } from "../stack";
import { agentModel, effortMap, opencodeFragment, opencodeProvider, parseModelRef, splitModelId } from "../opencode";
import { repoRoot } from "../paths";

// Plan 2026-12-19-plodder-takeover-plan, Task 5: effort on the agent, as OpenCode model variants of one strata/local.
const s = readStack(join(repoRoot(), "stack.json")).stack!;

describe("agentModel (values from today's roles.json, now stack.json agents)", () => {
  test("effort and a thinking cap", () => expect(agentModel(s, "harness-worker")).toBe("strata/local#high-think6144"));
  test("effort only", () => expect(agentModel(s, "harness-reviewer")).toBe("strata/local#xhigh"));
  test("low with a cap", () => expect(agentModel(s, "harness-reviewer-quick")).toBe("strata/local#low-think6144"));
  test("an agent not listed runs on the plain model", () => expect(agentModel(s, "coder-local")).toBe("strata/local"));
  test("a cap with no effort", () => expect(agentModel({ ...s, agents: { x: { thinking: 3000 } } }, "x")).toBe("strata/local#think3000"));
});

describe("parseModelRef", () => {
  test("with a variant", () => expect(parseModelRef("strata/local#xhigh")).toEqual({ providerID: "strata", id: "local", variant: "xhigh" }));
  test("without one", () => expect(parseModelRef("anthropic/claude-opus-5-5")).toEqual({ providerID: "anthropic", id: "claude-opus-5-5" }));
  test("an id with a slash keeps it", () => expect(parseModelRef("openrouter/deepseek/v4#low")).toEqual({ providerID: "openrouter", id: "deepseek/v4", variant: "low" }));
});

describe("opencodeProvider", () => {
  const p = opencodeProvider(s, "served-x");
  const local = p.models.local;
  test("one model, local, named after the default model, on its port", () => {
    expect(Object.keys(p.models)).toEqual(["local"]);
    expect(local.name).toBe("Qwen4 TC IQ3_XXS");
    expect(p.options.baseURL).toBe("http://localhost:8890/v1");
    expect(p.options.apiKey).toBe("none");   // as the live provider: Strata needs no key, the SDK wants one
    expect(local.limit).toEqual({ context: 262144, output: 40960 });
  });
  test("vision: images in", () => expect(local.modalities.input).toEqual(["text", "image"]));
  // Plan 2026-12-20-strata-standard-setup: OpenCode keeps "local"; requests carry the name Strata serves.
  test("requests use the served name given", () => expect(local.id).toBe("served-x"));
  test("another model: its name, port and limits", () => {
    const q6 = s.models.find((x) => x.id.endsWith("-q6"))!;
    const p6 = opencodeProvider({ ...s, models: s.models.map((x) => x === q6 ? { ...x, port: 8899, context: 131072 } : x) }, "served-q6", q6.id);
    expect([p6.models.local.id, p6.models.local.name, p6.options.baseURL, p6.models.local.limit.context]).toEqual(["served-q6", "Qwen4 TC Q6_K", "http://localhost:8899/v1", 131072]);
  });
  test("the three levels and each cap in use", () => {
    expect(local.variants).toEqual({
      low: { reasoning_effort: "low" }, high: { reasoning_effort: "high" }, xhigh: { reasoning_effort: "xhigh" },
      "high-think6144": { reasoning_effort: "high", thinking_budget_tokens: 6144 },
      "low-think6144": { reasoning_effort: "low", thinking_budget_tokens: 6144 },
    });
  });
  // Strata's template puts old turns' reasoning_content back into the prompt. OpenCode always sends old thinking; under a
  // field name no template reads, it is left out (checked against OpenCode 2.6.6, 2026-12-23).
  test("dropOldThinking: old thinking goes out under a name the model ignores; otherwise OpenCode's default", () => {
    const drop = opencodeProvider({ ...s, models: s.models.map((x) => ({ ...x, dropOldThinking: true })) }, "served-x").models.local;
    expect(drop.interleaved).toEqual({ field: "reasoning_dropped" });
    expect("interleaved" in local).toBe(false);
  });
  test("no local-effort copies", () => expect(Object.keys(p.models).some((k) => /effort|think/.test(k))).toBe(false));
  test("every agent's variant exists", () => {
    for (const id of Object.keys(s.agents)) { const v = parseModelRef(agentModel(s, id)).variant; if (v) expect(local.variants[v]).toBeDefined(); }
  });
});

describe("opencodeFragment", () => {
  test("provider, default model, agent models and the effort map for chain steps", () => {
    const f = opencodeFragment(s, "served-x");
    expect(f.model).toBe("strata/local");
    expect(f.provider.strata.models.local.variants.xhigh).toEqual({ reasoning_effort: "xhigh" });
    expect(f.agents["harness-judge"]).toBe("strata/local#xhigh");
    expect(effortMap()).toEqual({ low: "strata/local#low", high: "strata/local#high", xhigh: "strata/local#xhigh" });
    expect(f.effort).toEqual(effortMap());
  });
});

describe("splitModelId (dashboard labels)", () => {
  test("a variant", () => expect(splitModelId("local#high-think6144")).toEqual({ base: "local", extra: "high, think 6144" }));
  test("a level", () => expect(splitModelId("local#xhigh")).toEqual({ base: "local", extra: "xhigh" }));
  test("a cap alone", () => expect(splitModelId("local#think3000")).toEqual({ base: "local", extra: "think 3000" }));
  test("an old copy name labels the same", () => expect(splitModelId("local-effort-high-think6144")).toEqual({ base: "local", extra: "high, think 6144" }));
  test("an old cap copy", () => expect(splitModelId("local-think6144")).toEqual({ base: "local", extra: "think 6144" }));
  test("a plain id", () => expect(splitModelId("claude-opus-5-5")).toEqual({ base: "claude-opus-5-5", extra: "" }));
});
