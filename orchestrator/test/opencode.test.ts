import { describe, expect, test } from "bun:test";
import { OpencodeClient, reportOf, shotsOf } from "../src/opencode";

// The real lastTurn over a fixture copied from chain mxliwki0opx5 step 2 (plan 2026-12-14-reasoning-only-ending):
// the newest message is reasoning only, with the model's tool call written inside it, finish "stop".
process.env.OPENCODE_PASSWORD ??= "test";
class Fixture extends OpencodeClient {
  constructor(private msgs: any[]) { super("http://127.0.0.1:1"); }
  override async messages() { return this.msgs; }
}
const said = { type: "assistant", finish: "tool-calls", tokens: { input: 20, output: 513, reasoning: 90 },
  content: [{ type: "text", text: "Now world.js: more berry bushes and the fish:" }, { type: "tool", name: "edit", state: { input: { path: "src/world.js" } } }] };
const bare = { type: "assistant", finish: "stop", tokens: { input: 20, output: 1, reasoning: 156 },
  content: [{ type: "reasoning", text: "Wait, I need to import makeFish.</think><tool_call>\n<function=edit>\n</function>\n</tool_call>" }] };
const user = { type: "user", content: [{ type: "text", text: "go" }] };

describe("lastTurn", () => {
  test("a turn whose newest message is reasoning only is endedBare", async () => {
    const t = await new Fixture([{ type: "idle" }, bare, said, user]).lastTurn({ id: "s" });
    expect(t.endedBare).toBe(true);
    expect(t.text).toBe("Now world.js: more berry bushes and the fish:");
  });
  test("a turn that ends with text is not", async () => {
    const t = await new Fixture([{ ...said, finish: "stop", content: [{ type: "text", text: "Done." }] }, bare, user]).lastTurn({ id: "s" });
    expect(t.endedBare).toBeUndefined();
  });
  test("a turn that ends in an error is an error, not bare", async () => {
    const t = await new Fixture([{ type: "assistant", finish: "error", error: { type: "x", message: "boom" }, content: [] }, user]).lastTurn({ id: "s" });
    expect(t.endedBare).toBeUndefined();
    expect(t.error?.message).toBe("boom");
  });
});

// Plan 2026-12-15-coder-effort-dropdown: OpenCode's session.create takes model {providerID, id} next to agent.
describe("createSession", () => {
  test("sends a model ref only when given one", async () => {
    const bodies: any[] = [];
    const srv = Bun.serve({ port: 0, fetch: async (r) => {
      if (r.method === "GET") return Response.json({ data: [{ name: "harness", status: { status: "connected" } }] });
      bodies.push(await r.json()); return Response.json({ data: { id: `s${bodies.length}` } });
    } });
    try {
      const c = new OpencodeClient(`http://127.0.0.1:${srv.port}`);
      expect((await c.createSession("D:\\p", "coder-local", "t", "strata/qwen4-35b-a3b-ud-q5_k_xl-effort-low")).id).toBe("s1");
      await c.createSession("D:\\p", "judge-local", "t2");
      // Plan 2026-12-19-plodder-takeover-plan, Task 5: a "#variant" goes as the model's variant (OpenCode 2.5.1 sends
      // it; a "#" left in the id does not reach the request).
      await c.createSession("D:\\p", "coder-local", "t3", "strata/local#low");
      expect(bodies[0]).toEqual({ title: "t", agent: "coder-local", location: { directory: "D:\\p" }, model: { providerID: "strata", id: "qwen4-35b-a3b-ud-q5_k_xl-effort-low" } });
      expect("model" in bodies[1]).toBe(false);
      expect(bodies[2].model).toEqual({ providerID: "strata", id: "local", variant: "low" });
    } finally { srv.stop(true); }
  });
});

