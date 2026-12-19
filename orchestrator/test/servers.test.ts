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

// Task 2: the runner, driven through fake ops (pids, open ports and Serve calls in memory).
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach } from "bun:test";
import { type Ops, Runner, type ServerDef, winWrapper, sameCommand } from "../../dashboard/servers";

function fakeOps(openAfterPolls = 2) {
  let nextPid = 100, t = 1_000_000;
  const alive = new Map<number, boolean>(), portOf = new Map<number, number>();
  const open = new Set<number>(), pending = new Map<number, number>();
  const calls = { spawn: [] as { cmd: string; cwd: string; env: Record<string, string>; log: string; pid: number }[],
    kill: [] as number[], on: [] as number[], off: [] as number[], hosts: [] as string[], probes: 0,
    proxies: [] as { listen: number; target: string; pid: number }[], proxyKill: [] as number[] };
  const v6 = new Set<number>(), tunnel = { printUrl: true, missing: false };
  const holders = new Map<number, { pid: number; startedAt: number; command: string }>();   // port -> who listens
  const ops: Ops = {
    spawnDetached(cmd, cwd, env, log) {
      const pid = nextPid++;
      alive.set(pid, true);
      calls.spawn.push({ cmd, cwd, env, log, pid });
      if (cmd.startsWith("tunnel ") && tunnel.printUrl) writeFileSync(log, `INF |  https://quiet-fox-${pid}.trycloudflare.com  |\n`);
      if (env.PORT) { portOf.set(pid, Number(env.PORT)); pending.set(Number(env.PORT), openAfterPolls); }
      return pid;
    },
    killTree(pid) { calls.kill.push(pid); alive.set(pid, false); const p = portOf.get(pid); if (p) { open.delete(p); pending.delete(p); } },
    isAlive(pid) { return alive.get(pid) === true; },
    async portOpen(port) {
      calls.probes++;
      const left = pending.get(port);
      if (left !== undefined) { if (left <= 1) { pending.delete(port); open.add(port); } else pending.set(port, left - 1); }
      return open.has(port) ? (v6.has(port) ? "::1" : "127.0.0.1") : null;
    },
    async serveOn(port, target) { calls.on.push(port); calls.hosts.push(target); return `https://pc.example.ts.net:${port}`; },
    startProxy(listen, target) { const pid = nextPid++; alive.set(pid, true); calls.proxies.push({ listen, target, pid }); return pid; },
    stopProxy(pid) { calls.proxyKill.push(pid); alive.set(pid, false); },
    async serveOff(port) { calls.off.push(port); },
    now() { return (t += 1000); },
    tunnelCommand(target) { return tunnel.missing ? null : `tunnel ${target}`; },
    async portHolder(port) { return open.has(port) ? holders.get(port) ?? null : null; },
  };
  return { ops, calls, alive, open, pending, v6, tunnel, holders };
}

