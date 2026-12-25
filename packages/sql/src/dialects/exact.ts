import type { ResolvedExpr } from "@novi/query";
import { roundDigits } from "../compile/functions.ts";
import type { CallContext, Compiled, FunctionWriter } from "../dialect.ts";

/**
 * Exact numbers on engines whose decimals hold a bounded number of digits
 * and round a result that needs more without an error: what a dialect
 * works out of a value's digits, so it computes only what the engine
 * computes exactly, and what a person is told of the rest.
 */

/** How many digits an exact number may have, and how many of them follow the point. */
export interface Digits {
  precision: number;
  scale: number;
}

/** The digits of a constant's text or number. */
export function literalDigits(value: string | number): Digits | null {
  const text =
    typeof value === "number" ? (Number.isInteger(value) ? BigInt(value).toString() : null) : value;
  if (text === null) return null;
  const match = /^[-+]?(\d*)(?:\.(\d*))?$/.exec(text.trim());
  if (match === null) return null;
  const whole = (match[1] ?? "").replace(/^0+/, "").length;
  const scale = (match[2] ?? "").length;
  return { precision: Math.max(1, whole) + scale, scale };
}

/** How a person names what an operand reads: its columns and custom columns, in order, once each. */
function namesIn(exprs: readonly ResolvedExpr[]): string[] {
  const names: string[] = [];
  const visit = (expr: ResolvedExpr) => {
    if (expr.kind === "column") {
      const { prefix, displayName } = expr.column;
      names.push(prefix === undefined ? displayName : `${prefix} → ${displayName}`);
    } else if (expr.kind === "custom") names.push(expr.name);
    else if (expr.kind === "call") expr.args.forEach(visit);
  };
  exprs.forEach(visit);
  return [...new Set(names)];
}

/** What expressions read, as a person lists it: “A”, “A” and “B”, “A”, “B”, and “C”; empty where they read nothing. */
export function namesOf(exprs: readonly ResolvedExpr[]): string {
  const quoted = namesIn(exprs).map((name) => `“${name}”`);
  if (quoted.length <= 2) return quoted.join(" and ");
  return `${quoted.slice(0, -1).join(", ")}, and ${quoted.at(-1)}`;
}

/**
 * Why a product, sum, or total of decimals is refused: not a value but the
 * digits the columns are declared with, which together pass what the
 * server computes exactly; and what a person can do about it.
 */
export function tooManyDigits(engine: string, verb: string, context: CallContext): string {
  const what = namesOf(context.call.args) || "these numbers";
  return `${engine} cannot ${verb} ${what} exactly: together they are declared with more digits than it computes exactly. ${verb === "total" ? "Ask an administrator for a column type with fewer digits" : `${verb[0]?.toUpperCase()}${verb.slice(1)} fewer of them in one step, or ask an administrator for column types with fewer digits`}, or use “As a number” on one of them to compute approximately.`;
}

/** Why an exact number whose type was not reported in full is not computed with. */
export const WIDTH_UNKNOWN =
  "The database did not say how many digits these numbers have, so Novi does not compute with them here: the database could round the result without saying so.";

/** `writer` with its result's digits, where it is an exact number and they are known. */
const tagged =
  (writer: FunctionWriter, digits: (context: CallContext) => Digits | null): FunctionWriter =>
  (context) => {
    const written = writer(context);
    if (written.type !== "decimal" && written.type !== "integer") return written;
    const known = digits(context);
    return known === null ? written : { ...written, digits: known };
  };

/**
 * The digits of a decimal rounded to `places` after the point (none for
 * a whole number, negative for tens): one more whole digit, for a carry,
 * where it loses places; as it is where it keeps them all.
 */
export const rounded = (digits: Digits, places: number): Digits => {
  if (places >= digits.scale) return digits;
  const scale = Math.max(0, places);
  return { precision: digits.precision - digits.scale + 1 + scale, scale };
};

/** What is known of an exact number's digits on an engine; null where it is not exact, or not known. */
export type DigitsOf = (value: Compiled) => Digits | null;

/** The digits of the value a choice gives: the most whole digits and places of its values. */
const widest = (values: readonly Compiled[], digitsOf: DigitsOf): Digits | null => {
  let whole = 0;
  let scale = 0;
  for (const value of values) {
    // A missing value (`NULL`) has no type of its own.
    if (value.type === "unknown") continue;
    const digits = digitsOf(value);
    if (digits === null) return null;
    whole = Math.max(whole, digits.precision - digits.scale);
    scale = Math.max(scale, digits.scale);
  }
  return { precision: Math.max(1, whole + scale), scale };
};

/**
 * An engine's writers of the functions that give one of their decimals, or
 * a whole number of one, with the digits of what they give, so arithmetic
 * on it is held to the engine's rule as a column's is: without them its
 * digits are not known. `digitsOf` is what the dialect knows of a value's.
 */
export function exactResults(
  writers: Record<
    "abs" | "min" | "max" | "round" | "floor" | "ceil" | "coalesce" | "case",
    FunctionWriter
  >,
  digitsOf: DigitsOf,
): Record<string, FunctionWriter> {
  /** The first argument's, where it is a decimal: an absolute value, a least, a greatest. */
  const decimalOperand = (context: CallContext): Digits | null => {
    const value = context.args[0];
    return value?.type === "decimal" ? digitsOf(value) : null;
  };
  const whole = (context: CallContext): Digits | null => {
    const digits = decimalOperand(context);
    return digits === null ? null : rounded(digits, 0);
  };
  return {
    abs: tagged(writers.abs, decimalOperand),
    min: tagged(writers.min, decimalOperand),
    max: tagged(writers.max, decimalOperand),
    floor: tagged(writers.floor, whole),
    ceil: tagged(writers.ceil, whole),
    round: tagged(writers.round, (context) => {
      const digits = decimalOperand(context);
      return digits === null ? null : rounded(digits, roundDigits(context));
    }),
    coalesce: tagged(writers.coalesce, (context) => widest(context.args, digitsOf)),
    // A case's values follow its conditions, and the last stands alone when there is one.
    case: tagged(writers.case, (context) =>
      widest(
        context.args.filter(
          (_, index) => index % 2 === 1 || (index === context.args.length - 1 && index % 2 === 0),
        ),
        digitsOf,
      ),
    ),
  };
}
