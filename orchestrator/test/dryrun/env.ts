// The chain dry-run environment (plan 2026-12-12-agent-chains, Task 8a): everything on 127.0.0.1 and in one temp
// folder, nothing on the PC, no real OpenCode and no model.
//   <tmp>/home       fake HOME: .config/opencode/service.json (the fake's password) and a decoy opencode.json, mode 000
//   <tmp>/bin        powershell.exe (fakeps.ts for the cloud Judge's pack; exits at once for the dashboard's sysmon) and
//                    tailscale (fails: no owner, so only local requests may change the queue)
//   <tmp>/harness    orchestrator and opencode linked to this checkout; queue/ (the queue's state and job logs); with the
//                    dashboard, a copy of dashboard/ with its own dashboard.json (server.ts reads its config and writes
//                    its cache beside itself, so the checkout is never written)
//   <tmp>/code       the projects (the queue's one root)
//   <tmp>/calls      cli.jsonl (fake cli.ts plan), ps.jsonl (fake powershell), trace.jsonl (any opencode.json access)
//   <tmp>/fixtures   <project>.json for the fake planner
// The fake OpenCode runs in this process; the queue (queuehost.ts) and the dashboard (server.ts) are child processes,
// and the queue's jobs (chain.ts, then fakecli.ts and powershell.exe) are its children, all with the fake HOME.
// `bun run env.ts serve` starts it with the dashboard for the UI check, prints one JSON line and stops on SIGTERM or
// when stdin closes. DRYRUN_QUEUE_TASKS (JSON, optional) holds tasks the queue finds in its queue.json when it starts.

import { appendFileSync, chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startFakeOC, type FakeOC } from "../fakeoc";

const HERE = import.meta.dir;
export const REPO = realpathSync(join(HERE, "..", "..", ".."));
const BUN = process.execPath;

export interface DryRun {
  tmp: string; home: string; harness: string; code: string; calls: string; fixtures: string; decoy: string;
  fake: FakeOC; password: string; queuePort: number; dashPort?: number; env: Record<string, string>;
  /** GET (no body) or POST to the queue service (queued.ts routes). */
  q(path: string, body?: unknown): Promise<any>;
  project(name: string, files?: Record<string, string>): string;
  fixture(project: string, fx: unknown): void;
  jsonl(name: "cli" | "ps" | "trace" | "tracer-errors"): any[];
  stop(): Promise<void>;
}

async function freePort(): Promise<number> {
  const s = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("") });
  const p = s.port!;
  s.stop(true);
  return p;
}

async function until<T>(what: string, f: () => T | undefined | Promise<T | undefined>, ms = 20_000): Promise<T> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    try { const v = await f(); if (v !== undefined && v !== null && (v as unknown) !== false) return v as T; } catch { /* not yet */ }
    await Bun.sleep(100);
  }
  throw new Error(`timed out waiting for ${what}`);
}

/** The dashboard's price file in the dry run (its `opencodeJson`; the real opencode.json is never used): USD per
 *  million tokens, for messages that arrive with cost 0 (server.ts parseSteps prices them from tokens). */
export const PRICES = { provider: { openrouter: { models: { "deepseek-flash-low": { name: "DeepSeek V4.1 Flash (low)", cost: { input: 0.5, output: 2, cache_read: 0.125 } } } } } };

