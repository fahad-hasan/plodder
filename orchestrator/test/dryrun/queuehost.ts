// The queue service for the chain dry run (plan 2026-12-12-agent-chains, Task 8a): the real createQueue (queue.ts)
// behind the real queued.ts HTTP handler, on a temp harness folder, launching jobs as `bun run` children
// (PLODDER_QUEUE_LAUNCH=spawn, set by env.ts). Two test-only adaptations, neither inside queue.ts:
// - The queue starts a task after a minute of idle; this process moves its own clock (Date.now) a minute ahead
//   whenever the queue says it is waiting for that minute, so tasks start at once.
// - The dashboard (server.ts) sends Windows-style folder paths (it joins with "\"); they are turned back into Mac
//   paths here, as the Task 7 UI check did.
//   bun run queuehost.ts <harnessDir> <root> <opencode url> <password>   -> prints {"port": n}

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createQueue } from "../../../dashboard/queue";
import { handler } from "../../../dashboard/queued";

const [harnessDir, root, oc, password] = process.argv.slice(2);
const real = Date.now.bind(Date);
let offset = 0;
Date.now = () => real() + offset;

const auth = "Basic " + btoa(`opencode:${password}`);
const isBusy = (s: any) => (s?.time?.busy ?? 0) > (s?.time?.idle ?? 0);
async function sessions(): Promise<any[]> {
  try {
    const r = await fetch(`${oc}/api/session?limit=500`, { headers: { Authorization: auth }, signal: AbortSignal.timeout(5000) });
    return r.ok ? (((await r.json()) as any).data ?? []) : [];
  } catch { return []; }
}
const queue = createQueue({ harnessDir, dataDir: process.env.PLODDER_DATA || harnessDir, roots: [root], opencode: oc, authHeader: () => auth, sessions, isBusy, slotBusy: () => false, timer: false,
  // The dry run's stack.json (env.ts writes it after this process starts): the models a Switch model step may name.
  stack: () => { try { return JSON.parse(readFileSync(join(process.env.DRYRUN_DIR!, "stack.json"), "utf8")); } catch { return {}; } } });
const h = handler(queue);
const mac = (p: string) => p.replace(/\\/g, "/");
const server = Bun.serve({
  hostname: "127.0.0.1", port: 0, idleTimeout: 60,
  fetch: async (req) => {
    const url = new URL(req.url);
    if (url.searchParams.has("dir")) { url.searchParams.set("dir", mac(url.searchParams.get("dir")!)); req = new Request(url.toString(), req); }
    if (req.method === "POST" && url.pathname === "/add") {
      const body: any = await req.json();
      if (body?.task?.dir) body.task.dir = mac(body.task.dir);
      req = new Request(url.toString(), { method: "POST", headers: req.headers, body: JSON.stringify(body) });
    }
    return h(req);
  },
});
console.log(JSON.stringify({ port: server.port }));

let busy = false;
setInterval(async () => {
  if (busy) return;
  busy = true;
  try {
    await queue.tick();
    if (/^(waiting: starts after|idle: loads the live coder)/.test(queue.view().status)) offset += 61_000;
  } finally { busy = false; }
}, 100);
