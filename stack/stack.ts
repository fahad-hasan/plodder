// stack.json: Plodder's one settings file (plan 2026-12-19-plodder-takeover-plan, Task 3). readStack checks it and
// returns one plain line per problem; any key starting with "_" is a note and is skipped everywhere.
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";

export type Effort = "low" | "high" | "xhigh";
/** A model is a Strata preset (plan 2026-12-20-strata-standard-setup): Strata writes and owns its launch settings and
 *  the name it serves under (stack/strata.ts reads it); stack.json says which profile starts it and what OpenCode needs. */
export type StackModel = {
  id: string; name: string; strataBase: string; port: number; context: number; outputLimit: number;
  vision: boolean; folder?: string; dropOldThinking?: boolean;
};
export type Stack = {
  defaultModel: string; ports: { opencode: number; dashboard: number }; tailscaleServe?: boolean; secretsDir?: string; dataDir?: string; projectsRoot?: string;
  models: StackModel[]; agents: Record<string, { effort?: Effort; thinking?: number }>; tools?: Record<string, string>;
};

const EFFORTS = ["low", "high", "xhigh"];
/** Settings stack.json used to write into Strata's launch files; Strata's preset owns them now. */
const STRATA_OWNED = ["effort", "drafter", "draftWindow", "draftConf", "draftTap", "vramReserveMiB"];
const owned = (k: string) => `${k} is Strata's own setting now: give it when the model is set up (strata launch --save-preset), not in stack.json`;
const isObj = (v: unknown): v is Record<string, any> => !!v && typeof v === "object" && !Array.isArray(v);
const keysOf = (o: Record<string, any>) => Object.keys(o).filter((k) => !k.startsWith("_"));
const wholeAbove0 = (v: unknown) => Number.isInteger(v) && (v as number) > 0;

type Rule = { need?: boolean; check: (v: any) => boolean; msg: string };
const str: Rule = { need: true, check: (v) => typeof v === "string" && v.trim() !== "", msg: "must be text" };
const int: Rule = { need: true, check: wholeAbove0, msg: "must be a whole number above 0" };
const port: Rule = { need: true, check: (v) => Number.isInteger(v) && v >= 1 && v <= 65535, msg: "must be a whole number from 1 to 65535" };
const MODEL: Record<string, Rule> = {
  id: { ...str, check: (v) => typeof v === "string" && /^[\w.-]+$/.test(v), msg: "must be letters, digits, . _ or -" },
  name: str, strataBase: str, port, context: int, outputLimit: int,
  vision: { need: true, check: (v) => typeof v === "boolean", msg: "must be true or false" },
  folder: { check: (v) => typeof v === "string" && v.trim() !== "", msg: "must be text" },
  dropOldThinking: { check: (v) => typeof v === "boolean", msg: "must be true or false" },
};
const TOP = ["defaultModel", "ports", "tailscaleServe", "secretsDir", "dataDir", "projectsRoot", "models", "agents", "tools"];

function checkKeys(o: Record<string, any>, rules: Record<string, Rule>, where: string, out: string[], movedOut: string[] = []) {
  for (const k of keysOf(o)) if (!(k in rules)) out.push(`${where}: ${movedOut.includes(k) ? owned(k) : `unknown key "${k}"`}`);
  for (const [k, r] of Object.entries(rules)) {
    if (o[k] === undefined) { if (r.need) out.push(`${where}: ${k} is missing`); }
    else if (!r.check(o[k])) out.push(`${where}: ${k} ${r.msg}`);
  }
}

