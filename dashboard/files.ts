// Read-only project files for the dashboard's Files tab (plan 2026-12-16-plodder-files-tab).
// Pure enough to test without the server (server.ts starts a server on import). Every function takes a project folder
// that projectDir already resolved, and a path relative to it with / or \ separators. Hidden paths are never listed or
// read, and no path may leave the project, through .. or a link.
// `ref` is only the working tree today; a commit id comes later (git ls-tree / git show), with the same result shapes.
import { closeSync, openSync, readSync, readdirSync, realpathSync, statSync } from "node:fs";
import { extname, join, sep } from "node:path";

export type Ref = "worktree";
export type Entry = { name: string; type: "dir" | "file"; size: number };

export const TEXT_CAP = 1_000_000;
export const LIST_CAP = 2000;
const SNIFF = 8192;
const HIDDEN = new Set([".git", "node_modules", "secrets", "service.json", ".ds_store"]);
export const IMAGE_TYPES: Record<string, string> = {
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp", ".svg": "image/svg+xml",
};

/** Missing or "worktree" is the working tree; anything else (a commit) is not supported yet: null. */
export function parseRef(ref: string | null): Ref | null {
  return ref === null || ref === "" || ref === "worktree" ? "worktree" : null;
}

const segments = (rel: string) => rel.replace(/\\/g, "/").split("/").filter(Boolean);

/** True when any segment of the path is one the Files tab never shows, in any case. A segment with a `:` (a Windows
 *  stream) or ending in a dot or a space (Windows drops those, so `service.json.` opens service.json) is refused too. */
export function isHidden(rel: string): boolean {
  return segments(rel).some((seg) => {
    const s = seg.toLowerCase();
    return HIDDEN.has(s) || s.startsWith(".env") || s.startsWith("._") || s.includes(":") || (/[. ]$/.test(s) && s !== "." && s !== "..");
  });
}

const win = process.platform === "win32";
const real = (p: string) => { try { return realpathSync(p); } catch { return null; } };
/** child is base or below it (both realpaths; Windows paths compare without case). */
function inside(base: string, child: string): boolean {
  const [b, c] = win ? [base.toLowerCase(), child.toLowerCase()] : [base, child];
  return c === b || c.startsWith(b.endsWith(sep) ? b : b + sep);
}

/** The realpath of a project folder below one of the roots (never a root itself or a hidden folder), else null. */
export function projectDir(roots: string[], dir: string): string | null {
  const d = real(dir);
  if (!d || !statSync(d).isDirectory()) return null;
  for (const r of roots) {
    const root = real(r);
    if (root && d !== root && inside(root, d) && !isHidden(d.slice(root.length))) return d;
  }
  return null;
}

/** The realpath of rel inside the project, or null: absolute, .., hidden, missing or leaving the project. "" is the project. */
export function resolveIn(project: string, rel: string): string | null {
  const norm = rel.replace(/\\/g, "/");
  if (norm.startsWith("/") || /^[A-Za-z]:/.test(norm)) return null;
  const segs = segments(norm);
  if (segs.some((s) => s === ".." || s === ".") || isHidden(norm)) return null;
  const p = real(join(project, ...segs));
  // Checked again on the real path: the file system may have matched a different spelling (case, a short name).
  return p && inside(project, p) && !isHidden(p.slice(project.length)) ? p : null;
}

const relOut = (rel: string) => segments(rel).join("/");

