// Step 1 check: does the planner turn sample requests into valid graphs on the first or second try?
//   bun run orchestrator/src/plancheck.ts <project dir> [out.jsonl]
// Each result is appended to out.jsonl as it lands; requests already in the file are skipped on rerun.

import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { OpencodeClient } from "./opencode";
import { extractJson, validate } from "./graph";
import { repoMap, detectTestCommand } from "./repomap";

const REQUESTS = [
  "Add a lowStock() method to Inventory returning items at or below their reorder level, most urgent first.",
  "Add CSV export and import for the inventory in a new src/csv.ts module, with quoting for names containing commas, and errors that name the bad line.",
  "Add a remove(sku) method that refuses to remove items that still have stock, and a rename(sku, name) method that validates the new name is 1-60 characters.",
  "Add a stock movement history: every adjust() call records {sku, delta, at} and a history(sku) method returns them newest first. Also add a totalValue(prices) function in src/value.ts that sums quantity times price per SKU, ignoring SKUs without a price.",
  "Fix this bug report: adjust() accepts fractional and NaN deltas, which corrupts quantities. Quantities and deltas must be whole numbers; reject anything else with a clear error.",
];

async function main() {
  const root = resolve(process.argv[2] ?? ".");
  const out = resolve(process.argv[3] ?? "plancheck.jsonl");
  const done = new Set(existsSync(out) ? readFileSync(out, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l).request) : []);
  const oc = new OpencodeClient();
  const head = [`TEST COMMAND: ${detectTestCommand(root)}`, "OS: Windows, shell: PowerShell", `REPO MAP:\n${repoMap(root, 12_000)}`].join("\n\n");
  for (const request of REQUESTS) {
    if (done.has(request)) continue;
    const s = await oc.createSession(root, "planner-local", "harness: plancheck");
    const t0 = Date.now();
    await oc.prompt(s, `REQUEST:\n${request}\n\n${head}`);
    await oc.wait(s, 15 * 60_000);
    let turn = await oc.lastTurn(s);
    const attempts: { problems: string[]; tokens: number; seconds: number }[] = [];
    let graph: any = null;
    for (let a = 1; a <= 2; a++) {
      let problems: string[];
      try { graph = extractJson(turn.text); problems = validate(graph); } catch (e: any) { problems = [`could not read JSON: ${e.message}`]; graph = null; }
      attempts.push({ problems, tokens: turn.outputTokens + turn.reasoningTokens, seconds: Math.round((Date.now() - t0) / 1000) });
      if (!problems.length || a === 2) break;
      await oc.prompt(s, `Your graph has these problems:\n- ${problems.join("\n- ")}\n\nReply with the corrected JSON block only.`);
      await oc.wait(s, 15 * 60_000);
      turn = await oc.lastTurn(s);
    }
    const ok = attempts.at(-1)!.problems.length === 0;
    const rec = { request, ok, tries: attempts.length, attempts, tasks: ok ? graph.tasks.length : 0, graph: ok ? graph : null, session: s.id };
    appendFileSync(out, JSON.stringify(rec) + "\n");
    console.log(`${ok ? "VALID" : "INVALID"} after ${attempts.length} tr${attempts.length > 1 ? "ies" : "y"}, ${rec.tasks} tasks, ${attempts.at(-1)!.seconds}s: ${request.slice(0, 70)}`);
    if (!ok) console.log(`  problems: ${attempts.at(-1)!.problems.join("; ")}`);
  }
}

main().catch((e) => { console.error(e.message); process.exit(1); });
