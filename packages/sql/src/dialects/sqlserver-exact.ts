import type { CallContext, Compiled, FunctionWriter } from "../dialect.ts";
import { raw, sql } from "../sql.ts";
import { type Digits, exactResults, literalDigits, tooManyDigits, WIDTH_UNKNOWN } from "./exact.ts";

/**
 * Decimals in SQL Server, by the rules of "Precision, scale, and length"
 * in its reference. A product is declared with every digit it needs (the
 * operands' together, and one more), a sum with one more whole digit than
 * the larger operand; a type holds 38. Where a result needs more, its
 * places are cut to make room for its whole digits, and the value is
 * rounded to them without an error: `decimal(20, 10)` multiplied by itself
 * keeps 17 of its 20 places. A product with at most six places keeps them
 * all whatever it needs, and fails where its whole digits do not fit. So a
 * calculation whose places would be cut is refused before it runs, and any
 * other is exact or fails with the error of a number too large.
 *
 * A total is a `decimal(38, s)` with the places of its column, so it is
 * exact, or too large. A choice between values takes the most whole digits
 * and the most places of any, and cuts places likewise.
 */

/** The most digits a type holds. */
const MOST = 38;
/** The places a product keeps however many digits it needs. */
const KEPT_PLACES = 6;

/** The digits of each type of whole number, and of money, as arithmetic reads them. */
const FIXED: Readonly<Record<string, Digits>> = {
  tinyint: { precision: 3, scale: 0 },
  smallint: { precision: 5, scale: 0 },
  int: { precision: 10, scale: 0 },
  bigint: { precision: 19, scale: 0 },
  money: { precision: 19, scale: 4 },
  smallmoney: { precision: 10, scale: 4 },
};

/** The digits of a type as SQL Server names it (`decimal(10,2)`, `int`, `money`), where it is an exact number. */
export function typeDigits(type: string): Digits | null {
  const name = type.trim().toLowerCase();
  const decimal = /^(?:decimal|numeric)\s*\(\s*(\d+)\s*(?:,\s*(\d+)\s*)?\)$/.exec(name);
  if (decimal !== null) {
    return { precision: Number(decimal[1]), scale: Number(decimal[2] ?? 0) };
  }
  return Object.hasOwn(FIXED, name) ? (FIXED[name] as Digits) : null;
}

/** The most digits a whole number computed here has: a `bigint`'s. */
const ANY_WHOLE: Digits = { precision: 19, scale: 0 };

/** What is known of an exact operand's digits; null where it is not exact or not known. */
function digitsOf(value: Compiled): Digits | null {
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
  return typed ?? (value.type === "integer" ? ANY_WHOLE : null);
}

/** The digits of a product, one factor after another; null where its places would be cut. */
function productDigits(digits: readonly Digits[]): Digits | null {
  const [first, ...rest] = digits;
  if (first === undefined) return null;
  let product = first;
  for (const each of rest) {
    const precision = product.precision + each.precision + 1;
    const scale = product.scale + each.scale;
    if (precision > MOST && scale > KEPT_PLACES) return null;
    product = { precision: Math.min(precision, MOST), scale };
  }
  return product;
}

/** The digits of a sum or a difference, one term after another; null likewise. */
function sumDigits(digits: readonly Digits[]): Digits | null {
  const [first, ...rest] = digits;
  if (first === undefined) return null;
  let sum = first;
  for (const each of rest) {
    const whole = Math.max(sum.precision - sum.scale, each.precision - each.scale);
    const scale = Math.max(sum.scale, each.scale);
    if (whole + scale > MOST) return null;
    sum = { precision: Math.min(whole + scale + 1, MOST), scale };
  }
  return sum;
}

/**
 * `context` with its arguments as the server should count their digits: one
 * whose digits the dialect worked out is cast to them; a column, a constant
 * (bound with its own digits), and a whole number computed here are as they
 * are.
 */
const declaredArgs = (context: CallContext): CallContext => ({
  ...context,
  args: context.args.map((value) => {
    if (value.digits === undefined) return value;
    const { precision, scale } = value.digits;
    const type = raw(`DECIMAL(${precision}, ${scale})`);
    return { ...value, sql: sql`CAST(${value.sql} AS ${type})` };
  }),
});

const refused = (verb: string, context: CallContext): Compiled =>
  context.unsupported(tooManyDigits("SQL Server", verb, context));

/** `writer` of decimals whose result needs the digits `needed` works out, refused with `verb` where it gives none. */
const computed =
  (
    writer: FunctionWriter,
    verb: string,
    needed: (digits: readonly Digits[]) => Digits | null,
  ): FunctionWriter =>
  (context) => {
    if (context.call.type !== "decimal") return writer(context);
    const known = context.args.map(digitsOf);
    // A negation has its operand's digits.
    if (known.length === 1 && context.call.fn.name === "-") {
      const own = known[0] ?? null;
      return own === null ? writer(context) : { ...writer(context), digits: own };
    }
    if (known.some((each) => each === null)) return context.unsupported(WIDTH_UNKNOWN);
    const digits = needed(known as Digits[]);
    if (digits === null) return refused(verb, context);
    return { ...writer(declaredArgs(context)), digits };
  };

/** A choice between values, which takes one type for them all: refused where that would round one with more places. */
const choice =
  (writer: FunctionWriter): FunctionWriter =>
  (context) => {
    const written = writer(context);
    return (written.digits?.precision ?? 0) > MOST ? refused("choose between", context) : written;
  };

/** The functions that compute or give an exact number. */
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

/**
 * The dialect's own writers of those functions, held to what SQL Server
 * computes exactly. Whole-number arithmetic, which fails past 64 bits, and
 * doubles are the dialect's own.
 */
export function exactDecimals(
  writers: Record<ExactName, FunctionWriter>,
): Record<string, FunctionWriter> {
  const results = exactResults(writers, digitsOf);
  return {
    ...results,
    coalesce: choice(results.coalesce as FunctionWriter),
    case: choice(results.case as FunctionWriter),
    "*": computed(writers["*"], "multiply", productDigits),
    "+": computed(writers["+"], "add", sumDigits),
    "-": computed(writers["-"], "subtract", sumDigits),
    sum: computed(writers.sum, "total", ([own]) =>
      own === undefined ? null : { precision: MOST, scale: own.scale },
    ),
  };
}