// Plan 2026-12-17-review-report-tool: after an OpenCode restart the first session in a folder was prompted 51 ms
// before that folder's harness tool server connected, so it had no harness tools (chain mxqt5vkl8h04, 11:53:49).
describe("createSession waits for the folder's MCP servers", () => {
  test("polls /api/mcp for the folder until every server has settled, then creates the session", async () => {
    const log: string[] = [];
    let gets = 0;
    const srv = Bun.serve({ port: 0, fetch: async (r) => {
      const u = new URL(r.url);
      if (r.method === "GET" && u.pathname === "/api/mcp") {
        log.push(`GET ${u.searchParams.get("location[directory]")}`);
        gets++;
        // As seen live on a fresh folder: no servers yet, then pending, then connected.
        return Response.json({ data: gets === 1 ? [] : [{ name: "harness", status: { status: gets < 3 ? "pending" : "connected" } }, { name: "other", status: { status: "failed" } }] });
      }
      log.push(`${r.method} ${u.pathname}`);
      return Response.json({ data: { id: "s1" } });
    } });
    try {
      const c = new OpencodeClient(`http://127.0.0.1:${srv.port}`);
      expect((await c.createSession("D:\\Code\\isle", "judge-opus", "t")).id).toBe("s1");
      expect(log).toEqual(["GET D:\\Code\\isle", "GET D:\\Code\\isle", "GET D:\\Code\\isle", "POST /api/session"]);
    } finally { srv.stop(true); }
  });
  test("a list that stays empty (no MCP servers) lets the session go ahead after the grace time", async () => {
    let gets = 0;
    const srv = Bun.serve({ port: 0, fetch: async (r) => r.method === "GET" ? (gets++, Response.json({ data: [] })) : Response.json({ data: { id: "s2" } }) });
    try {
      const c = new OpencodeClient(`http://127.0.0.1:${srv.port}`);
      const t0 = Date.now();
      await c.mcpReady("D:\\p", 10_000, 50, 300);
      expect(Date.now() - t0).toBeLessThan(2_000);
      expect(gets).toBeGreaterThan(2);
    } finally { srv.stop(true); }
  });
  test("an MCP list it cannot read does not stop the session", async () => {
    const srv = Bun.serve({ port: 0, fetch: async (r) => r.method === "GET" ? new Response("no", { status: 404 }) : Response.json({ data: { id: "s9" } }) });
    try { expect((await new OpencodeClient(`http://127.0.0.1:${srv.port}`).createSession("D:\\p", "judge-opus", "t")).id).toBe("s9"); }
    finally { srv.stop(true); }
  });
});

// Plan 2026-12-17-review-report-tool: OpenCode's tool part shape (2.5.1): { type, name, state: { status, input } }.
describe("reportOf", () => {
  const part = (name: string, input: unknown, status = "completed") => ({ type: "tool", name, state: { status, input } });
  test("the last completed valid harness_report call", () => {
    expect(reportOf([part("read", { path: "a" }), part("harness_report", { findings: [{ severity: "major", title: "A" }] }), part("harness_report", { findings: [] })])).toEqual([]);
    expect(reportOf([part("harness_report", { findings: [{ severity: "Critical", title: "B" }] })])).toEqual([{ severity: "critical", title: "B" }]);
  });
  test("ignores other tools, failed calls and invalid input", () => {
    expect(reportOf([part("read", { path: "a" })])).toBeUndefined();
    expect(reportOf([part("harness_report", { findings: [] }, "error")])).toBeUndefined();
    expect(reportOf([part("harness_report", { findings: [{ severity: "high", title: "x" }] })])).toBeUndefined();
  });
});

describe("shotsOf (plan 2026-12-20-visual-review-take-shots)", () => {
  const part = (name: string, input: unknown, status = "completed") => ({ type: "tool", name, state: { status, input } });
  test("shotsOf reads the last valid take_shots call", () => {
    const good = { views: [{ name: "coast-start", show: "chase view" }] };
    expect(shotsOf([part("harness_take_shots", { views: [{ name: "Bad Name", show: "x" }] }), part("harness_take_shots", good)])).toEqual(good.views);
    expect(shotsOf([part("harness_take_shots", good, "running")])).toBeUndefined();
    expect(shotsOf([part("harness_report", { findings: [] })])).toBeUndefined();
  });
});
