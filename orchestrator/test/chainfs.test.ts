// Final fix wave item 6: a rename that fails for a moment on Windows (antivirus or the indexer holding the file) is
// tried again, so a write after a paid cloud step does not fail the step.
import { describe, expect, test } from "bun:test";
import { renameRetry } from "../src/chainfs";

const err = (code: string) => Object.assign(new Error(`${code}: operation not permitted, rename`), { code });

describe("renameRetry", () => {
  test("a brief EPERM, EBUSY or EACCES is tried again ~50 ms apart, then succeeds", () => {
    for (const code of ["EPERM", "EBUSY", "EACCES"]) {
      let calls = 0;
      const sleeps: number[] = [];
      renameRetry("a.tmp", "a", { rename: () => { if (++calls < 3) throw err(code); }, sleep: (ms) => sleeps.push(ms) });
      expect({ code, calls, sleeps }).toEqual({ code, calls: 3, sleeps: [50, 50] });
    }
  });
  test("gives up after 5 retries with the last error", () => {
    let calls = 0;
    expect(() => renameRetry("a.tmp", "a", { rename: () => { calls++; throw err("EBUSY"); }, sleep: () => {} })).toThrow(/EBUSY/);
    expect(calls).toBe(6);
  });
  test("any other error is not retried", () => {
    let calls = 0;
    expect(() => renameRetry("a.tmp", "a", { rename: () => { calls++; throw err("ENOENT"); }, sleep: () => {} })).toThrow(/ENOENT/);
    expect(calls).toBe(1);
  });
});
