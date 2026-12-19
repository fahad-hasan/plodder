import { describe, expect, test } from "bun:test";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readStack, type StackModel } from "../stack";
import { applyStrata, launchFile, strataLaunch } from "../strata";
import { repoRoot } from "../paths";

// Plan 2026-12-19-plodder-takeover-plan, Task 4: Strata launch files generated from stack.json.
const FIX = join(import.meta.dir, "fixtures");
const stack = readStack(join(repoRoot(), "stack.json")).stack!;
const model = (id: string) => stack.models.find((m) => m.id.endsWith(id))!;
const base = (n: string) => JSON.parse(readFileSync(join(FIX, `strata-${n}.json`), "utf8").replace(/^\uFEFF/, ""));

/** "--flag value" pairs of an argument list (a flag with no value maps to ""). */
function pairs(args: string[]): Map<string, string> {
  const out = new Map<string, string>();
  for (let i = 0; i < args.length; i++) if (args[i].startsWith("--")) out.set(args[i], args[i + 1] !== undefined && !args[i + 1].startsWith("--") ? args[++i] : "");
  return out;
}
/** The engine's flags from its "engine started:" log line; paths hold spaces, so split before each " --". */
function engine(n: string): Map<string, string> {
  const line = readFileSync(join(FIX, `engine-${n}.txt`), "utf8").trim().replace(/^.*engine started: \S.*?\.exe /, "");
  const out = new Map<string, string>();
  for (const part of line.split(/ (?=--)/)) { const sp = part.indexOf(" "); out.set(sp < 0 ? part : part.slice(0, sp), sp < 0 ? "" : part.slice(sp + 1)); }
  // Added by Strata when it starts the engine, not read from the launch file's args:
  for (const f of ["--serve", "--conversation-cache-min-free-mib", "--expert-profile-save", "--expert-profile-save-every"]) out.delete(f);
  return out;
}
/** The fixtures predate the model move (Task 10, 2026-12-20); the drafter's files moved with Strata's data folder. */
const DRAFT_DIR = "D:\\Models\\_strata\\dflash2\\";
function movedDrafter(m: Map<string, string>) {
  for (const f of ["--draft-model", "--mtp-draft-vocab"]) if (m.has(f)) m.set(f, m.get(f)!.replace(/^D:\\LLM Models\\(tcap-data\\)?dflash2\\/, DRAFT_DIR));
  return m;
}
const sorted = (m: Map<string, string>) => [...m.entries()].sort(([a], [b]) => a.localeCompare(b));

describe("strataLaunch", () => {
  test("IQ3: today's stack.json gives the args its engine ran", () => {
    const got = strataLaunch(base("gsq-rco-iq3_xxs-256k"), model("iq3"), stack.drafters);
    expect(sorted(pairs(got.args))).toEqual(sorted(movedDrafter(engine("gsq-rco-iq3_xxs-256k"))));
    expect(got.drafting).toBe("manual");
    expect(got.effort).toBe("high");
  });
  test("Q6: today's stack.json gives the args its engine ran", () => {
    const got = strataLaunch(base("tcap-q6-256k"), model("q6"), stack.drafters);
    const want = engine("tcap-q6-256k");
    // The engine reads the learned profile Strata saves (expert_profile_save), not the one in the launch args.
    want.set("--expert-profile", pairs(base("tcap-q6-256k").args).get("--expert-profile")!);
    // One drafter folder for both models: D:\LLM Models\dflash2 and tcap-data\dflash2 held the same pack and vocab
    // (SHA-256 equal, checked on the PC 2026-12-19); both map to the moved folder.
    movedDrafter(want);
    expect(sorted(pairs(got.args))).toEqual(sorted(want));
    expect(got.effort).toBe("xhigh");
    expect(got.env).toEqual({ STRATA_PLE_AUTO_RAM: "0", STRATA_RESIDENT_HEADROOM_GIB: "4" });
  });
  test("the knob flags are the user's: user_args and launch_set say so, args_written and args_derived match args", () => {
    const got = strataLaunch(base("gsq-rco-iq3_xxs-256k"), model("iq3"), stack.drafters);
    expect(got.launch_set).toEqual(["--max-context", "--vram-reserve-mib", "--vision", "--spec", "--draft", "--draft-model", "--draft-fallback", "--mtp-draft-vocab", "--draft-conf", "--draft-tap"]);
    expect(pairs(got.user_args).get("--vram-reserve-mib")).toBe("1280");
    expect(got.args_written).toEqual(got.args);
    expect(got.args_derived).toEqual(got.args);
  });
  test("Q6 keeps its own user flags that are not knobs (the engram file)", () => {
    const got = strataLaunch(base("tcap-q6-256k"), model("q6"), stack.drafters);
    expect(pairs(got.user_args).get("--ple-gguf")).toBe(pairs(base("tcap-q6-256k").user_args).get("--ple-gguf"));
    expect(got.launch_set[0]).toBe("--ple-gguf");
  });
  test("drafter off removes every draft flag", () => {
    const got = pairs(strataLaunch(base("tcap-q6-256k"), { ...model("q6"), drafter: "off" }, stack.drafters).args);
    for (const f of ["--spec", "--draft", "--draft-model", "--draft-fallback", "--mtp-draft-vocab", "--draft-conf", "--draft-tap"]) expect(got.has(f)).toBe(false);
  });
  test("a context change changes only the context flag", () => {
    const a = pairs(strataLaunch(base("tcap-q6-256k"), model("q6"), stack.drafters).args);
    const b = pairs(strataLaunch(base("tcap-q6-256k"), { ...model("q6"), context: 131072 }, stack.drafters).args);
    expect(b.get("--max-context")).toBe("131072");
    b.set("--max-context", a.get("--max-context")!);
    expect(sorted(b)).toEqual(sorted(a));
  });
  test("vision off drops the flag", () => {
    expect(pairs(strataLaunch(base("tcap-q6-256k"), { ...model("q6"), vision: false }, stack.drafters).args).has("--vision")).toBe(false);
  });
  test("mtp is refused in plain words (no model uses it; its Strata settings are not known)", () => {
    expect(() => strataLaunch(base("tcap-q6-256k"), { ...model("q6"), drafter: "mtp" }, stack.drafters)).toThrow("drafter mtp is not supported yet");
  });
  test("the base is not changed", () => {
    const b = base("tcap-q6-256k"), copy = JSON.stringify(b);
    strataLaunch(b, model("q6"), stack.drafters);
    expect(JSON.stringify(b)).toBe(copy);
  });
});

