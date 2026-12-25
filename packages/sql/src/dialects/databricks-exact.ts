import { plainDecimal } from "@novi/core";
import type { CallContext, Comparison, Compiled, FunctionWriter } from "../dialect.ts";
import { join, param, raw, type Sql, sql } from "../sql.ts";
import { type Digits, literalDigits, namesOf, tooManyDigits, WIDTH_UNKNOWN } from "./exact.ts";

/**
 * Exact numbers on Databricks. A decimal holds 38 digits. Two compared, or
 * chosen between, are first given a common type, which past 38 digits drops
 * places and rounds without an error ("SQL data type rules"); what a sum or
 * a product then keeps is not documented. So what is written here has a type
 * that holds every digit of its result, or none at all: it is refused before
 * it runs, naming its columns.
 *
 * A sum, a difference, or a product is given that type by narrowing its
 * operands (`narrowed`): they give up digits before the point, and never one
 * after it, so no value is changed. One that needs a digit given up is past
 * what the question can compute, and says so. What is compared, or chosen
 * between, is not narrowed: a filter would fail for a number that it only
 * had to leave out.
 *
 * Whole numbers are computed as decimals, since their own types wrap past
 * their range where `ANSI_MODE` is off, which a statement cannot ask. They
 * have no places to lose, so only a result past 38 digits is wrong, which
 * depends on the values. The engine fails for one with the mode on, and
 * makes it missing with it off, where the statement raises the error itself
 * (`orPast`), as it does for a value that was narrowed.
 */

/** The most digits a decimal has. */
const MOST = 38;

/** Digits of a whole number computed here, or of a type that is not known. */
const ANY_WHOLE: Digits = { precision: MOST, scale: 0 };

/**
 * The digits before the point each factor of a narrowed product keeps, at
 * least, where its type has them. With fewer, ordinary amounts would be past
 * them; with more, two columns of 18 places (what Spark gives a decimal
 * nobody declared) could not be multiplied once one was rounded to two, the
 * way on that the refusal names.
 */
const KEPT_WHOLE = 8;

/** The digits of each whole-number type, by its names. */
const WHOLE_TYPES: Readonly<Record<string, number>> = {
  TINYINT: 3,
  BYTE: 3,
  SMALLINT: 5,
  SHORT: 5,
  INT: 10,
  INTEGER: 10,
  BIGINT: 19,
  LONG: 19,
};

/** The digits of a type as Databricks names it (`DECIMAL(10,2)`, `BIGINT`), where it is an exact number. */
export function typeDigits(type: string): Digits | null {
  const name = type.trim().toUpperCase();
  const decimal = /^(?:DECIMAL|DEC|NUMERIC)(?:\(\s*(\d+)\s*(?:,\s*(\d+)\s*)?\))?$/.exec(name);
  if (decimal !== null) {
    // Without a precision, a DECIMAL has ten digits.
    return { precision: Number(decimal[1] ?? 10), scale: Number(decimal[2] ?? 0) };
  }
  const precision = Object.hasOwn(WHOLE_TYPES, name) ? WHOLE_TYPES[name] : undefined;
  return precision === undefined ? null : { precision, scale: 0 };
}

/** A number constant's digits as plain text, however it was written (`1e-7`); undefined for another. */
function constantText(value: Compiled): string | undefined {
  const { literal } = value;
  if (typeof literal?.value === "number") return plainDecimal(String(literal.value));
  return typeof literal?.value === "string" && literal.as === "number"
    ? plainDecimal(literal.value)
    : undefined;
}

/**
 * What is known of an exact number's digits, 38 at most; null where it is
 * not exact, or not known.
 */
export function digitsOf(value: Compiled): Digits | null {
  if (value.type !== "integer" && value.type !== "decimal") return null;
  if (value.digits !== undefined) {
    // Rounded up, a number of 38 digits may have one more, which its type has no room for.
    return { ...value.digits, precision: Math.min(MOST, value.digits.precision) };
  }
  const constant = constantText(value);
  if (constant !== undefined) return literalDigits(constant);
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
  /** Whether it is a constant, whose digits before the point are all its own: narrowed, it would never fit. */
  constant?: boolean;
}

