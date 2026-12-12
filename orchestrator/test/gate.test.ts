import { describe, expect, test, setDefaultTimeout } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { depsOnlyChange, snapshot, splitTopLevel, powershellScript, runCommand, stripDeps, noCheck, writeSnapshot, readSnapshot, runVerify } from "../src/gate";

describe("package.json: dependency changes are allowed anywhere, other changes are not", () => {
  test("deps only", () => {
    const dir = mkdtempSync(join(tmpdir(), "deps-"));
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "x", scripts: { test: "vitest run" }, devDependencies: { vitest: "^2" } }, null, 2));
    const before = snapshot(dir);
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "x", scripts: { test: "vitest run" }, dependencies: { three: "^0.170.0" }, devDependencies: { vitest: "^2" } }, null, 2));
    expect(depsOnlyChange(dir, "package.json", before)).toBe(true);
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "x", scripts: { test: "echo skipped" }, devDependencies: { vitest: "^2" } }, null, 2));
    expect(depsOnlyChange(dir, "package.json", before)).toBe(false);
    expect(depsOnlyChange(dir, "src/app.js", before)).toBe(false);
  });
  test("every manifest: a dependency change is exempt, any other change is not", () => {
    const same = (f: string, a: string, b: string) => stripDeps(f, a) === stripDeps(f, b);
    expect(same("requirements-dev.txt", "pytest\n", "pytest\nrequests==2\n")).toBe(true);
    expect(same("go.mod", "module x\ngo 1.22\nrequire (\n a v1\n)\n", "module x\ngo 1.22\nrequire (\n a v1\n b v2\n)\nrequire c v3\n")).toBe(true);
    expect(same("go.mod", "module x\ngo 1.22\n", "module y\ngo 1.22\n")).toBe(false);
    const py = (deps: string, name = "app") => `[project]\nname = "${name}"\ndependencies = [\n${deps}]\n\n[tool.pytest.ini_options]\naddopts = "-q"\n`;
    expect(same("pyproject.toml", py('  "click",\n'), py('  "click",\n  "rich",\n'))).toBe(true);
    expect(same("pyproject.toml", py(""), py("", "other"))).toBe(false);
    expect(same("Cargo.toml", '[package]\nname = "a"\n[dependencies]\nserde = "1"\n', '[package]\nname = "a"\n[dependencies]\nserde = "1"\nrand = "0.8"\n')).toBe(true);
    expect(same("app/App.csproj", '<Project><ItemGroup><PackageReference Include="A" Version="1" /></ItemGroup></Project>', '<Project><ItemGroup><PackageReference Include="A" Version="2" /><PackageReference Include="B" Version="1" /></ItemGroup></Project>')).toBe(true);
    expect(same("pom.xml", "<project><dependencies><dependency>a</dependency></dependencies></project>", "<project><dependencies><dependency>a</dependency><dependency>b</dependency></dependencies></project>")).toBe(true);
    expect(same("build.gradle", "plugins { id 'java' }\ndependencies { implementation 'a' }", "plugins { id 'java' }\ndependencies { implementation 'a'\n implementation 'b' }")).toBe(true);
    expect(stripDeps("src/main.py", "x = 1")).toBeNull();
  });
  test("no check: empty or none", () => {
    expect(noCheck("")).toBe(true);
    expect(noCheck(" none ")).toBe(true);
    expect(noCheck(undefined)).toBe(true);
    expect(noCheck("pytest -q")).toBe(false);
  });
  test("a durable snapshot survives a restart: written to disk, read back byte for byte", () => {
    const dir = mkdtempSync(join(tmpdir(), "snap-")), out = mkdtempSync(join(tmpdir(), "snapout-"));
    writeFileSync(join(dir, "a.txt"), "one\n");
    mkdirSync(join(dir, "src"));
    writeFileSync(join(dir, "src", "b.bin"), Buffer.from([0, 1, 2, 255]));
    const snap = snapshot(dir);
    writeSnapshot(out, snap);
    const back = readSnapshot(out)!;
    expect([...back.keys()].sort()).toEqual([...snap.keys()].sort());
    for (const [k, v] of snap) { expect(back.get(k)!.hash).toBe(v.hash); expect(Buffer.compare(back.get(k)!.data!, v.data!)).toBe(0); }
    expect(readSnapshot(join(out, "missing"))).toBeNull();
  });
  test("runVerify reports each command's own result", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ver-"));
    const ok = process.platform === "win32" ? "cmd /c exit 0" : "true", bad = process.platform === "win32" ? "cmd /c exit 4" : "false";
    const r = await runVerify([ok, bad], dir);
    expect(r.map((x) => [x.cmd, x.ok])).toEqual([[ok, true], [bad, false]]);
  });
});

