import type { CallContext, Compiled, FunctionWriter } from "../dialect.ts";
import { param, raw, type Sql, sql } from "../sql.ts";
import { type Digits, literalDigits, tooManyDigits, WIDTH_UNKNOWN } from "./exact.ts";

/**
 * Exact numbers on Databricks. A decimal holds 38 digits, and where the
 * type of a result needs more, the engine takes them from the digits after
 * the point and rounds, without an error ("DECIMAL type" and the pages of
 * `+`, `-`, and `*` in its SQL reference): a `DECIMAL(38, 18)` times
 * itself keeps six. Whole-number types wrap past their range where
 * `ANSI_MODE` is off, which a statement cannot ask. So whole numbers are
 * computed as decimals, and an operand is narrowed, its places kept, until
 * the result's type holds every digit: a value that does not fit is then
 * an error (`NUMERIC_VALUE_OUT_OF_RANGE`), or missing where `ANSI_MODE` is
 * off, and never a number rounded or wrapped.
 */

/** The most digits a decimal has. */
const MOST = 38;

/** Digits of any whole number of 64 bits. */
const WHOLE: Digits = { precision: 19, scale: 0 };
/** Digits of a whole number computed here, or of a type that is not known. */
const ANY_WHOLE: Digits = { precision: MOST, scale: 0 };

/** The whole digits every factor of a narrowed product keeps, at least, where its type has them. */
const KEPT_WHOLE = 12;

/** The digits of a type as Databricks names it (`DECIMAL(10,2)`, `BIGINT`), where it is an exact number. */
export function typeDigits(type: string): Digits | null {
  const name = type.trim();
  const decimal = /^(?:DECIMAL|DEC|NUMERIC)(?:\(\s*(\d+)\s*(?:,\s*(\d+)\s*)?\))?$/i.exec(name);
  if (decimal !== null) {
    // Without a precision, a DECIMAL has ten digits.
    return { precision: Number(decimal[1] ?? 10), scale: Number(decimal[2] ?? 0) };
  }
  return /^(?:TINYINT|BYTE|SMALLINT|SHORT|INT|INTEGER|BIGINT|LONG)$/i.test(name) ? WHOLE : null;
}

/**
 * What is known of an exact number's digits, 38 at most; null where it is
 * not exact, or not known.
 */
export function digitsOf(value: Compiled): Digits | null {
  if (value.type !== "integer" && value.type !== "decimal") return null;
  if (value.digits !== undefined) {
    // A choice between values whose digits together pass 38 is of 38, their places kept (`alike`).
    return { ...value.digits, precision: Math.min(MOST, value.digits.precision) };
  }
  const literal = value.literal?.value;
  if (
    typeof literal === "number" ||
    (typeof literal === "string" && value.literal?.as === "number")
  ) {
    return literalDigits(literal);
  }
  const typed = value.databaseType === undefined ? null : typeDigits(value.databaseType);
  if (typed !== null) return typed;
  return value.type === "integer" ? ANY_WHOLE : null;
}

const decimalType = (digits: Digits): string => `DECIMAL(${digits.precision},${digits.scale})`;

const castTo = (value: Sql, digits: Digits): Sql =>
  sql`CAST(${value} AS ${raw(decimalType(digits))})`;

/** An exact number as an operand: a decimal in the statement, of these digits. */
interface Operand {
  sql: Sql;
  digits: Digits;
}

const isDecimalType = (type: string | undefined): boolean =>
  type !== undefined && /^(?:DECIMAL|DEC|NUMERIC)\b/i.test(type);

/** `value` as a decimal, or null where its digits are not known. */
function operand(value: Compiled): Operand | null {
  const digits = digitsOf(value);
  if (digits === null) return null;
  const literal = value.literal?.value;
  if (literal !== undefined && literal !== null) {
    // Bound as its own digits, whose type is then as narrow as they are.
    const text = typeof literal === "number" ? BigInt(literal).toString() : String(literal).trim();
    return { sql: param(text, "exact"), digits };
  }
  if (value.type === "integer" && !isDecimalType(value.databaseType)) {
    return { sql: castTo(value.sql, digits), digits };
  }
  return { sql: value.sql, digits };
}

/** A whole number as a decimal, for arithmetic that would wrap in its own type. */
export const wideWhole = (value: Compiled): Sql =>
  isDecimalType(value.databaseType) ? value.sql : castTo(value.sql, digitsOf(value) ?? ANY_WHOLE);