describe("Runner", () => {
  let dir = "";
  const proj = "/tmp/projects/demo";
  const web: ServerDef = { name: "web", command: "serve --port {port}", port: 5101 };
  const job: ServerDef = { name: "job", command: "npm run build", port: null };
  const fresh = () => (dir = mkdtempSync(join(tmpdir(), "servers-state-")));
  afterEach(() => { if (dir) rmSync(dir, { recursive: true, force: true }); });

  test("start runs the filled command and turns serve on once the port opens", async () => {
    const f = fakeOps(2), r = new Runner(fresh(), f.ops, 5000);
    const s = await r.start(proj, web);
    expect(f.calls.spawn.length).toBe(1);
    expect(f.calls.spawn[0].cmd).toBe("serve --port 5101");
    expect(f.calls.spawn[0].cwd).toBe(proj);
    expect(f.calls.spawn[0].env.PORT).toBe("5101");
    expect(s.state).toBe("running");
    expect(s.url).toBe("https://pc.example.ts.net:5101");
    expect(s.pid).toBe(f.calls.spawn[0].pid);
    expect(f.calls.on).toEqual([5101]);
    expect(existsSync(r.statePath(proj, "web"))).toBe(true);
  });

  test("start refuses a port that is already open", async () => {
    const f = fakeOps(), r = new Runner(fresh(), f.ops, 5000);
    f.open.add(5101);
    const s = await r.start(proj, web);
    expect(f.calls.spawn.length).toBe(0);
    expect(s.error).toBe("port 5101 is already in use");
    expect(s.state).toBe("stopped");
  });

  test("start is a no-op while running", async () => {
    const f = fakeOps(1), r = new Runner(fresh(), f.ops, 5000);
    const a = await r.start(proj, web), b = await r.start(proj, web);
    expect(b.pid).toBe(a.pid);
    expect(b.state).toBe("running");
    expect(b.error).toBeUndefined();
    expect(f.calls.spawn.length).toBe(1);
  });

  test("two starts at the same moment make one process", async () => {
    const f = fakeOps(1), r = new Runner(fresh(), f.ops, 5000);
    const [a, b] = await Promise.all([r.start(proj, web), r.start(proj, web)]);
    expect(f.calls.spawn.length).toBe(1);
    expect(a.pid).toBe(b.pid);
  });

  test("a server whose port never opens stays starting", async () => {
    const f = fakeOps(1000), r = new Runner(fresh(), f.ops, 50);
    const s = await r.start(proj, web);
    expect(s.state).toBe("starting");
    expect(f.calls.on).toEqual([]);
    f.pending.delete(5101); f.open.add(5101);
    const [l] = await r.list(proj, [web]);
    expect(l.state).toBe("running");
    expect(l.url).toBe("https://pc.example.ts.net:5101");
    await r.list(proj, [web]);
    expect(f.calls.on).toEqual([5101]);
  });

  test("stop kills the tree and turns serve off", async () => {
    const f = fakeOps(1), r = new Runner(fresh(), f.ops, 5000);
    const s = await r.start(proj, web);
    const t = await r.stop(proj, web);
    expect(f.calls.kill).toEqual([s.pid!]);
    expect(f.calls.off).toEqual([5101]);
    expect(t.state).toBe("stopped");
    expect(existsSync(r.statePath(proj, "web"))).toBe(false);
    expect((await r.list(proj, [web]))[0].state).toBe("stopped");
  });

  test("listServers turns serve off for a dead server", async () => {
    const f = fakeOps(1), r = new Runner(fresh(), f.ops, 5000);
    const s = await r.start(proj, web);
    writeFileSync(f.calls.spawn[0].log, "listening\nError: crashed\n[plodder] exit 1\n");
    f.alive.set(s.pid!, false); f.open.delete(5101);
    const [l] = await r.list(proj, [web]);
    expect(l.state).toBe("exited");
    expect(l.exitCode).toBe(1);
    expect(f.calls.off).toEqual([5101]);
    expect(existsSync(r.statePath(proj, "web"))).toBe(false);
    const [again] = await r.list(proj, [web]);
    expect(again.state).toBe("exited");
    expect(again.exitCode).toBe(1);
    expect(f.calls.off).toEqual([5101]);
  });

  test("a job has no port and no serve", async () => {
    const f = fakeOps(), r = new Runner(fresh(), f.ops, 5000);
    const s = await r.start(proj, job);
    expect(s.state).toBe("running");
    expect(f.calls.spawn[0].env.PORT).toBeUndefined();
    expect(f.calls.probes).toBe(0);
    writeFileSync(f.calls.spawn[0].log, "built\n[plodder] exit 0\n");
    f.alive.set(s.pid!, false);
    const [l] = await r.list(proj, [job]);
    expect(l.state).toBe("exited");
    expect(l.exitCode).toBe(0);
    expect(f.calls.on).toEqual([]);
    expect(f.calls.off).toEqual([]);
    expect(f.calls.probes).toBe(0);
  });

  test("a start after an exit clears the old exit", async () => {
    const f = fakeOps(), r = new Runner(fresh(), f.ops, 5000);
    const s = await r.start(proj, job);
    writeFileSync(f.calls.spawn[0].log, "[plodder] exit 2\n");
    f.alive.set(s.pid!, false);
    expect((await r.list(proj, [job]))[0].state).toBe("exited");
    const t = await r.start(proj, job);
    expect(t.state).toBe("running");
    expect(t.exitCode).toBeUndefined();
  });

  test("state survives a new runner instance", async () => {
    const f = fakeOps(1), state = fresh();
    const s = await new Runner(state, f.ops, 5000).start(proj, web);
    const [l] = await new Runner(state, f.ops, 5000).list(proj, [web]);
    expect(l.state).toBe("running");
    expect(l.pid).toBe(s.pid);
    expect(l.url).toBe(s.url);
    expect(l.startedAt).toBe(s.startedAt);
  });

  test("restart stops then starts", async () => {
    const f = fakeOps(1), r = new Runner(fresh(), f.ops, 5000);
    const a = await r.start(proj, web);
    const b = await r.restart(proj, web);
    expect(f.calls.kill).toEqual([a.pid!]);
    expect(f.calls.spawn.length).toBe(2);
    expect(b.pid).not.toBe(a.pid);
    expect(b.state).toBe("running");
  });

  test("log returns the last lines", async () => {
    const f = fakeOps(), r = new Runner(fresh(), f.ops, 5000);
    await r.start(proj, job);
    writeFileSync(f.calls.spawn[0].log, Array.from({ length: 500 }, (_, i) => `line ${i + 1}`).join("\n") + "\n");
    const out = r.log(proj, "job").split("\n");
    expect(out.length).toBe(200);
    expect(out[199]).toBe("line 500");
    expect(r.log(proj, "nothing")).toBe("");
  });

  test("a log over 1 MB is cut to its tail at start", async () => {
    const f = fakeOps(), r = new Runner(fresh(), f.ops, 5000);
    writeFileSync(r.logPath(proj, "job"), "x".repeat(1_100_000) + "\nTAIL\n");
    await r.start(proj, job);
    const size = readFileSync(r.logPath(proj, "job")).length;
    expect(size).toBeLessThanOrEqual(256 * 1024 + 200);
    expect(readFileSync(r.logPath(proj, "job"), "utf8")).toContain("TAIL");
  });
});

