import type { BaseType } from "@novi/core";
import type { ResolvedExpr } from "../resolved.ts";
import { mixedTypes, typeRefusal, valueIs } from "../type-words.ts";
import { commonType, familyOf } from "../types.ts";
import { commonOf, define, firstType, options, param } from "./define.ts";
import type { CallInfo, FunctionDef } from "./registry.ts";

/** Text, arithmetic, conditional, and cast functions. */

function textMatch(name: string, displayName: string, label: string): FunctionDef {
  return define({
    name,
    category: "text",
    displayName,
    description: `Whether text ${label} the given text; false when either is missing. Case does not matter (Unicode simple case folding) unless \`caseSensitive\` is set.`,
    params: [param("text", "string"), param("pattern", "string")],
    options: options.textMatch,
    returns: "boolean",
    valueArguments: "none",
    missing: "never",
    operator: { families: ["string"], label, values: "one" },
    format: ([a, b]) => `${a} ${label} ${b}`,
  });
}

export const TEXT_FUNCTIONS: FunctionDef[] = [
  textMatch("contains", "Contains", "contains"),
  textMatch("starts-with", "Starts with", "starts with"),
  textMatch("ends-with", "Ends with", "ends with"),
  define({
    name: "concat",
    category: "text",
    displayName: "Combine text",
    description: "Joins values as text. A missing value counts as empty text.",
    params: [param("values", "any", { variadic: true, minRepeat: 1 })],
    returns: "string",
    missing: "never",
    format: (args) => args.join(" + "),
  }),
  define({
    name: "lower",
    category: "text",
    displayName: "Lowercase",
    params: [param("text", "string")],
    returns: "string",
    format: ([a]) => `lowercase ${a}`,
  }),
  define({
    name: "upper",
    category: "text",
    displayName: "Uppercase",
    params: [param("text", "string")],
    returns: "string",
    format: ([a]) => `uppercase ${a}`,
  }),
  define({
    name: "trim",
    category: "text",
    displayName: "Trim",
    description: "Text without spaces at either end.",
    params: [param("text", "string")],
    returns: "string",
    format: ([a]) => `trimmed ${a}`,
  }),
  define({
    name: "length",
    category: "text",
    displayName: "Length",
    description: "The number of characters in text.",
    params: [param("text", "string")],
    returns: "integer",
    format: ([a]) => `length of ${a}`,
  }),
  define({
    name: "substring",
    category: "text",
    displayName: "Part of text",
    description: "The characters from `start` (counting from 1), `length` of them or to the end.",
    params: [
      param("text", "string"),
      param("start", "number"),
      param("length", "number", { optional: true }),
    ],
    returns: "string",
    check: (call) =>
      positiveInteger(call, 1, "The start") ?? nonNegativeInteger(call, 2, "The length"),
    format: ([a, start, length]) =>
      length === undefined ? `${a} from ${start}` : `${length} characters of ${a} from ${start}`,
  }),
  define({
    name: "replace",
    category: "text",
    displayName: "Replace",
    description: "Text with every occurrence of one piece replaced by another.",
    params: [param("text", "string"), param("find", "string"), param("replacement", "string")],
    returns: "string",
    format: ([a, find, by]) => `${a} with ${find} replaced by ${by}`,
  }),
];

function literalNumber(call: CallInfo, index: number): number | undefined {
  const arg = call.args[index];
  return arg?.kind === "literal" && typeof arg.value === "number" ? arg.value : undefined;
}

function positiveInteger(call: CallInfo, index: number, what: string): string | undefined {
  const value = literalNumber(call, index);
  return value !== undefined && (!Number.isInteger(value) || value < 1)
    ? `${what} must be a whole number from 1.`
    : undefined;
}

function nonNegativeInteger(call: CallInfo, index: number, what: string): string | undefined {
  const value = literalNumber(call, index);
  return value !== undefined && (!Number.isInteger(value) || value < 0)
    ? `${what} must be a whole number.`
    : undefined;
}

function arithmetic(
  name: string,
  displayName: string,
  symbol: string,
  variadic: boolean,
): FunctionDef {
  return define({
    name,
    category: "math",
    displayName,
    params: variadic
      ? [param("values", "number", { variadic: true, minRepeat: 2 })]
      : [param("value", "number"), param("other", "number")],
    returns: (call) => {
      const type = commonOf(
        call,
        call.args.map((_, index) => index),
      );
      return type === "unknown" ? "float" : type;
    },
    format: (args) => args.join(` ${symbol} `),
  });
}

const mathFunction = (
  name: string,
  displayName: string,
  description: string,
  returns: FunctionDef["returns"],
): FunctionDef =>
  define({
    name,
    category: "math",
    displayName,
    description,
    params: [param("value", "number")],
    returns,
    format: ([a]) => `${displayName.toLowerCase()} of ${a}`,
  });

