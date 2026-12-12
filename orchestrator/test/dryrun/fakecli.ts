// A stand-in `cli.ts plan` for the chain dry run (HARNESS_CHAIN_CLI, plan 2026-12-12-agent-chains Task 8a).
//   fakecli.ts plan <dir> --request-file <f> --out <plandir> (--ask | --accept-recommendations) --agent <id>
//   fakecli.ts plan <dir> --continue <plandir> --answers <f> --agent <id>
// Writes scope.json, plan.json, plan.md and meta*.json the way cli.ts planOnly does, with `sessions`: each call makes
// one session on the (fake) OpenCode with the --agent id through OpencodeClient and waits for its reply, so cost and
// agent ids are recorded where the real planner's would be. Question rounds and plan tasks come from the fixture
// $DRYRUN_DIR/fixtures/<project folder name>.json: { rounds: [[question, ...], [question, ...]], tasks: [...] }.
// Every call is appended to $DRYRUN_DIR/calls/cli.jsonl (argv, cwd, request text, answers).

import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { OpencodeClient } from "../../src/opencode";

interface Question { id: string; question: string; options: string[]; recommended: string; why?: string }
interface Fixture { rounds?: Question[][]; tasks?: { id: string; goal: string; done_when: string }[]; summary?: string; fail?: boolean }

const argv = process.argv.slice(2);
const opt = (k: string) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : undefined; };
const flag = (k: string) => argv.includes(k);
const root = process.env.DRYRUN_DIR!;
const dir = resolve(argv[1] ?? "");
const reqFile = opt("--request-file"), cont = opt("--continue"), answersFile = opt("--answers"), agent = opt("--agent") ?? "planner-local";
const request = reqFile ? readFileSync(reqFile, "utf8") : "";
const given = answersFile ? JSON.parse(readFileSync(answersFile, "utf8")) : undefined;
mkdirSync(join(root, "calls"), { recursive: true });
appendFileSync(join(root, "calls", "cli.jsonl"), JSON.stringify({ at: Date.now(), argv, cwd: process.cwd(), request, answers: given }) + "\n");

const fx: Fixture = (() => { try { return JSON.parse(readFileSync(join(root, "fixtures", `${basename(dir)}.json`), "utf8")); } catch { return {}; } })();
if (argv[0] !== "plan" || fx.fail) { console.error("fakecli: planning failed (fixture)"); process.exit(1); }

const out = resolve(cont ?? opt("--out") ?? join(dir, ".harness", "plans", "fake"));
mkdirSync(out, { recursive: true });
const saved = cont ? JSON.parse(readFileSync(join(out, "scope.json"), "utf8")) : null;
const sessions: string[] = saved ? [...(saved.sessions ?? [])] : [];

// One planner turn on OpenCode, as planOnly's turn() does.
const client = new OpencodeClient();
const ses = await client.createSession(dir, agent, cont ? "harness: planner (continued)" : "harness: planner");
sessions.push(ses.id);
await client.prompt(ses, saved ? `${saved.request}\n\nAnswers: ${JSON.stringify(given ?? {})}` : request);
await client.wait(ses, 30_000);
const meta = (f: string, extra: object = {}) => writeFileSync(join(out, f), JSON.stringify({ request: saved?.request ?? request, sessions, ok: true, ...extra }, null, 2));

const rounds = fx.rounds ?? [];
const writePlan = (answers: Record<string, string>) => {
  const tasks = fx.tasks ?? [{ id: "T1", goal: "Build it", done_when: "It works" }];
  const summary = fx.summary ?? `Plan for ${basename(dir)}`;
  writeFileSync(join(out, "plan.json"), JSON.stringify({ summary, requirements: [{ id: "R1", text: "It works" }], tasks }, null, 2));
  writeFileSync(join(out, "plan.md"), `# ${summary}\n\nWritten by ${agent} (fake planner).\n\nRequest:\n${saved?.request ?? request}\n\nAnswers: ${JSON.stringify(answers)}\n\nTasks:\n${tasks.map((t) => `- ${t.id}: ${t.goal}`).join("\n")}\n`);
  writeFileSync(join(out, "scope.json"), JSON.stringify({ request: saved?.request ?? request, ...(saved ?? {}), answers, sessions }, null, 2));
  meta("meta.json");
};

if (flag("--ask")) {
  writeFileSync(join(out, "scope.json"), JSON.stringify({ request, scope: { goal: "fake goal", questions: rounds[0] ?? [] }, sessions }, null, 2));
  meta("meta.scope.json");
} else if (saved) {
  const answers: Record<string, string> = { ...(saved.answers ?? {}), ...(given ?? {}) };
  if ((saved.round ?? 1) === 1 && given && rounds[1]?.length) {
    const scope = { ...saved.scope, questions: [...(saved.scope?.questions ?? []), ...rounds[1]] };
    writeFileSync(join(out, "scope.json"), JSON.stringify({ ...saved, scope, answers, round: 2, sessions }, null, 2));
    meta("meta.followup.json");
  } else writePlan(answers);
} else if (flag("--accept-recommendations")) {
  writePlan(Object.fromEntries((rounds.flat()).map((q) => [q.id, q.recommended])));
} else {
  console.error("fakecli: no mode");
  process.exit(2);
}
if (!existsSync(join(out, "scope.json"))) process.exit(3);
console.log(`fakecli: ${flag("--ask") ? "asked" : existsSync(join(out, "plan.json")) ? "planned" : "asked round 2"} in ${out}`);
