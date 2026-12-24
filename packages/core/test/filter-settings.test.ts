import { describe, expect, it } from "vitest";
import { ROOT_COLLECTION_ID } from "../src/api/collections.ts";
import { dashboardRoutes } from "../src/api/index.ts";
import { readParameterValue } from "../src/parameter-input.ts";
import type { Parameter } from "../src/query.ts";

/** What a save says of a filter's settings: what no filter of its kind can do is refused at its field. */

const list = (...options: (string | number)[]) => ({
  source: "list" as const,
  options: options.map((value, index) => ({ value, label: `Option ${index + 1}` })),
});

const filter = (settings: Partial<Parameter>): Parameter => ({
  id: "f",
  name: "Amount",
  slug: "amount",
  type: "number",
  ...settings,
});

/** Where a create refuses the filter, and why; null when it takes it. */
function refusal(settings: Partial<Parameter>): { at: string; message: string } | null {
  const body = {
    name: "Shop",
    description: null,
    collectionId: ROOT_COLLECTION_ID,
    parameters: [filter(settings)],
    tabs: [],
    cards: [],
  };
  const parsed = dashboardRoutes.create.body?.safeParse(body);
  if (!parsed || parsed.success) return null;
  const [issue] = parsed.error.issues;
  return { at: issue?.path.slice(2).join(".") ?? "", message: issue?.message ?? "" };
}

describe("a filter's settings in a save", () => {
  it.each<[string, Partial<Parameter>, string]>([
    ["text between", { type: "text", operator: "between" }, "operator"],
    ["text more than", { type: "text", operator: "greater-than" }, "operator"],
    ["a number that contains", { operator: "contains" }, "operator"],
    ["a day that starts with", { type: "date", operator: "starts-with" }, "operator"],
    ["yes or no between", { type: "boolean", operator: "between" }, "operator"],
    ["a period after", { type: "date-range", operator: "greater-than" }, "operator"],
    ["several yes and no", { type: "boolean", multiple: true }, "multiple"],
    ["several periods", { type: "date-range", multiple: true }, "multiple"],
    ["text as a number", { default: "abc" }, "default"],
    ["more digits than databases hold", { default: "1e38" }, "default"],
    ["two numbers where one goes", { default: [1, 2] }, "default"],
    ["three ends", { operator: "between", default: [1, 2, 3] }, "default"],
    ["yes for a number", { default: true }, "default"],
    ["a period that names none", { type: "date-range", default: "January" }, "default"],
    ["a day that does not exist", { type: "date", default: "2026-02-30" }, "default"],
    ["two answers", { type: "boolean", default: ["true", "false"] }, "default"],
    ["one number in two spellings", { values: list("1.00", 2, 1) }, "values.options.2.value"],
    [
      "one number beyond a double in two spellings",
      { values: list("9.007199254740993e15", "9007199254740993") },
      "values.options.1.value",
    ],
    [
      "one yes twice",
      { type: "boolean", values: list("true", "false", "true") },
      "values.options.2.value",
    ],
    ["a word in a list of numbers", { values: list(1, "abc") }, "values.options.1.value"],
  ])("refuses %s at its field", (_, settings, at) => {
    const refused = refusal(settings);
    expect(refused?.at).toBe(at);
    expect(refused?.message).toContain("Amount");
  });

  it.each<[string, Partial<Parameter>]>([
    ["a default as an exponent", { default: "9.007199254740993e15" }],
    ["one end of a range", { operator: "between", default: 10 }],
    ["a period as the address spells it", { type: "date-range", default: "2025-01-01~2025-01-31" }],
    ["a period named with equals", { type: "date-range", operator: "equals" }],
    ["yes or no that is not", { type: "boolean", operator: "not-equals", default: "true" }],
    ["one answer in a list", { type: "boolean", default: ["true"] }],
    ["a cleared default", { default: "" }],
    ["neighbors a double would merge", { values: list("9007199254740992", "9007199254740993") }],
    ["text that differs in its blanks", { type: "text", values: list("Paid", " Paid") }],
    // The screen leaves it there when the condition changes from Equal to.
    ["several values allowed under More than", { operator: "greater-than", multiple: true }],
  ])("takes %s", (_, settings) => {
    expect(refusal(settings)).toBeNull();
  });
});

describe("reading a filter's value", () => {
  it("reads a list of one as the one a filter takes, and drops blanks", () => {
    expect(readParameterValue({ type: "boolean" }, ["true"])).toBe(true);
    expect(readParameterValue({ type: "number", multiple: true }, ["", "2e3", " "])).toEqual([
      "2000",
    ]);
    expect(readParameterValue({ type: "number" }, ["", "7"])).toEqual(["7"]);
    expect(readParameterValue({ type: "text", multiple: true }, [])).toEqual([]);
    expect(readParameterValue({ type: "text" }, "")).toBeNull();
  });
  it("reads an open end left blank as open, and a period without ends as none", () => {
    const from = { type: "absolute", from: "2026-01-01", to: "" };
    expect(readParameterValue({ type: "date-range" }, from)).toEqual({ ...from, to: null });
    expect(readParameterValue({ type: "date-range" }, "~")).toBeUndefined();
  });
});
