// Strata's launch files, read only (plan 2026-12-20-strata-standard-setup). A model is a Strata preset: the preset N
// makes the run config launch\<slug N>.json, started as the profile launch-<slug N> (stack.json strataBase). Strata
// writes and owns that file; Plodder reads from it the name Strata serves the model under (model_name).
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { StackModel } from "./stack";

/** Strata's launch folder (PLODDER_STRATA_LAUNCH for tests). */
export const strataLaunchDir = () => process.env.PLODDER_STRATA_LAUNCH || join(process.env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local"), "Strata", "launch");

/** X.json for the profile "launch-X". */
export const launchFile = (launchDir: string, m: Pick<StackModel, "strataBase">) => join(launchDir, `${m.strataBase.replace(/^launch-/, "")}.json`);

/** The model name Strata serves this model under (its /v1/models id): the launch file's model_name. Throws, with what
 *  to do, when the model has no launch file (not set up, or a misspelt strataBase) or the file names no model. */
export function servedNameOf(launchDir: string, m: Pick<StackModel, "id" | "strataBase">): string {
  const f = launchFile(launchDir, m);
  if (!existsSync(f)) throw new Error(`no Strata launch file for ${m.id}: ${f} (set the model up with strata launch --save-preset, or fix strataBase)`);
  const name = JSON.parse(readFileSync(f, "utf8").replace(/^﻿/, ""))?.model_name;
  if (typeof name !== "string" || !name.trim()) throw new Error(`${f} has no model_name (Strata's launch file for ${m.id})`);
  return name;
}