export async function startDryRun(o: { dashboard?: boolean; failAt?: "queue"; queueTasks?: unknown[] } = {}): Promise<DryRun> {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), "plodder-dryrun-")));
  const home = join(tmp, "home"), harness = join(tmp, "harness"), code = join(tmp, "code"), calls = join(tmp, "calls"), fixtures = join(tmp, "fixtures"), bin = join(tmp, "bin"), logs = join(tmp, "logs");
  const decoy = join(home, ".config", "opencode", "opencode.json");
  const password = `dryrun-${Math.random().toString(36).slice(2)}`;
  const procs: ReturnType<typeof Bun.spawn>[] = [];
  let fake: FakeOC | undefined, stopping: Promise<void> | undefined;
  const stop = () => (stopping ??= stopAll());

  async function stopAll() {
    for (const p of procs) p.kill();
    await Promise.all(procs.map((p) => p.exited));
    // Jobs the queue started (chain.ts, fakecli.ts, powershell.exe) carry the temp folder in their command line.
    const out = Bun.spawnSync(["pgrep", "-f", tmp], { stdout: "pipe" }).stdout.toString().trim().split("\n").map(Number).filter((n) => n && n !== process.pid);
    for (const pid of out) { try { process.kill(pid, "SIGKILL"); } catch { /* gone */ } }
    fake?.stop();
    if (existsSync(decoy)) chmodSync(decoy, 0o600);
    if (!process.env.DRYRUN_KEEP) rmSync(tmp, { recursive: true, force: true });
    else appendFileSync(join(logs, "kept.txt"), `kept ${new Date().toISOString()}\n`);
  }

  // A setup that fails partway stops what it started and removes the temp folder, so beforeAll fails cleanly.
  try {
    for (const d of [join(home, ".config", "opencode"), harness, code, calls, fixtures, bin, logs]) mkdirSync(d, { recursive: true });
    writeFileSync(join(home, ".config", "opencode", "service.json"), JSON.stringify({ password }));
    // The decoy: what a real opencode.json looks like, unreadable. Any open of it throws EACCES.
    writeFileSync(decoy, JSON.stringify({ provider: { openrouter: { options: { apiKey: "sk-or-DECOY-never-read" } } } }));
    chmodSync(decoy, 0o000);
    writeFileSync(join(bin, "powershell.exe"), `#!/bin/sh\ncase " $* " in *" -File "*) exit 0;; esac\nexec "${BUN}" run "${join(HERE, "fakeps.ts")}" "$@"\n`);
    writeFileSync(join(bin, "tailscale"), "#!/bin/sh\nexit 1\n");
    chmodSync(join(bin, "powershell.exe"), 0o755);
    chmodSync(join(bin, "tailscale"), 0o755);
    symlinkSync(join(REPO, "orchestrator"), join(harness, "orchestrator"));
    symlinkSync(join(REPO, "opencode"), join(harness, "opencode"));
    symlinkSync(join(REPO, "stack"), join(harness, "stack"));

    const oc = (fake = startFakeOC({ password }));
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !/^(OPENCODE_|HARNESS_|PLODDER_|BUN_OPTIONS$)/.test(k)) env[k] = v;
    Object.assign(env, {
      HOME: home, PATH: `${bin}:${process.env.PATH ?? ""}`, OPENCODE_URL: oc.url, HARNESS_CHAIN_CLI: join(HERE, "fakecli.ts"),
      PLODDER_QUEUE_LAUNCH: "spawn", BUN_OPTIONS: `--preload=${join(HERE, "tracer.ts")}`, DRYRUN_DIR: tmp,
      HARNESS_EFFORT_FILE: join(tmp, "local-effort.json"),
      // Project servers: never touch the Mac's own Tailscale Serve in a dry run (plan 2026-12-16-plodder-servers).
      PLODDER_SERVE: "off",
      // Runtime data (stack/paths.ts): the fake harness folder, never the repo's data/ (plan 2026-12-19-plodder-takeover-plan).
      PLODDER_DATA: harness,
      // Share publicly: a stand-in for cloudflared that prints a quick-tunnel link and stays up, so no dry run opens a
      // real public tunnel.
      PLODDER_TUNNEL_CMD: `node -e "console.error('INF |  https://dry-run-demo.trycloudflare.com  | to {url}'); setInterval(() => {}, 1e6)"`,
    });
    // apply-config's effort map, for chains whose Coder steps carry an effort (plan 2026-12-15-coder-effort-dropdown).
    writeFileSync(env.HARNESS_EFFORT_FILE, JSON.stringify({ low: "strata/m-effort-low", high: "strata/m-effort-high", xhigh: "strata/m-effort-xhigh" }));

    if (o.queueTasks) {
      mkdirSync(join(harness, "queue"), { recursive: true });
      writeFileSync(join(harness, "queue", "queue.json"), JSON.stringify({ paused: false, tasks: o.queueTasks, loaded: null, modelJob: null }));
    }
    const qlog = join(logs, "queuehost.log");
    procs.push(Bun.spawn([BUN, "run", join(HERE, "queuehost.ts"), harness, code, oc.url, password], { env, cwd: harness, stdout: Bun.file(qlog), stderr: Bun.file(join(logs, "queuehost.err")) }));
    const queuePort = await until("the queue service", () => { const m = /\{"port":(\d+)\}/.exec(existsSync(qlog) ? readFileSync(qlog, "utf8") : ""); return m ? Number(m[1]) : undefined; });
    if (o.failAt === "queue") throw new Error(`setup failed on purpose after the queue started (${tmp})`);

    let dashPort: number | undefined;
    if (o.dashboard) {
      const dash = join(harness, "dashboard");
      writeFileSync(join(tmp, "prices-oc.json"), JSON.stringify(PRICES));
      cpSync(join(REPO, "dashboard"), dash, { recursive: true, filter: (src) => !/[\\/](cache|test|dashboard\.json)$/.test(src) });
      dashPort = await freePort();
      // Two models for the Model card (plan 2026-12-19-plodder-model-controls). The live one answers /slots as an
      // idle Strata model (this process), so the page sees a running model, as on the PC.
      const fakeModel = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (r) => {
        const u = new URL(r.url).pathname;
        return u === "/slots" ? Response.json([{ id: 0, n_ctx: 65536, is_processing: false }]) : u === "/props" ? Response.json({ model_alias: "local", n_ctx: 65536 }) : Response.json({});
      } });
      // stack.json in its checked shape (plan 2026-12-19-plodder-takeover-plan, Task 3); Dry Q5's port answers nothing.
      const dryModel = (id: string, name: string, port: number) => ({ id, name, strataBase: `launch-${id}`, port, context: 65536, outputLimit: 8192, vision: false });
      writeFileSync(join(tmp, "stack.json"), JSON.stringify({ defaultModel: "dry-q6", ports: { opencode: Number(new URL(oc.url).port), dashboard: dashPort },
        models: [dryModel("dry-q5", "Dry Q5", 1), dryModel("dry-q6", "Dry Q6", fakeModel.port)], agents: {} }));
      // The agent ids apply-config made, as on a PC with both cloud keys: every pair in agents.json (plan
      // 2026-12-21-plodder-setup-plan; dryrun-ui rewrites the served list for the no-key case).
      const reg = JSON.parse(readFileSync(join(REPO, "opencode", "agents.json"), "utf8"));
      writeFileSync(join(tmp, "agent-ids.json"), JSON.stringify(reg.agents.flatMap((a: any) => Object.keys(a.models).map((m) => `${a.key}-${m}`))));
      writeFileSync(join(dash, "dashboard.json"), JSON.stringify({ port: dashPort, roots: [code], opencode: oc.url, modelServer: "http://127.0.0.1:1", queuePort,
        keyDir: join(tmp, "nokeys"), stackJson: join(tmp, "stack.json"), agentIds: join(tmp, "agent-ids.json"), serverLog: join(tmp, "none.log"), opencodeJson: join(tmp, "prices-oc.json"), openrouterKey: join(tmp, "none.key") }));
      procs.push(Bun.spawn([BUN, "run", join(dash, "server.ts")], { env, cwd: dash, stdout: Bun.file(join(logs, "server.log")), stderr: Bun.file(join(logs, "server.err")) }));
      await until("the dashboard", async () => (await fetch(`http://127.0.0.1:${dashPort}/api/agents`)).ok || undefined);
    }

    const q = async (path: string, body?: unknown) => {
      const r = await fetch(`http://127.0.0.1:${queuePort}${path}`, body === undefined ? {} : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      return r.json();
    };
    return {
      tmp, home, harness, code, calls, fixtures, decoy, fake: oc, password, queuePort, dashPort, env, q, stop,
      project(name, files = { "src/app.js": "console.log('hi')\n", "README.md": "# app\n" }) {
        const d = join(code, name);
        for (const [rel, text] of Object.entries(files)) { mkdirSync(join(d, rel, ".."), { recursive: true }); writeFileSync(join(d, rel), text); }
        mkdirSync(d, { recursive: true });
        return d;
      },
      fixture(project, fx) { writeFileSync(join(fixtures, `${project}.json`), JSON.stringify(fx)); },
      jsonl(name) { const f = join(calls, `${name}.jsonl`); return existsSync(f) ? readFileSync(f, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []; },
    };
  } catch (e) {
    await stop();
    throw e;
  }
}

if (import.meta.main && process.argv[2] === "serve") {
  const d = await startDryRun({ dashboard: true, ...(process.env.DRYRUN_QUEUE_TASKS ? { queueTasks: JSON.parse(process.env.DRYRUN_QUEUE_TASKS) } : {}) });
  console.log(JSON.stringify({ tmp: d.tmp, code: d.code, calls: d.calls, fixtures: d.fixtures, fake: d.fake.url, queue: d.queuePort, dash: d.dashPort }));
  const bye = async () => { await d.stop(); process.exit(0); };
  process.on("SIGTERM", bye);
  process.on("SIGINT", bye);
  process.stdin.on("end", bye);
  process.stdin.resume();
}
