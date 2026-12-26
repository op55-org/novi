import { typeRefusal } from "../type-words.ts";
import { familyOf } from "../types.ts";
import { argAt, define, onText, param } from "./define.ts";
import type { CallInfo, FunctionDef, OperatorInfo } from "./registry.ts";

/** Comparisons and tests for missing values: the filter operators of every column type. */

const ALL_FAMILIES = ["number", "string", "temporal", "boolean"] as const;
/** Families the builder offers order comparisons for (text can be compared, but people rarely mean to). */
const ORDERED_FAMILIES = ["number", "temporal"] as const;

/** Equality needs values the database can compare: not JSON or bytes. */
const comparable =
  (displayName: string) =>
  ({ args: [value] }: CallInfo): string | undefined =>
    value && familyOf(value.type) === "other" && value.type !== "time"
      ? typeRefusal(displayName, "a number, text, a time, or a condition", value)
      : undefined;

function comparison(
  name: string,
  displayName: string,
  symbol: string,
  label: string,
  temporalLabel: string,
  listedAt?: OperatorInfo["listedAt"],
): FunctionDef {
  return define({
    name,
    category: "comparison",
    displayName,
    description: `Whether the first value ${label} the second; false when either is missing.`,
    params: [param("value", "ordered"), param("other", "same")],
    returns: "boolean",
    valueArguments: "none",
    missing: "never",
    neverFails: true,
    takesBlankTimes: true,
    operator: { families: ORDERED_FAMILIES, label, temporalLabel, values: "one", listedAt },
    textRules: onText("text-order"),
    timeDetail: "constants",
    format: ([a, b]) => `${a} ${symbol} ${b}`,
    infix: true,
  });
}

