import type { ResolvedExpr } from "@novi/query";
import { roundDigits } from "../compile/functions.ts";
import type { CallContext, Compiled, FunctionWriter } from "../dialect.ts";
import { raw, type Sql, sql } from "../sql.ts";

/**
 * Exact decimals on an engine whose decimal arithmetic can lose digits
 * without an error (MySQL, MariaDB, SQL Server): each gives a result a type
 * worked out from the digits its operands are declared with, and rounds or
 * cuts what the type cannot hold. So the dialect works out the digits each
 * result needs (`Digits`), from a column's type, a constant's value, or its
 * own earlier results, and refuses before it runs a calculation the engine
 * would not compute exactly, with a message a person can act on. What each
 * engine computes exactly is its own to say (`DecimalRules`).
 */

/** How many digits an exact number may have, and how many of them follow the point. */
export interface Digits {
  precision: number;
  scale: number;
}

/** What one engine's decimal arithmetic computes exactly. */
export interface DecimalRules {
  /** The engine, as its refusals name it. */
  engine: string;
  /** The digits of a type as the engine names it, where it is an exact number. */
  typeDigits(type: string): Digits | null;
  /** The most digits a whole number computed there has. */
  anyWhole: Digits;
  /** The digits of a product, one factor after another; null where the engine would not keep them all. */
  product(digits: readonly Digits[]): Digits | null;
  /** The digits of a sum or a difference, one term after another; null likewise. */
  sum(digits: readonly Digits[]): Digits | null;
  /** The digits of a column's total over as many rows as a table may hold; null likewise. */
  total(digits: Digits): Digits | null;
  /**
   * The most digits one type holds, where a choice between values (`case`,
   * `coalesce`) takes one type for them all and would round those with
   * more places: a choice that needs more is refused. Absent where a
   * choice keeps every value's digits.
   */
  most?: number | undefined;
}

/** The digits of a constant's text or number. */
function literalDigits(value: string | number): Digits | null {
  const text =
    typeof value === "number" ? (Number.isInteger(value) ? BigInt(value).toString() : null) : value;
  if (text === null) return null;
  const match = /^[-+]?(\d*)(?:\.(\d*))?$/.exec(text.trim());
  if (match === null) return null;
  const whole = (match[1] ?? "").replace(/^0+/, "").length;
  const scale = (match[2] ?? "").length;
  return { precision: Math.max(1, whole) + scale, scale };
}

/** What is known of an exact operand's digits; null where it is not exact or not known. */
function digitsOf(value: Compiled, rules: DecimalRules): Digits | null {
  if (value.type !== "integer" && value.type !== "decimal") return null;
  if (value.digits !== undefined) return value.digits;
  const literal = value.literal?.value;
  if (
    typeof literal === "number" ||
    (typeof literal === "string" && value.literal?.as === "number")
  ) {
    return literalDigits(literal);
  }
  const typed = value.databaseType === undefined ? null : rules.typeDigits(value.databaseType);
  if (typed !== null) return typed;
  // Whole-number arithmetic is done in 64 bits, and fails past them.
  return value.type === "integer" ? rules.anyWhole : null;
}

/** `value` as a decimal of `digits`, which hold every value it can have. */
const castTo = (value: Sql, digits: Digits): Sql =>
  sql`CAST(${value} AS DECIMAL(${raw(String(digits.precision))}, ${raw(String(digits.scale))}))`;

/**
 * An operand as the engine should count its digits: one whose digits the
 * dialect worked out is cast to them; a column, a constant (bound with its
 * own digits), and a whole number the engine computed are as they are.
 */
const declared = (value: Compiled): Compiled =>
  value.digits === undefined ? value : { ...value, sql: castTo(value.sql, value.digits) };

/** `context` with its arguments as the engine should count their digits. */
const declaredArgs = (context: CallContext): CallContext => ({
  ...context,
  args: context.args.map(declared),
});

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

/** Names joined as a person lists them: “A”, “A and B”, “A, B, and C”. */
function listed(names: readonly string[]): string {
  const quoted = names.map((name) => `“${name}”`);
  if (quoted.length <= 2) return quoted.join(" and ");
  return `${quoted.slice(0, -1).join(", ")}, and ${quoted.at(-1)}`;
}

/**
 * Why a product, sum, or total of decimals is refused: not a value but the
 * digits the columns are declared with, which together pass what the
 * engine computes exactly; and what a person can do about it.
 */
function tooManyDigits(engine: string, verb: string, context: CallContext): string {
  const names = namesIn(context.call.args);
  const what = names.length === 0 ? "these numbers" : listed(names);
  return `${engine} cannot ${verb} ${what} exactly: together they are declared with more digits than it computes exactly. ${verb === "total" ? "Ask an administrator for a column type with fewer digits" : `${verb[0]?.toUpperCase()}${verb.slice(1)} fewer of them in one step, or ask an administrator for column types with fewer digits`}, or use “As a number” on one of them to compute approximately.`;
}

const WIDTH_UNKNOWN =
  "The database did not say how many digits these numbers have, so Novi does not compute with them here: the database could round the result without saying so.";

/** The functions `exactDecimals` holds to an engine's rules. */
type ExactName =
  | "*"
  | "+"
  | "-"
  | "sum"
  | "abs"
  | "min"
  | "max"
  | "round"
  | "floor"
  | "ceil"
  | "coalesce"
  | "case";

