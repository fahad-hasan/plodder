import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { whoAnswers, planOnly } from "../src/cli";
import type { Backend, Session, Turn } from "../src/opencode";

describe("whoAnswers: operator-inclusive by default", () => {
  test("plan with a request stops for the operator unless told otherwise", () => {
    expect(whoAnswers({ cmd: "plan" })).toBe("operator");
    expect(whoAnswers({ cmd: "plan", ask: true })).toBe("operator");
    expect(whoAnswers({ cmd: "plan", acceptRecommendations: true })).toBe("recommendations");
  });
  test("answers from the operator count as given", () => {
    expect(whoAnswers({ cmd: "plan", answersFile: "a.json" })).toBe("given");
    expect(whoAnswers({ cmd: "plan", cont: "d" })).toBe("given");
  });
  test("plan-and-run from a request asks first; --accept-recommendations runs unattended", () => {
    expect(whoAnswers({ cmd: "plan-and-run" })).toBe("operator");
    expect(whoAnswers({ cmd: "plan-and-run", answersFile: "a.json" })).toBe("operator");
    expect(whoAnswers({ cmd: "plan-and-run", acceptRecommendations: true })).toBe("recommendations");
  });
  test("building an approved plan or resuming asks nothing", () => {
    expect(whoAnswers({ cmd: "plan-and-run", planDir: "p" })).toBe("none");
    expect(whoAnswers({ cmd: "resume" })).toBe("none");
  });
});

// The chain runner reads meta.json's sessions for the Planner step's cost: every session the plan command used,
// the ask stage's and the --continue one's (plan 2026-12-12-agent-chains, Task 2).
class ScriptedSessions implements Backend {
  agents: string[] = []; models: (string | undefined)[] = [];
  private out = new Map<string, string>();
  async createSession(_dir: string, agent: string, _title?: string, model?: string): Promise<Session> { this.agents.push(agent); this.models.push(model); return { id: `ses_${this.agents.length}` }; }
  async prompt(s: Session, text: string) {
    const scope = { goal: "Build the small test product the request describes.", domain: "test product", domain_slug: "test-product",
      features: ["a", "b", "c", "d", "e"].map((name) => ({ name, priority: "must", reason: "in the request" })), questions: [] };
    const plan = { summary: "A test product.", requirements: [{ id: "R1", text: "The user sees it.", priority: "must" }], assumptions: [], out_of_scope: [], risks: [],
      tasks: [{ id: "t1", goal: "The user sees it.", outcome: "done when the user sees it", covers: ["R1"], depends_on: [] }] };
    const reply = /TURN 1 OF 2/.test(text) ? scope : /FOLLOW-UP/.test(text) ? { questions: [] } : plan;
    this.out.set(s.id, "```json\n" + JSON.stringify(reply) + "\n```");
  }
  async wait() {}
  async lastTurn(s: Session): Promise<Turn> { return { text: this.out.get(s.id) ?? "", inputTokens: 1, outputTokens: 1, reasoningTokens: 0, toolCalls: 0 }; }
  async interrupt() {}
}

describe("plan: meta.json", () => {
  test("meta lists sessions", async () => {
    const root = mkdtempSync(join(tmpdir(), "cli-plan-"));
    const out = join(root, "plan");
    const answers = join(root, "answers.json");
    writeFileSync(answers, "{}");
    try {
      const b = new ScriptedSessions();
      await planOnly(root, "Build a small test product.", { out, ask: true, lenient: true, backend: b, agent: "planner-opus", model: "strata/local#high" });
      await planOnly(root, "", { cont: out, answersFile: answers, lenient: true, backend: b, agent: "planner-opus", model: "strata/local#high" });
      expect(b.models).toEqual(["strata/local#high", "strata/local#high"]);
      expect(existsSync(join(out, "plan.json"))).toBe(true);
      const meta = JSON.parse(readFileSync(join(out, "meta.json"), "utf8"));
      expect(meta.sessions.length).toBe(2);                 // the scope turn's session, then the plan's (--continue)
      expect(meta.sessions).toEqual(["ses_1", "ses_2"]);
      expect(JSON.parse(readFileSync(join(out, "sessions.json"), "utf8")).sessions).toEqual(["ses_1", "ses_2"]);   // written at each first turn, for the chain's live view
      expect(b.agents).toEqual(["planner-opus", "planner-opus"]);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});

// plan 2026-12-16-shots-runner: the Coder takes screenshots with `cli.ts shots <dir> [--out d] [names...]`.
describe("cli shots", () => {
  const cli = (args: string[]) => {
    const p = Bun.spawnSync([process.execPath, "run", join(import.meta.dir, "..", "src", "cli.ts"), "shots", ...args], { stdout: "pipe", stderr: "pipe" });
    return { code: p.exitCode, out: p.stdout.toString() + p.stderr.toString() };
  };
  test("no views file: exit 1 and the format to write", () => {
    const dir = mkdtempSync(join(tmpdir(), "cli-shots-"));
    try {
      const r = cli([dir]);
      expect(r.code).toBe(1);
      expect(r.out).toContain("Cannot take screenshots");
      expect(r.out).toContain(".harness/shots.json");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  test("an unknown view name is refused", () => {
    const dir = mkdtempSync(join(tmpdir(), "cli-shots-"));
    try {
      writeFileSync(join(dir, "index.html"), "<h1>hi</h1>");
      Bun.spawnSync(["mkdir", "-p", join(dir, ".harness")]);
      writeFileSync(join(dir, ".harness", "shots.json"), JSON.stringify({ views: [{ name: "top" }] }));
      const r = cli([dir, "--out", join(dir, "o"), "front"]);
      expect(r.code).toBe(1);
      expect(r.out).toContain('no view named "front"');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
