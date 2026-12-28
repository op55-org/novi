import { type BaseType, type Binning, binEdges, HUGE_BINS } from "@novi/core";
import { type Comparison, FLIPPED, type ResolvedExpr } from "@novi/query";
import {
  type CallContext,
  type Compiled,
  type Dialect,
  type FunctionWriter,
  type ListChoice,
  type ListSubject,
  remainderOf,
  type TextMatch,
} from "../dialect.ts";
import { exactDivide } from "../dialects/doubles.ts";
import { join, numberParam, param, raw, type Sql, soleParam, sql, wholeParam } from "../sql.ts";
import { bounded } from "./expr.ts";
import { readable } from "./presence.ts";
import { compareBinned, TIME_WRITERS } from "./time.ts";

/**
 * The SQL of registry functions that is the same on every engine, or differs
 * only through the dialect's hooks. A dialect starts from these, overrides
 * what it writes differently, and leaves out what it cannot do (those are
 * then written through their expansions, or reported as unsupported).
 */

const bool = (value: Sql): Compiled => ({ sql: value, type: "boolean", condition: true });
/** A condition that is true or false for every row, never missing. */
const definite = (value: Sql): Compiled => ({ ...bool(value), definite: true });
const typed = (value: Sql, type: BaseType): Compiled => ({ sql: value, type });
const args = (context: CallContext): Sql[] => context.args.map((arg) => arg.sql);

const isNull = (value: Compiled): boolean =>
  value.literal !== undefined && value.literal.value === null;

/**
 * True where a condition does not hold, missing included: the negation of
 * `=`, `in`, and every other condition, never missing itself. Written as
 * the dialect says (`Dialect.definite`) when it is given.
 */
export const negation = (condition: Sql, dialect?: Dialect): Sql =>
  dialect?.definite?.(condition, true) ?? sql`(${condition} IS NOT TRUE)`;

/** True where a condition holds, and false where it does not or is missing. */
export const affirmation = (condition: Sql, dialect?: Dialect): Sql =>
  dialect?.definite?.(condition, false) ?? sql`(${condition} IS TRUE)`;

/**
 * Two values compared. A missing value is not anything, so a comparison with
 * one is false (as in SQL, where it is missing and a filter drops the row);
 * `=` with the missing constant asks whether the value is missing. Times are
 * compared through `TimeOps.compare`, numbers in bins as ranges.
 */
function compareValues(context: CallContext, operator: Comparison): Compiled {
  const [first, second] = context.args as [Compiled, Compiled];
  if (operator === "=" && (missesDouble(first, second) || missesDouble(second, first)))
    return definite(raw("(1 = 0)"));
  const left = asDouble(first, second);
  const right = asDouble(second, first);
  if (operator === "=" && (isNull(left) || isNull(right))) {
    if (isNull(left) && isNull(right)) return definite(raw("(1 = 1)"));
    return definite(sql`(${readable(isNull(left) ? right : left).sql} IS NULL)`);
  }
  if (left.time !== undefined && right.time !== undefined) {
    return bool(context.time.compare(operator, left, right));
  }
  // A number constant: a double, or exact digits (`as: "number"`).
  const constant = (value: Compiled): number | string | undefined =>
    typeof value.literal?.value === "number" ||
    (typeof value.literal?.value === "string" && value.literal.as === "number")
      ? value.literal.value
      : undefined;
  const leftNumber = constant(left);
  const rightNumber = constant(right);
  if (left.binned && rightNumber !== undefined) {
    const range = compareBinned(operator, left, rightNumber);
    if (range) return bool(range);
  }
  if (right.binned && leftNumber !== undefined) {
    const range = compareBinned(FLIPPED[operator], right, leftNumber);
    if (range) return bool(range);
  }
  if (operator === "=") {
    const stored = storedEquality(left, right) ?? storedEquality(right, left);
    if (stored !== undefined) return bool(stored);
  }
  const stored =
    storedComparison(left, right, operator) ?? storedComparison(right, left, FLIPPED[operator]);
  if (stored !== undefined) return bool(stored);
  return bool(sql`(${left.sql} ${raw(operator)} ${right.sql})`);
}

/** Exact whole digits that rounding to the nearest double would change.
 * Fractional choices still use the nearest double, as in 0.1. */
function missesDouble(constant: Compiled, other: Compiled): boolean {
  const literal = constant.literal;
  if (other.type !== "float" || literal?.as !== "number" || typeof literal.value !== "string")
    return false;
  const whole = /^([+-]?\d+)(?:\.0*)?$/.exec(literal.value.trim())?.[1];
  return whole !== undefined && BigInt(whole) !== BigInt(Number(whole));
}

/**
 * A constant compared with a double: exact digits as the double nearest
 * them, which is how every engine but SQLite compares a double with a
 * number (SQLite compares a whole number exactly, so 9007199254740993
 * would not equal the double 9007199254740992 it rounds to). Anything else
 * as it is.
 */