/** The digits of the first argument, where it is a decimal: an absolute value, a least, a greatest. */
const decimalOperand = (context: CallContext, rules: DecimalRules): Digits | null => {
  const value = context.args[0];
  return value?.type === "decimal" ? digitsOf(value, rules) : null;
};

/**
 * The digits of a decimal rounded to `places` after the point (none for
 * a whole number, negative for tens): one more whole digit, for a carry,
 * where it loses places; as it is where it keeps them all.
 */
export const roundedDigits = (digits: Digits, places: number): Digits => {
  if (places >= digits.scale) return digits;
  const scale = Math.max(0, places);
  return { precision: digits.precision - digits.scale + 1 + scale, scale };
};

/** The digits of the value a choice gives: the most whole digits and places of its values. */
const widest = (values: readonly Compiled[], rules: DecimalRules): Digits | null => {
  let whole = 0;
  let scale = 0;
  for (const value of values) {
    // A missing value (`NULL`) has no type of its own.
    if (value.type === "unknown") continue;
    const digits = digitsOf(value, rules);
    if (digits === null) return null;
    whole = Math.max(whole, digits.precision - digits.scale);
    scale = Math.max(scale, digits.scale);
  }
  return { precision: Math.max(1, whole + scale), scale };
};

/** The values a `case` chooses between: they follow its conditions, and the last stands alone when there is one. */
const choices = (context: CallContext): Compiled[] =>
  context.call.fn.name !== "case"
    ? context.args
    : context.args.filter(
        (_, index) => index % 2 === 1 || (index === context.args.length - 1 && index % 2 === 0),
      );

/**
 * The dialect's own writers of the functions that compute or give an exact
 * number, held to what its engine computes exactly:
 *
 * - `*`, `+`, `-`, and `sum` of decimals are refused where the engine would
 *   not keep every digit. Negation, whole-number arithmetic (which fails
 *   past 64 bits), and doubles are the dialect's own.
 * - The others carry the digits of what they give, so a product or a sum of
 *   it is held to the rules: without them its digits are not known and it is
 *   refused.
 */
export function exactDecimals(
  writers: Record<ExactName, FunctionWriter>,
  rules: DecimalRules,
): Record<ExactName, FunctionWriter> {
  const refuse = (verb: string, context: CallContext) =>
    context.unsupported(tooManyDigits(rules.engine, verb, context));
  const operands = (context: CallContext): Digits[] | null => {
    const digits = context.args.map((value) => digitsOf(value, rules));
    return digits.some((each) => each === null) ? null : (digits as Digits[]);
  };
  const sum =
    (writer: FunctionWriter): FunctionWriter =>
    (context) => {
      if (context.call.type !== "decimal") return writer(context);
      // A negation has its operand's digits.
      if (context.args.length < 2) {
        const own = digitsOf(context.args[0] as Compiled, rules);
        return own === null ? writer(context) : { ...writer(context), digits: own };
      }
      const digits = operands(context);
      if (digits === null) return context.unsupported(WIDTH_UNKNOWN);
      const needed = rules.sum(digits);
      if (needed === null) {
        return refuse(context.call.fn.name === "-" ? "subtract" : "add", context);
      }
      return { ...writer(declaredArgs(context)), digits: needed };
    };
  /** `writer` with its result's digits, where it is an exact number and they are known. */
  const tagged =
    (writer: FunctionWriter, digits: (context: CallContext) => Digits | null): FunctionWriter =>
    (context) => {
      const written = writer(context);
      if (written.type !== "decimal" && written.type !== "integer") return written;
      const known = digits(context);
      return known === null ? written : { ...written, digits: known };
    };
  const operand = (context: CallContext) => decimalOperand(context, rules);
  const whole = (context: CallContext): Digits | null => {
    const digits = operand(context);
    return digits === null ? null : roundedDigits(digits, 0);
  };
  const choice =
    (writer: FunctionWriter): FunctionWriter =>
    (context) => {
      const digits =
        context.call.type === "decimal" || context.call.type === "integer"
          ? widest(choices(context), rules)
          : null;
      if (digits !== null && rules.most !== undefined && digits.precision > rules.most) {
        return refuse("choose between", context);
      }
      return tagged(writer, () => digits)(context);
    };
  return {
    "*": (context) => {
      if (context.call.type !== "decimal") return writers["*"](context);
      const digits = operands(context);
      if (digits === null) return context.unsupported(WIDTH_UNKNOWN);
      const needed = rules.product(digits);
      if (needed === null) return refuse("multiply", context);
      return { ...writers["*"](declaredArgs(context)), digits: needed };
    },
    "+": sum(writers["+"]),
    "-": sum(writers["-"]),
    sum: (context) => {
      const value = context.args[0];
      if (value === undefined || value.type !== "decimal") return writers.sum(context);
      const digits = digitsOf(value, rules);
      if (digits === null) return context.unsupported(WIDTH_UNKNOWN);
      const needed = rules.total(digits);
      if (needed === null) return refuse("total", context);
      return { ...writers.sum(declaredArgs(context)), digits: needed };
    },
    abs: tagged(writers.abs, operand),
    min: tagged(writers.min, operand),
    max: tagged(writers.max, operand),
    floor: tagged(writers.floor, whole),
    ceil: tagged(writers.ceil, whole),
    round: tagged(writers.round, (context) => {
      const digits = operand(context);
      return digits === null ? null : roundedDigits(digits, roundDigits(context));
    }),
    coalesce: choice(writers.coalesce),
    case: choice(writers.case),
  };
}
