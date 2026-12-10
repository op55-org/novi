import type { ResolvedExpr } from "@novi/query";
import { roundDigits } from "../compile/functions.ts";
import type { CallContext, Compiled, FunctionWriter } from "../dialect.ts";
import { raw, type Sql, sql } from "../sql.ts";

/**
 * Decimals in MySQL and MariaDB. Both multiply decimals in nine words of
 * nine digits, counted from each operand's declared digits (a column's
 * whole digits and places, not its value's), and where a product needs
 * more words they drop words of the operands' fractions without an error:
 * `2.000000000000000000000000000001` squared in a `DECIMAL(65, 30)` is
 * `4.000000000000000000000000000002`. A result keeps at most 65 digits and
 * at most the product's places after the point (30 on MySQL, 38 on
 * MariaDB). So the dialect works out the digits each product needs
 * (`Digits`), from a column's type, a constant's value, or its own earlier
 * results, and refuses before it runs one the server cannot compute
 * exactly, with the message for a number past what the engine holds. A sum
 * or a difference is computed in words too, the larger whole part's and a
 * word for a carry beside the places', and drops places where they need
 * more (`0.9999999999` plus 65 nines loses its last place), so it is held
 * to the same nine words; and a total of a column, to them with as many
 * more whole digits as a table's rows may add. The servers count the digits
 * of the type they declare for a value, which for a computed one (a total,
 * a rounded value, a choice between values) may be more than it can hold,
 * so an operand whose digits the dialect worked out is cast to them first
 * (`declared`), and the digits the rule counts are the ones the server does.
 */

/** How many digits an exact number may have, and how many of them follow the point. */
export interface Digits {
  precision: number;
  scale: number;
}

/** Whole digits of the integer types: as many as their largest value has, signed and unsigned. */
const WHOLE: Record<string, readonly [number, number]> = {
  tinyint: [3, 3],
  smallint: [5, 5],
  mediumint: [7, 8],
  int: [10, 10],
  integer: [10, 10],
  bigint: [19, 20],
  year: [4, 4],
};

/** The most digits a whole number computed here has: a `BIGINT UNSIGNED`'s. */
const ANY_WHOLE: Digits = { precision: 20, scale: 0 };

/** The most digits any result keeps. */
const MAX_PRECISION = 65;
/** Digits in each word of the servers' decimal arithmetic, and the words a result is computed in. */
const WORD = 9;
const WORDS = 9;

const words = (digits: number): number => Math.ceil(digits / WORD);

