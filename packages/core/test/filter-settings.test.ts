import { describe, expect, it } from "vitest";
import { ROOT_COLLECTION_ID } from "../src/api/collections.ts";
import { dashboardRoutes } from "../src/api/index.ts";
import { numberValue, parameterItemKey, readParameterValue } from "../src/parameter-input.ts";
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
    ["more digits than databases hold", { default: "1.23456789012345678901e40" }, "default"],
    ["a fraction no digits hold", { default: "1.23456789012345678901e-30" }, "default"],
    ["a number past any double", { default: "1e400" }, "default"],
    ["a number too small for any double", { default: "1e-400" }, "default"],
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
    ["a default only an exponent writes", { default: "1e300" }],
    [
      "a default that is a double to its last digit",
      { default: "3.63797880709171295166015625e-12" },
    ],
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

describe("reading a number", () => {
  it.each<[string, string, string | number | undefined]>([
    ["digits as they are written", " 1.50 ", "1.50"],
    ["the digits of a whole number", "9.007199254740993e15", "9007199254740993"],
    ["a whole number past a double's digits", "1e23", "100000000000000000000000"],
    ["a fraction that is written back so", "1.5e-7", 1.5e-7],
    ["a fraction a double is, 37 places long", "7.2759576141834259033203125e-12", 2 ** -37],
    ["a fraction a double is, past 38 digits", "3.63797880709171295166015625e-12", 2 ** -38],
    ["all 105 digits of a fraction a double is", `${5n ** 150n}e-150`, 2 ** -150],
    ["all 751 digits of the smallest double", `${5n ** 1074n}e-1074`, 5e-324],
    ["all 767 digits of a double", `${(2n ** 52n - 1n) * 5n ** 1074n}e-1074`, 2 ** -1022 - 5e-324],
    ["the same below zero", "-3.63797880709171295166015625e-12", -(2 ** -38)],
    ["a power of ten past 38 digits", "1e300", 1e300],
    [
      "the digits of a fraction a double would round",
      "1.2345678901234567891e-5",
      "0.000012345678901234567891",
    ],
    ["none past 38 digits a double would round", "3.63797880709171295166015626e-12", undefined],
    ["none a double is only to a hundred digits", (2 ** -150).toPrecision(100), undefined],
    ["none a double is but for its last digit", `${5n ** 1074n + 1n}e-1074`, undefined],
    ["none past every double", "1e400", undefined],
    ["none too small for a double", "1e-400", undefined],
    ["zero, whatever its exponent", "0e-999", "0"],
    ["no word", "e", undefined],
  ])("reads %s", (_, text, read) => {
    expect(numberValue(text)).toBe(read);
  });

  it("tells a choice from another however each is spelled, as it is read", () => {
    const text = "7.2759576141834259033203125e-12";
    expect(parameterItemKey("number", text)).toBe(parameterItemKey("number", 2 ** -37));
    expect(parameterItemKey("number", "1e300")).toBe(parameterItemKey("number", 1e300));
    expect(parameterItemKey("number", "1.5e-7")).toBe(parameterItemKey("number", "0.00000015"));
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
