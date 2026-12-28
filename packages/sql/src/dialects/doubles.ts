import type { Compiled, DialectExpansion, FunctionWriter } from "../dialect.ts";
import { raw, type Sql, sql } from "../sql.ts";

/**
 * Double arithmetic that never fails, for an engine whose own fails a
 * result past a double's range (`Dialect.overflow` is `error`): written
 * where a value is computed once for each group, over aggregates, where its
 * cost is nothing that matters.
 */

/** The largest double, as SQL text. */
const DOUBLE_MAX = "1.7976931348623157e308";
/** The smallest double above zero, as SQL text. */
const DOUBLE_TINY = "4.9406564584124654e-324";
/**
 * The smallest double above zero that is not subnormal, as SQL text: the
 * smallest an engine holds that does not document the doubles below it
 * (SQL Server, whose `float` starts at 2.23E-308). A result nearer zero is
 * zero there.
 */
export const SMALLEST_NORMAL = "2.2250738585072014e-308";

/** 2^`power`, as SQL text that reads back as exactly that double. */
const two = (power: number): Sql => raw(String(2 ** power));

/** Just under one, so a bound computed with one rounding is kept clear of the range's edge. */
const UNDER_ONE = raw("0.99999999999999");

/*
 * Double arithmetic for an engine that fails a result past a double's
 * range, or one too small to be told from zero (PostgreSQL, Redshift,
 * MySQL), where others hold infinity or zero: a result past the largest
 * double is missing, by the rules, and one too small to hold is zero, as on
 * those others. The edge is decided exactly as IEEE 754 rounding decides it
 * (a result is past the range when it rounds to infinity), by computing the
 * result halved, which rounds the same way and stays in range; ordinary
 * operands take the first branch and no more.
 *
 * No step can fail, whatever the values: PostgreSQL computes a part whose
 * operands are constants while planning, even in a branch the values would
 * not take, unless that branch's own condition is a constant that is false.
 * So each branch that scales an operand is entered on a condition on that
 * operand's own size.
 */

/** `a + b` or `a - b` of doubles: a sum past the range is missing. */
function guardedSum(a: Sql, b: Sql, operator: "+" | "-"): Sql {
  const op = raw(` ${operator} `);
  // Below 4e307 each, the sum is in range; with one below 1e288 (under
  // half a unit of the largest double's last place), it rounds into it.
  const small = sql`(ABS(${a}) < 4e307 AND ABS(${b}) < 4e307) OR ABS(${a}) < 1e288 OR ABS(${b}) < 1e288`;
  // Here both are at least 1e288, so halving each is exact, and their halves' sum is in range.
  const halved = sql`ABS(${a} * 0.5${op}${b} * 0.5) >= ${two(1023)}`;
  return sql`(CASE WHEN ${small} THEN ${a}${op}${b} WHEN ${halved} THEN NULL ELSE ${a}${op}${b} END)`;
}

/**
 * Veltkamp's split of a double into a high part of 26 bits and the rest,
 * each a double, exactly: the parts Dekker's product multiplies.
 */
function split(value: Sql): [Sql, Sql] {
  const spread = sql`${raw("134217729.0")} * ${value}`;
  const high = sql`(${spread} - (${spread} - ${value}))`;
  return [high, sql`(${value} - ${high})`];
}

/**
 * `a × b` of doubles: missing past the range, and zero where the product
 * is too small to hold, that is at most 2^-1075 (half the smallest double,
 * which IEEE 754 rounds to zero). Written as `a × (b, missing, or zero)`, so
 * each operand's own value is multiplied in one place. Where the engine
 * holds no `subnormal` double, a product below `SMALLEST_NORMAL` is zero.
 */
export function guardedProduct(a: Sql, b: Sql, subnormal = true): Sql {
  const ordinary = (value: Sql) => sql`ABS(${value}) BETWEEN ${two(-537)} AND ${two(511)}`;
  // Both above one: past the range for certain, or decided from the halved product.
  const large = sql`(CASE WHEN ABS(${a}) * ${UNDER_ONE} > ${raw(DOUBLE_MAX)} / ABS(${b}) THEN NULL WHEN ABS((${a} * 0.5) * ${b}) >= ${two(1023)} THEN NULL ELSE ${b} END)`;
  // Both below one, and the product above 2^-1076: scaled by 2^1200 (each
  // operand by 2^600, exactly, to between 2^-474 and 2^600), it is compared
  // with 2^125. Where it rounds to 2^125 itself, the sign of its rounding
  // error decides, by Dekker's product, whose parts are all normal there.
  const [left, right] = [sql`(ABS(${a}) * ${two(600)})`, sql`(ABS(${b}) * ${two(600)})`];
  const [leftHigh, leftLow] = split(left);
  const [rightHigh, rightLow] = split(right);
  const error = sql`((((${leftHigh} * ${rightHigh} - ${two(125)}) + ${leftHigh} * ${rightLow}) + ${leftLow} * ${rightHigh}) + ${leftLow} * ${rightLow})`;
  const small = !subnormal
    ? sql`(CASE WHEN ABS(${a}) < ${raw(SMALLEST_NORMAL)} / ABS(${b}) THEN 0 ELSE ${b} END)`
    : sql`(CASE WHEN ABS(${a}) * 4 <= ${raw(DOUBLE_TINY)} / ABS(${b}) THEN 0 ELSE (CASE SIGN(${left} * ${right} - ${two(125)}) WHEN -1 THEN 0 WHEN 0 THEN (CASE WHEN ${error} <= 0 THEN 0 ELSE ${b} END) ELSE ${b} END) END)`;
  const gate = sql`(CASE WHEN (${ordinary(a)} AND ${ordinary(b)}) OR ${b} = 0 THEN ${b} WHEN ABS(${a}) > 1 AND ABS(${b}) > 1 THEN ${large} WHEN ABS(${a}) < 1 AND ABS(${b}) < 1 THEN ${small} ELSE ${b} END)`;
  return sql`${a} * ${gate}`;
}