// Final review fixes (plan 2026-12-16-plodder-servers): no request held past Bun's 10 s idle limit, async OS calls,
// an unknown liveness never orphans a server, and a running entry that left servers.json can still be stopped.
describe("Runner after review", () => {
  let dir = "";
  const proj = "/tmp/projects/demo";
  const web: ServerDef = { name: "web", command: "serve --port {port}", port: 5101 };
  afterEach(() => { if (dir) rmSync(dir, { recursive: true, force: true }); });

  test("a slow server returns starting within a few seconds", async () => {
    const f = fakeOps(40);   // 40 polls at 250 ms = 10 s
    const r = new Runner((dir = mkdtempSync(join(tmpdir(), "servers-state-"))), f.ops);
    const t = Date.now(), s = await r.start(proj, web);
    expect(s.state).toBe("starting");
    expect(Date.now() - t).toBeLessThan(5000);
  });

  test("async ops are awaited", async () => {
    const f = fakeOps(1);
    const ops: Ops = { ...f.ops, isAlive: async (pid, t) => f.ops.isAlive(pid, t), killTree: async (pid) => f.ops.killTree(pid),
      spawnDetached: async (...a) => f.ops.spawnDetached(...a) };
    const r = new Runner((dir = mkdtempSync(join(tmpdir(), "servers-state-"))), ops, 5000);
    const s = await r.start(proj, web);
    expect(s.state).toBe("running");
    f.alive.set(s.pid!, false); f.open.delete(5101);
    expect((await r.list(proj, [web]))[0].state).toBe("exited");
  });

  test("an unknown liveness keeps the server", async () => {
    const f = fakeOps(1);
    let unknown = false;
    const ops: Ops = { ...f.ops, isAlive: (pid, t) => (unknown ? null : f.ops.isAlive(pid, t)) };
    const r = new Runner((dir = mkdtempSync(join(tmpdir(), "servers-state-"))), ops, 5000);
    await r.start(proj, web);
    unknown = true;
    const [l] = await r.list(proj, [web]);
    expect(l.state).toBe("running");
    expect(f.calls.off).toEqual([]);
    expect(existsSync(r.statePath(proj, "web"))).toBe(true);
  });

  test("a running entry that left servers.json is listed and can be stopped", async () => {
    const f = fakeOps(1), r = new Runner((dir = mkdtempSync(join(tmpdir(), "servers-state-"))), f.ops, 5000);
    const s = await r.start(proj, web);
    await r.start("/tmp/projects/other", { name: "web", command: "x", port: 5102 });
    expect(r.orphans(proj, ["web"])).toEqual([]);
    const lost = r.orphans(proj, ["game"]);
    expect(lost).toEqual([{ name: "web", command: "serve --port 5101", port: 5101 }]);
    const t = await r.stop(proj, lost[0]);
    expect(t.state).toBe("stopped");
    expect(f.calls.kill).toEqual([s.pid!]);
    expect(f.calls.off).toEqual([5101]);
    expect(r.orphans(proj, [])).toEqual([]);
  });
});