function asDouble(constant: Compiled, other: Compiled): Compiled {
  const literal = constant.literal;
  if (other.type !== "float" || literal?.as !== "number" || typeof literal.value !== "string") {
    return constant;
  }
  // At most 38 digits, so always finite and never below the normal doubles.
  const value = Number(literal.value);
  return { sql: numberParam(value), type: "float", literal: { value } };
}

/**
 * A column read through an expression (`StoredRead`) compared with a
 * constant, written on the column as stored where the dialect says how.
 */
function storedComparison(value: Compiled, other: Compiled, operator: Comparison): Sql | undefined {
  const compare = value.storedRead?.compare;
  if (compare === undefined || other.literal === undefined || other.literal.value === null) {
    return undefined;
  }
  return compare(operator, other);
}

/**
 * A column read from a stored type, equal to a constant or to a column
 * stored alike, compared as stored (`StoredText`, and `StoredRead` with a
 * `key`), so the engine can use the column's indexes. Undefined where it
 * must be compared as read.
 */
function storedEquality(value: Compiled, other: Compiled): Sql | undefined {
  const own = value.storedRead;
  if (
    own?.key !== undefined &&
    other.storedRead !== undefined &&
    other.storedRead.key === own.key
  ) {
    // Columns read so are equal as stored where they are present (a double that is finite).
    const equal = sql`(${own.column} = ${other.storedRead.column})`;
    return own.present === undefined ? equal : sql`(${equal} AND ${own.present})`;
  }
  const text = value.storedText;
  if (text === undefined) return undefined;
  const same = other.storedText;
  if (same !== undefined) {
    return text.key !== undefined && text.key === same.key
      ? sql`(${text.column} = ${same.column})`
      : undefined;
  }
  return other.literal !== undefined ? text.equals?.(other.sql) : undefined;
}

function comparison(operator: Comparison): FunctionWriter {
  return (context) => compareValues(context, operator);
}

/** "Is not": true where the values are not equal, or either is missing. */
const notEqual: FunctionWriter = (context) => {
  const [left, right] = context.args as [Compiled, Compiled];
  if (isNull(left) || isNull(right)) {
    if (isNull(left) && isNull(right)) return definite(raw("(1 = 0)"));
    return definite(sql`(${readable(isNull(left) ? right : left).sql} IS NOT NULL)`);
  }
  return definite(negation(compareValues(context, "=").sql, context.dialect));
};

/**
 * Constants bound as one list, where the dialect takes a list as one value
 * (`Dialect.bindList`); undefined to bind each as its own, as the only one
 * of a list is. But for exact digits: an engine that takes a list as one
 * value reads the choices in the column's type there, and between
 * parentheses in their own, which it can refuse beside the column's.
 */
function boundList(
  context: CallContext,
  choices: readonly ListChoice[],
  subject: ListSubject,
): Sql | { refused: string } | undefined {
  const bind = context.dialect.bindList;
  if (bind === undefined || (choices.length < 2 && choices[0]?.kind !== "exact")) return undefined;
  return bind(choices, subject);
}

/** The constants bound, where each is one bound value and none is missing; else undefined. */
function choicesOf(values: readonly Compiled[]): ListChoice[] | undefined {
  const choices: ListChoice[] = [];
  for (const value of values) {
    const bound = soleParam(value.sql);
    if (bound === undefined || bound.value === null) return undefined;
    choices.push({ value: bound.value, kind: bound.type });
  }
  return choices;
}

/**
 * A stored time compared with each time constant, as `=` compares one: the
 * constants equal to one stored value each (`TimeOps.storedEqual`) bound as
 * one list against the stored column, where the dialect takes one; the
 * rest, and all where it does not, compared one at a time.
 */
function timeChoices(
  context: CallContext,
  subject: Compiled,
  values: readonly Compiled[],
): Sql[] | { refused: string } {
  const parts: Sql[] = [];
  const points: { value: Compiled; point: ListChoice }[] = [];
  for (const value of values) {
    const point = context.dialect.bindList && context.time.storedEqual(subject, value);
    if (point === "none") continue;
    if (point) points.push({ value, point });
    else parts.push(context.time.compare("=", subject, value));
  }
  const column = subject.stored?.column;
  const list =
    column === undefined
      ? undefined
      : boundList(
          context,
          points.map(({ point }) => point),
          { type: subject.type, databaseType: subject.databaseType },
        );
  if (list !== undefined && "refused" in list) return list;
  if (list !== undefined) parts.push(sql`${column as Sql} IN ${list}`);
  else for (const { value } of points) parts.push(context.time.compare("=", subject, value));
  return parts;
}