export const COMPARISON_FUNCTIONS: FunctionDef[] = [
  define({
    name: "=",
    category: "comparison",
    displayName: "Is",
    description:
      "Whether two values are equal; false when either is missing. Equal to the missing value means is missing.",
    params: [param("value", "any"), param("other", "same")],
    returns: "boolean",
    valueArguments: "none",
    missing: "never",
    neverFails: true,
    takesBlankTimes: true,
    check: comparable("Is"),
    operator: {
      families: ALL_FAMILIES,
      label: "is",
      temporalLabel: "is on",
      values: "one",
      listedAt: { number: 4, boolean: 1 },
    },
    textRules: onText("text-equality"),
    timeDetail: "constants",
    format: ([a, b]) => `${a} = ${b}`,
    infix: true,
  }),
  define({
    name: "!=",
    category: "comparison",
    displayName: "Is not",
    description:
      "Whether two values differ; true when either is missing. Not equal to the missing value means is not missing.",
    params: [param("value", "any"), param("other", "same")],
    returns: "boolean",
    valueArguments: "none",
    missing: "never",
    neverFails: true,
    takesBlankTimes: true,
    check: comparable("Is not"),
    operator: {
      families: ALL_FAMILIES,
      label: "is not",
      temporalLabel: "is not on",
      values: "one",
    },
    textRules: onText("text-equality"),
    timeDetail: "constants",
    format: ([a, b]) => `${a} ≠ ${b}`,
    infix: true,
  }),
  comparison("<", "Less than", "<", "is less than", "is before"),
  comparison("<=", "At most", "≤", "is at most", "is on or before", { number: 3 }),
  comparison(">", "Greater than", ">", "is more than", "is after"),
  comparison(">=", "At least", "≥", "is at least", "is on or after", { number: 2 }),
  define({
    name: "between",
    category: "comparison",
    displayName: "Between",
    description:
      "Whether a value lies between two others, both included; false when any is missing.",
    params: [param("value", "ordered"), param("low", "same"), param("high", "same")],
    returns: "boolean",
    valueArguments: "none",
    missing: "never",
    neverFails: true,
    takesBlankTimes: true,
    operator: {
      families: ORDERED_FAMILIES,
      label: "is between",
      values: "two",
      listedAt: { number: 1 },
    },
    expand: (call, build) => {
      const [value, low, high] = [argAt(call, 0), argAt(call, 1), argAt(call, 2)];
      return build.call("and", [build.call(">=", [value, low]), build.call("<=", [value, high])]);
    },
    expandsTo: ["and", ">=", "<="],
    textRules: onText("text-order"),
    timeDetail: "constants",
    format: ([a, low, high]) => `${a} between ${low} and ${high}`,
  }),
  define({
    name: "in",
    category: "comparison",
    displayName: "Is one of",
    description:
      "Whether a value equals one of a list; a missing value matches only the missing value in the list. With an empty list, no row matches.",
    params: [param("value", "any"), param("values", "same", { variadic: true })],
    returns: "boolean",
    valueArguments: "none",
    missing: "never",
    neverFails: true,
    takesBlankTimes: true,
    check: comparable("Is one of"),
    operator: {
      families: ALL_FAMILIES,
      label: "is one of",
      values: "list",
      listedAt: { string: 1 },
    },
    textRules: onText("text-equality"),
    timeDetail: "constants",
    format: ([a, ...values]) => `${a} in (${values.join(", ")})`,
  }),
  define({
    name: "not-in",
    category: "comparison",
    displayName: "Is none of",
    description:
      "Whether a value equals none of a list; a missing value does, unless the list holds the missing value. With an empty list, every row matches.",
    params: [param("value", "any"), param("values", "same", { variadic: true })],
    returns: "boolean",
    valueArguments: "none",
    missing: "never",
    neverFails: true,
    takesBlankTimes: true,
    check: comparable("Is none of"),
    operator: {
      families: ALL_FAMILIES,
      label: "is none of",
      values: "list",
      listedAt: { string: 2 },
    },
    expand: (call, build) => build.call("not", [build.call("in", call.args)]),
    expandsTo: ["not", "in"],
    textRules: onText("text-equality"),
    timeDetail: "constants",
    format: ([a, ...values]) => `${a} not in (${values.join(", ")})`,
  }),
  define({
    name: "is-null",
    presence: true,
    category: "comparison",
    displayName: "Is missing",
    description: "Whether a value is missing.",
    params: [param("value", "any")],
    returns: "boolean",
    valueArguments: "none",
    missing: "never",
    neverFails: true,
    operator: { families: ALL_FAMILIES, label: "is missing", values: "none" },
    textRules: onText(),
    timeDetail: "presence",
    format: ([a]) => `${a} is missing`,
  }),
  define({
    name: "not-null",
    presence: true,
    category: "comparison",
    displayName: "Is not missing",
    description: "Whether a value is present.",
    params: [param("value", "any")],
    returns: "boolean",
    valueArguments: "none",
    missing: "never",
    neverFails: true,
    operator: { families: ALL_FAMILIES, label: "is not missing", values: "none" },
    textRules: onText(),
    timeDetail: "presence",
    format: ([a]) => `${a} is not missing`,
  }),
  define({
    name: "is-empty",
    category: "comparison",
    displayName: "Is empty",
    description: "Whether text is missing or has no characters.",
    params: [param("value", "string")],
    returns: "boolean",
    valueArguments: "none",
    missing: "never",
    neverFails: true,
    operator: { families: ["string"], label: "is empty", values: "none" },
    expand: (call, build) => {
      const value = argAt(call, 0);
      return build.call("or", [
        build.call("is-null", [value]),
        build.call("=", [value, build.literal("")]),
      ]);
    },
    expandsTo: ["or", "is-null", "="],
    textRules: onText("text-equality"),
    timeDetail: "presence",
    format: ([a]) => `${a} is empty`,
  }),
  define({
    name: "not-empty",
    category: "comparison",
    displayName: "Is not empty",
    description: "Whether text is present and has at least one character.",
    params: [param("value", "string")],
    returns: "boolean",
    valueArguments: "none",
    missing: "never",
    neverFails: true,
    operator: { families: ["string"], label: "is not empty", values: "none" },
    expand: (call, build) => {
      const value = argAt(call, 0);
      return build.call("and", [
        build.call("not-null", [value]),
        build.call("!=", [value, build.literal("")]),
      ]);
    },
    expandsTo: ["and", "not-null", "!="],
    textRules: onText("text-equality"),
    timeDetail: "presence",
    format: ([a]) => `${a} is not empty`,
  }),
];

export const LOGIC_FUNCTIONS: FunctionDef[] = [
  define({
    name: "and",
    category: "logic",
    displayName: "And",
    description: "Whether every condition holds.",
    params: [param("conditions", "boolean", { variadic: true, minRepeat: 1 })],
    returns: "boolean",
    valueArguments: "none",
    missing: "never",
    neverFails: true,
    conditionArguments: "all",
    format: (args) => args.join(" and "),
    infix: true,
  }),
  define({
    name: "or",
    category: "logic",
    displayName: "Or",
    description: "Whether any condition holds.",
    params: [param("conditions", "boolean", { variadic: true, minRepeat: 1 })],
    returns: "boolean",
    valueArguments: "none",
    missing: "never",
    neverFails: true,
    conditionArguments: "all",
    format: (args) => args.join(" or "),
    infix: true,
  }),
  define({
    name: "not",
    category: "logic",
    displayName: "Not",
    description: "Whether a condition does not hold: true where it is false or missing.",
    params: [param("condition", "boolean")],
    returns: "boolean",
    valueArguments: "none",
    missing: "never",
    neverFails: true,
    conditionArguments: "all",
    format: ([a]) => `not ${a}`,
  }),
];