/** The digits of a type as the server names it (`decimal(10,2) unsigned`, `int`), where it is an exact number. */
export function typeDigits(type: string): Digits | null {
  const name = type.trim().toLowerCase();
  const decimal = /^(?:decimal|numeric|dec|fixed)\s*\(\s*(\d+)\s*(?:,\s*(\d+)\s*)?\)/.exec(name);
  if (decimal !== null) {
    return { precision: Number(decimal[1]), scale: Number(decimal[2] ?? 0) };
  }
  const whole = /^(tinyint|smallint|mediumint|integer|int|bigint|year)\b/.exec(name);
  if (whole !== null) {
    const [signed, unsigned] = WHOLE[whole[1] as string] as readonly [number, number];
    return { precision: /\bunsigned\b/.test(name) ? unsigned : signed, scale: 0 };
  }
  return null;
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
export function digitsOf(value: Compiled): Digits | null {
  if (value.type !== "integer" && value.type !== "decimal") return null;
  if (value.digits !== undefined) return value.digits;
  const literal = value.literal?.value;
  if (
    typeof literal === "number" ||
    (typeof literal === "string" && value.literal?.as === "number")
  ) {
    return literalDigits(literal);
  }
  const typed = value.databaseType === undefined ? null : typeDigits(value.databaseType);
  if (typed !== null) return typed;
  // Whole-number arithmetic is done in 64 bits, and fails past them.
  return value.type === "integer" ? ANY_WHOLE : null;
}

/**
 * The digits of the product of numbers of `digits`, where the servers
 * compute it exactly: its whole digits in words, and each operand's places
 * in words of their own, within the nine words of their arithmetic, and the
 * result within 65 digits and `places` after the point. Null otherwise.
 */
export function productDigits(digits: readonly Digits[], places: number): Digits | null {
  const [first, ...rest] = digits;
  if (first === undefined) return null;
  let product = first;
  for (const each of rest) {
    const whole = product.precision - product.scale + (each.precision - each.scale);
    const scale = product.scale + each.scale;
    if (whole + scale > MAX_PRECISION || scale > places) return null;
    if (words(whole) + words(product.scale) + words(each.scale) > WORDS) return null;
    product = { precision: whole + scale, scale };
  }
  return product;
}

/** Rows a table may have, as whole digits a total may add: 15 holds 10^15 rows. */
const ROW_DIGITS = 15;

/** Whether the servers add numbers of `whole` digits before the point and `scale` after it exactly. */
const adds = (whole: number, scale: number, places: number): boolean =>
  whole + 1 + scale <= MAX_PRECISION && scale <= places && words(whole) + 1 + words(scale) <= WORDS;

/**
 * The digits of a sum or difference of numbers of `digits`, where the
 * servers compute it exactly, one term after another: the larger whole
 * part and a word for its carry, and the most places, within nine words
 * and 65 digits. Null otherwise.
 */
export function sumDigits(digits: readonly Digits[], places: number): Digits | null {
  const [first, ...rest] = digits;
  if (first === undefined) return null;
  let sum = first;
  for (const each of rest) {
    const whole = Math.max(sum.precision - sum.scale, each.precision - each.scale);
    const scale = Math.max(sum.scale, each.scale);
    if (!adds(whole, scale, places)) return null;
    sum = { precision: whole + 1 + scale, scale };
  }
  return sum;
}

/** `value` as a decimal of `digits`, which hold every value it can have. */
const castTo = (value: Sql, digits: Digits): Sql =>
  sql`CAST(${value} AS DECIMAL(${raw(String(digits.precision))}, ${raw(String(digits.scale))}))`;

/**
 * An operand as the servers should count its digits: one whose digits the
 * dialect worked out is cast to them; a column, a constant (bound with its
 * own digits), and a whole number the server computed are as they are.
 */
const declared = (value: Compiled): Compiled =>
  value.digits === undefined ? value : { ...value, sql: castTo(value.sql, value.digits) };

/** `context` with its arguments as the servers should count their digits. */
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
 * server computes exactly; and what a person can do about it.
 */
function tooManyDigits(engine: string, verb: string, context: CallContext): string {
  const names = namesIn(context.call.args);
  const what = names.length === 0 ? "these numbers" : listed(names);
  return `${engine} cannot ${verb} ${what} exactly: together they are declared with more digits than it computes exactly. ${verb === "total" ? "Ask an administrator for a column type with fewer digits" : `${verb[0]?.toUpperCase()}${verb.slice(1)} fewer of them in one step, or ask an administrator for column types with fewer digits`}, or use “As a number” on one of them to compute approximately.`;
}

const WIDTH_UNKNOWN =
  "The database did not say how many digits these numbers have, so Novi does not compute with them here: the database could round the result without saying so.";

/**
 * `*` of exact numbers on MySQL and MariaDB: the family's own writer where
 * the product is a whole number (which fails past 64 bits) or a double,
 * and for a decimal, refused where the server would not compute it
 * exactly (`productDigits`).
 */
export function exactProduct(
  writer: FunctionWriter,
  places: number,
  engine: string,
): FunctionWriter {
  return (context: CallContext) => {
    if (context.call.type !== "decimal") return writer(context);
    const digits = context.args.map(digitsOf);
    if (digits.some((each) => each === null)) return context.unsupported(WIDTH_UNKNOWN);
    const needed = productDigits(digits as Digits[], places);
    if (needed === null) return context.unsupported(tooManyDigits(engine, "multiply", context));
    return { ...writer(declaredArgs(context)), digits: needed };
  };
}

/**
 * `+` and `-` of exact numbers on MySQL and MariaDB: for a decimal result,
 * refused where the server would not compute it exactly (`sumDigits`).
 * Negation and whole-number arithmetic, which fails past 64 bits, are the
 * family's own.
 */
export function exactSum(writer: FunctionWriter, places: number, engine: string): FunctionWriter {
  return (context: CallContext) => {
    if (context.call.type !== "decimal") return writer(context);
    const digits = context.args.map(digitsOf);
    // A negation has its operand's digits.
    if (context.args.length < 2) {
      const [own] = digits;
      return own === null || own === undefined
        ? writer(context)
        : { ...writer(context), digits: own };
    }
    if (digits.some((each) => each === null)) return context.unsupported(WIDTH_UNKNOWN);
    const needed = sumDigits(digits as Digits[], places);
    if (needed === null) {
      const verb = context.call.fn.name === "-" ? "subtract" : "add";
      return context.unsupported(tooManyDigits(engine, verb, context));
    }
    return { ...writer(declaredArgs(context)), digits: needed };
  };
}

/**
 * `sum` of a decimal column on MySQL and MariaDB: refused where a running
 * total over as many rows as a table may hold could need more than the
 * servers add exactly.
 */
export function exactTotal(writer: FunctionWriter, places: number, engine: string): FunctionWriter {
  return (context: CallContext) => {
    const value = context.args[0];
    if (value === undefined || value.type !== "decimal") return writer(context);
    const digits = digitsOf(value);
    if (digits === null) return context.unsupported(WIDTH_UNKNOWN);
    const whole = digits.precision - digits.scale + ROW_DIGITS;
    if (!adds(whole, digits.scale, places)) {
      return context.unsupported(tooManyDigits(engine, "total", context));
    }
    return {
      ...writer(declaredArgs(context)),
      digits: { precision: whole + 1 + digits.scale, scale: digits.scale },
    };
  };
}

/** `writer` with its result's digits, where it is an exact number and they are known. */
const tagged =
  (writer: FunctionWriter, digits: (context: CallContext) => Digits | null): FunctionWriter =>
  (context) => {
    const written = writer(context);
    if (written.type !== "decimal" && written.type !== "integer") return written;
    const known = digits(context);
    return known === null ? written : { ...written, digits: known };
  };

/** The digits of the first argument, where it is a decimal: an absolute value, a least, a greatest. */
const decimalOperand = (context: CallContext): Digits | null => {
  const value = context.args[0];
  return value?.type === "decimal" ? digitsOf(value) : null;
};

/**
 * The digits of a decimal rounded to `places` after the point (none for
 * a whole number, negative for tens): one more whole digit, for a carry,
 * where it loses places; as it is where it keeps them all.
 */
const rounded = (digits: Digits, places: number): Digits => {
  if (places >= digits.scale) return digits;
  const scale = Math.max(0, places);
  return { precision: digits.precision - digits.scale + 1 + scale, scale };
};

/** The digits of the value a choice gives: the most whole digits and places of its values. */
const widest = (values: readonly Compiled[]): Digits | null => {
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
 * The family's writers of other functions that give a decimal, or a whole
 * number of a decimal, with the digits of what they give, so a product or
 * a sum of it is held to the rule (`exactProduct`): without them its
 * digits are not known and it is refused.
 */
export function exactResults(
  writers: Record<
    "abs" | "min" | "max" | "round" | "floor" | "ceil" | "coalesce" | "case",
    FunctionWriter
  >,
): Record<string, FunctionWriter> {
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
    coalesce: tagged(writers.coalesce, (context) => widest(context.args)),
    // A case's values follow its conditions, and the last stands alone when there is one.
    case: tagged(writers.case, (context) =>
      widest(
        context.args.filter(
          (_, index) => index % 2 === 1 || (index === context.args.length - 1 && index % 2 === 0),
        ),
      ),
    ),
  };
}