/**
 * `value IN (…)`, split into several joined by `OR` past the dialect's
 * longest list, or one list bound as one value where the dialect takes
 * one (`Dialect.bindList`). The missing constant in the list matches a
 * missing value.
 * A column read from a stored type that compares each value as stored its
 * own way (`StoredText`, or a `StoredRead` that is not equal as stored)
 * compares each value as one value is compared, so the engine can still
 * use the column.
 */
const inList: FunctionWriter = (context) => {
  const [subject, ...all] = context.args as [Compiled, ...Compiled[]];
  const missing = all.some(isNull);
  const values = all
    .filter((value) => !isNull(value) && !missesDouble(value, subject))
    .map((value) => asDouble(value, subject));
  const parts: Sql[] = [];
  const read = subject.storedRead;
  if (subject.time !== undefined) {
    const compared = timeChoices(context, subject, values);
    if ("refused" in compared) return context.unsupported(compared.refused);
    parts.push(...compared);
  } else if (
    subject.storedText !== undefined ||
    (read?.compare !== undefined && read.equalsAsStored !== true)
  ) {
    for (const value of values) {
      parts.push(
        storedEquality(subject, value) ??
          storedComparison(subject, value, "=") ??
          sql`(${subject.sql} = ${value.sql})`,
      );
    }
  } else {
    // Constants are compared with a column as stored where that is the same (`StoredRead`).
    const asStored =
      subject.storedRead?.equalsAsStored === true &&
      values.every((value) => value.literal !== undefined)
        ? subject.storedRead.column
        : subject.sql;
    const choices = choicesOf(values);
    const list =
      choices === undefined
        ? undefined
        : boundList(context, choices, { type: subject.type, databaseType: subject.databaseType });
    if (list !== undefined && "refused" in list) return context.unsupported(list.refused);
    if (list !== undefined) parts.push(sql`${asStored} IN ${list}`);
    else {
      const size = Math.max(1, context.dialect.maxInList);
      for (let start = 0; start < values.length; start += size) {
        const chunk = values.slice(start, start + size).map((value) => value.sql);
        parts.push(sql`${asStored} IN (${join(chunk, ", ")})`);
      }
    }
  }
  if (missing) parts.push(sql`${readable(subject).sql} IS NULL`);
  if (parts.length === 0) return definite(raw("(1 = 0)"));
  return bool(parts.length === 1 ? sql`(${parts[0] as Sql})` : sql`(${join(parts, " OR ")})`);
};

/**
 * `round` of a double of 1e19 or more, which is a whole number: itself to
 * `places` of zero or more, and from 1e27 to any places `round` takes (its
 * shortest decimal has no digit below 10^10 there); between, `between`,
 * the dialect's rounding of its digits as a whole decimal.
 */
export function roundLarge(value: Sql, places: number, between: Sql): Sql {
  if (places >= 0) return value;
  return sql`(CASE WHEN ABS(${value}) >= 1e27 THEN ${value} ELSE ${between} END)`;
}

/**
 * `round` of a double, halves away from zero, as the decimal it shows: the
 * double written as the shortest decimal that reads back as it, and rounded
 * as that decimal. For an engine whose decimals have 38 digits, whose cast
 * of a double to `VARCHAR` gives that shortest text, and whose cast of such
 * text to a decimal rounds halves away from zero.
 */
export function roundShown(value: Sql, places: number): Sql {
  // The decimal must hold every digit of the text, or the cast rounds it
  // first and can carry it across the half (0.000000000049999999999 to
  // 18 places is 0.000000000050000000). A double's text has at most 17
  // significant digits: from 0.1 they end within 18 places; below, a
  // number that rounds to more than zero starts within `places + 1`
  // places and ends within 28, which 37 places hold.
  const digits = raw(String(places));
  const text = sql`CAST(${value} AS VARCHAR)`;
  const half = raw(`5e${-places - 1}`);
  // From 1e19 a double is a whole number (`roundLarge`).
  const large = roundLarge(
    value,
    places,
    sql`CAST(ROUND(CAST(${text} AS DECIMAL(38, 0)), ${digits}) AS DOUBLE)`,
  );
  return sql`(CASE WHEN ABS(${value}) < ${half} THEN CAST(0 AS DOUBLE) WHEN ABS(${value}) < 0.1 THEN CAST(ROUND(CAST(${text} AS DECIMAL(38, 37)), ${digits}) AS DOUBLE) WHEN ABS(${value}) < 1e19 THEN CAST(ROUND(CAST(${text} AS DECIMAL(38, 18)), ${digits}) AS DOUBLE) ELSE ${large} END)`;
}

/** The digits a `round` call rounds to: its constant second argument, or none. */
export function roundDigits(context: CallContext): number {
  const digits = context.call.args[1];
  if (digits === undefined) return 0;
  const value = digits.kind === "literal" ? digits.value : undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || Math.abs(value) > 10) {
    throw new Error("round's digits must be a whole number from -10 to 10.");
  }
  return value;
}

