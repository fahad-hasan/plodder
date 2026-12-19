// Project servers: a project declares its servers and jobs in servers.json at its root, and the owner starts,
// stops and restarts them from the project page (plan 2026-12-16-plodder-servers).
// A server has a port and gets a tailnet-only HTTPS link through Tailscale Serve; a job has no port and runs to the end.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, rmSync, statSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { basename, dirname, join } from "node:path";

export type ServerDef = { name: string; command: string; port: number | null };

export const PORT_MIN = 5100, PORT_MAX = 5199;
// Ports the model stack, OpenCode and Plodder use. All are outside the range; the list gives the refusal its reason.
export const RESERVED_PORTS = [443, 4096, 4097, 4098, 4099, 8080, 8443, 8888, 8890];
const NAME = /^[a-z0-9][a-z0-9_-]{0,39}$/i;

export function parseServers(text: string | null): { servers: ServerDef[]; errors: string[] } {
  if (text === null) return { servers: [], errors: [] };
  let data: any;
  try { data = JSON.parse(text); } catch (e) { return { servers: [], errors: [`servers.json is not valid JSON: ${(e as Error).message}`] }; }
  if (!data || !Array.isArray(data.servers)) return { servers: [], errors: ['servers.json needs a "servers" list'] };
  const servers: ServerDef[] = [], errors: string[] = [];
  const names = new Set<string>(), ports = new Set<number>();
  data.servers.forEach((e: any, i: number) => {
    const label = typeof e?.name === "string" && e.name ? JSON.stringify(e.name) : `entry ${i + 1}`;
    if (!e || typeof e.name !== "string" || !NAME.test(e.name))
      return errors.push(`${label}: the name must be 1-40 letters, digits, - or _, starting with a letter or digit`);
    if (names.has(e.name.toLowerCase())) return errors.push(`${label}: the name is used twice`);
    if (typeof e.command !== "string" || !e.command.trim()) return errors.push(`${label}: no command`);
    let port: number | null = null;
    if (e.port !== undefined && e.port !== null) {
      if (!Number.isInteger(e.port)) return errors.push(`${label}: the port must be a number`);
      if (RESERVED_PORTS.includes(e.port)) return errors.push(`${label}: port ${e.port} is used by the PC's own services`);
      if (e.port < PORT_MIN || e.port > PORT_MAX) return errors.push(`${label}: port ${e.port} is outside ${PORT_MIN}-${PORT_MAX}`);
      if (ports.has(e.port)) return errors.push(`${label}: port ${e.port} is used by another entry`);
      port = e.port;
    }
    names.add(e.name.toLowerCase());
    if (port !== null) ports.add(port);
    servers.push({ name: e.name, command: e.command, port });
  });
  return { servers, errors };
}

// A file-name-safe key per project folder: its name plus a short hash of the full path, case-insensitive.
export function projectKey(proj: string): string {
  const full = proj.toLowerCase();
  const name = basename(full.replace(/[\\/]+$/, "").replace(/\\/g, "/")).replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "") || "project";
  return `${name}-${createHash("sha1").update(full).digest("hex").slice(0, 8)}`;
}

export function commandFor(def: ServerDef): string {
  return def.port === null ? def.command : def.command.replaceAll("{port}", String(def.port));
}

export type ServerState = {
  name: string; command: string; port: number | null;
  state: "running" | "starting" | "stopped" | "exited";
  pid?: number; startedAt?: number; exitCode?: number | null; url?: string; error?: string;
  // A public Cloudflare quick tunnel to the server: "starting" until cloudflared prints its link.
  sharing?: "starting" | "on"; publicUrl?: string;
  // Started outside Plodder (an agent ran the same command itself) and taken over (plan 2026-12-19-server-port-holder).
  outside?: boolean;
  // Another process holds the port: what it is, so the card can name it and offer to stop it.
  holder?: Holder;
};
export type Holder = { pid: number; startedAt: number; command: string };

/** True when a process's command line is this entry's command: quotes, case, extra spaces, and the executable's
 *  folder and .exe/.cmd/.bat are ignored ("C:\\Program Files\\nodejs\\node.exe" server.mjs = node server.mjs). */
