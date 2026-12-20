import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { launchFile, servedNameOf } from "../strata";

// Plan 2026-12-20-strata-standard-setup: a model is a Strata preset; the name it serves under is Strata's, read from
// the launch file the preset made (launch\<slug>.json, profile launch-<slug>), never written by Plodder.
const m = { id: "q6", strataBase: "launch-tcap-q6-k" };
const dirWith = (o: unknown, bom = false) => {
  const d = mkdtempSync(join(tmpdir(), "strata-launch-"));
  writeFileSync(join(d, "tcap-q6-k.json"), (bom ? "﻿" : "") + JSON.stringify(o));
  return d;
};

describe("Strata launch files", () => {
  test("the profile launch-X is the file X.json", () => expect(launchFile("/l", m)).toBe(join("/l", "tcap-q6-k.json")));
  test("the served name is the launch file's model_name", () => {
    expect(servedNameOf(dirWith({ exe: "component:strata", model_name: "qwen4-35b-a3b-custom-tcap-q6-k" }, true), m)).toBe("qwen4-35b-a3b-custom-tcap-q6-k");
  });
  test("no launch file: says which model and how to make it", () => {
    expect(() => servedNameOf(mkdtempSync(join(tmpdir(), "strata-none-")), m)).toThrow(/^no Strata launch file for q6: .*tcap-q6-k\.json \(set the model up with strata launch --save-preset, or fix strataBase\)$/);
  });
  test("a launch file with no model_name is refused", () => {
    expect(() => servedNameOf(dirWith({ exe: "component:strata" }), m)).toThrow(/has no model_name/);
  });
});
