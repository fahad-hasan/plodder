// Strata launch files generated from stack.json (plan 2026-12-19-plodder-takeover-plan, Task 4).
//
// Strata keeps one launch file per profile: the profile "launch-X" is %LOCALAPPDATA%\Strata\launch\X.json. The first
// apply keeps Strata's own file as X.strata-original.json (to undo with). Every apply rewrites X.json from the file as
// it is now: Strata updates fields of its own there (component versions, paths), and an older copy would bring stale
// ones back. Every knob flag is removed before the new ones go in, so an apply never feeds on its own output.
// The settings stack.json owns (the knob flags below) are written as the user's
// flags (user_args, launch_set), as Strata's own app writes a hand-set flag, with drafting "manual" so Strata adds
// no drafter of its own; args, args_written and args_derived get the merged list. Everything else in the file is
// Strata's and is kept as it is. X.generated.sha256 holds the hash of the flags written, so a hand edit made since
// is noticed (and replaced), and X.GENERATED.txt says where the file comes from.
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Stack, StackModel } from "./stack";

/** The flags stack.json owns. Strata's app lists a hand-set flag in launch_set and its value in user_args. */
const KNOBS = ["--max-context", "--vram-reserve-mib", "--vision", "--spec", "--draft", "--draft-model", "--draft-fallback", "--mtp-draft-vocab", "--draft-conf", "--draft-tap"];
/** Flags that take no value. */
const BARE = new Set(["--vision"]);

/** An argument list as [flag, value?] groups, in order. A flag's value is the next item unless that is a flag. */
function groups(args: string[]): string[][] {
  const out: string[][] = [];
  for (let i = 0; i < args.length; i++) {
    if (!args[i].startsWith("--")) { out.at(-1)?.push(args[i]); continue; }
    out.push(BARE.has(args[i]) || args[i + 1] === undefined || args[i + 1].startsWith("--") ? [args[i]] : [args[i], args[++i]]);
  }
  return out;
}
const without = (args: string[], flags: string[]) => groups(args ?? []).filter((g) => !flags.includes(g[0])).flat();

/** The knob flags for one model, in a fixed order. */
function knobArgs(m: StackModel, drafters: Stack["drafters"]): string[] {
  const out = ["--max-context", String(m.context), "--vram-reserve-mib", String(m.vramReserveMiB)];
  if (m.vision) out.push("--vision");
  if (m.drafter === "mtp") throw new Error(`${m.id}: drafter mtp is not supported yet (no model uses it and its Strata settings are not known); use dflash2 or off`);
  if (m.drafter === "dflash2") {
    const d = drafters?.dflash2;
    if (!d) throw new Error(`${m.id}: drafter dflash2 needs drafters.dflash2 in stack.json`);
    if (m.draftWindow !== undefined) out.push("--spec", String(m.draftWindow));
    out.push("--draft", "dflash2", "--draft-model", d.pack, "--draft-fallback", "none", "--mtp-draft-vocab", d.vocab);
    if (m.draftConf !== undefined) out.push("--draft-conf", String(m.draftConf));
    if (m.draftTap !== undefined) out.push("--draft-tap", m.draftTap);
  }
  return out;
}

/** The launch file for a model, from Strata's original (not changed). Pure. */
export function strataLaunch(base: any, m: StackModel, drafters: Stack["drafters"]): any {
  const knobs = knobArgs(m, drafters);
  const user = [...without(base.user_args ?? [], KNOBS), ...knobs];
  const args = [...without(base.args ?? [], KNOBS), ...knobs];
  const out = structuredClone(base);
  Object.assign(out, { args, drafting: "manual", effort: m.effort, args_written: args, args_derived: args, user_args: user,
    launch_set: groups(user).map((g) => g[0]) });
  return out;
}

/** X.json for the profile "launch-X". */
export const launchFile = (launchDir: string, m: StackModel) => join(launchDir, `${m.strataBase.replace(/^launch-/, "")}.json`);
const sha = (s: string | Buffer) => createHash("sha256").update(s).digest("hex");
/** The part of a launch file Plodder writes from stack.json. Strata rewrites the rest on each start (component paths,
 *  versions, derived args), which is not an edit. */
const knobs = (o: any) => sha(JSON.stringify([o?.user_args ?? null, o?.launch_set ?? null, o?.drafting ?? null, o?.effort ?? null]));

/** Rewrites a model's launch file with stack.json's settings. overwroteEdit: the flags Plodder writes were edited
 *  since the last apply (by hand); they are replaced, the rest is kept. */
export function applyStrata(m: StackModel, launchDir: string, drafters: Stack["drafters"]): { path: string; overwroteEdit: boolean } {
  const path = launchFile(launchDir, m), stem = path.replace(/\.json$/, "");
  const original = `${stem}.strata-original.json`, hashFile = `${stem}.generated.sha256`;
  if (!existsSync(original)) {
    if (!existsSync(path)) throw new Error(`no Strata launch file for ${m.id}: ${path} (start the profile ${m.strataBase} once from Strata's app)`);
    copyFileSync(path, original);
  }
  const raw = readFileSync(path, "utf8"), bom = raw.startsWith("\uFEFF");
  const text = (bom ? "\uFEFF" : "") + JSON.stringify(strataLaunch(JSON.parse(raw.replace(/^\uFEFF/, "")), m, drafters), null, 2) + "\n";
  const overwroteEdit = existsSync(hashFile) && knobs(JSON.parse(raw.replace(/^\uFEFF/, ""))) !== readFileSync(hashFile, "utf8").trim();
  writeFileSync(path, text);
  writeFileSync(hashFile, knobs(JSON.parse(text.replace(/^\uFEFF/, ""))) + "\n");
  writeFileSync(`${stem}.GENERATED.txt`, `${path.split(/[\\/]/).pop()} is generated from Plodder's stack.json (model ${m.id}) each time the model starts.\n`
    + `Do not edit it: change stack.json instead. Strata's own file is kept as ${original.split(/[\\/]/).pop()}.\n`);
  return { path, overwroteEdit };
}