export function sameCommand(holder: string, command: string): boolean {
  const norm = (x: string) => (x.trim().match(/"[^"]*"|\S+/g) ?? []).map((w, i) => {
    w = w.replace(/^"|"$/g, "");
    if (i === 0) w = w.replace(/^.*[\\/]/, "").replace(/\.(exe|cmd|bat)$/i, "");
    return w.toLowerCase();
  }).join(" ");
  const h = norm(holder);
  return h !== "" && h === norm(command);
}

// Everything that touches the operating system, so the runner can be tested with a fake. The real calls are async:
// the dashboard is one Bun process, and a blocking PowerShell call would stall every page.
type Maybe<T> = T | Promise<T>;
export interface Ops {
  spawnDetached(cmd: string, cwd: string, env: Record<string, string>, log: string): Maybe<number>;
  killTree(pid: number): Maybe<void>;
  // startedAt guards against a reused pid: a live process that started at another time is not ours.
  // null = could not tell (the check failed or timed out): the server is kept, never written off.
  isAlive(pid: number, startedAt: number): Maybe<boolean | null>;
  // The address that answered (127.0.0.1, else ::1 for a server that bound localhost as IPv6), or null.
  portOpen(port: number): Promise<string | null>;
  // Points Tailscale Serve's https port at target (the server's no-cache proxy).
  serveOn(port: number, target: string): Promise<string | null>;
  // The no-cache proxy (nocache.ts) on 127.0.0.1:listen in front of target, detached; its pid (plan 2026-12-16-servers-no-cache).
  startProxy(listen: number, target: string, log: string): Maybe<number>;
  stopProxy(pid: number): Maybe<void>;
  serveOff(port: number): Promise<void>;
  now(): number;
  // The command that opens a public quick tunnel to target (http://host:port), or null when cloudflared is missing.
  tunnelCommand(target: string): string | null;
  // The process listening on the port, or null when there is none or it cannot tell.
  portHolder(port: number): Promise<Holder | null>;
}

type Tunnel = { pid: number; startedAt: number; url: string | null };
type Proxy = { pid: number; startedAt: number };
type Saved = { pid: number; startedAt: number; command: string; port: number | null; url: string | null; tunnel?: Tunnel; proxy?: Proxy; outside?: boolean };
// Serve and Share reach a server through its no-cache proxy on port + PROXY_OFFSET (5200-5299, outside the server range).
export const PROXY_OFFSET = 100;
const proxyUrl = (port: number) => `http://127.0.0.1:${port + PROXY_OFFSET}`;
const LOG_MAX = 1024 * 1024, LOG_KEEP = 256 * 1024, POLL_MS = 250;
// Bun ends a request that is idle for 10 s, so Start waits only a few seconds for the port; the card keeps
// asking while a server is starting, and the link is added once the port answers.
const START_WAIT_MS = 3000, STOP_WAIT_POLLS = 8;
// cloudflared prints its link after a few seconds; Share waits this long, then the card keeps asking.
const TUNNEL_WAIT_MS = 6000;
const TUNNEL_URL = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/g;

export class Runner {
  private locks = new Map<string, Promise<unknown>>();
  // portHolder answers for 10 s per port, so a card blocked by another process does not run PowerShell every poll.
  private holders = new Map<number, { t: number; h: Holder | null }>();
  constructor(private stateDir: string, private ops: Ops, private startWaitMs = START_WAIT_MS, private tunnelWaitMs = TUNNEL_WAIT_MS) {}

  private base(proj: string, name: string) { return join(this.stateDir, `${projectKey(proj)}__${name}`); }
  statePath(proj: string, name: string) { return this.base(proj, name) + ".json"; }
  logPath(proj: string, name: string) { return this.base(proj, name) + ".log"; }
  tunnelLogPath(proj: string, name: string) { return this.base(proj, name) + ".tunnel.log"; }
  proxyLogPath(proj: string, name: string) { return this.base(proj, name) + ".proxy.log"; }
  private exitPath(proj: string, name: string) { return this.base(proj, name) + ".exit"; }