describe("review minors", () => {
  let dir = "";
  const proj = "/tmp/projects/demo";
  const web: ServerDef = { name: "web", command: "serve --port {port}", port: 5101 };
  const job: ServerDef = { name: "job", command: "npm run build && npm start", port: null };
  afterEach(() => { if (dir) rmSync(dir, { recursive: true, force: true }); });

  test("the Windows wrapper calls the command from its own file, written as typed", () => {
    const cmd = `node -e "x=>s.end('v6 ok')" && npm start`;
    const w = winWrapper(cmd, "D:\\Code\\x", { PORT: "5101" }, "D:\\s\\k__web.run.cmd");
    expect(w.run.split("\r\n")).toContain(cmd);
    expect(w.run).toContain('cd /d "D:\\Code\\x"');
    expect(w.wrapper).toContain('set "PORT=5101"');
    expect(w.wrapper).toContain('call "D:\\s\\k__web.run.cmd"');
    expect(w.wrapper).not.toContain(cmd);
    expect(w.wrapper).toContain("echo [plodder] exit %errorlevel%");
  });

  test("an exit line from an earlier run is not shown", async () => {
    dir = mkdtempSync(join(tmpdir(), "servers-state-"));
    const f = fakeOps(), r = new Runner(dir, f.ops, 5000);
    const a = await r.start(proj, job);
    writeFileSync(f.calls.spawn[0].log, readFileSync(f.calls.spawn[0].log, "utf8") + "[plodder] exit 0\n");
    f.alive.set(a.pid!, false);
    expect((await r.list(proj, [job]))[0].exitCode).toBe(0);
    const b = await r.start(proj, job);
    f.alive.set(b.pid!, false);
    const [l] = await r.list(proj, [job]);
    expect(l.state).toBe("exited");
    expect(l.exitCode ?? null).toBeNull();
  });

  test("a server that answers only on ::1 is running and served there", async () => {
    dir = mkdtempSync(join(tmpdir(), "servers-state-"));
    const f = fakeOps(1); f.v6.add(5101);
    const r = new Runner(dir, f.ops, 5000);
    const s = await r.start(proj, web);
    expect(s.state).toBe("running");
    expect(f.calls.proxies.map((p) => p.target)).toEqual(["http://[::1]:5101"]);
    expect(f.calls.hosts).toEqual(["http://127.0.0.1:5201"]);
  });
});

// Plan 2026-12-16-servers-no-cache: Serve and Share reach a server through a no-store proxy on port + 100.
describe("no-cache proxy", () => {
  let dir = "";
  const proj = "/tmp/projects/demo";
  const web: ServerDef = { name: "web", command: "serve --port {port}", port: 5101 };
  const setup = () => { dir = mkdtempSync(join(tmpdir(), "servers-state-")); const f = fakeOps(1); return { f, r: new Runner(dir, f.ops, 5000) }; };
  afterEach(() => { if (dir) rmSync(dir, { recursive: true, force: true }); });

  test("start puts a proxy in front of the server and points Serve at it", async () => {
    const { f, r } = setup();
    const s = await r.start(proj, web);
    expect(s.state).toBe("running");
    expect(f.calls.proxies.map(({ listen, target }) => ({ listen, target }))).toEqual([{ listen: 5201, target: "http://127.0.0.1:5101" }]);
    expect(f.calls.on).toEqual([5101]);
    expect(f.calls.hosts).toEqual(["http://127.0.0.1:5201"]);
    expect(s.url).toBe("https://pc.example.ts.net:5101");
  });

  test("a later status read starts no second proxy", async () => {
    const { f, r } = setup();
    await r.start(proj, web);
    await r.list(proj, [web]); await r.list(proj, [web]);
    expect(f.calls.proxies.length).toBe(1);
  });

  test("stop ends the proxy", async () => {
    const { f, r } = setup();
    await r.start(proj, web);
    await r.stop(proj, web);
    expect(f.calls.proxyKill).toEqual([f.calls.proxies[0].pid]);
  });

  test("a server that exits takes its proxy with it", async () => {
    const { f, r } = setup();
    const s = await r.start(proj, web);
    f.alive.set(s.pid!, false);
    expect((await r.list(proj, [web]))[0].state).toBe("exited");
    expect(f.calls.proxyKill).toEqual([f.calls.proxies[0].pid]);
  });

  test("a proxy that died while the server runs is started again, Serve unchanged", async () => {
    const { f, r } = setup();
    await r.start(proj, web);
    f.alive.set(f.calls.proxies[0].pid, false);
    const [l] = await r.list(proj, [web]);
    expect(l.state).toBe("running");
    expect(f.calls.proxies.length).toBe(2);
    expect(f.calls.proxies[1].listen).toBe(5201);
    expect(f.calls.on).toEqual([5101]);
  });

  test("share tunnels to the proxy", async () => {
    const { f, r } = setup();
    await r.start(proj, web);
    await r.share(proj, web);
    expect(f.calls.spawn.filter((c) => c.cmd.startsWith("tunnel ")).map((c) => c.cmd)).toEqual(["tunnel http://127.0.0.1:5201"]);
  });
});