/**
 * True division of doubles, missing when dividing by zero or past the
 * range, and zero where the quotient is too small to hold: there exactly,
 * as `|a| × 2^54 ≤ |b| × 2^-1021`, both sides exact. Operands between 1e-150
 * and 1e150 take the first branch: their quotient is far inside the range.
 * Where the engine holds no `subnormal` double, a quotient below
 * `SMALLEST_NORMAL` is zero.
 */
export function exactDivide(a: Sql, b: Sql, subnormal = true): Sql {
  const ordinary = (value: Sql) => sql`ABS(${value}) BETWEEN 1e-150 AND 1e150`;
  const quotient = sql`${a} / ${b}`;
  // |b| < 1: past the range only where |a| ≥ |b| × 1e307, so |a| ≥ 1e-16;
  // the quotient is decided exactly from its half there.
  const large = sql`(CASE WHEN ABS(${a}) >= ABS(${b}) * 1e307 THEN (CASE WHEN ABS(${a}) * ${UNDER_ONE} > ABS(${b}) * ${raw(DOUBLE_MAX)} THEN NULL WHEN ABS((${a} * 0.5) / ${b}) >= ${two(1023)} THEN NULL ELSE ${quotient} END) ELSE ${quotient} END)`;
  // |b| > 1: zero only where |a| ≤ |b| × 2^-1075, so |a| < 1; or below |b| × 2^-1022, so |a| < 4.
  const least = raw(subnormal ? "1" : "4");
  const none = subnormal
    ? sql`ABS(${a}) * ${two(54)} <= ABS(${b}) * ${two(-1021)}`
    : sql`ABS(${a}) < ABS(${b}) * ${raw(SMALLEST_NORMAL)}`;
  const small = sql`(CASE WHEN ${none} THEN ${a} * 0 ELSE ${quotient} END)`;
  return sql`(CASE WHEN ${b} = 0 THEN NULL WHEN (${ordinary(a)} AND ${ordinary(b)}) OR ${a} = 0 THEN ${quotient} WHEN ABS(${b}) < 1 AND ABS(${a}) >= 1e-16 THEN ${large} WHEN ABS(${b}) > 1 AND ABS(${a}) < ${least} THEN ${small} ELSE ${quotient} END)`;
}

/**
 * `+`, `-`, and `*` with a double result, computed once for each group
 * (`CallContext.perGroup`) on an engine that fails a double past its range,
 * written through the guards above with each operand as the engine's
 * double (`Dialect.double`); for each row, and for other numbers, as
 * `writers` write them, which is the engine's own operator. `subnormal` as
 * `guardedProduct` takes it.
 */
export function groupArithmetic(
  writers: Record<"+" | "-" | "*" | "abs", FunctionWriter>,
  subnormal = true,
): Record<"+" | "-" | "*" | "abs", FunctionWriter> {
  const binary =
    (name: "+" | "-" | "*", guard: (a: Sql, b: Sql) => Sql): FunctionWriter =>
    (context) => {
      const [left, right] = context.args as [Compiled, Compiled | undefined];
      const double = context.dialect.double;
      if (
        !context.perGroup ||
        double === undefined ||
        context.call.type !== "float" ||
        right === undefined ||
        context.args.length !== 2
      ) {
        return writers[name](context);
      }
      const operand = (value: Compiled) => (value.type === "float" ? value.sql : double(value.sql));
      return { sql: guard(operand(left), operand(right)), type: "float" };
    };
  return {
    ...writers,
    "+": binary("+", (a, b) => guardedSum(a, b, "+")),
    "-": binary("-", (a, b) => guardedSum(a, b, "-")),
    "*": binary("*", (a, b) => guardedProduct(a, b, subnormal)),
  };
}

/**
 * An average of doubles as their sum over their count (`Dialect.expansions`),
 * for an engine whose own average fails where values far apart make the
 * squares it keeps leave the range: the sum and the count are computed in
 * the select that groups, and the quotient once for each group, guarded.
 * The sum's running total is the engine's: where it passes the range, the
 * engine fails or gives an infinity, as for a sum.
 */
export const averageBySum: DialectExpansion = (call, build) => {
  const [value] = call.args;
  if (value === undefined || value.type !== "float") return undefined;
  return build.call("/", [build.call("sum", [value]), build.call("count", [value])]);
};

/**
 * A standard deviation of doubles as the square root of the variance, for
 * an engine whose own gives a finite number where the variance leaves the
 * range (MariaDB's `STDDEV_SAMP` gives the largest double): the variance is
 * then missing, and so is its root.
 */
export const rootOfVariance: DialectExpansion = (call, build) => {
  const [value] = call.args;
  if (value === undefined || value.type !== "float") return undefined;
  return build.call("sqrt", [build.call("variance", [value])]);
};