/**
 * A `LIKE` pattern matching `needle` where asked, with `!` as the escape
 * character: `%`, `_`, and `!` in the needle match themselves. A constant
 * needle is escaped here and bound; another expression is escaped in SQL.
 */
export function likePattern(needle: Compiled, where: TextMatch, dialect: Dialect): Sql {
  const constant = needle.literal?.value;
  if (typeof constant === "string") {
    const escaped = constant.replace(/[!%_]/g, (char) => `!${char}`);
    const pattern =
      where === "contains" ? `%${escaped}%` : where === "starts" ? `${escaped}%` : `%${escaped}`;
    return param(pattern, "text");
  }
  const escaped = sql`REPLACE(REPLACE(REPLACE(${needle.sql}, '!', '!!'), '%', '!%'), '_', '!_')`;
  const percent = raw("'%'");
  const parts =
    where === "contains"
      ? [percent, escaped, percent]
      : where === "starts"
        ? [escaped, percent]
        : [percent, escaped];
  return dialect.joinText(parts);
}

/**
 * What a condition of a list of values is asked of: the value that must be
 * there, or the one a search looks for text in, a number's as text. Undefined
 * for any other condition. Asked of a stored column, neither leaves the
 * engine a part of the table to pass over, but for its missing values.
 */
export function listedBy(condition: ResolvedExpr): ResolvedExpr | undefined {
  if (condition.kind !== "call") return undefined;
  const [value, needle] = condition.args;
  if (condition.fn.name === "not-null") return value;
  if (condition.fn.name !== "contains" || needle?.kind !== "literal") return undefined;
  return value?.kind === "call" && value.fn.name === "to-text" ? value.args[0] : value;
}

function textMatch(where: TextMatch): FunctionWriter {
  return (context) => {
    const [text, needle] = context.args as [Compiled, Compiled];
    const caseSensitive = context.call.options.caseSensitive === true;
    return bool(context.dialect.textMatch(text.sql, needle, where, caseSensitive));
  };
}

/** Values of a case or coalesce brought to one kind of time, when they are times of different kinds. */
function unify(
  context: CallContext,
  values: Compiled[],
): { values: Sql[]; time?: Compiled["time"] } {
  const times = new Set(
    values.filter((value) => value.literal?.value !== null).map((value) => value.time),
  );
  if (times.size <= 1) return { values: values.map((value) => value.sql), time: [...times][0] };
  return {
    values: values.map((value) =>
      value.time === undefined ? value.sql : context.time.toInstant(value),
    ),
    time: "instant",
  };
}

const caseWriter: FunctionWriter = (context) => {
  const all = context.args;
  const valueIndexes: number[] = [];
  for (let index = 1; index < all.length; index += 2) valueIndexes.push(index);
  if (all.length % 2 === 1) valueIndexes.push(all.length - 1);
  const unified = unify(
    context,
    valueIndexes.map((index) => all[index] as Compiled),
  );
  const valueAt = new Map(
    valueIndexes.map((index, position) => [index, unified.values[position] as Sql]),
  );
  const branches: Sql[] = [];
  for (let index = 0; index + 1 < all.length; index += 2) {
    branches.push(sql`WHEN ${(all[index] as Compiled).sql} THEN ${valueAt.get(index + 1) as Sql}`);
  }
  const otherwise =
    all.length % 2 === 1 ? sql` ELSE ${valueAt.get(all.length - 1) as Sql}` : raw("");
  return {
    sql: sql`(CASE ${join(branches, " ")}${otherwise} END)`,
    type: context.call.type,
    time: unified.time,
  };
};

const coalesce: FunctionWriter = (context) => {
  const unified = unify(context, context.args);
  return {
    sql: sql`COALESCE(${join(unified.values, ", ")})`,
    type: context.call.type,
    time: unified.time,
  };
};

/**
 * Whole-number arithmetic with each whole-number operand first made `wide`
 * (as a dialect writes it: cast to its widest whole-number type that fails
 * rather than wraps, or to one that holds every result): an engine that
 * computes in the operands' own type would fail on two small numbers whose
 * sum it could hold, or wrap. Other numbers are written as they are, and so
 * is a whole number computed with a double, which the engine makes a
 * double first.
 */
export function widenedArithmetic(
  wide: (value: Compiled, context: CallContext) => Sql,
): Record<"+" | "-" | "*" | "abs", FunctionWriter> {
  const operand = (value: Compiled, context: CallContext): Sql =>
    value.type === "integer" && context.call.type !== "float" ? wide(value, context) : value.sql;
  const infixWide =
    (operator: string): FunctionWriter =>
    (context) =>
      typed(
        sql`(${join(
          context.args.map((arg) => operand(arg, context)),
          ` ${operator} `,
        )})`,
        context.call.type,
      );
  return {
    "+": infixWide("+"),
    "*": infixWide("*"),
    "-": (context) => {
      const [value, other] = context.args as [Compiled, Compiled | undefined];
      return typed(
        other === undefined
          ? sql`(- ${operand(value, context)})`
          : sql`(${operand(value, context)} - ${operand(other, context)})`,
        context.call.type,
      );
    },
    abs: (context) =>
      typed(sql`ABS(${operand(context.args[0] as Compiled, context)})`, context.call.type),
  };
}