  private read(proj: string, name: string): Saved | null {
    try { return JSON.parse(readFileSync(this.statePath(proj, name), "utf8")); } catch { return null; }
  }
  private save(proj: string, name: string, s: Saved) {
    mkdirSync(this.stateDir, { recursive: true });
    writeFileSync(this.statePath(proj, name), JSON.stringify(s));
  }

  // One action at a time per entry, so two quick presses never make two processes.
  private serial<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.locks.get(key) ?? Promise.resolve();
    const next = prev.catch(() => {}).then(fn);
    this.locks.set(key, next);
    next.finally(() => { if (this.locks.get(key) === next) this.locks.delete(key); }).catch(() => {});
    return next;
  }

  private shape(def: ServerDef, extra: Partial<ServerState>): ServerState {
    return { name: def.name, command: def.command, port: def.port, state: "stopped", ...extra };
  }

  // Reads the state of one entry and settles it: a dead process becomes "exited" and loses its Serve port,
  // a live one gets its link once its port answers.
  private async holderOf(port: number): Promise<Holder | null> {
    const c = this.holders.get(port);
    if (c && Date.now() - c.t < 10_000) return c.h;
    const h = await this.ops.portHolder(port).catch(() => null);
    this.holders.set(port, { t: Date.now(), h });
    return h;
  }

  private async status(proj: string, def: ServerDef): Promise<ServerState> {
    const saved = this.read(proj, def.name);
    // No record of ours, but the port answers: the entry's own command started elsewhere is taken over; anything
    // else is named, so the card can say what holds the port.
    if (!saved && def.port !== null && (await this.ops.portOpen(def.port))) {
      const h = await this.holderOf(def.port), command = commandFor(def);
      if (h && sameCommand(h.command, command)) {
        this.save(proj, def.name, { pid: h.pid, startedAt: h.startedAt, command, port: def.port, url: null, outside: true });
        rmSync(this.exitPath(proj, def.name), { force: true });
        return this.status(proj, def);
      }
      return this.shape(def, h
        ? { state: "stopped", holder: h, error: `port ${def.port} is in use by ${h.command.trim() || "another process"} (pid ${h.pid}, since ${new Date(h.startedAt).toTimeString().slice(0, 5)})` }
        : { state: "stopped", error: `port ${def.port} is already in use` });
    }
    if (!saved) {
      try {
        const code = JSON.parse(readFileSync(this.exitPath(proj, def.name), "utf8")).code;
        return this.shape(def, { state: "exited", exitCode: code });
      } catch { return this.shape(def, { state: "stopped" }); }
    }
    const base = { pid: saved.pid, startedAt: saved.startedAt, ...(saved.outside ? { outside: true } : {}) };
    if ((await this.ops.isAlive(saved.pid, saved.startedAt)) === false) {
      await this.endTunnel(saved);
      await this.endProxy(saved);
      const code = saved.outside ? null : lastExit(this.tail(this.logPath(proj, def.name)));   // a taken-over one never wrote our log
      if (saved.port !== null) await this.ops.serveOff(saved.port);
      writeFileSync(this.exitPath(proj, def.name), JSON.stringify({ code }));
      rmSync(this.statePath(proj, def.name), { force: true });
      return this.shape(def, { ...base, state: "exited", exitCode: code });
    }
    if (saved.port === null) return this.shape(def, { ...base, state: "running" });
    const host = await this.ops.portOpen(saved.port);
    if (!host) return this.shape(def, { ...base, state: "starting" });
    await this.ensureProxy(proj, def.name, saved, `http://${host.includes(":") ? `[${host}]` : host}:${saved.port}`);
    if (!saved.url) {
      saved.url = await this.ops.serveOn(saved.port, proxyUrl(saved.port));
      if (saved.url) this.save(proj, def.name, saved);
    }
    const share = await this.tunnelState(proj, def.name, saved);
    return this.shape(def, { ...base, state: "running", ...(saved.url ? { url: saved.url } : {}), ...share });
  }

  // Settles a share: a dead tunnel is dropped, a live one gets its link from its log once cloudflared prints it.
  private async tunnelState(proj: string, name: string, saved: Saved): Promise<Partial<ServerState>> {
    const t = saved.tunnel;
    if (!t) return {};
    if ((await this.ops.isAlive(t.pid, t.startedAt)) === false) {
      delete saved.tunnel;
      this.save(proj, name, saved);
      return {};
    }
    if (!t.url) {
      const found = this.tail(this.tunnelLogPath(proj, name), 64 * 1024).match(TUNNEL_URL);
      if (found) { t.url = found[found.length - 1]; this.save(proj, name, saved); }
    }
    return t.url ? { sharing: "on", publicUrl: t.url } : { sharing: "starting" };
  }

  // A running server always has its proxy: started once the port answers, and again if it died (Serve keeps pointing
  // at the same proxy port, so the link does not change).
  private async ensureProxy(proj: string, name: string, saved: Saved, target: string) {
    const p = saved.proxy;
    if (p && (await this.ops.isAlive(p.pid, p.startedAt)) !== false) return;
    try {
      const pid = await this.ops.startProxy(saved.port! + PROXY_OFFSET, target, this.proxyLogPath(proj, name));
      saved.proxy = { pid, startedAt: this.ops.now() };
    } catch { delete saved.proxy; }
    this.save(proj, name, saved);
  }

  private async endProxy(saved: Saved) {
    const p = saved.proxy;
    if (p && (await this.ops.isAlive(p.pid, p.startedAt)) !== false) await this.ops.stopProxy(p.pid);
    delete saved.proxy;
  }

  private async endTunnel(saved: Saved) {
    const t = saved.tunnel;
    if (t && (await this.ops.isAlive(t.pid, t.startedAt)) !== false) await this.ops.killTree(t.pid);
    delete saved.tunnel;
  }

  share(proj: string, def: ServerDef): Promise<ServerState> {
    return this.serial(this.base(proj, def.name), () => this.doShare(proj, def));
  }

  private async doShare(proj: string, def: ServerDef): Promise<ServerState> {
    const now = await this.status(proj, def);
    if (def.port === null) return { ...now, error: "only a server with a port can be shared" };
    if (now.state !== "running") return { ...now, error: "start the server first" };
    if (now.sharing) return now;
    const saved = this.read(proj, def.name), host = await this.ops.portOpen(def.port);
    if (!saved || !host) return { ...now, error: "start the server first" };
    const cmd = this.ops.tunnelCommand(proxyUrl(def.port));
    if (!cmd) return { ...now, error: "cloudflared is not installed" };
    const log = this.tunnelLogPath(proj, def.name);
    writeFileSync(log, ""); // a link from an earlier share must never be read as this one's
    let pid: number;
    try { pid = await this.ops.spawnDetached(cmd, this.stateDir, {}, log); } catch (e) {
      return { ...now, error: `could not share: ${(e as Error).message}` };
    }
    saved.tunnel = { pid, startedAt: this.ops.now(), url: null };
    this.save(proj, def.name, saved);
    const until = Date.now() + this.tunnelWaitMs;
    while (Date.now() < until && !this.tail(log, 64 * 1024).match(TUNNEL_URL) && (await this.ops.isAlive(pid, saved.tunnel.startedAt)) !== false)
      await Bun.sleep(POLL_MS);
    return this.status(proj, def);
  }

  unshare(proj: string, def: ServerDef): Promise<ServerState> {
    return this.serial(this.base(proj, def.name), async () => {
      const saved = this.read(proj, def.name);
      if (saved?.tunnel) { await this.endTunnel(saved); this.save(proj, def.name, saved); }
      return this.status(proj, def);
    });
  }

  list(proj: string, defs: ServerDef[]): Promise<ServerState[]> {
    return Promise.all(defs.map((d) => this.serial(this.base(proj, d.name), () => this.status(proj, d))));
  }

  /** replace: first stop whatever process holds the port (the card's "Stop it and start"). */
  start(proj: string, def: ServerDef, opts: { replace?: boolean } = {}): Promise<ServerState> {
    return this.serial(this.base(proj, def.name), () => this.doStart(proj, def, opts));
  }

  private async doStart(proj: string, def: ServerDef, opts: { replace?: boolean } = {}): Promise<ServerState> {
    const now = await this.status(proj, def);
    if (now.state === "running" || now.state === "starting") return now;
    if (def.port !== null && (await this.ops.portOpen(def.port))) {
      if (!opts.replace) return now.error ? now : this.shape(def, { state: "stopped", error: `port ${def.port} is already in use` });
      this.holders.delete(def.port);
      const h = await this.holderOf(def.port);
      if (!h) return this.shape(def, { state: "stopped", error: `port ${def.port} is in use and the process holding it could not be found` });
      await this.ops.killTree(h.pid);
      this.holders.delete(def.port);
      for (let i = 0; i < STOP_WAIT_POLLS && (await this.ops.portOpen(def.port)); i++) await Bun.sleep(POLL_MS);
      if (await this.ops.portOpen(def.port)) return this.shape(def, { state: "stopped", error: `port ${def.port} is still in use after stopping pid ${h.pid}` });
    }
    mkdirSync(this.stateDir, { recursive: true });
    const log = this.logPath(proj, def.name);
    trimLog(log);
    // The exit code is read only after the last start line, so an earlier run's exit line is never shown.
    appendFileSync(log, `${START_LINE} ${new Date(this.ops.now()).toISOString()}\n`);
    rmSync(this.exitPath(proj, def.name), { force: true });
    const command = commandFor(def);
    const env: Record<string, string> = def.port !== null ? { PORT: String(def.port) } : {};
    let pid: number;
    try { pid = await this.ops.spawnDetached(command, proj, env, log); } catch (e) {
      return this.shape(def, { state: "stopped", error: `could not start: ${(e as Error).message}` });
    }
    const saved: Saved = { pid, startedAt: this.ops.now(), command, port: def.port, url: null };
    this.save(proj, def.name, saved);
    if (def.port !== null) {
      const until = Date.now() + this.startWaitMs;
      while (Date.now() < until && (await this.ops.isAlive(pid, saved.startedAt)) !== false && !(await this.ops.portOpen(def.port)))
        await Bun.sleep(POLL_MS);
    }
    return this.status(proj, def);
  }

  stop(proj: string, def: ServerDef): Promise<ServerState> {
    return this.serial(this.base(proj, def.name), () => this.doStop(proj, def));
  }

  private async doStop(proj: string, def: ServerDef): Promise<ServerState> {
    const saved = this.read(proj, def.name);
    if (saved) {
      await this.endTunnel(saved);
      await this.endProxy(saved);
      if ((await this.ops.isAlive(saved.pid, saved.startedAt)) !== false) await this.ops.killTree(saved.pid);
      if (saved.port !== null) await this.ops.serveOff(saved.port);
      rmSync(this.statePath(proj, def.name), { force: true });
      // Give the port a moment to close, so a Restart does not see it as taken.
      if (saved.port !== null) for (let i = 0; i < STOP_WAIT_POLLS && (await this.ops.portOpen(saved.port)); i++) await Bun.sleep(POLL_MS);
    }
    rmSync(this.exitPath(proj, def.name), { force: true });
    return this.shape(def, { state: "stopped" });
  }

  // Entries of this project that still have a state file but are no longer in servers.json (renamed, removed, or the
  // file is broken), so they can still be seen and stopped.
  orphans(proj: string, known: string[]): ServerDef[] {
    const prefix = `${projectKey(proj)}__`, names = new Set(known.map((n) => n.toLowerCase())), out: ServerDef[] = [];
    let files: string[] = [];
    try { files = readdirSync(this.stateDir); } catch { return out; }
    for (const f of files) {
      if (!f.startsWith(prefix) || !f.endsWith(".json")) continue;
      const name = f.slice(prefix.length, -".json".length);
      if (names.has(name.toLowerCase()) || !/^[a-z0-9][a-z0-9_-]{0,39}$/i.test(name)) continue;
      const saved = this.read(proj, name);
      if (saved) out.push({ name, command: saved.command, port: saved.port });
    }
    return out;
  }

  restart(proj: string, def: ServerDef): Promise<ServerState> {
    return this.serial(this.base(proj, def.name), async () => { await this.doStop(proj, def); return this.doStart(proj, def); });
  }

  log(proj: string, name: string, lines = 200): string {
    const all = this.tail(this.logPath(proj, name)).replace(/\r/g, "").replace(/\n$/, "");
    return all ? all.split("\n").slice(-lines).join("\n") : "";
  }

  // The end of a log, without reading a large file whole.
  private tail(file: string, bytes = LOG_KEEP): string {
    try {
      const size = statSync(file).size, fd = openSync(file, "r");
      try {
        const n = Math.min(size, bytes), buf = Buffer.alloc(n);
        readSync(fd, buf, 0, n, size - n);
        return buf.toString("utf8");
      } finally { closeSync(fd); }
    } catch { return ""; }
  }
}