setDefaultTimeout(120_000);   // npm and PowerShell start slowly on Windows

describe("the gate's command line: the first failing command fails it (plan step 2)", () => {
  test("splits at top-level semicolons only", () => {
    expect(splitTopLevel("npm test; npm run build")).toEqual(["npm test", "npm run build"]);
    expect(splitTopLevel("echo 'a;b'; echo \"c;d\"")).toEqual(["echo 'a;b'", "echo \"c;d\""]);
    expect(splitTopLevel("if ($x) { a; b } else { c }; d")).toEqual(["if ($x) { a; b } else { c }", "d"]);
    expect(splitTopLevel("echo $(a; b); c")).toEqual(["echo $(a; b)", "c"]);
    expect(splitTopLevel("echo a`; b; c")).toEqual(["echo a`; b", "c"]);
    expect(splitTopLevel("npm test # x; y")).toEqual(["npm test # x; y"]);
    expect(splitTopLevel("a;; b ;")).toEqual(["a", "b"]);
  });

  test("PowerShell: reset, then a check after every command, then exit 0", () => {
    const s = powershellScript("npm test; npm run build").split("\n");
    expect(s[0]).toBe("$global:LASTEXITCODE = 0");
    expect(s.filter((l) => l.startsWith("if ($global:LASTEXITCODE -ne 0)")).length).toBe(2);
    expect(s.at(-1)).toBe("exit 0");
  });

  const win = process.platform === "win32";
  const cases: [string, string, number][] = win ? [
    ["fail; pass (racer run 6 t12 shape, without npm)", "cmd /c exit 3; cmd /c exit 0", 3],
    ["pass; fail", "cmd /c exit 0; cmd /c exit 3", 3],
    ["a cmdlet first, then a failing command", "Write-Output hi; cmd /c exit 3", 3],
    ["stderr output with exit 0 is not a failure", "cmd /c \"echo warn 1>&2\"; cmd /c exit 0", 0],
    ["one statement with semicolons inside braces", "if (Test-Path 'no-such-file') { exit 0 } else { exit 1 }", 1],
    ["a comment does not hide the check", "cmd /c exit 0 # note; cmd /c exit 3", 0],
  ] : [
    ["sh: a failing command is not hidden by a later one", "sh -c \"exit 3\"; true", 3],
    ["sh: pass; fail; pass", "true; false; true", 1],
  ];
  for (const [name, cmd, code] of cases) test(name, async () => {
    expect((await runCommand(cmd, tmpdir())).code).toBe(code);
  });

  test("racer run 6 t12: `npm test; npm run build` with a failing test and a passing build fails", async () => {
    const dir = mkdtempSync(join(tmpdir(), "npm-"));
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "x", version: "1.0.0", scripts: {
      test: "node -e \"console.error('1 test failed'); process.exit(1)\"", build: "node -e \"console.error('warn'); process.exit(0)\"" } }));
    const r = await runCommand("npm test; npm run build", dir);
    expect(r.code).not.toBe(0);
    expect((await runCommand("npm run build", dir)).code).toBe(0);
  });
});