/** What two operands give, and whether some values of theirs give more than 38 digits. */
interface Computed extends Operand {
  past: boolean;
}

const isDecimalType = (type: string | undefined): boolean =>
  type !== undefined && /^(?:DECIMAL|DEC|NUMERIC)\b/i.test(type);

/** `value` as a decimal, or null where its digits are not known. */
function operand(value: Compiled): Operand | null {
  const digits = digitsOf(value);
  if (digits === null) return null;
  const constant = constantText(value);
  // Bound as its own digits, whose type is then as narrow as they are.
  if (constant !== undefined) return { sql: param(constant, "exact"), digits, constant: true };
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
 * What `orPast` made each of its results from, by the result: a number
 * computed from one asks once for both, since what is missing on the way is
 * missing at the end, where asking at each step would write the first of
 * many steps twice as often with each more.
 */
const GUARDED = new WeakMap<Sql, { result: Sql; present: Sql }>();

/**
 * `result`, which may pass 38 digits, with the error the engine gives for
 * that raised where it made it missing instead: where `present` holds,
 * nothing it is computed from is missing.
 */
export function orPast(result: Sql, present: Sql): Sql {
  const guarded = sql`COALESCE(${result}, CASE WHEN ${present} THEN RAISE_ERROR('ARITHMETIC_OVERFLOW: a number of more than 38 digits') END)`;
  GUARDED.set(guarded, { result, present });
  return guarded;
}

/** Whether none of the values is missing; a constant is not. */
function allPresent(values: readonly Compiled[]): Sql {
  const present = values
    .filter(({ literal }) => literal === undefined)
    .map((value) => GUARDED.get(value.sql)?.present ?? sql`${value.sql} IS NOT NULL`);
  return present.length === 0 ? raw("(1 = 1)") : join(present, " AND ");
}

/**
 * `value` with at most `whole` digits before the point, every place kept. A
 * value with more is missing in either mode (`TRY_CAST`), which `orPast`
 * makes the error of a number past 38 digits.
 */
function narrowed(value: Operand, whole: number): Operand {
  if (wholeOf(value.digits) <= whole) return value;
  const digits = { precision: whole + value.digits.scale, scale: value.digits.scale };
  return { sql: sql`TRY_CAST(${value.sql} AS ${raw(decimalType(digits))})`, digits };
}

/**
 * The sum or difference of two decimals, every place kept: its type has the
 * most whole digits of the two, one for a carry, and the most places. Where
 * that passes 38 digits, both are narrowed to what is left before the point,
 * a digit less than the largest sum such a decimal holds. Null where nothing
 * is left, or a constant does not fit there.
 */
export function addExact(a: Operand, b: Operand, operator: "+" | "-"): Computed | null {
  const scale = Math.max(a.digits.scale, b.digits.scale);
  const natural = Math.max(wholeOf(a.digits), wholeOf(b.digits)) + 1 + scale;
  const op = raw(` ${operator} `);
  if (natural <= MOST || scale === 0) {
    return {
      sql: sql`(${a.sql}${op}${b.sql})`,
      digits: { precision: Math.min(MOST, natural), scale },
      past: natural > MOST,
    };
  }
  const left = MOST - 1 - scale;
  const fits = (each: Operand) => !each.constant || wholeOf(each.digits) <= left;
  if (left < 1 || !fits(a) || !fits(b)) return null;
  return {
    sql: sql`(${narrowed(a, left).sql}${op}${narrowed(b, left).sql})`,
    digits: { precision: MOST, scale },
    past: true,
  };
}

/** The digits before the point a factor cannot do without. */
const leastWhole = ({ digits, constant }: Operand): number =>
  constant ? wholeOf(digits) : Math.min(KEPT_WHOLE, wholeOf(digits));

/**
 * The product of two decimals, every place kept: its type has the digits of
 * both and one more, and the places of both. Where that passes 38 digits,
 * the factors share what is left before the point: the one with fewer keeps
 * all of its own where the other can do with the rest, and else about half.
 * Null where that is less than either cannot do without.
 */
export function multiplyExact(a: Operand, b: Operand): Computed | null {
  const scale = a.digits.scale + b.digits.scale;
  const digits = a.digits.precision + b.digits.precision;
  if (digits + 1 <= MOST || scale === 0) {
    return {
      sql: sql`(${a.sql} * ${b.sql})`,
      digits: { precision: Math.min(MOST, digits + 1), scale },
      // The digit more is the type's: no product has more than its factors have together.
      past: digits > MOST,
    };
  }
  const left = MOST - 1 - scale;
  const [small, large] = wholeOf(a.digits) <= wholeOf(b.digits) ? [a, b] : [b, a];
  const most = left - leastWhole(large);
  if (most < leastWhole(small)) return null;
  const own = wholeOf(small.digits);
  const kept =
    own <= most ? own : Math.max(leastWhole(small), Math.min(most, Math.floor(left / 2)));
  const [first, second] = [a, b].map((each) =>
    narrowed(each, each === small ? kept : left - kept),
  ) as [Operand, Operand];
  return {
    sql: sql`(${first.sql} * ${second.sql})`,
    digits: { precision: first.digits.precision + second.digits.precision + 1, scale },
    past: true,
  };
}

/**
 * Why a product is refused: its places are those of its factors together,
 * and leave too few digits before the point. Names the factor with the most.
 */
function tooManyPlaces(operands: readonly Operand[], context: CallContext): string {
  const exprs = context.call.args;
  const widest = operands.reduce(
    (most, { digits }, index) =>
      digits.scale > (operands[most] as Operand).digits.scale ? index : most,
    0,
  );
  const { digits, constant } = operands[widest] as Operand;
  const what = namesOf(exprs) || "these numbers";
  const where = constant ? "a constant" : namesOf(exprs.slice(widest, widest + 1)) || "one of them";
  const fewer = constant
    ? "Write it with fewer digits"
    : "Use “Round” on it first, in a custom column, or ask an administrator for a column with fewer digits after the point";
  return `Databricks cannot multiply ${what} exactly: a product keeps every digit after the point, and there are ${digits.scale} of them in ${where}. ${fewer}, or use “As a number” on one of them to compute approximately.`;
}

const VERBS = { "+": "add", "-": "subtract" } as const;

/**
 * `+`, `-`, and `*`: exact numbers as above, one step after another;
 * a result that is a double, or a number with one, with every operand a
 * double (`double`), so nothing on the way is a decimal of the engine's
 * choosing. A product or sum whose places no decimal has room for is
 * refused before it runs, saying so.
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
      const operands: Computed[] = [];
      for (const arg of args) {
        const each = operand(arg);
        if (each === null) return context.unsupported(WIDTH_UNKNOWN);
        const guarded = GUARDED.get(each.sql);
        operands.push({ ...each, sql: guarded?.result ?? each.sql, past: guarded !== undefined });
      }
      const [first, ...rest] = operands;
      if (first === undefined) throw new Error(`"${operator}" needs a value.`);
      let result: Computed = rest.length === 0 ? { ...first, sql: sql`(- ${first.sql})` } : first;
      for (const each of rest) {
        const next =
          operator === "*" ? multiplyExact(result, each) : addExact(result, each, operator);
        if (next === null) {
          return context.unsupported(
            operator === "*"
              ? tooManyPlaces(operands, context)
              : tooManyDigits("Databricks", VERBS[operator], context),
          );
        }
        result = { ...next, past: result.past || each.past || next.past };
      }
      // Once for them all: a step that is missing makes the next so.
      return exact(
        result.past ? { ...result, sql: orPast(result.sql, allPresent(args)) } : result,
        context,
      );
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
 * The digits a total has beyond its values', and as many as it has at most
 * where they have fewer ("sum aggregate function": `p + min(10, 31 - p)`).
 */
const TOTAL_DIGITS = 10;
const TOTAL_MOST = 31;

/**
 * A total of exact numbers, which keeps all their places, so it is exact, or
 * past its type. With ten digits more than its values it is past them only
 * for ten thousand million rows of the largest there are; with fewer it may
 * be, and says so. Whole numbers are totalled as decimals, since the
 * engine's total of them is a `BIGINT`.
 */
export function exactSum(context: CallContext): Compiled {
  const value = context.args[0] as Compiled;
  const each = operand(value);
  const past = (total: Sql, of: Sql) => orPast(total, sql`COUNT(${of}) > 0`);
  // A decimal whose digits are not known is totalled in its own type all the same.
  if (each === null) {
    return { sql: past(sql`SUM(${value.sql})`, value.sql), type: context.call.type };
  }
  const { precision, scale } = each.digits;
  const total = sql`SUM(${each.sql})`;
  const natural = precision + TOTAL_DIGITS;
  return exact(
    {
      sql: natural > TOTAL_MOST ? past(total, each.sql) : total,
      digits: { precision: Math.min(MOST, natural), scale },
    },
    context,
  );
}

/**
 * The largest whole number not above an exact number, as a decimal without
 * places, which has room for every one; a whole number is its own. A bin of
 * a whole width from a whole origin has the same start for both.
 */
export function floored(value: Compiled): Operand {
  if (value.type === "integer") return operand(value) ?? { sql: value.sql, digits: ANY_WHOLE };
  const digits = digitsOf(value);
  const precision = digits === null ? MOST : Math.min(MOST, wholeOf(digits) + 1);
  return { sql: sql`FLOOR(${value.sql})`, digits: { precision, scale: 0 } };
}

/**
 * `number - remainder`, the start of the bin a whole number is in
 * (`binWriter`): the remainder has at most the digits of a `BIGINT` width,
 * and may take a number at the end of 38 digits past them.
 */
export function lessRemainder(number: Operand, remainder: Sql, present: Sql): Operand {
  const less = addExact(number, { sql: remainder, digits: { precision: 21, scale: 0 } }, "-");
  if (less === null) throw new Error("A whole number has no places to lose.");
  return less.past ? { ...less, sql: orPast(less.sql, present) } : less;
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

/** Whether a value is an exact number in the statement: some a person is shown as one are found in doubles. */
const isExact = (value: Compiled): boolean =>
  (value.type === "integer" || value.type === "decimal") &&
  !/^(?:DOUBLE|FLOAT|REAL)$/i.test(value.databaseType ?? "");

/** The most whole digits and the most places of several numbers. */
interface Room {
  whole: number;
  scale: number;
}

const roomFor = (all: readonly Room[]): Room => ({
  whole: Math.max(0, ...all.map(({ whole }) => whole)),
  scale: Math.max(0, ...all.map(({ scale }) => scale)),
});

/** Whether one decimal holds every digit of each. */
const holds = (...all: Room[]): boolean => {
  const { whole, scale } = roomFor(all);
  return whole + scale <= MOST;
};

const roomOf = (digits: Digits): Room => ({ whole: wholeOf(digits), scale: digits.scale });

/** What the engine takes a value for beside a decimal: a `BIGINT` for one of twenty digits. */
function engineRoom(value: Compiled, digits: Digits): Room {
  const own = roomOf(digits);
  const wide = own.whole === WHOLE_TYPES.BIGINT && !isDecimalType(value.databaseType);
  return wide ? { ...own, whole: own.whole + 1 } : own;
}

/** A number constant, as exactly as it was written. */
interface Constant {
  text: string;
  /** The room of the type it is bound as (`exactType`), or would be if any held it. */
  room: Room;
  /** Whether it is bound as a `BIGINT` as it stands. */
  asBigint: boolean;
}

function constantOf(value: Compiled): Constant | null {
  const text = constantText(value);
  const digits = text === undefined ? null : (decimalOf(text) ?? literalDigits(text));
  if (text === undefined || digits === null) return null;
  return { text, room: roomOf(digits), asBigint: Number.isSafeInteger(value.literal?.value) };
}

const boundExactly = (value: Compiled, { text }: Constant): Compiled => ({
  ...value,
  sql: param(text, "exact"),
  type: text.includes(".") ? "decimal" : "integer",
});

/**
 * The largest number of `scale` places not above a constant, counted in
 * those places, and whether it is the constant itself.
 */
function floorAt({ text }: Constant, scale: number): { units: bigint; same: boolean } {
  const [whole = "", places = ""] = text.replace("-", "").split(".");
  const kept = BigInt(`${whole}${places.slice(0, scale).padEnd(scale, "0")}`);
  const same = !/[1-9]/.test(places.slice(scale));
  if (!text.startsWith("-")) return { units: kept, same };
  return { units: same ? -kept : -kept - 1n, same };
}

/** A count of `scale` places as plain digits. */
function written(units: bigint, scale: number): string {
  const digits = (units < 0n ? -units : units).toString().padStart(scale + 1, "0");
  const at = digits.length - scale;
  const text = scale === 0 ? digits : `${digits.slice(0, at)}.${digits.slice(at)}`;
  return units < 0n ? `-${text}` : text;
}

const FLIPPED: Record<Comparison, Comparison> = {
  "=": "=",
  "<": ">",
  "<=": ">=",
  ">": "<",
  ">=": "<=",
};

/**
 * `value op constant` where no decimal holds both: asked of the numbers of
 * the value's own type, which is as exact. No number of its places lies
 * between a constant and the largest of them that is not above it; one past
 * all that its type holds is above, or below, every value. `true` stands for
 * every value there is, and `false` for none.
 */
function withinType(
  operator: Comparison,
  constant: Constant,
  digits: Digits,
): { operator: Comparison; text: string } | boolean {
  const { units, same } = floorAt(constant, digits.scale);
  const past = 10n ** BigInt(digits.precision);
  const upward = operator === ">" || operator === ">=";
  if (units >= past) return operator !== "=" && !upward;
  if (units <= -past) return upward;
  if (same) return { operator, text: written(units, digits.scale) };
  if (operator === "=") return false;
  return { operator: upward ? ">" : "<=", text: written(units, digits.scale) };
}

type Refusal = { refused: string };

/** The stored values of a comparison or a choice, made decimals where that gives them room; else why not. */
function alike(values: readonly Compiled[], verb: string, context: CallContext) {
  const digits = values.map(digitsOf);
  if (digits.some((each) => each === null)) return { refused: WIDTH_UNKNOWN } satisfies Refusal;
  const known = digits as Digits[];
  if (holds(...values.map((value, index) => engineRoom(value, known[index] as Digits)))) {
    return [...values];
  }
  if (!holds(...known.map(roomOf))) {
    return { refused: tooManyDigits("Databricks", verb, context) } satisfies Refusal;
  }
  return values.map((value): Compiled => {
    const each = operand(value) as Operand;
    return { ...value, sql: each.sql, databaseType: decimalType(each.digits) };
  });
}

/**
 * A comparison (`operator`, or `in`) of exact numbers, exactly: constants
 * are the digits they were written with, never doubles, and the common type
 * of what is compared holds every digit of each. Where none does, a constant
 * is brought to the value's own type (`withinType`), and two columns are
 * refused. The stored value is compared as it is, so the engine can still
 * skip files by it.
 */
export const comparedExactly =
  (operator: Comparison | "!=" | "in", writer: FunctionWriter): FunctionWriter =>
  (context) => {
    const stored = context.args.filter(({ literal }) => literal === undefined);
    const constants = context.args.map((arg) =>
      arg.literal === undefined ? null : constantOf(arg),
    );
    const given = constants.filter((each) => each !== null);
    // Beside a missing value a number is as it is, and one in bins is compared as a range of the
    // number (`compareBinned`).
    const alone = stored.length + given.length < 2;
    if (alone || !stored.every(isExact) || stored.some(({ binned }) => binned !== undefined)) {
      return writer(context);
    }
    const whole = stored.every(({ type }) => type === "integer");
    if (whole && given.every(({ asBigint }) => asBigint)) return writer(context);

    const values = alike(stored, "compare", context);
    if ("refused" in values) return context.unsupported(values.refused);
    const rooms = values.map((value) => engineRoom(value, digitsOf(value) as Digits));
    const bigints = given.some(({ asBigint }) => asBigint) ? [{ whole: 20, scale: 0 }] : [];
    const asGiven = holds(...rooms, ...bigints, ...given.map(({ room }) => room));
    let next = 0;
    const args = context.args.map((arg, index): Compiled => {
      if (arg.literal === undefined) return values[next++] as Compiled;
      const constant = constants[index] ?? null;
      return constant === null || (asGiven && constant.asBigint)
        ? arg
        : boundExactly(arg, constant);
    });
    if (asGiven || holds(...rooms, ...given.map(({ room }) => room))) {
      return writer({ ...context, args });
    }
    if (values.length > 1) {
      return context.unsupported(tooManyDigits("Databricks", "compare", context));
    }
    const digits = digitsOf(values[0] as Compiled) as Digits;
    const equalTo = (constant: Constant) => {
      const own = withinType("=", constant, digits);
      return typeof own === "object" ? { ...constant, text: own.text } : null;
    };
    if (operator === "in") {
      // A constant that is none of the type's numbers is no value's, and is left out.
      const listed = args.flatMap((arg, index) => {
        const constant = constants[index] ?? null;
        if (constant === null) return [arg];
        const own = equalTo(constant);
        return own === null ? [] : [boundExactly(arg, own)];
      });
      return writer({ ...context, args: listed });
    }
    const [left, right] = args as [Compiled, Compiled];
    const flipped = left.literal !== undefined;
    const [value, other] = flipped ? [right, left] : [left, right];
    const constant = given[0] as Constant;
    const base = operator === "!=" ? "=" : operator;
    const asked = withinType(flipped ? FLIPPED[base] : base, constant, digits);
    if (typeof asked === "object") {
      const bound = boundExactly(other, { ...constant, text: asked.text });
      if (operator === "!=") return writer({ ...context, args: [value, bound] });
      return {
        sql: sql`(${value.sql} ${raw(asked.operator)} ${bound.sql})`,
        type: "boolean",
      };
    }
    // True or false of every value; missing where it is, which `!=` counts as different.
    const always = operator === "!=" ? raw("(1 = 1)") : sql`(${value.sql} IS NOT NULL)`;
    return {
      sql: asked || operator === "!=" ? always : raw("(1 = 0)"),
      type: "boolean",
      definite: true,
    };
  };

/**
 * `case` and `coalesce` of decimals, whose values are each made a decimal,
 * so the type the engine gives the choice holds every digit of each, or
 * refused. `values` says which arguments are values, a `case`'s conditions
 * being none.
 */
export const chosenExactly =
  (writer: FunctionWriter, values: (index: number, count: number) => boolean): FunctionWriter =>
  (context) => {
    if (context.call.type !== "decimal") return writer(context);
    const { args } = context;
    const isValue = (arg: Compiled, index: number) =>
      values(index, args.length) && arg.literal?.value !== null;
    const chosen = args.filter(isValue);
    if (!chosen.every(isExact)) return writer(context);
    const operands = chosen.map(operand);
    if (operands.some((each) => each === null)) return context.unsupported(WIDTH_UNKNOWN);
    const known = operands as Operand[];
    if (!holds(...known.map(({ digits }) => roomOf(digits)))) {
      return context.unsupported(tooManyDigits("Databricks", "choose between", context));
    }
    let next = 0;
    return writer({
      ...context,
      args: args.map((arg, index): Compiled => {
        if (!isValue(arg, index)) return arg;
        const { sql: own, digits } = known[next++] as Operand;
        return { ...arg, sql: own, digits, databaseType: decimalType(digits) };
      }),
    });
  };
