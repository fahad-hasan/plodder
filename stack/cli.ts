// stack/cli.ts: stack.json on the command line (plan 2026-12-19-plodder-takeover-plan). The tray and the PowerShell
// scripts call it through Invoke-StackCli (stack/Paths.ps1).
//   check   prints "ok", or one problem per line and exits 1
//   apply <id> [--dry]   writes data/generated/opencode-stack.json (what opencode.json gets from stack.json) for a
//                        start of that model; --dry checks the model and writes nothing. Strata's launch files are
//                        Strata's own (plan 2026-12-20-strata-standard-setup): nothing here writes them.
//   opencode             prints that OpenCode fragment (stack/opencode.ts): provider, model, agent models, effort map
import { join } from "node:path";
import { dataPath, repoRoot } from "./paths";
import { opencodeFragment } from "./opencode";
import { readStack } from "./stack";
import { mkdirSync, writeFileSync } from "node:fs";

export const stackFile = () => process.env.PLODDER_STACK || join(repoRoot(), "stack.json");

function main(argv: string[]): number {
  const [cmd] = argv;
  const { stack, errors } = readStack(stackFile());
  if (cmd === "check") {
    console.log(errors.length ? errors.join("\n") : "ok");
    return errors.length ? 1 : 0;
  }
  if (!stack) { console.log(errors.join("\n")); return 1; }
  if (cmd === "apply") {
    const m = stack.models.find((x) => x.id === argv[1]);
    if (!m) { console.log(`no model "${argv[1] ?? ""}" in stack.json (models: ${stack.models.map((x) => x.id).join(", ")})`); return 1; }
    if (argv.includes("--dry")) { console.log(`ok: ${m.id} starts the Strata profile ${m.strataBase}, served as ${m.servedName}`); return 0; }
    try {
      const frag = dataPath("generated", "opencode-stack.json");
      mkdirSync(dataPath("generated"), { recursive: true });
      writeFileSync(frag, JSON.stringify({ _generated: "from stack.json by stack/cli.ts apply; do not edit", ...opencodeFragment(stack) }, null, 2) + "\n");
      console.log(`wrote ${frag}`);
      return 0;
    } catch (e: any) { console.log(String(e?.message ?? e)); return 1; }
  }
  if (cmd === "opencode") { console.log(JSON.stringify(opencodeFragment(stack), null, 2)); return 0; }
  console.log(`usage: cli.ts check | apply <id> [--dry] | opencode`);
  return 2;
}

if (import.meta.main) process.exit(main(process.argv.slice(2)));