/** A folder's entries: folders first, then files, A to Z without case; hidden and escaping entries left out; at most LIST_CAP. */
export function listDir(project: string, rel: string): { ref: Ref; path: string; entries: Entry[]; more: number } | null {
  const abs = resolveIn(project, rel);
  if (!abs || !statSync(abs).isDirectory()) return null;
  const all: Entry[] = [];
  for (const d of readdirSync(abs, { withFileTypes: true })) {
    if (isHidden(d.name)) continue;
    const p = real(join(abs, d.name));
    if (!p || !inside(project, p)) continue;
    try {
      const st = statSync(p);
      all.push({ name: d.name, type: st.isDirectory() ? "dir" : "file", size: st.isDirectory() ? 0 : st.size });
    } catch { /* gone between the listing and the stat */ }
  }
  all.sort((a, b) => (a.type === b.type ? 0 : a.type === "dir" ? -1 : 1) || (a.name.toLowerCase() < b.name.toLowerCase() ? -1 : a.name.toLowerCase() > b.name.toLowerCase() ? 1 : 0));
  return { ref: "worktree", path: relOut(rel), entries: all.slice(0, LIST_CAP), more: Math.max(0, all.length - LIST_CAP) };
}

/** A file for the viewer: text (cut at TEXT_CAP), or just its kind for an image or a binary file. */
export function readText(project: string, rel: string): { ref: Ref; path: string; size: number; kind: "text" | "image" | "binary"; text?: string; truncated: boolean } | null {
  const abs = resolveIn(project, rel);
  if (!abs) return null;
  const st = statSync(abs);
  if (!st.isFile()) return null;
  const base = { ref: "worktree" as const, path: relOut(rel), size: st.size };
  if (IMAGE_TYPES[extname(abs).toLowerCase()]) return { ...base, kind: "image", truncated: false };
  const n = Math.min(st.size, TEXT_CAP), buf = Buffer.alloc(n), fd = openSync(abs, "r");
  try { let got = 0; while (got < n) { const k = readSync(fd, buf, got, n - got, got); if (!k) break; got += k; } } finally { closeSync(fd); }
  if (buf.subarray(0, SNIFF).includes(0)) return { ...base, kind: "binary", truncated: false };
  return { ...base, kind: "text", text: buf.toString("utf8"), truncated: st.size > TEXT_CAP };
}

/** An image to serve as it is, with its content type; anything else null. */
export function rawImage(project: string, rel: string): { file: string; type: string } | null {
  const abs = resolveIn(project, rel), type = abs ? IMAGE_TYPES[extname(abs).toLowerCase()] : undefined;
  return abs && type && statSync(abs).isFile() ? { file: abs, type } : null;
}

export const RECENT_CAP = 200;
const RECENT_DIRS = 5000, RECENT_DEPTH = 12;
/** Pictures saved in the project at or after `since` (ms), newest first, at most `cap` (the screenshot gallery, plan
 *  2026-12-19-screenshot-gallery-and-tool). The same hidden rules as the Files tab; links that leave the project are
 *  not followed. Paths use /, relative to the project, so rawImage serves each one. */
export function recentImages(project: string, since: number, cap = RECENT_CAP): { images: { path: string; mtime: number; size: number }[]; more: number } {
  const found: { path: string; mtime: number; size: number }[] = [];
  const queue: [string, string[]][] = [[project, []]];
  let dirs = 0;
  while (queue.length && dirs++ < RECENT_DIRS) {
    const [abs, segs] = queue.shift()!;
    let ents;
    try { ents = readdirSync(abs, { withFileTypes: true }); } catch { continue; }
    for (const d of ents) {
      if (isHidden(d.name)) continue;
      const p = real(join(abs, d.name));
      if (!p || !inside(project, p)) continue;
      try {
        const st = statSync(p);
        if (st.isDirectory()) { if (segs.length < RECENT_DEPTH) queue.push([p, [...segs, d.name]]); }
        else if (IMAGE_TYPES[extname(d.name).toLowerCase()] && st.mtimeMs >= since) found.push({ path: [...segs, d.name].join("/"), mtime: Math.round(st.mtimeMs), size: st.size });
      } catch { /* gone between the listing and the stat */ }
    }
  }
  found.sort((a, b) => b.mtime - a.mtime || (a.path < b.path ? -1 : 1));
  return { images: found.slice(0, cap), more: Math.max(0, found.length - cap) };
}