describe("nocache.ts", () => {
  test("passes status, body, POST and redirects through, and forbids caching", async () => {
    const { startNoCacheProxy } = await import("../../dashboard/nocache");
    const up = Bun.serve({ port: 0, hostname: "127.0.0.1", async fetch(req) {
      const u = new URL(req.url);
      if (u.pathname === "/go") return new Response(null, { status: 302, headers: { Location: "/there" } });
      if (req.method === "POST") return new Response("got " + (await req.text()), { status: 201 });
      return new Response("hello " + u.pathname + u.search, { headers: { "Cache-Control": "max-age=3600", ETag: '"v1"', "Last-Modified": "Mon, 14 Dec 2026 19:02:46 GMT", "Content-Type": "text/javascript" } });
    } });
    const px = startNoCacheProxy(0, `http://127.0.0.1:${up.port}`);
    try {
      const base = `http://127.0.0.1:${px.port}`;
      const a = await fetch(base + "/src/models.js?v=2");
      expect(a.status).toBe(200);
      expect(await a.text()).toBe("hello /src/models.js?v=2");
      expect(a.headers.get("cache-control")).toBe("no-store");
      expect(a.headers.get("etag")).toBeNull();
      expect(a.headers.get("last-modified")).toBeNull();
      expect(a.headers.get("content-type")).toBe("text/javascript");
      const b = await fetch(base + "/save", { method: "POST", body: "data" });
      expect(b.status).toBe(201);
      expect(await b.text()).toBe("got data");
      const c = await fetch(base + "/go", { redirect: "manual" });
      expect(c.status).toBe(302);
      expect(c.headers.get("location")).toBe("/there");
    } finally { px.stop(true); up.stop(true); }
  });

  test("bridges WebSockets (dev servers' live reload)", async () => {
    const { startNoCacheProxy } = await import("../../dashboard/nocache");
    const up = Bun.serve({ port: 0, hostname: "127.0.0.1",
      fetch(req, srv) { return srv.upgrade(req) ? undefined : new Response("no"); },
      websocket: { message(ws, m) { ws.send("echo " + m); } } });
    const px = startNoCacheProxy(0, `http://127.0.0.1:${up.port}`);
    try {
      const ws = new WebSocket(`ws://127.0.0.1:${px.port}/hmr`);
      const got = await new Promise<string>((res, rej) => {
        ws.onopen = () => ws.send("hi");
        ws.onmessage = (e) => res(String(e.data));
        ws.onerror = () => rej(new Error("ws error"));
        setTimeout(() => rej(new Error("timeout")), 5000);
      });
      expect(got).toBe("echo hi");
      ws.close();
    } finally { px.stop(true); up.stop(true); }
  });
});

