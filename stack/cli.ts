// stack/cli.ts: stack.json on the command line (plan 2026-12-19-plodder-takeover-plan). The tray and the PowerShell
// scripts call it through Invoke-StackCli (stack/Paths.ps1).
//   check   prints "ok", or one problem per line and exits 1
//   names   prints "<id>\t<name>\t<port>" per model, the default first (for the tray)
//   apply <id> [--dry]   writes the model's Strata launch file (strata.ts) and data/generated/opencode-stack.json
//                        (what opencode.json gets from stack.json); --dry prints the launch file and writes nothing
//   opencode             prints that OpenCode fragment (stack/opencode.ts): provider, model, agent models, effort map
import { homedir } from "node:os";
import { join } from "node:path";
import { dataPath, repoRoot } from "./paths";
import { opencodeFragment } from "./opencode";
import { readStack } from "./stack";
import { applyStrata, launchFile, strataLaunch } from "./strata";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";

export const stackFile = () => process.env.PLODDER_STACK || join(repoRoot(), "stack.json");
/** Strata's launch folder (PLODDER_STRATA_LAUNCH for tests). */
export const strataLaunchDir = () => process.env.PLODDER_STRATA_LAUNCH || join(process.env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local"), "Strata", "launch");

function main(argv: string[]): number {
  const [cmd] = argv;
  const { stack, errors } = readStack(stackFile());
  if (cmd === "check") {
    console.log(errors.length ? errors.join("\n") : "ok");
    return errors.length ? 1 : 0;
  }
  if (!stack) { console.log(errors.join("\n")); return 1; }
  if (cmd === "names") {
    const ms = [...stack.models].sort((a, b) => Number(b.id === stack.defaultModel) - Number(a.id === stack.defaultModel));
    for (const m of ms) console.log(`${m.id}\t${m.name}\t${m.port}`);
    return 0;
  }
  if (cmd === "apply") {
    const m = stack.models.find((x) => x.id === argv[1]);
    if (!m) { console.log(`no model "${argv[1] ?? ""}" in stack.json (models: ${stack.models.map((x) => x.id).join(", ")})`); return 1; }
    try {
      if (argv.includes("--dry")) {
        const f = launchFile(strataLaunchDir(), m);
        console.log(JSON.stringify(strataLaunch(JSON.parse(readFileSync(f, "utf8").replace(/^\uFEFF/, "")), m, stack.drafters), null, 2));
        return 0;
      }
      const r = applyStrata(m, strataLaunchDir(), stack.drafters);
      if (r.overwroteEdit) console.log(`note: ${r.path} was edited since the last apply; replaced from stack.json`);
      console.log(`wrote ${r.path}`);
      const frag = dataPath("generated", "opencode-stack.json");
      mkdirSync(dataPath("generated"), { recursive: true });
      writeFileSync(frag, JSON.stringify({ _generated: "from stack.json by stack/cli.ts apply; do not edit", ...opencodeFragment(stack) }, null, 2) + "\n");
      console.log(`wrote ${frag}`);
      return 0;
    } catch (e: any) { console.log(String(e?.message ?? e)); return 1; }
  }
  if (cmd === "opencode") { console.log(JSON.stringify(opencodeFragment(stack), null, 2)); return 0; }
  console.log(`usage: cli.ts check | names | apply <id> [--dry] | opencode`);
  return 2;
}

if (import.meta.main) process.exit(main(process.argv.slice(2)));
