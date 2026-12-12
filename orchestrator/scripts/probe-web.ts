// Probe: can the local planner agent use webfetch / websearch? Prints the tools it called and the start of its answer.
// planner-local: the id apply-config.ps1 generates from opencode/agents.json (the old "planner" id is retired).
import { OpencodeClient } from "../src/opencode";
const c = new OpencodeClient();
const s = await c.createSession("D:\\Code\\_planbench", "planner-local", "probe: planner web tools");
await c.prompt(s, "Use the websearch tool to search for 'racing game design essential features', then use the webfetch tool on one result. Reply with the two tool names you used and three features you found, one line each. Keep thinking short.");
await c.wait(s, 600_000);
const t = await c.lastTurn(s);
console.log(`tool calls: ${t.toolCalls}, generated: ${t.outputTokens}`);
console.log(t.text.slice(0, 800));