/** `result` as the call's value, tagged with its digits and type. */
const exact = (result: Operand, context: CallContext): Compiled => ({
  sql: result.sql,
  type: context.call.type,
  databaseType: decimalType(result.digits),
  digits: result.digits,
});

const wholeOf = (digits: Digits): number => digits.precision - digits.scale;

/**
 * Exact numbers compared with each other, or chosen between, as the engine
 * must hold them to do it exactly. It takes them to their common type,
 * which has the most whole digits and the most places of any; where that
 * passes 38 digits it drops places and rounds ("SQL data type rules"), so a
 * whole number of 38 digits compared with 10.5 would be compared with 11.
 * There, those of fewer places are first made decimals of 38 digits with
 * the most places. Other values are as they are.
 */
export function alike(values: readonly Compiled[]): Compiled[] {
  const digits = values.map(digitsOf);
  let whole = 0;
  let scale = 0;
  for (const each of digits) {
    if (each === null) continue;
    whole = Math.max(whole, wholeOf(each));
    scale = Math.max(scale, each.scale);
  }
  if (scale === 0 || whole + scale <= MOST) return [...values];
  const common: Digits = { precision: MOST, scale };
  return values.map((value, index) => {
    const own = digits[index];
    if (own === null || own === undefined || own.scale === scale) return value;
    return {
      ...value,
      sql: castTo(value.sql, common),
      digits: common,
      databaseType: decimalType(common),
    };
  });
}

/**
 * The sum or difference of two decimals, every place kept; null where no
 * decimal has room for the places. Its type has the most whole digits of
 * the two, one for a carry, and the most places. Where that passes 38
 * digits, both are first made decimals of 37 with those places.
 */
export function addExact(a: Operand, b: Operand, operator: "+" | "-"): Operand | null {
  const scale = Math.max(a.digits.scale, b.digits.scale);
  const whole = Math.max(wholeOf(a.digits), wholeOf(b.digits));
  const op = raw(` ${operator} `);
  if (whole + 1 + scale <= MOST) {
    return { sql: sql`(${a.sql}${op}${b.sql})`, digits: { precision: whole + 1 + scale, scale } };
  }
  if (scale === 0) {
    // No places to lose: the result is a decimal of 38 digits, which fails past them.
    return { sql: sql`(${a.sql}${op}${b.sql})`, digits: ANY_WHOLE };
  }
  if (scale >= MOST - 1) return null;
  const narrowed: Digits = { precision: MOST - 1, scale };
  return {
    sql: sql`(${castTo(a.sql, narrowed)}${op}${castTo(b.sql, narrowed)})`,
    digits: { precision: MOST, scale },
  };
}

/**
 * The product of two decimals, every place kept: its type has the digits
 * of both and one more, and the places of both. Where that passes 38
 * digits, the factors keep their places and share the whole digits left,
 * the one declared with fewer keeping all of its own where it can. Null
 * where that leaves a factor fewer than `KEPT_WHOLE` it is declared with.
 */
export function multiplyExact(a: Operand, b: Operand): Operand | null {
  const scale = a.digits.scale + b.digits.scale;
  const natural = a.digits.precision + b.digits.precision + 1;
  if (natural <= MOST) {
    return { sql: sql`(${a.sql} * ${b.sql})`, digits: { precision: natural, scale } };
  }
  if (scale === 0) return { sql: sql`(${a.sql} * ${b.sql})`, digits: ANY_WHOLE };
  const left = MOST - 1 - scale;
  const declared: [number, number] = [wholeOf(a.digits), wholeOf(b.digits)];
  const half = Math.floor(left / 2);
  const kept: [number, number] =
    declared[0] <= half
      ? [declared[0], left - declared[0]]
      : declared[1] <= half
        ? [left - declared[1], declared[1]]
        : [left - half, half];
  if (kept.some((whole, index) => whole < Math.min(KEPT_WHOLE, declared[index] as number))) {
    return null;
  }
  const narrowed = (factor: Operand, whole: number): Sql =>
    whole >= wholeOf(factor.digits)
      ? factor.sql
      : castTo(factor.sql, { precision: whole + factor.digits.scale, scale: factor.digits.scale });
  return {
    sql: sql`(${narrowed(a, kept[0])} * ${narrowed(b, kept[1])})`,
    digits: { precision: MOST, scale },
  };
}

const VERBS = { "+": "add", "-": "subtract", "*": "multiply" } as const;