describe("applyStrata", () => {
  const setup = () => {
    const dir = mkdtempSync(join(tmpdir(), "strata-launch-"));
    copyFileSync(join(FIX, "strata-tcap-q6-256k.json"), join(dir, "tcap-q6-256k.json"));
    return dir;
  };
  test("the profile launch-X is the file X.json", () => expect(launchFile("/l", model("q6"))).toBe(join("/l", "tcap-q6-256k.json")));
  test("the first apply keeps Strata's file as the original and marks the file generated", () => {
    const dir = setup(), m = model("q6");
    const r = applyStrata(m, dir, stack.drafters);
    expect(r).toEqual({ path: join(dir, "tcap-q6-256k.json"), overwroteEdit: false });
    expect(readFileSync(join(dir, "tcap-q6-256k.strata-original.json"), "utf8")).toBe(readFileSync(join(FIX, "strata-tcap-q6-256k.json"), "utf8"));
    expect(readFileSync(join(dir, "tcap-q6-256k.GENERATED.txt"), "utf8")).toContain("stack.json");
    expect(existsSync(join(dir, "tcap-q6-256k.generated.sha256"))).toBe(true);
  });
  test("applying twice gives the same bytes and no edit note", () => {
    const dir = setup(), m = model("q6");
    applyStrata(m, dir, stack.drafters);
    const once = readFileSync(join(dir, "tcap-q6-256k.json"), "utf8");
    expect(applyStrata(m, dir, stack.drafters).overwroteEdit).toBe(false);
    expect(readFileSync(join(dir, "tcap-q6-256k.json"), "utf8")).toBe(once);
  });
  test("a file edited since the last apply is replaced and reported", () => {
    const dir = setup(), m = model("q6"), f = join(dir, "tcap-q6-256k.json");
    applyStrata(m, dir, stack.drafters);
    writeFileSync(f, readFileSync(f, "utf8").replace('"xhigh"', '"low"'));
    expect(applyStrata(m, dir, stack.drafters).overwroteEdit).toBe(true);
    expect(JSON.parse(readFileSync(f, "utf8")).effort).toBe("xhigh");
  });
  // Final review M12: Strata rewrites its own fields (component paths, versions) on each start; that is not an edit.
  test("Strata's own changes since the last apply bring no edit note", () => {
    const dir = setup(), m = model("q6"), f = join(dir, "tcap-q6-256k.json");
    applyStrata(m, dir, stack.drafters);
    const j = JSON.parse(readFileSync(f, "utf8").replace(/^\uFEFF/, ""));
    j.strata_seen = "0.1.99"; j.args = [...j.args, "--strata-derived", "1"]; j.args_derived = j.args;
    writeFileSync(f, JSON.stringify(j, null, 2));
    expect(applyStrata(m, dir, stack.drafters).overwroteEdit).toBe(false);
  });
  test("an edited knob flag since the last apply is reported", () => {
    const dir = setup(), m = model("q6"), f = join(dir, "tcap-q6-256k.json");
    applyStrata(m, dir, stack.drafters);
    const j = JSON.parse(readFileSync(f, "utf8").replace(/^\uFEFF/, ""));
    j.user_args = [...j.user_args, "--spec", "9"];
    writeFileSync(f, JSON.stringify(j, null, 2));
    expect(applyStrata(m, dir, stack.drafters).overwroteEdit).toBe(true);
  });
  test("an apply never feeds on its own output: off then on gives the first file again", () => {
    const dir = setup(), m = model("q6"), f = join(dir, "tcap-q6-256k.json");
    applyStrata(m, dir, stack.drafters);
    const first = readFileSync(f, "utf8");
    applyStrata({ ...m, drafter: "off" }, dir, stack.drafters);
    applyStrata(m, dir, stack.drafters);
    expect(readFileSync(f, "utf8")).toBe(first);
  });
  test("Strata's own changes since the last apply are kept; only the knob flags are replaced", () => {
    const dir = setup(), m = model("q6"), f = join(dir, "tcap-q6-256k.json");
    applyStrata(m, dir, stack.drafters);
    const j = JSON.parse(readFileSync(f, "utf8"));
    j.cwd = "C:\\Strata\\control\\0.1.90"; j.user_args = [...j.user_args.map((x: string) => x === "1536" ? "512" : x)];
    writeFileSync(f, JSON.stringify(j, null, 2));
    expect(applyStrata(m, dir, stack.drafters).overwroteEdit).toBe(true);
    const k = JSON.parse(readFileSync(f, "utf8"));
    expect(k.cwd).toBe("C:\\Strata\\control\\0.1.90");
    expect(k.user_args[k.user_args.indexOf("--vram-reserve-mib") + 1]).toBe("1536");
    expect(readFileSync(join(dir, "tcap-q6-256k.strata-original.json"), "utf8")).toBe(readFileSync(join(FIX, "strata-tcap-q6-256k.json"), "utf8"));
  });
  test("a missing launch file is an error in plain words", () => {
    expect(() => applyStrata(model("iq3"), mkdtempSync(join(tmpdir(), "strata-none-")), stack.drafters)).toThrow(/no Strata launch file .*gsq-rco-iq3_xxs-256k\.json/);
  });
});