/**
 * `bin`: the lower edge of the bin a number is in, by the one definition of
 * `@novi/core`'s bins. A whole or exact number in bins of a whole-number
 * width from a whole-number origin is binned exactly: the value less how
 * far it lies past the start of its bin. That remainder is found from the
 * value's own remainder, which is less than the width, and the origin's,
 * worked out here: `((x % w) + (2w - o mod w)) % w`. So nothing computed on
 * the way is larger than the value or three widths, and a bin whose start
 * the type holds is found even beside the type's ends (9223372036854775807
 * in bins of 10 from -10 is 9223372036854775800), and no division through a
 * double loses digits. `minus` writes a subtraction as the dialect computes
 * it exactly; `value` is the number as the dialect wants it computed with;
 * `exact` whether the engine's remainder keeps a number of that kind exact;
 * and `valueRemainder` the value's remainder by the width, truncated toward
 * zero, where the dialect finds it another way than `Dialect.remainder`.
 * Other bins are found in doubles (`binnedDouble`).
 */
export function binWriter(
  minus: (left: Sql, right: Sql, context: CallContext) => Sql = (left, right) =>
    sql`(${left} - ${right})`,
  value: (number: Compiled, context: CallContext) => Sql = (number) => number.sql,
  exact: (number: Compiled) => boolean = (number) =>
    number.type === "integer" || number.type === "decimal",
  valueRemainder?: (x: Sql, width: Sql, number: Compiled) => Sql,
): FunctionWriter {
  return (context) => {
    const { dialect } = context;
    const [number] = context.args as [Compiled];
    const binning = context.call.binning;
    if (!binning) return context.unsupported("A bin needs a width.");
    const whole =
      exact(number) &&
      Number.isSafeInteger(binning.width) &&
      binning.width > 0 &&
      Number.isSafeInteger(binning.origin);
    // Bins whose edges or whose count from the origin could pass a double's range.
    const computable =
      binning.width <= 2 ** 960 &&
      Math.abs(binning.origin) <= 2 ** 1000 &&
      Math.abs(binning.origin) / binning.width <= 2 ** 1000;
    if (!whole && !computable) {
      return context.unsupported(
        "These bins are too wide, or start too far from zero, to compute. Choose a smaller width, or bins that start nearer zero.",
      );
    }
    const binned = { width: binning.width, origin: binning.origin, of: number, exact: whole };
    if (whole) {
      const x = value(number, context);
      const w = BigInt(binning.width);
      const past = ((BigInt(binning.origin) % w) + w) % w;
      const width = param(binning.width, "integer");
      // Up to twice the width: past what a JavaScript number holds exactly, bound as its digits.
      const lift = wholeParam(2n * w - past);
      const own = valueRemainder?.(x, width, number) ?? remainderOf(dialect, x, width);
      const remainder = remainderOf(dialect, sql`(${own} + ${lift})`, width);
      return { sql: minus(x, remainder, context), type: context.call.type, binned };
    }
    return {
      sql: binnedDouble(dialect, number.sql, binning),
      type: context.call.type,
      binned,
    };
  };
}

/**
 * The lower edge of the bin `number` is in, in doubles, as `binIndex` and
 * `binEdge` of `@novi/core` find it: the floor of the quotient, corrected
 * by comparing the number as it is with the edges either side, each edge
 * computed with the same operations as core's. A filter on the bin compares
 * the number with those edges too (`compareBinned`), so it selects the rows
 * the bin counts.
 */
