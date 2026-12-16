import { describe, expect, test } from "bun:test";
import { sshHref, sshUserFor } from "../../dashboard/sshlink";

// Plodder SSH button (plan 2026-12-17-plodder-ssh-button). Task 1: who gets the SSH user, and the ssh:// link.
describe("ssh link", () => {
  test("only the owner gets the SSH user", () => {
    expect(sshUserFor(true, "u1")).toBe("u1");
    expect(sshUserFor(false, "u1")).toBeUndefined();
    expect(sshUserFor(true, "")).toBeUndefined();
  });

  test("the link names the user and the host the page was opened from", () =>
    expect(sshHref("pc.example.ts.net", "u1", true)).toBe("ssh://u1@pc.example.ts.net"));

  test("no link on a touch screen or without a user", () => {
    expect(sshHref("pc.example.ts.net", "u1", false)).toBeNull();
    expect(sshHref("pc.example.ts.net", undefined, true)).toBeNull();
    expect(sshHref("pc.example.ts.net", "", true)).toBeNull();
  });

  test("no link when the page is open on the PC itself", () => {
    for (const h of ["localhost", "127.0.0.1", "::1", "[::1]", "", "LOCALHOST"]) expect(sshHref(h, "u1", true)).toBeNull();
  });

  test("a user name with a space or @ is encoded", () =>
    expect(sshHref("h.example", "a b@c", true)).toBe("ssh://a%20b%40c@h.example"));
});