const START_LINE = "[plodder] start";

function lastExit(log: string): number | null {
  const at = log.lastIndexOf(START_LINE);
  const all = [...(at >= 0 ? log.slice(at) : log).matchAll(/\[plodder\] exit (-?\d+)/g)];
  return all.length ? Number(all[all.length - 1][1]) : null;
}

function trimLog(file: string) {
  try {
    if (statSync(file).size <= LOG_MAX) return;
    const buf = readFileSync(file);
    writeFileSync(file, buf.subarray(buf.length - LOG_KEEP));
  } catch {}
}

// The real operating system. Windows is the PC; the POSIX branch serves the Mac dry run.
// Every outside command runs async with a time limit, so a hung PowerShell or tailscale never stalls the dashboard.
async function run(cmd: string[], ms: number): Promise<{ code: number | null; out: string }> {
  try {
    const p = Bun.spawn(cmd, { stdout: "pipe", stderr: "pipe", stdin: "ignore", windowsHide: true });
    const timer = setTimeout(() => p.kill(), ms);
    const [out, code] = await Promise.all([new Response(p.stdout).text(), p.exited]);
    clearTimeout(timer);
    return { code: p.signalCode ? null : code, out };
  } catch { return { code: null, out: "" }; }
}

// The Windows batch files. The command goes in its own file exactly as typed (its quoting stays as written), and the
// wrapper calls that file. A bare batch file after && in it (npm start) ends the command file, not the wrapper, so
// control comes back and %errorlevel% is the command's own exit code.
export function winWrapper(cmd: string, cwd: string, env: Record<string, string>, runFile: string): { wrapper: string; run: string } {
  const sets = Object.entries(env).map(([k, v]) => `set "${k}=${v}"`);
  return {
    run: ["@echo off", `cd /d "${cwd}"`, cmd, ""].join("\r\n"),
    wrapper: ["@echo off", ...sets, `call "${runFile}"`, "echo [plodder] exit %errorlevel%", ""].join("\r\n"),
  };
}

