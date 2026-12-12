import { describe, expect, test } from "bun:test";
import { whoAnswers } from "../src/cli";

describe("whoAnswers: operator-inclusive by default", () => {
  test("plan with a request stops for the operator unless told otherwise", () => {
    expect(whoAnswers({ cmd: "plan" })).toBe("operator");
    expect(whoAnswers({ cmd: "plan", ask: true })).toBe("operator");
    expect(whoAnswers({ cmd: "plan", acceptRecommendations: true })).toBe("recommendations");
  });
  test("answers from the operator count as given", () => {
    expect(whoAnswers({ cmd: "plan", answersFile: "a.json" })).toBe("given");
    expect(whoAnswers({ cmd: "plan", cont: "d" })).toBe("given");
  });
  test("plan-and-run from a request asks first; --accept-recommendations runs unattended", () => {
    expect(whoAnswers({ cmd: "plan-and-run" })).toBe("operator");
    expect(whoAnswers({ cmd: "plan-and-run", answersFile: "a.json" })).toBe("operator");
    expect(whoAnswers({ cmd: "plan-and-run", acceptRecommendations: true })).toBe("recommendations");
  });
  test("building an approved plan or resuming asks nothing", () => {
    expect(whoAnswers({ cmd: "plan-and-run", planDir: "p" })).toBe("none");
    expect(whoAnswers({ cmd: "resume" })).toBe("none");
  });
});
