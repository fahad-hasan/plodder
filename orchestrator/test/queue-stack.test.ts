import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createQueue, type Task } from "../../dashboard/queue";

// Model controls from Plodder (plan 2026-12-19-plodder-model-controls): the tray's start / restart / stop, run as
// queue model jobs so the queue knows a load is under way; refused while work is going on.
let root = "", harness = "", proj = "";
const prev = process.env.PLODDER_QUEUE_LAUNCH;
beforeAll(() => { process.env.PLODDER_QUEUE_LAUNCH = "spawn"; });
afterAll(() => { if (prev === undefined) delete process.env.PLODDER_QUEUE_LAUNCH; else process.env.PLODDER_QUEUE_LAUNCH = prev; });
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "qstack-")); harness = join(root, "harness"); proj = join(root, "code", "proj");
  mkdirSync(join(harness, "queue"), { recursive: true }); mkdirSync(proj, { recursive: true });
});
const queue = (o: { slot?: boolean; busy?: boolean } = {}) => createQueue({ harnessDir: harness, dataDir: harness, roots: [join(root, "code")], opencode: "http://127.0.0.1:1", authHeader: () => "",
  sessions: async () => (o.busy ? [{ id: "s1" }] : []), isBusy: () => !!o.busy, slotBusy: () => !!o.slot, timer: false });
const seed = (tasks: Partial<Task>[]) => writeFileSync(join(harness, "queue", "queue.json"), JSON.stringify({ paused: false, loaded: null, modelJob: null,
  tasks: tasks.map((t, i) => ({ id: `t${i}`, dir: proj, title: "Racer mountains", text: "x", kind: "chain", priority: "normal", state: "queued", created: i, updated: i, ...t })) }));
const argsOf = () => readdirSync(join(harness, "queue", "jobs")).filter((f) => f.endsWith(".args.json")).map((f) => JSON.parse(readFileSync(join(harness, "queue", "jobs", f), "utf8")));

describe("queue model controls", () => {
  test("start runs a model job that makes the model the live coder; the view says what is loading", async () => {
    const q = queue();
    expect(await q.stack("start", "qwen4-35b-a3b-strata-q5xl", "Qwen4 Q5")).toBeNull();
    expect(argsOf()).toEqual([{ stack: "start", model: "qwen4-35b-a3b-strata-q5xl" }]);
    expect(q.view().loading).toBe("default");
    expect(q.view().stackAction).toBe("Starting Qwen4 Q5");
  });
  test("restart and stop", async () => {
    expect(await queue().stack("restart")).toBeNull();
    expect(argsOf()).toContainEqual({ stack: "restart" });
  });
  test("stop is the model only, and says so (plan 2026-12-22-model-separate-from-plodder)", async () => {
    const q = queue();
    expect(await q.stack("stop")).toBeNull();
    expect(argsOf()).toEqual([{ stack: "stop" }]);
    expect(q.view().stackAction).toBe("Stopping the model");
  });
  test("refused while a queue task runs, a model load is under way, the model is working, or a session works", async () => {
    seed([{ state: "running", job: "t0-chain", pid: process.pid }]);
    expect(await queue().stack("restart")).toContain("Racer mountains");
    seed([]);
    const q = queue();
    expect(await q.stack("restart")).toBeNull();
    expect(await q.stack("stop")).toContain("already");
    seed([]);
    expect(await queue({ slot: true }).stack("restart")).toContain("model is working");
    expect(await queue({ busy: true }).stack("restart")).toContain("OpenCode session");
  });
  test("bad action or model id", async () => {
    expect(await queue().stack("reboot" as any)).toContain("unknown");
    expect(await queue().stack("start", "")).toContain("model");
    expect(await queue().stack("start", "../x")).toContain("model");
  });
  test("after a stop, an idle queue leaves the stack stopped", async () => {
    const q = queue();
    expect(await q.stack("stop")).toBeNull();
    await q.tick();          // the spawn launch writes the result at once
    expect(q.view().loaded).toBe("stopped");
    await q.tick();
    expect(q.view().status).not.toContain("loads the live coder");
    expect(argsOf().length).toBe(1);
  });
});
