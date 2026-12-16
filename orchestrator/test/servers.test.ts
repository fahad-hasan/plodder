import { describe, expect, test } from "bun:test";
import { commandFor, parseServers, projectKey } from "../../dashboard/servers";

// Project servers (plan 2026-12-16-plodder-servers). Task 1: servers.json parsing and port rules.
describe("parseServers", () => {
  test("parseServers reads a valid file", () => {
    const r = parseServers(JSON.stringify({ servers: [
      { name: "game", command: "python -m http.server {port}", port: 5101 },
      { name: "build", command: "npm run build" },
    ] }));
    expect(r.errors).toEqual([]);
    expect(r.servers).toEqual([
      { name: "game", command: "python -m http.server {port}", port: 5101 },
      { name: "build", command: "npm run build", port: null },
    ]);
  });

  test("no file gives nothing and no errors", () => expect(parseServers(null)).toEqual({ servers: [], errors: [] }));

  test("parseServers keeps valid entries and reports the rest", () => {
    const r = parseServers(JSON.stringify({ servers: [
      { name: "ok", command: "a", port: 5101 },
      { name: "ok", command: "b", port: 5102 },
      { name: "web8080", command: "c", port: 8080 },
      { name: "high", command: "d", port: 5200 },
      { name: "abc", command: "e", port: "abc" },
      { name: "nocmd" },
      { name: "job", command: "npm test" },
    ] }));
    expect(r.servers.map((s) => s.name)).toEqual(["ok", "job"]);
    expect(r.errors.length).toBe(5);
    for (const n of ["ok", "web8080", "high", "abc", "nocmd"]) expect(r.errors.some((e) => e.includes(n))).toBe(true);
    expect(r.errors.find((e) => e.includes("web8080"))).toContain("8080");
  });

  test("invalid JSON gives one error", () => {
    const r = parseServers("{ not json");
    expect(r.servers).toEqual([]);
    expect(r.errors.length).toBe(1);
  });

  test("a file without a servers list gives one error", () => {
    const r = parseServers(JSON.stringify({ server: [] }));
    expect(r.servers).toEqual([]);
    expect(r.errors.length).toBe(1);
  });

  test("entry names are safe file names", () => {
    const bad = ["../x", "a/b", "a\nb", "", "x".repeat(41), "a\\b", ".hidden"];
    const r = parseServers(JSON.stringify({ servers: bad.map((name, i) => ({ name, command: "x", port: 5110 + i })) }));
    expect(r.servers).toEqual([]);
    expect(r.errors.length).toBe(bad.length);
    const ok = parseServers(JSON.stringify({ servers: [{ name: "game-2", command: "x" }, { name: "dev_server", command: "y" }] }));
    expect(ok.servers.map((s) => s.name)).toEqual(["game-2", "dev_server"]);
    expect(ok.errors).toEqual([]);
  });

  test("two entries on the same port are refused", () => {
    const r = parseServers(JSON.stringify({ servers: [{ name: "a", command: "x", port: 5101 }, { name: "b", command: "y", port: 5101 }] }));
    expect(r.servers.map((s) => s.name)).toEqual(["a"]);
    expect(r.errors.length).toBe(1);
  });
});

describe("projectKey", () => {
  test("projectKey is stable and path-specific", () => {
    const a = projectKey("D:\\Code\\islewright"), b = projectKey("d:\\code\\islewright"), c = projectKey("D:\\Code\\racer");
    expect(a).toBe(b);
    expect(a).not.toBe(c);
    expect(a).toMatch(/^[a-z0-9-]+-[0-9a-f]{8}$/);
    expect(a.startsWith("islewright-")).toBe(true);
  });
  test("odd folder names still give a safe key", () => expect(projectKey("/tmp/My Game (v2)")).toMatch(/^[a-z0-9-]+-[0-9a-f]{8}$/));
});

describe("commandFor", () => {
  test("commandFor fills the port", () => {
    expect(commandFor({ name: "a", command: "x {port} y {port}", port: 5101 })).toBe("x 5101 y 5101");
    expect(commandFor({ name: "j", command: "npm run build {port}", port: null })).toBe("npm run build {port}");
  });
});