export function binnedDouble(dialect: Dialect, number: Sql, binning: Binning): Sql {
  const edges = binEdges(binning);
  const constant = (value: number) =>
    param(value, Number.isSafeInteger(value) ? "integer" : "number");
  // An edge is a whole number over a power of ten: never past the range,
  // nor too small to hold (`binWriter` refuses bins that would be).
  const exact =
    dialect.quotient ??
    ((a: Sql, b: Sql) => dialect.divide({ sql: a, type: "unknown" }, { sql: b, type: "unknown" }));
  const edge = (index: Sql) => {
    const scaled = sql`(${index} * ${constant(edges.a)} + ${constant(edges.b)})`;
    return edges.p === 1 ? scaled : exact(scaled, constant(edges.p));
  };
  const difference = sql`(${number} - ${constant(binning.origin)})`;
  const width = constant(binning.width);
  // Where `divide` guards the division, the quotient is written without the
  // guard: it is in range (`binWriter`'s bounds), and a difference too small
  // to divide by the width without becoming zero has the floor of its sign.
  const quotient =
    dialect.quotient === undefined
      ? dialect.divide({ sql: difference, type: "unknown" }, { sql: width, type: "unknown" })
      : sql`(CASE WHEN ABS(${difference}) >= ${param(binning.width * 2 ** -1000, "number")} THEN ${dialect.quotient(difference, width)} WHEN ${difference} < 0 THEN -0.5 WHEN ${difference} >= 0 THEN 0 END)`;
  const guess = dialect.floor?.(quotient) ?? sql`FLOOR(${quotient})`;
  const reached = (index: Sql) => sql`(CASE WHEN ${edge(index)} <= ${number} THEN 1 ELSE 0 END)`;
  const start = edge(sql`(${guess} - 1 + ${reached(guess)} + ${reached(sql`(${guess} + 1)`)})`);
  // A number this far from zero is its own bin's start (`HUGE_BINS`), and
  // its quotient by the width could pass the largest double. It is written
  // as a double, as the dialect's quotients are (a division by one is
  // exact), so both branches have one type.
  const huge = HUGE_BINS * Math.abs(binning.width);
  const itself = exact(number, constant(1));
  return sql`(CASE WHEN ABS(${number}) >= ${param(huge, "number")} THEN ${itself} ELSE ${start} END)`;
}

/**
 * `exp` for an engine that fails a double past its range: missing past the
 * largest double, and zero where the result is at most 2^-1075, as where
 * infinity is held. Both edges fall between neighbouring doubles of the
 * argument far from any result's rounding (`exp` of the double at 709.78…
 * is 21 units below the largest double, and of the next 80 above), so the
 * argument decides them exactly; just above the lower edge, where a
 * result is the smallest double, it is written as that double, so no
 * engine's `exp` can make it zero there.
 */
const guardedExp = (value: Sql): Sql =>
  sql`(CASE WHEN ${value} > 709.782712893384 THEN NULL WHEN ${value} <= -745.1332191019412 THEN 0.0 WHEN ${value} < -744.04 THEN ${raw("4.9406564584124654e-324")} ELSE EXP(${value}) END)`;

/**
 * `exp` as `guardedExp`, for an engine that holds no subnormal double: zero
 * where the result is below the smallest normal double, whose logarithm is
 * -708.3964185322641.
 */
export const normalExp = (value: Sql): Sql =>
  sql`(CASE WHEN ${value} > 709.782712893384 THEN NULL WHEN ${value} < -708.3964185322641 THEN 0.0 ELSE EXP(${value}) END)`;

/**
 * `power`, with arguments out of its domain made missing before the engine
 * sees them, so none raises an error (PostgreSQL would, even inside a CASE
 * branch it folds while planning). Where the engine fails a double past its
 * range (no `Dialect.finite`), a power past the largest double is missing
 * and one of at most 2^-1075 is zero. The power's natural logarithm, from
 * `ln` (the engine's) of the base, decides that wherever it is more than
 * 10^-9 from either edge, with no step that can leave the range; within
 * that of an edge, the power is computed as `h × h` from its square root
 * `h`, which is far from both, and decided on that product. On an engine
 * that holds no `subnormal` double, a power whose logarithm is below the
 * smallest normal double's is zero.
 */
export function powerWriter(ln: string, subnormal = true): FunctionWriter {
  return (context) => {
    const [base, exponent] = context.args as [Compiled, Compiled];
    const b = base.sql;
    const e = exponent.sql;
    const defined = sql`(CASE WHEN (${b} < 0 AND ${e} <> FLOOR(${e})) OR (${b} = 0 AND ${e} < 0) THEN NULL ELSE ${b} END)`;
    const power = sql`POWER(${defined}, ${e})`;
    if (context.dialect.overflow === "infinity") return typed(power, "float");
    // e × ln|b| past `bound`, or below it, decided by dividing, which cannot leave the range.
    const log = sql`NULLIF(${raw(ln)}(CASE WHEN ${b} <> 0 THEN ABS(${b}) END), 0)`;
    const past = (bound: string) =>
      sql`((${log} > 0 AND ${e} > ${raw(bound)} / ${log}) OR (${log} < 0 AND ${e} < ${raw(bound)} / ${log}))`;
    const below = (bound: string) =>
      sql`((${log} > 0 AND ${e} < ${raw(bound)} / ${log}) OR (${log} < 0 AND ${e} > ${raw(bound)} / ${log}))`;
    // Each step is entered on a condition on its operand's own size, so
    // planning never computes one that fails (see `guardedProduct`).
    const root = sql`POWER(ABS(${defined}), (CASE WHEN ABS(${e}) >= 1e-300 THEN ${e} * 0.5 END))`;
    const sign = sql`(CASE WHEN ${b} >= 0 OR ABS(${e}) < 1 THEN 1 WHEN FLOOR(${e} * 0.5) * 2 = ${e} THEN 1 ELSE -1 END)`;
    const square = sql`(${sign} * ${root}) * ${root}`;
    const high = sql`(CASE WHEN ABS((${root} * 0.5) * ${root}) >= ${raw(String(2 ** 1023))} THEN NULL ELSE ${square} END)`;
    const scaled = sql`(${root} * ${raw(String(2 ** 600))})`;
    const low = sql`(CASE WHEN ${scaled} * ${scaled} <= ${raw(String(2 ** 125))} THEN 0.0 ELSE ${square} END)`;
    const zero = subnormal
      ? sql`WHEN ${below("-745.1332191029412")} THEN 0.0`
      : sql`WHEN ${below("-708.3964185322641")} THEN 0.0`;
    const nearZero = subnormal ? sql`WHEN ${below("-745.1332191009412")} THEN ${low} ` : raw("");
    return typed(
      sql`(CASE WHEN ${past("709.782712894384")} THEN NULL ${zero} WHEN ${past("709.782712892384")} THEN ${high} ${nearZero}ELSE ${power} END)`,
      "float",
    );
  };
}