/**
 * `+`, `-`, and `*`: exact numbers as above, one step after another;
 * a result that is a double, or a number with one, with every operand a
 * double (`double`), so nothing on the way is a decimal of the engine's
 * choosing. A product or sum whose digits no decimal holds is refused
 * before it runs, saying so.
 */
export function exactArithmetic(
  double: (value: Compiled) => Sql,
): Record<"+" | "-" | "*" | "abs", FunctionWriter> {
  const steps =
    (operator: "+" | "-" | "*"): FunctionWriter =>
    (context) => {
      const { args, call } = context;
      if (call.type !== "integer" && call.type !== "decimal") {
        const values = args.map(double);
        const [first, ...rest] = values;
        if (first === undefined) throw new Error(`"${operator}" needs a value.`);
        if (rest.length === 0) return { sql: sql`(- ${first})`, type: call.type };
        const op = raw(` ${operator} `);
        return {
          sql: rest.reduce((sum, value) => sql`(${sum}${op}${value})`, first),
          type: call.type,
        };
      }
      const operands: Operand[] = [];
      for (const arg of args) {
        const each = operand(arg);
        if (each === null) return context.unsupported(WIDTH_UNKNOWN);
        operands.push(each);
      }
      const [first, ...rest] = operands;
      if (first === undefined) throw new Error(`"${operator}" needs a value.`);
      if (rest.length === 0) return exact({ ...first, sql: sql`(- ${first.sql})` }, context);
      let result = first;
      for (const each of rest) {
        const next =
          operator === "*" ? multiplyExact(result, each) : addExact(result, each, operator);
        if (next === null) {
          return context.unsupported(tooManyDigits("Databricks", VERBS[operator], context));
        }
        result = next;
      }
      return exact(result, context);
    };
  return {
    "+": steps("+"),
    "-": steps("-"),
    "*": steps("*"),
    abs: (context) => {
      const value = context.args[0] as Compiled;
      if (value.type !== "integer" && value.type !== "decimal") {
        return { sql: sql`ABS(${double(value)})`, type: context.call.type };
      }
      const each = operand(value);
      if (each === null) return context.unsupported(WIDTH_UNKNOWN);
      return exact({ ...each, sql: sql`ABS(${each.sql})` }, context);
    },
  };
}

/**
 * A total of exact numbers: the engine gives it ten more digits than the
 * values have, up to 38, and all their places, so it is exact, and fails
 * past 38 digits; whole numbers are totalled as decimals, since the
 * engine's total of them is a `BIGINT`.
 */
export function exactSum(context: CallContext): Compiled {
  const value = context.args[0] as Compiled;
  const each = operand(value);
  // A decimal whose digits are not known is totalled in its own type all the same.
  if (each === null) return { sql: sql`SUM(${value.sql})`, type: context.call.type };
  const { precision, scale } = each.digits;
  return exact(
    { sql: sql`SUM(${each.sql})`, digits: { precision: Math.min(MOST, precision + 10), scale } },
    context,
  );
}

/** The most places a decimal put in bins of a whole width may have (`exactBin`). */
export const BIN_PLACES = 17;

/**
 * `value - remainder`, for the bins of a whole width from a whole origin:
 * the remainder is a decimal of at most 21 whole digits (that of a
 * `BIGINT` width, and a carry) and the value's own places, so with
 * `BIN_PLACES` at most the difference keeps every digit.
 */
export function lessRemainder(value: Compiled, remainder: Sql): Sql {
  const each = operand(value);
  if (each === null) throw new Error("A decimal's digits must be known to put it in bins.");
  const { scale } = each.digits;
  const less = addExact(each, { sql: remainder, digits: { precision: 21 + scale, scale } }, "-");
  if (less === null) throw new Error("A decimal has too many places to put in bins.");
  return less.sql;
}

/** The digits, as text, of an exact number as the narrowest decimal that holds them; null past 38. */
export function decimalOf(text: string): Digits | null {
  const digits = literalDigits(text);
  if (digits === null) return null;
  if (digits.precision <= MOST) return digits;
  // 38 places with nothing before the point: the zero there takes no digit.
  const placesAlone = digits.scale === MOST && /^[-+]?0*\./.test(text.trim());
  return placesAlone ? { precision: MOST, scale: MOST } : null;
}

/** The type a value bound as exact digits is declared as; null where no decimal holds them. */
export function exactType(text: string): string | null {
  const digits = decimalOf(text);
  return digits === null ? null : decimalType(digits);
}
