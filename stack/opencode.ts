// OpenCode's view of stack.json (plan 2026-12-19-plodder-takeover-plan, Task 5): one model, strata/local, named
// after the default model, with a variant per effort level and per thinking cap an agent uses. An agent picks its
// level in its model field, "strata/local#xhigh". OpenCode 2.5.1 sends a variant's options in the request body;
// an agent's own options and a "#" left inside a session's model id do not reach it (capture test 2026-12-19, plan
// 2026-12-19-effort-on-agent, which this replaces).
import type { Effort, Stack } from "./stack";

export const PROVIDER = "strata", MODEL = "local";
const LEVELS: Effort[] = ["low", "high", "xhigh"];

/** The variant an agent setting asks for, or "" for the plain model. */
function variantOf(a: { effort?: Effort; thinking?: number } | undefined): string {
  if (!a) return "";
  return [a.effort, a.thinking ? `think${a.thinking}` : ""].filter(Boolean).join("-");
}

/** "strata/local", or "strata/local#<variant>" for an agent stack.json lists. */
export function agentModel(s: Stack, agentId: string): string {
  const v = variantOf(s.agents[agentId]);
  return `${PROVIDER}/${MODEL}${v ? `#${v}` : ""}`;
}

/** "provider/id#variant" as OpenCode's session API takes it. */
export function parseModelRef(ref: string): { providerID: string; id: string; variant?: string } {
  const [m, variant] = ref.split("#", 2), slash = m.indexOf("/");
  return { providerID: m.slice(0, slash), id: m.slice(slash + 1), ...(variant ? { variant } : {}) };
}

/** OpenCode's "strata" provider: a model (the default when none is named) as "local", with its variants. Requests
 *  carry served, the name Strata serves that model under (stack/strata.ts servedNameOf), as the model id (plan
 *  2026-12-20-strata-standard-setup). */
export function opencodeProvider(s: Stack, served: string, modelId = s.defaultModel): any {
  const m = s.models.find((x) => x.id === modelId);
  if (!m) throw new Error(`no model "${modelId}" in stack.json`);
  const variants: Record<string, Record<string, unknown>> = {};
  for (const l of LEVELS) variants[l] = { reasoning_effort: l };
  for (const a of Object.values(s.agents)) {
    const v = variantOf(a);
    if (v && !(v in variants)) variants[v] = { ...(a.effort ? { reasoning_effort: a.effort } : {}), ...(a.thinking ? { thinking_budget_tokens: a.thinking } : {}) };
  }
  return {
    npm: "@ai-sdk/openai-compatible", name: "Strata (Local)", options: { baseURL: `http://localhost:${m.port}/v1`, apiKey: "none" },
    models: { [MODEL]: { id: served, name: m.name, limit: { context: m.context, output: m.outputLimit }, attachment: m.vision,
      modalities: { input: m.vision ? ["text", "image"] : ["text"], output: ["text"] },
      // OpenCode always sends earlier thinking back; under this name the model's template never sees it.
      ...(m.dropOldThinking ? { interleaved: { field: "reasoning_dropped" } } : {}), variants } },
  };
}

/** The level -> model map a chain's Coder step reads (local-effort.json). */
export const effortMap = () => Object.fromEntries(LEVELS.map((l) => [l, `${PROVIDER}/${MODEL}#${l}`]));

/** Everything apply-config and the model switch write into opencode.json from stack.json. */
export function opencodeFragment(s: Stack, served: string, modelId = s.defaultModel) {
  return {
    provider: { [PROVIDER]: opencodeProvider(s, served, modelId) }, model: `${PROVIDER}/${MODEL}`,
    agents: Object.fromEntries(Object.keys(s.agents).map((id) => [id, agentModel(s, id)])), effort: effortMap(),
  };
}

/** A model id as its base and the variant in words, for labels: "local#high-think6144" and the old copy name
 *  "local-effort-high-think6144" both give { base: "local", extra: "high, think 6144" }. */
export function splitModelId(id: string): { base: string; extra: string } {
  const v = /^(.*?)(?:(?:#|-effort-)(low|high|xhigh))?(?:[#-]think(\d+))?$/.exec(id)!;
  return { base: v[1], extra: [v[2], v[3] ? `think ${v[3]}` : ""].filter(Boolean).join(", ") };
}
