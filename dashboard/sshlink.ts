// The SSH button's rules (plan 2026-12-17-plodder-ssh-button). Pure: the server imports sshUserFor, the page imports
// this file transpiled as /sshlink.js and calls sshHref. No machine-specific names here.

const LOCAL = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

/** The Windows user to put in the link: only for the PC's owner (who(req).canEdit), never for anyone else. */
export function sshUserFor(canEdit: boolean, user: string): string | undefined {
  return canEdit && user ? user : undefined;
}

/** The ssh:// link for the page's host, or null: no user, a touch screen, or the page open on the PC itself. */
export function sshHref(hostname: string, user: string | undefined, finePointer: boolean): string | null {
  const host = hostname.trim().toLowerCase();
  if (!user || !finePointer || !host || LOCAL.has(host)) return null;
  return `ssh://${encodeURIComponent(user)}@${host}`;
}