/** `floor` or `ceil`: a whole number is its own; other numbers through the engine's function. */
const wholeOr =
  (name: string): FunctionWriter =>
  (context) => {
    const value = context.args[0] as Compiled;
    if (value.type === "integer") {
      const { sql: same, databaseType, digits } = value;
      return { sql: same, type: context.call.type, databaseType, digits };
    }
    return typed(sql`${raw(name)}(${value.sql})`, context.call.type);
  };

const simple =
  (name: string): FunctionWriter =>
  (context) =>
    typed(sql`${raw(name)}(${join(args(context), ", ")})`, context.call.type);

const infix =
  (operator: string): FunctionWriter =>
  (context) =>
    typed(sql`(${join(args(context), ` ${operator} `)})`, context.call.type);

/**
 * A continuous quantile (`median`, `percentile`) of numbers: `quantile` is
 * the engine's aggregate of the values as they are stored, so the answer is
 * one of them, or the engine's own step between two of them
 * (`lo + (hi - lo) × f`). Where that step leaves a double's range (two
 * values near the largest double, of opposite signs), the answer is not
 * finite, and is made missing where it is read (`Compiled.nonFinite`):
 * keeping it finite would take a second quantile of every group's values.
 */
export function quantileOf(
  context: CallContext,
  quantile: (value: Sql) => Sql,
  double: (value: Sql) => Sql = (value) => value,
): Compiled {
  const value = double((context.args[0] as Compiled).sql);
  return { sql: quantile(value), type: "float" };
}

/**
 * The largest magnitude a value of a variance or a standard deviation may
 * have, 2^440 (about 2.8e132): the running sums an engine keeps of larger
 * values, and of their squared distances from the mean, can leave a
 * double's range over a table's rows. Where a group holds a larger value,
 * or one that is not finite, its variance and standard deviation are
 * missing (`varianceOf`).
 */
export const VARIANCE_BOUND = 2 ** 440;

/**
 * A variance or standard deviation (`aggregate`, the engine's) of values
 * bounded by `VARIANCE_BOUND`: a larger value, or one that is not finite,
 * is given to it as `poison`, which makes the result not finite (made
 * missing where it is used), where the engine's own aggregate would fail
 * or make a number up.
 */
export function varianceOf(
  context: CallContext,
  aggregate: (value: Sql) => Sql,
  poison: Sql,
): Compiled {
  const value = (context.args[0] as Compiled).sql;
  const bounded = sql`(CASE WHEN ABS(${value}) > ${raw(String(VARIANCE_BOUND))} THEN ${poison} ELSE ${value} END)`;
  return { sql: aggregate(bounded), type: "float", nonFinite: true };
}

/**
 * An aggregate of one value. With `keepTime` (the smallest and largest) the
 * result is the time it picks, picked in time order (`TimeOps.sortable`).
 */
const aggregate =
  (name: string, keepTime = false): FunctionWriter =>
  (context) => {
    const [first] = context.args as [Compiled];
    const value = keepTime && first.time !== undefined ? context.time.sortable(first) : first;
    return {
      sql: sql`${raw(name)}(${value.sql})`,
      type: context.call.type,
      time: keepTime ? value.time : undefined,
      reading: keepTime ? value.reading : undefined,
    };
  };

/**
 * Where `substring` starts and how many characters it takes, as SQL counts
 * them: a start before the first character counts the positions before it
 * (from 0, 3 characters are the first 2), and a length below none takes
 * none. Engines that count a negative start from the end of the text
 * (SQLite, DuckDB, MySQL), or fail on a negative length (PostgreSQL), are
 * given a start of at least 1 and a length of at least 0. Missing when
 * either is missing.
 */
