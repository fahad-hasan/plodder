import { describe, expect, test } from "bun:test";
import { OpencodeClient } from "../src/opencode";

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