export function readStack(file: string): { stack: Stack | null; errors: string[] } {
  if (!existsSync(file)) return { stack: null, errors: [`stack.json not found at ${file}`] };
  let s: any;
  try { s = JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, "")); }
  catch (e: any) { return { stack: null, errors: [`stack.json is not valid JSON: ${String(e?.message ?? e).split("\n")[0]}`] }; }
  if (!isObj(s)) return { stack: null, errors: ["stack.json must be one { ... } object"] };
  const errors: string[] = [];
  for (const k of keysOf(s)) if (!TOP.includes(k)) errors.push(k === "drafters" ? owned(k) : `unknown key "${k}"`);
  const ports = isObj(s.ports) ? s.ports : null;
  if (!ports) errors.push("ports is missing");
  else checkKeys(ports, { opencode: port, dashboard: port }, "ports", errors);
  if (s.tailscaleServe !== undefined && typeof s.tailscaleServe !== "boolean") errors.push("tailscaleServe must be true or false");
  for (const k of ["secretsDir", "dataDir", "projectsRoot"]) if (s[k] !== undefined && !(typeof s[k] === "string" && s[k].trim())) errors.push(`${k} must be a folder path`);
  if (s.tools !== undefined && !(isObj(s.tools) && keysOf(s.tools).every((k) => typeof s.tools[k] === "string"))) errors.push("tools must map a tool name to a path");
  const models: any[] = Array.isArray(s.models) ? s.models : [];
  if (!Array.isArray(s.models) || !models.length) errors.push("models must list at least one model");
  const seen = new Set<string>();
  models.forEach((m, i) => {
    const where = `models[${i}]${isObj(m) && typeof m.id === "string" ? ` (${m.id})` : ""}`;
    if (!isObj(m)) { errors.push(`${where}: must be a { ... } object`); return; }
    checkKeys(m, MODEL, where, errors, STRATA_OWNED);
    if (wholeAbove0(m.context) && wholeAbove0(m.outputLimit) && m.outputLimit >= m.context) errors.push(`${where}: outputLimit (${m.outputLimit}) must be below context (${m.context})`);
    if (typeof m.id === "string") { if (seen.has(m.id)) errors.push(`${where}: id is used twice`); seen.add(m.id); }
    // Models run one at a time, so they may share a port; a service's port they may not.
    if (ports) for (const svc of ["opencode", "dashboard"]) if (m.port === ports[svc]) errors.push(`${where}: port ${m.port} is the ${svc} port`);
  });
  if (typeof s.defaultModel !== "string") errors.push("defaultModel is missing");
  else if (!seen.has(s.defaultModel)) errors.push(`defaultModel "${s.defaultModel}" is not a model id`);
  if (s.agents !== undefined && !isObj(s.agents)) errors.push("agents must be a { ... } object");
  else for (const id of keysOf(s.agents ?? {})) {
    const a = s.agents[id];
    if (!isObj(a)) { errors.push(`agents.${id}: must be a { ... } object`); continue; }
    checkKeys(a, { effort: { check: (v) => EFFORTS.includes(v), msg: "must be low, high or xhigh" }, thinking: { check: wholeAbove0, msg: "must be a whole number above 0" } }, `agents.${id}`, errors);
  }
  // Agent ids: the local agents opencode/agents.json makes (<key>-local) and its hidden harness agents. Checked when that
  // file sits beside stack.json (the repo), so a misspelt id is refused instead of skipped on Restart.
  const agentsFile = join(dirname(file), "opencode", "agents.json");
  if (isObj(s.agents) && existsSync(agentsFile)) {
    const a = JSON.parse(readFileSync(agentsFile, "utf8").replace(/^\uFEFF/, ""));
    const known = [...(a.agents ?? []).filter((x: any) => isObj(x.models) && "local" in x.models).map((x: any) => `${x.key}-local`), ...(a.hidden ?? [])];
    for (const id of keysOf(s.agents)) if (!known.includes(id)) errors.push(`agents.${id}: not an agent (agents: ${known.join(", ")})`);
  }
  if (errors.length) return { stack: null, errors };
  const clean = (o: any): any => Array.isArray(o) ? o.map(clean) : isObj(o) ? Object.fromEntries(keysOf(o).map((k) => [k, clean(o[k])])) : o;
  const st = clean(s) as Stack;
  st.agents ??= {};
  return { stack: st, errors: [] };
}