export function substringBounds(
  context: CallContext,
  start: Compiled,
  length: Compiled | undefined,
): { begin: Sql; count: Sql | undefined } {
  const from = context.dialect.toInteger(start.sql);
  const begin = sql`(CASE WHEN ${from} < 1 THEN 1 ELSE ${from} END)`;
  if (length === undefined) return { begin, count: undefined };
  const take = context.dialect.toInteger(length.sql);
  // Before the first character, length + start - 1 of it remain; written so
  // no step leaves a 32-bit whole number (the length is not negative there,
  // and the start not positive).
  return {
    begin,
    count: sql`(CASE WHEN ${take} < 0 THEN 0 WHEN ${from} >= 1 THEN ${take} WHEN ${take} + ${from} <= 1 THEN 0 ELSE ${take} + ${from} - 1 END)`,
  };
}

/** The functions written the same way on every engine (through the dialect's hooks). */
export const STANDARD_FUNCTIONS: Record<string, FunctionWriter> = {
  "=": comparison("="),
  "!=": notEqual,
  "<": comparison("<"),
  "<=": comparison("<="),
  ">": comparison(">"),
  ">=": comparison(">="),
  in: inList,
  "is-null": (context) => definite(sql`(${(context.args[0] as Compiled).sql} IS NULL)`),
  "not-null": (context) => definite(sql`(${(context.args[0] as Compiled).sql} IS NOT NULL)`),
  and: (context) => bool(sql`(${join(args(context), " AND ")})`),
  or: (context) => bool(sql`(${join(args(context), " OR ")})`),
  not: (context) => definite(negation((context.args[0] as Compiled).sql, context.dialect)),

  contains: textMatch("contains"),
  "starts-with": textMatch("starts"),
  "ends-with": textMatch("ends"),
  lower: simple("LOWER"),
  upper: simple("UPPER"),
  trim: simple("TRIM"),
  length: (context) => typed(sql`LENGTH(${(context.args[0] as Compiled).sql})`, "integer"),
  substring: (context) => {
    const [text, start, length] = context.args as [Compiled, Compiled, Compiled | undefined];
    const { begin, count } = substringBounds(context, start, length);
    const body =
      count === undefined ? sql`${text.sql}, ${begin}` : sql`${text.sql}, ${begin}, ${count}`;
    return typed(sql`SUBSTR(${body})`, "string");
  },
  replace: simple("REPLACE"),

  "+": infix("+"),
  "*": infix("*"),
  "-": (context) => {
    const [value, other] = context.args as [Compiled, Compiled | undefined];
    return typed(
      other ? sql`(${value.sql} - ${other.sql})` : sql`(- ${value.sql})`,
      context.call.type,
    );
  },
  "/": (context) => {
    const [dividend, divisor] = context.args as [Compiled, Compiled];
    const { dialect } = context;
    // Once for each group, an engine that fails a quotient past the range is guarded.
    const double = dialect.double;
    if (context.perGroup && double !== undefined) {
      const operand = (value: Compiled) => (value.type === "float" ? value.sql : double(value.sql));
      return typed(exactDivide(operand(dividend), operand(bounded(divisor, dialect))), "float");
    }
    return typed(dialect.divide(dividend, divisor), "float");
  },
  abs: simple("ABS"),
  floor: wholeOr("FLOOR"),
  ceil: wholeOr("CEIL"),
  power: powerWriter("LN"),
  sqrt: (context) => {
    const value = (context.args[0] as Compiled).sql;
    return typed(sql`SQRT(CASE WHEN ${value} >= 0 THEN ${value} END)`, "float");
  },
  log: (context) => {
    const value = (context.args[0] as Compiled).sql;
    return typed(sql`LOG10(CASE WHEN ${value} > 0 THEN ${value} END)`, "float");
  },
  exp: (context) => {
    const value = (context.args[0] as Compiled).sql;
    return typed(
      context.dialect.overflow === "infinity" ? sql`EXP(${value})` : guardedExp(value),
      "float",
    );
  },

  case: caseWriter,
  coalesce,

  bin: binWriter(),

  count: (context) => {
    const [value] = context.args as [Compiled | undefined];
    return typed(value ? sql`COUNT(${value.sql})` : raw("COUNT(*)"), "integer");
  },
  "count-distinct": (context) =>
    typed(sql`COUNT(DISTINCT ${(context.args[0] as Compiled).sql})`, "integer"),
  sum: aggregate("SUM"),
  avg: aggregate("AVG"),
  min: aggregate("MIN", true),
  max: aggregate("MAX", true),
  stddev: aggregate("STDDEV_SAMP"),
  variance: aggregate("VAR_SAMP"),

  "to-text": (context) => typed(sql`CAST(${(context.args[0] as Compiled).sql} AS TEXT)`, "string"),

  ...TIME_WRITERS,
};

/** `STANDARD_FUNCTIONS` without the named functions: what a dialect cannot write itself. */
export function without(
  functions: Record<string, FunctionWriter>,
  ...names: string[]
): Record<string, FunctionWriter> {
  const copy = { ...functions };
  for (const name of names) delete copy[name];
  return copy;
}
