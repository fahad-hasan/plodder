// Project servers: a project declares its servers and jobs in servers.json at its root, and the owner starts,
// stops and restarts them from the project page (plan 2026-12-16-plodder-servers).
// A server has a port and gets a tailnet-only HTTPS link through Tailscale Serve; a job has no port and runs to the end.
import { createHash } from "node:crypto";
import { basename } from "node:path";

export type ServerDef = { name: string; command: string; port: number | null };

export const PORT_MIN = 5100, PORT_MAX = 5199;
// Ports the model stack, OpenCode and Plodder use. All are outside the range; the list gives the refusal its reason.
export const RESERVED_PORTS = [443, 4096, 4097, 4098, 4099, 8080, 8443, 8888, 8890];
const NAME = /^[a-z0-9][a-z0-9_-]{0,39}$/i;

export function parseServers(text: string | null): { servers: ServerDef[]; errors: string[] } {
  if (text === null) return { servers: [], errors: [] };
  let data: any;
  try { data = JSON.parse(text); } catch (e) { return { servers: [], errors: [`servers.json is not valid JSON: ${(e as Error).message}`] }; }
  if (!data || !Array.isArray(data.servers)) return { servers: [], errors: ['servers.json needs a "servers" list'] };
  const servers: ServerDef[] = [], errors: string[] = [];
  const names = new Set<string>(), ports = new Set<number>();
  data.servers.forEach((e: any, i: number) => {
    const label = typeof e?.name === "string" && e.name ? JSON.stringify(e.name) : `entry ${i + 1}`;
    if (!e || typeof e.name !== "string" || !NAME.test(e.name))
      return errors.push(`${label}: the name must be 1-40 letters, digits, - or _, starting with a letter or digit`);
    if (names.has(e.name.toLowerCase())) return errors.push(`${label}: the name is used twice`);
    if (typeof e.command !== "string" || !e.command.trim()) return errors.push(`${label}: no command`);
    let port: number | null = null;
    if (e.port !== undefined && e.port !== null) {
      if (!Number.isInteger(e.port)) return errors.push(`${label}: the port must be a number`);
      if (RESERVED_PORTS.includes(e.port)) return errors.push(`${label}: port ${e.port} is used by the PC's own services`);
      if (e.port < PORT_MIN || e.port > PORT_MAX) return errors.push(`${label}: port ${e.port} is outside ${PORT_MIN}-${PORT_MAX}`);
      if (ports.has(e.port)) return errors.push(`${label}: port ${e.port} is used by another entry`);
      port = e.port;
    }
    names.add(e.name.toLowerCase());
    if (port !== null) ports.add(port);
    servers.push({ name: e.name, command: e.command, port });
  });
  return { servers, errors };
}

// A file-name-safe key per project folder: its name plus a short hash of the full path, case-insensitive.
export function projectKey(proj: string): string {
  const full = proj.toLowerCase();
  const name = basename(full.replace(/[\\/]+$/, "").replace(/\\/g, "/")).replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "") || "project";
  return `${name}-${createHash("sha1").update(full).digest("hex").slice(0, 8)}`;
}

export function commandFor(def: ServerDef): string {
  return def.port === null ? def.command : def.command.replaceAll("{port}", String(def.port));
}