describe("cli.ts apply", () => {
  const cli = (args: string[], launch: string) => {
    const p = Bun.spawnSync([process.execPath, "run", join(repoRoot(), "stack", "cli.ts"), ...args], { env: { ...process.env, PLODDER_STACK: join(repoRoot(), "stack.json"), PLODDER_STRATA_LAUNCH: launch, PLODDER_DATA: join(launch, "data") } });
    return { code: p.exitCode, out: p.stdout.toString().trim() };
  };
  test("writes, then notes a hand edit", () => {
    const dir = mkdtempSync(join(tmpdir(), "strata-cli-")), f = join(dir, "tcap-q6-256k.json");
    copyFileSync(join(FIX, "strata-tcap-q6-256k.json"), f);
    const q6 = model("q6").id;
    const frag = join(dir, "data", "generated", "opencode-stack.json");
    expect(cli(["apply", q6], dir)).toEqual({ code: 0, out: `wrote ${f}\nwrote ${frag}` });
    expect(JSON.parse(readFileSync(frag, "utf8")).model).toBe("strata/local");
    writeFileSync(f, readFileSync(f, "utf8").replace('"xhigh"', '"low"'));
    expect(cli(["apply", q6], dir)).toEqual({ code: 0, out: `note: ${f} was edited since the last apply; replaced from stack.json\nwrote ${f}\nwrote ${frag}` });
  });
  test("--dry writes nothing", () => {
    const dir = mkdtempSync(join(tmpdir(), "strata-cli-")), f = join(dir, "tcap-q6-256k.json");
    copyFileSync(join(FIX, "strata-tcap-q6-256k.json"), f);
    const r = cli(["apply", model("q6").id, "--dry"], dir);
    expect(r.code).toBe(0);
    expect(JSON.parse(r.out).drafting).toBe("manual");
    expect(readFileSync(f, "utf8")).toBe(readFileSync(join(FIX, "strata-tcap-q6-256k.json"), "utf8"));
    expect(existsSync(join(dir, "tcap-q6-256k.strata-original.json"))).toBe(false);
  });
  test("an unknown model", () => expect(cli(["apply", "nope"], tmpdir()).out).toStartWith('no model "nope" in stack.json'));
});

test("cli.ts opencode prints the fragment", () => {
  const p = Bun.spawnSync([process.execPath, "run", join(repoRoot(), "stack", "cli.ts"), "opencode"], { env: { ...process.env, PLODDER_STACK: join(repoRoot(), "stack.json") } });
  expect(JSON.parse(p.stdout.toString()).agents["harness-worker"]).toBe("strata/local#high-think6144");
});
