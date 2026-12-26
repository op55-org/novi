import { describe, expect, it } from "vitest";
import { canBuildOn, takesBuiltQuestions } from "../src/index.ts";

/** Whether a question can be built on a table: the engine, the data model, and the grant. */

const table = (level: "none" | "view" | "query", visible = true) => ({
  visible,
  access: { level, rowsLimited: false },
});
const builds = { structured: true };
const byHand = { structured: false };

describe("whether a question can be built", () => {
  it.each([
    ["one they may query", table("query"), builds, true],
    ["one they may only view", table("view"), builds, false],
    ["one they may not see", table("none"), builds, false],
    ["one hidden in the data model", table("query", false), builds, false],
    ["one of an engine that takes only queries written by hand", table("query"), byHand, false],
    ["one of an engine this server does not have", table("query"), null, false],
  ])("on a table: %s", (_what, on, engine, can) => {
    expect(canBuildOn(on, engine)).toBe(can);
  });

  it("is no for a source whose engine is not known, whatever the grant", () => {
    expect([builds, byHand, null, undefined].map(takesBuiltQuestions)).toEqual([
      true,
      false,
      false,
      false,
    ]);
  });
});
