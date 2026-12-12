// Repo map: a compact list of source files and their top-level symbols, cut to a character budget,
// so the planner sees the shape of the project without reading it. Regex-based on purpose: no
// parsers to install, good enough to name the functions and classes a task card should mention.

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, extname } from "node:path";

const SKIP_DIRS = new Set([
  ".git", ".harness", ".opencode", "node_modules", ".venv", "venv", "env", "__pycache__", ".pytest_cache",
  "dist", "build", "out", "target", "bin", "obj", ".next", ".nuxt", "coverage", ".idea", ".vscode", ".mypy_cache",
]);
const MAX_FILE_BYTES = 400_000;

// Top-level (or near top-level) declarations per language. The first capture group is the name.
const PATTERNS: Record<string, RegExp[]> = {
  py: [/^(?:async\s+)?def\s+([A-Za-z_]\w*)/gm, /^class\s+([A-Za-z_]\w*)/gm, /^    (?:async\s+)?def\s+([A-Za-z_]\w*)/gm],
  ts: [
    /^export\s+(?:default\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/gm,
    /^export\s+(?:default\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/gm,
    /^export\s+(?:const|let|type|interface|enum)\s+([A-Za-z_$][\w$]*)/gm,
    /^(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/gm,
    /^class\s+([A-Za-z_$][\w$]*)/gm,
    /^  (?:public\s+|static\s+|async\s+|get\s+|set\s+)*([A-Za-z_$][\w$]*)\s*(?:<[^>]*>)?\([^)]*\)\s*(?::\s*[^{=;]+)?\{/gm,
  ],
  go: [/^func\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)/gm, /^type\s+([A-Za-z_]\w*)/gm],
  rs: [/^\s*pub\s+(?:async\s+)?fn\s+([A-Za-z_]\w*)/gm, /^\s*(?:pub\s+)?(?:struct|enum|trait)\s+([A-Za-z_]\w*)/gm],
  cs: [/^\s*(?:public|internal)\s+(?:static\s+|sealed\s+|abstract\s+|partial\s+)*(?:class|interface|record|enum|struct)\s+([A-Za-z_]\w*)/gm,
       /^\s*public\s+(?:static\s+|async\s+|virtual\s+|override\s+)*[\w<>\[\],?]+\s+([A-Za-z_]\w*)\s*\(/gm],
  java: [/^\s*public\s+(?:final\s+|abstract\s+)*(?:class|interface|enum|record)\s+([A-Za-z_]\w*)/gm,
         /^\s*public\s+(?:static\s+)?[\w<>\[\],]+\s+([A-Za-z_]\w*)\s*\(/gm],
  ps1: [/^function\s+([A-Za-z_][\w-]*)/gim],
};
const LANG: Record<string, string> = {
  ".py": "py", ".ts": "ts", ".tsx": "ts", ".js": "ts", ".jsx": "ts", ".mjs": "ts", ".cjs": "ts",
  ".go": "go", ".rs": "rs", ".cs": "cs", ".java": "java", ".kt": "java", ".ps1": "ps1", ".psm1": "ps1",
};
// Files worth listing even without symbols.
const NOTABLE = /(^|\/)(package\.json|pyproject\.toml|requirements[^/]*\.txt|setup\.(py|cfg)|Cargo\.toml|go\.mod|[^/]+\.csproj|[^/]+\.sln|pom\.xml|build\.gradle(\.kts)?|tsconfig\.json|vitest\.config\.\w+|jest\.config\.\w+|pytest\.ini|tox\.ini|Makefile|README\.md|AGENTS\.md)$/i;

const KEYWORDS = new Set(["if", "for", "while", "switch", "catch", "constructor", "return", "function"]);

export interface MapEntry { path: string; symbols: string[]; isTest: boolean }

export function listFiles(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    let names: string[];
    try { names = readdirSync(dir); } catch { return; }
    for (const name of names.sort()) {
      if (name.startsWith(".") && name !== ".github") continue;   // dot files and folders (.git, .venv, .harness, ...)
      const full = join(dir, name);
      let st;
      try { st = statSync(full); } catch { continue; }
      if (st.isDirectory()) { if (!SKIP_DIRS.has(name)) walk(full); }
      else out.push(relative(root, full).replace(/\\/g, "/"));
    }
  };
  walk(root);
  return out;
}

export function symbolsOf(path: string, text: string): string[] {
  const lang = LANG[extname(path).toLowerCase()];
  if (!lang) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const re of PATTERNS[lang]) {
    re.lastIndex = 0;
    for (const m of text.matchAll(re)) {
      const name = m[1];
      if (!seen.has(name) && !name.startsWith("__") && !KEYWORDS.has(name)) { seen.add(name); out.push(name); }
    }
  }
  return out;
}

const isTestPath = (p: string) => /(^|\/)(tests?|__tests__|spec)\/|(^|\/)test_[^/]+$|_test\.\w+$|\.(test|spec)\.\w+$/i.test(p);

export function buildEntries(root: string): MapEntry[] {
  const entries: MapEntry[] = [];
  for (const path of listFiles(root)) {
    const lang = LANG[extname(path).toLowerCase()];
    if (!lang && !NOTABLE.test(path)) continue;
    let symbols: string[] = [];
    if (lang) {
      try {
        const full = join(root, path);
        if (statSync(full).size <= MAX_FILE_BYTES) symbols = symbolsOf(path, readFileSync(full, "utf8"));
      } catch { /* unreadable: list the path only */ }
    }
    entries.push({ path, symbols, isTest: isTestPath(path) });
  }
  return entries;
}

/**
 * Renders the map within `budgetChars` (about 4 characters per token). Source files come first,
 * then tests (names only), then config files. When over budget, symbol lists are shortened
 * before files are dropped, and the map says how much it left out.
 */
export function renderMap(entries: MapEntry[], budgetChars = 12_000): string {
  const src = entries.filter((e) => e.symbols.length && !e.isTest);
  const tests = entries.filter((e) => e.isTest);
  const other = entries.filter((e) => !e.symbols.length && !e.isTest);
  for (const maxSyms of [40, 20, 10, 5, 2, 0]) {
    const lines: string[] = [];
    for (const e of src) {
      const syms = e.symbols.slice(0, maxSyms);
      const more = e.symbols.length > syms.length ? ` (+${e.symbols.length - syms.length})` : "";
      lines.push(syms.length ? `${e.path}: ${syms.join(", ")}${more}` : e.path);
    }
    if (tests.length) lines.push("", "tests:", ...tests.map((e) => `  ${e.path}`));
    if (other.length) lines.push("", "other:", ...other.map((e) => `  ${e.path}`));
    const text = lines.join("\n");
    if (text.length <= budgetChars) return text;
  }
  // Still too long: keep as many lines as fit and say what was cut.
  const all = [...src.map((e) => e.path), ...tests.map((e) => e.path), ...other.map((e) => e.path)];
  const kept: string[] = [];
  let size = 0;
  for (const p of all) {
    if (size + p.length + 1 > budgetChars - 60) break;
    kept.push(p);
    size += p.length + 1;
  }
  return kept.join("\n") + `\n... ${all.length - kept.length} more files not shown`;
}

export function repoMap(root: string, budgetChars = 12_000): string {
  return renderMap(buildEntries(root), budgetChars);
}

// Detects the project's fast test command from its files; "none" when there is no test setup yet.
export function detectTestCommand(root: string): string {
  // An explicit choice wins: .harness/config.json {"test_command": "..."}
  try {
    const cfg = JSON.parse(readFileSync(join(root, ".harness", "config.json"), "utf8"));
    if (typeof cfg.test_command === "string" && cfg.test_command.trim()) return cfg.test_command.trim();
  } catch { /* no config */ }
  const files = new Set(listFiles(root));
  const has = (re: RegExp) => [...files].some((f) => re.test(f));
  if (files.has("package.json")) {
    try {
      const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
      if (/^\s*bun\s+test\b/.test(pkg.scripts?.test ?? "")) return pkg.scripts.test.trim();
      if (pkg.scripts?.test && !/no test specified/.test(pkg.scripts.test)) return "npm test --silent";
      if (pkg.devDependencies?.vitest || pkg.dependencies?.vitest) return "npx vitest run";
    } catch { /* fall through */ }
  }
  if (has(/(^|\/)(pytest\.ini|pyproject\.toml|setup\.cfg|tox\.ini)$/) && has(/(^|\/)test_[^/]+\.py$|_test\.py$/)) return "python -m pytest -q";
  if (has(/(^|\/)test_[^/]+\.py$|_test\.py$/)) return "python -m pytest -q";
  if (files.has("go.mod")) return "go test ./...";
  if (files.has("Cargo.toml")) return "cargo test";
  if (has(/\.csproj$/) && has(/[Tt]ests?\.csproj$/)) return "dotnet test";
  return "none";
}

if (import.meta.main) {
  const root = process.argv[2] ?? process.cwd();
  const budget = Number(process.argv[3] ?? 12_000);
  console.log(`test command: ${detectTestCommand(root)}\n`);
  console.log(repoMap(root, budget));
}