function answers(host: string, port: number): Promise<boolean> {
  return new Promise((done) => {
    const s = connect({ host, port });
    const end = (v: boolean) => { s.destroy(); done(v); };
    s.setTimeout(500, () => end(false));
    s.once("connect", () => end(true));
    s.once("error", () => end(false));
  });
}

export function realOps(): Ops {
  const win = process.platform === "win32";
  const serve = process.env.PLODDER_SERVE !== "off";
  const tsExe = win && existsSync("C:\\Program Files\\Tailscale\\tailscale.exe") ? "C:\\Program Files\\Tailscale\\tailscale.exe" : "tailscale";
  let dns: string | null = null;
  const ps = (cmd: string, ms = 15000) => run(["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", cmd], ms);
  const q = (s: string) => s.replace(/'/g, "''");
  return {
    async spawnDetached(cmd, cwd, env, log) {
      if (win) {
        const wrapper = log.replace(/\.log$/, ".cmd"), runFile = log.replace(/\.log$/, ".run.cmd");
        const w = winWrapper(cmd, cwd, env, runFile);
        writeFileSync(runFile, w.run);
        writeFileSync(wrapper, w.wrapper);
        const r = await ps(`$p = Start-Process -FilePath cmd.exe -ArgumentList '/d /s /c ""${q(wrapper)}" >> "${q(log)}" 2>&1"' ` +
          `-WorkingDirectory '${q(cwd)}' -WindowStyle Hidden -PassThru; $p.Id`, 30000);
        const pid = Number(r.out.trim().split(/\s+/).pop());
        if (!pid) throw new Error("Start-Process gave no process id");
        return pid;
      }
      const fd = openSync(log, "a");
      try {
        const child = spawn("sh", ["-c", `${cmd}\necho "[plodder] exit $?"`], { cwd, env: { ...process.env, ...env }, detached: true, stdio: ["ignore", fd, fd] });
        child.unref();
        if (!child.pid) throw new Error("spawn gave no pid");
        return child.pid;
      } finally { closeSync(fd); }
    },
    async startProxy(listen, target, log) {
      // This process's own executable runs nocache.ts: bun itself, or opencode.exe acting as bun on the PC.
      const nocache = join(import.meta.dir, "nocache.ts");
      return this.spawnDetached(`"${process.execPath}" "${nocache}" ${listen} ${target}`, dirname(nocache), { BUN_BE_BUN: "1" }, log);
    },
    async stopProxy(pid) { await this.killTree(pid); },
    async killTree(pid) {
      if (win) await run(["taskkill", "/PID", String(pid), "/T", "/F"], 15000);
      else try { process.kill(-pid, "SIGKILL"); } catch {}
    },
    async isAlive(pid, startedAt) {
      if (win) {
        const r = await ps(`$p = Get-Process -Id ${Number(pid)} -ErrorAction SilentlyContinue; if ($p) { [DateTimeOffset]::new($p.StartTime).ToUnixTimeMilliseconds() } else { 'none' }`);
        const out = r.out.trim();
        if (out === "none") return false;
        const t = Number(out);
        if (r.code !== 0 || !(t > 0)) return null;
        return Math.abs(t - startedAt) < 15000;
      }
      try { process.kill(pid, 0); return true; } catch { return false; }
    },
    async portOpen(port) {
      for (const host of ["127.0.0.1", "::1"]) if (await answers(host, port)) return host;
      return null;
    },
    async portHolder(port) {
      if (!win) return null;
      const r = await ps(`$c = Get-NetTCPConnection -LocalPort ${Number(port)} -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1; ` +
        `if (-not $c) { 'none'; exit }; $p = Get-CimInstance Win32_Process -Filter "ProcessId=$($c.OwningProcess)"; if (-not $p) { 'none'; exit }; ` +
        `@{ pid = [int]$p.ProcessId; startedAt = [DateTimeOffset]::new($p.CreationDate).ToUnixTimeMilliseconds(); command = [string]$p.CommandLine } | ConvertTo-Json -Compress`);
      try { const o = JSON.parse(r.out.trim()); return o?.pid > 0 && o.startedAt > 0 ? { pid: o.pid, startedAt: o.startedAt, command: String(o.command ?? "") } : null; }
      catch { return null; }
    },
    async serveOn(port, target) {
      if (!serve) return null;
      const r = await run([tsExe, "serve", "--bg", `--https=${port}`, target], 30000);
      if (r.code !== 0) return null;
      if (!dns) {
        try { dns = String(JSON.parse((await run([tsExe, "status", "--json"], 15000)).out).Self.DNSName || "").replace(/\.$/, "") || null; }
        catch { dns = null; }
      }
      return dns ? `https://${dns}:${port}` : null;
    },
    async serveOff(port) {
      if (!serve) return;
      await run([tsExe, "serve", `--https=${port}`, "off"], 30000);
    },
    now: () => Date.now(),
    tunnelCommand(target) {
      // PLODDER_TUNNEL_CMD ({url} = target) stands in for cloudflared in the dry run, so no test opens a real tunnel.
      const tpl = process.env.PLODDER_TUNNEL_CMD;
      if (tpl) return tpl.replaceAll("{url}", target);
      const exe = win ? "D:\\Code\\_utils\\cloudflared\\cloudflared.exe" : Bun.which("cloudflared");
      if (!exe || !existsSync(exe)) return null;
      return `"${exe}" tunnel --no-autoupdate --url ${target}`;
    },
  };
}