export const MATH_FUNCTIONS: FunctionDef[] = [
  arithmetic("+", "Add", "+", true),
  define({
    name: "-",
    category: "math",
    displayName: "Subtract",
    description: "The first number minus the second; with one, the number negated.",
    params: [param("value", "number"), param("other", "number", { optional: true })],
    returns: (call) => {
      const type = commonOf(call, [0, 1]);
      return type === "unknown" ? "float" : type;
    },
    format: (args) => (args.length === 1 ? `-${args[0]}` : args.join(" − ")),
  }),
  arithmetic("*", "Multiply", "×", true),
  define({
    name: "/",
    category: "math",
    displayName: "Divide",
    description: "True division; missing when dividing by zero.",
    params: [param("value", "number"), param("divisor", "number")],
    returns: "float",
    format: ([a, b]) => `${a} ÷ ${b}`,
  }),
  mathFunction("abs", "Absolute value", "The number without its sign.", "same"),
  define({
    name: "round",
    category: "math",
    displayName: "Round",
    description:
      "The number rounded to `digits` decimal places (none by default), halves away from zero.",
    params: [
      param("value", "number"),
      param("digits", "number", { optional: true, literal: true }),
    ],
    // A whole number rounded to any digits is a whole number; a decimal keeps its kind.
    returns: (call) => {
      if (call.args.length === 1) return "integer";
      const type = firstType(call);
      return type === "decimal" || type === "integer" ? type : "float";
    },
    check: (call) => {
      const digits = literalNumber(call, 1);
      return digits !== undefined && (!Number.isInteger(digits) || digits < -10 || digits > 10)
        ? "Round to a whole number of digits from -10 to 10."
        : undefined;
    },
    format: ([a, digits]) =>
      digits === undefined ? `rounded ${a}` : `${a} rounded to ${digits} digits`,
  }),
  mathFunction("floor", "Round down", "The largest whole number not above the number.", "integer"),
  mathFunction("ceil", "Round up", "The smallest whole number not below the number.", "integer"),
  define({
    name: "power",
    category: "math",
    displayName: "Power",
    description: "A number raised to a power; missing where the result is not a real number.",
    params: [param("base", "number"), param("exponent", "number")],
    returns: "float",
    format: ([a, b]) => `${a} to the power ${b}`,
  }),
  mathFunction("sqrt", "Square root", "The square root; missing for negative numbers.", "float"),
  mathFunction(
    "log",
    "Logarithm",
    "The base-10 logarithm; missing for zero and negative numbers.",
    "float",
  ),
  mathFunction("exp", "Exponential", "e raised to the number.", "float"),
];

/** `case`: conditions and values in turn, then an optional value for when none holds. */
function checkCase(call: CallInfo): string | undefined {
  const pairs = Math.floor(call.args.length / 2);
  for (let index = 0; index < pairs; index++) {
    const condition = call.args[index * 2];
    if (condition && condition.type !== "boolean" && condition.type !== "unknown") {
      return `Value ${index * 2 + 1} of a case is where a condition goes, and ${valueIs(condition)}: write a comparison there, such as [Status] = "paid".`;
    }
  }
  let type: BaseType = "unknown";
  let first: ResolvedExpr | undefined;
  for (const index of caseValues(call)) {
    const value = call.args[index];
    if (value === undefined) continue;
    const next = commonType(type, value.type);
    if (next === undefined) return mixedTypes("Case", first ?? value, value);
    if (type === "unknown") first = value;
    type = next;
  }
  return undefined;
}

const caseValues = (call: CallInfo): number[] => {
  const indexes: number[] = [];
  for (let index = 1; index < call.args.length; index += 2) indexes.push(index);
  if (call.args.length % 2 === 1) indexes.push(call.args.length - 1);
  return indexes;
};

export const CONDITIONAL_FUNCTIONS: FunctionDef[] = [
  define({
    name: "case",
    valueArguments: ({ args }) => {
      const values: number[] = [];
      for (let i = 0; i < args.length; i += 2) {
        const test = args[i];
        if (i === args.length - 1) values.push(i);
        else if (test?.kind !== "literal") values.push(i + 1);
        else if (test.value === true) {
          values.push(i + 1);
          break;
        }
      }
      return values;
    },
    category: "conditional",
    displayName: "Case",
    description:
      "The value after the first condition that holds; the last argument, when there is an odd number, is the value when none does.",
    params: [param("conditionsAndValues", "any", { variadic: true, minRepeat: 2 })],
    returns: (call) => commonOf(call, caseValues(call)),
    missing: "described",
    check: checkCase,
    format: (args) => {
      const parts: string[] = [];
      for (let index = 0; index + 1 < args.length; index += 2) {
        parts.push(`${args[index + 1]} if ${args[index]}`);
      }
      if (args.length % 2 === 1) parts.push(`else ${args[args.length - 1]}`);
      return parts.join(", ");
    },
  }),
  define({
    name: "coalesce",
    valueArguments: ({ args }) => {
      const values: number[] = [];
      for (const [i, arg] of args.entries()) {
        if (arg.kind !== "literal") values.push(i);
        else if (arg.value !== null) break;
      }
      return values;
    },
    category: "conditional",
    displayName: "First present",
    description: "The first value that is not missing; missing when all are.",
    params: [param("values", "same", { variadic: true, minRepeat: 2 })],
    missing: "all",
    returns: (call) =>
      commonOf(
        call,
        call.args.map((_, index) => index),
      ),
    format: (args) => args.join(", else "),
  }),
];

export const CAST_FUNCTIONS: FunctionDef[] = [
  define({
    name: "to-number",
    category: "cast",
    displayName: "As a number",
    description:
      "A number, or text read as a number; missing when the text is not one. Text is read when it is digits with an optional point (or a point and digits), an optional sign before them, an optional exponent of at most three digits after (`e-5`), and spaces, tabs, or line breaks around; a number beyond the range of a double is missing.",
    params: [param("value", "any")],
    returns: "float",
    check: ({ args: [value] }) => {
      const family = familyOf(value?.type ?? "unknown");
      return !value || family === "any" || family === "string" || family === "number"
        ? undefined
        : typeRefusal("As a number", "text or a number", value);
    },
    format: ([a]) => `${a} as a number`,
  }),
  define({
    name: "to-text",
    category: "cast",
    displayName: "As text",
    description: "A value written as text, the way the database writes it.",
    params: [param("value", "any")],
    returns: "string",
    format: ([a]) => `${a} as text`,
  }),
];
