// stack/cli.ts: stack.json on the command line (plan 2026-12-19-plodder-takeover-plan). The tray and the PowerShell
// scripts call it through Invoke-StackCli (stack/Paths.ps1).
//   check   prints "ok", or one problem per line and exits 1
//   names   prints "<id>\t<name>\t<port>" per model, the default first (for the tray)
import { join } from "node:path";
import { repoRoot } from "./paths";
import { readStack } from "./stack";

export const stackFile = () => process.env.PLODDER_STACK || join(repoRoot(), "stack.json");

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
  console.log(`usage: cli.ts check | names`);
  return 2;
}

if (import.meta.main) process.exit(main(process.argv.slice(2)));