describe("share publicly", () => {
  let dir = "";
  const proj = "/tmp/projects/demo";
  const web: ServerDef = { name: "web", command: "serve --port {port}", port: 5101 };
  const job: ServerDef = { name: "job", command: "npm run build", port: null };
  const setup = (openAfter = 1) => {
    dir = mkdtempSync(join(tmpdir(), "servers-state-"));
    const f = fakeOps(openAfter);
    return { f, r: new Runner(dir, f.ops, 5000, 1000) };
  };
  afterEach(() => { if (dir) rmSync(dir, { recursive: true, force: true }); });
  const tunnels = (f: ReturnType<typeof fakeOps>) => f.calls.spawn.filter((c) => c.cmd.startsWith("tunnel "));

  test("share starts a tunnel to the server and gives its public link", async () => {
    const { f, r } = setup();
    await r.start(proj, web);
    const s = await r.share(proj, web);
    expect(tunnels(f).map((c) => c.cmd)).toEqual(["tunnel http://127.0.0.1:5201"]);
    expect(tunnels(f)[0].log.endsWith(".tunnel.log")).toBe(true);
    expect(s.sharing).toBe("on");
    expect(s.publicUrl).toMatch(/^https:\/\/quiet-fox-\d+\.trycloudflare\.com$/);
    const [l] = await r.list(proj, [web]);
    expect(l.publicUrl).toBe(s.publicUrl);
  });

  test("a server on ::1 is tunnelled through the proxy", async () => {
    const { f, r } = setup(); f.v6.add(5101);
    await r.start(proj, web);
    await r.share(proj, web);
    expect(tunnels(f)[0].cmd).toBe("tunnel http://127.0.0.1:5201");
  });

  test("share twice makes one tunnel", async () => {
    const { f, r } = setup();
    await r.start(proj, web);
    const a = await r.share(proj, web), b = await r.share(proj, web);
    expect(tunnels(f).length).toBe(1);
    expect(b.publicUrl).toBe(a.publicUrl);
  });

  test("a tunnel that has not printed its link yet reads starting", async () => {
    const { f, r } = setup(); f.tunnel.printUrl = false;
    await r.start(proj, web);
    const s = await r.share(proj, web);
    expect(s.sharing).toBe("starting");
    expect(s.publicUrl).toBeUndefined();
    writeFileSync(tunnels(f)[0].log, "INF |  https://late-owl.trycloudflare.com  |\n");
    const [l] = await r.list(proj, [web]);
    expect(l.sharing).toBe("on");
    expect(l.publicUrl).toBe("https://late-owl.trycloudflare.com");
  });

  test("unshare kills the tunnel and keeps the server", async () => {
    const { f, r } = setup();
    const w = await r.start(proj, web);
    await r.share(proj, web);
    const s = await r.unshare(proj, web);
    expect(f.calls.kill).toEqual([tunnels(f)[0].pid]);
    expect(s.state).toBe("running");
    expect(s.sharing).toBeUndefined();
    expect(f.alive.get(w.pid!)).toBe(true);
  });

  test("stop kills the server and its tunnel", async () => {
    const { f, r } = setup();
    const w = await r.start(proj, web);
    await r.share(proj, web);
    await r.stop(proj, web);
    expect(f.calls.kill.sort()).toEqual([w.pid!, tunnels(f)[0].pid].sort());
  });

  test("a server that died takes its tunnel down", async () => {
    const { f, r } = setup();
    const w = await r.start(proj, web);
    await r.share(proj, web);
    f.alive.set(w.pid!, false);
    const [l] = await r.list(proj, [web]);
    expect(l.state).toBe("exited");
    expect(l.sharing).toBeUndefined();
    expect(f.calls.kill).toEqual([tunnels(f)[0].pid]);
  });

  test("a tunnel that died is dropped", async () => {
    const { f, r } = setup();
    await r.start(proj, web);
    await r.share(proj, web);
    f.alive.set(tunnels(f)[0].pid, false);
    const [l] = await r.list(proj, [web]);
    expect(l.state).toBe("running");
    expect(l.sharing).toBeUndefined();
  });

  test("share is refused for a stopped server, a job and a missing cloudflared", async () => {
    const { f, r } = setup();
    expect((await r.share(proj, web)).error).toBe("start the server first");
    await r.start(proj, job);
    expect((await r.share(proj, job)).error).toBe("only a server with a port can be shared");
    await r.start(proj, web);
    f.tunnel.missing = true;
    expect((await r.share(proj, web)).error).toBe("cloudflared is not installed");
    expect(tunnels(f).length).toBe(0);
  });
});

// A server Plodder did not start (plan 2026-12-19-server-port-holder): a coder ran `node server.mjs` itself and left it.
describe("a port held by a process Plodder did not start", () => {
  let dir = "";
  const proj = "/tmp/projects/racer";
  const game: ServerDef = { name: "game", command: "node server.mjs", port: 5173 };
  const fresh = () => (dir = mkdtempSync(join(tmpdir(), "servers-holder-")));
  afterEach(() => { if (dir) rmSync(dir, { recursive: true, force: true }); });
  const hold = (f: ReturnType<typeof fakeOps>, pid: number, command: string) => {
    f.open.add(5173); f.alive.set(pid, true); f.holders.set(5173, { pid, startedAt: 500_000, command });
  };

  test("the same command is taken over and shown running", async () => {
    const f = fakeOps(), r = new Runner(fresh(), f.ops, 5000);
    hold(f, 900, '"C:\\Program Files\\nodejs\\node.exe" server.mjs');
    const [s] = await r.list(proj, [game]);
    expect(s.state).toBe("running");
    expect(s.outside).toBe(true);
    expect(s.pid).toBe(900);
    expect(s.error).toBeUndefined();
    expect(f.calls.spawn.filter((c) => !c.cmd.startsWith("tunnel")).length).toBe(0);
    expect(f.calls.on).toEqual([5173]);
  });

  test("a taken-over server stops by its own pid", async () => {
    const f = fakeOps(), r = new Runner(fresh(), f.ops, 5000);
    hold(f, 900, "node server.mjs");
    await r.list(proj, [game]);
    const s = await r.stop(proj, game);
    expect(f.calls.kill).toContain(900);
    expect(s.state).toBe("stopped");
  });

  test("another command is named with its pid and not taken over", async () => {
    const f = fakeOps(), r = new Runner(fresh(), f.ops, 5000);
    hold(f, 901, "python -m http.server 5173");
    const [s] = await r.list(proj, [game]);
    expect(s.state).toBe("stopped");
    expect(s.outside).toBeUndefined();
    expect(s.holder?.pid).toBe(901);
    expect(s.error).toContain("python -m http.server 5173");
    expect(s.error).toContain("pid 901");
    const t = await r.start(proj, game);
    expect(t.state).toBe("stopped");
    expect(f.calls.spawn.length).toBe(0);
    expect(f.calls.kill).toEqual([]);
  });

  test("a holder whose command cannot be read is called another process", async () => {
    const f = fakeOps(), r = new Runner(fresh(), f.ops, 5000);
    hold(f, 902, "");   // a process with higher rights than the dashboard: Windows hides its command line
    const [s] = await r.list(proj, [game]);
    expect(s.state).toBe("stopped");
    expect(s.outside).toBeUndefined();
    expect(s.error).toMatch(/^port 5173 is in use by another process \(pid 902, since \d\d:\d\d\)$/);
  });

  test("start with replace stops the holder, then starts", async () => {
    const f = fakeOps(1), r = new Runner(fresh(), f.ops, 5000);
    hold(f, 901, "python -m http.server 5173");
    const origKill = f.ops.killTree;
    f.ops.killTree = (pid) => { origKill(pid); if (pid === 901) { f.open.delete(5173); f.holders.delete(5173); } };
    const s = await r.start(proj, game, { replace: true });
    expect(f.calls.kill).toEqual([901]);
    expect(f.calls.spawn.length).toBe(1);
    expect(f.calls.spawn[0].cmd).toBe("node server.mjs");
    expect(s.state).toBe("running");
  });

  test("sameCommand ignores quotes, case, spaces and the executable's folder", () => {
    expect(sameCommand('"C:\\Program Files\\nodejs\\node.exe" server.mjs', "node server.mjs")).toBe(true);
    expect(sameCommand("NODE.EXE   server.mjs", "node server.mjs")).toBe(true);
    expect(sameCommand("node server.mjs --port 5173", "node server.mjs")).toBe(false);
    expect(sameCommand("node other.mjs", "node server.mjs")).toBe(false);
    expect(sameCommand("python -m http.server", "node server.mjs")).toBe(false);
  });
});
