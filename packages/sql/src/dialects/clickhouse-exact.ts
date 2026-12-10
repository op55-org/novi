import { binWriter, roundDigits, STANDARD_FUNCTIONS } from "../compile/functions.ts";
import type { CallContext, Compiled, FunctionWriter } from "../dialect.ts";
import { join, raw, type Sql, sql } from "../sql.ts";

/**
 * Exact numbers in ClickHouse. Its whole-number and decimal arithmetic
 * wraps around silently when a result does not fit the operands' type
 * (`Int8` 127 rounded to tens gives -126; a `Decimal(38, 10)` doubled wraps
 * too), and it has no arithmetic that fails instead. So every result is
 * computed in a type that holds every value it can have: the dialect works
 * out how many digits each operand may have (`Digits`), from a column's
 * type, a constant's value, or its own earlier results, and how many the
 * result may need, and computes in `Int64`, `Int128`, or `Int256` (whole
 * numbers) or `Decimal64`, `Decimal128`, or `Decimal256` (decimals) by that.
 * A result that may need more than 76 digits (arithmetic on an `Int256`,
 * a `UInt256`, or a `Decimal(76, s)` that can grow) is refused, with a
 * message, rather than computed.
 */

/** How many digits an exact number may have, and how many of them follow the point. */
export interface Digits {
  precision: number;
  scale: number;
}

/** Digits of ClickHouse's whole-number types: as many as their largest value has. */
const WHOLE: Record<string, number> = {
  Bool: 1,
  Int8: 3,
  UInt8: 3,
  Int16: 5,
  UInt16: 5,
  Int32: 10,
  UInt32: 10,
  Int64: 19,
  UInt64: 20,
  Int128: 39,
  UInt128: 39,
  Int256: 77,
  UInt256: 78,
};

/** Whole-number types of 32 bits or fewer: their sum over fewer than 2^32 rows fits 64 bits. */
const NARROW: ReadonlySet<string> = new Set([
  "Bool",
  "Int8",
  "UInt8",
  "Int16",
  "UInt16",
  "Int32",
  "UInt32",
]);

/** Digits of `DecimalN(S)`. */
const DECIMAL_SIZES: Record<string, number> = { "32": 9, "64": 18, "128": 38, "256": 76 };

/**
 * A whole number the dialect cannot place is taken as one of 20 digits: the
 * dialect tags every wider value it writes, and a column, a constant, and
 * a carried result all say theirs, so what is left (a count, a length, a
 * part of a time) is at most 64 bits. A column whose type the database did
 * not report says so (`Compiled.widthUnknown`), and is not computed with.
 */
const UNPLACED_WHOLE: Digits = { precision: 20, scale: 0 };

const WIDTH_UNKNOWN =
  "The database did not say how large these numbers may be, so Novi does not offer this calculation on them.";

/** An exact operand read from the database without its type, and nothing else that says how wide it is. */
const unplaceable = (value: Compiled): boolean =>
  isExact(value) &&
  value.widthUnknown === true &&
  value.digits === undefined &&
  value.literal === undefined &&
  value.databaseType === undefined;

/** Rows a table may have, as digits a sum may add: 15 holds 10^15 rows. */
const ROW_DIGITS = 15;

/** A ClickHouse type without `Nullable(...)` and `LowCardinality(...)` around it. */
function bare(type: string): string {
  let inner = type.trim();
  for (;;) {
    const wrapped = /^(?:Nullable|LowCardinality)\((.*)\)$/.exec(inner);
    if (wrapped === null) return inner;
    inner = (wrapped[1] as string).trim();
  }
}

/** The digits of a ClickHouse type, where it is an exact number. */
export function typeDigits(type: string): Digits | null {
  const name = bare(type);
  const whole = WHOLE[name];
  if (whole !== undefined) return { precision: whole, scale: 0 };
  const general = /^Decimal\((\d+)(?:,\s*(\d+))?\)$/.exec(name);
  if (general !== null) {
    return { precision: Number(general[1]), scale: Number(general[2] ?? 0) };
  }
  const sized = /^Decimal(32|64|128|256)\((\d+)\)$/.exec(name);
  if (sized !== null) {
    return { precision: DECIMAL_SIZES[sized[1] as string] as number, scale: Number(sized[2]) };
  }
  return null;
}

/** The digits of a constant's text or number. */
function literalDigits(value: string | number): Digits | null {
  const text = typeof value === "number" ? String(value) : value;
  const plain = /^[+-]?(\d+)(?:\.(\d+))?$/.exec(text.trim());
  if (plain === null) return null;
  const whole = (plain[1] as string).replace(/^0+(?=\d)/, "");
  const fraction = plain[2] ?? "";
  return { precision: Math.max(1, whole.length + fraction.length), scale: fraction.length };
}

/** What is known of an exact operand's digits; null where it cannot be placed. */
function digitsOf(value: Compiled): Digits | null {
  if (unplaceable(value)) return null;
  if (value.digits !== undefined) return value.digits;
  const literal = value.literal?.value;
  if (typeof literal === "number" || typeof literal === "string") {
    const known = literalDigits(literal);
    if (known !== null) return known;
  }
  if (value.databaseType !== undefined) {
    const known = typeDigits(value.databaseType);
    if (known !== null) return known;
  }
  return value.type === "integer" ? UNPLACED_WHOLE : null;
}

function isExact(value: Compiled): boolean {
  return isExactType(value.type);
}

const isExactType = (type: string): boolean => type === "integer" || type === "decimal";

/** The type to compute a result of `digits` in, as a conversion of an operand of `scale`; null past 76 digits. */
function holder(digits: Digits, whole: boolean): ((value: Sql, scale: number) => Sql) | null {
  if (whole && digits.scale === 0) {
    const name =
      digits.precision <= 18 ? "toInt64" : digits.precision <= 38 ? "toInt128" : "toInt256";
    if (digits.precision > 76) return null;
    return (value) => sql`${raw(name)}(${value})`;
  }
  if (digits.precision > 76) return null;
  const name =
    digits.precision <= 18
      ? "toDecimal64"
      : digits.precision <= 38
        ? "toDecimal128"
        : "toDecimal256";
  return (value, scale) => sql`${raw(name)}(${value}, ${raw(String(scale))})`;
}

const TOO_WIDE =
  "These numbers may be too large for ClickHouse to compute with exactly, so Novi does not offer this calculation on them.";

/**
 * Exact operands brought to the type that holds `result`, and the result
 * tagged with its digits; null where an operand is not exact, or its
 * digits are not known (computed as ClickHouse does, for doubles).
 */
function exactly(
  context: CallContext,
  result: (digits: Digits[]) => Digits,
  write: (operands: Sql[]) => Sql,
): Compiled | null {
  if (context.args.some(unplaceable)) return context.unsupported(WIDTH_UNKNOWN);
  if (!context.args.every(isExact)) return null;
  const digits = context.args.map(digitsOf);
  if (digits.some((each) => each === null)) return null;
  const known = digits as Digits[];
  const needed = result(known);
  const whole = context.args.every((arg) => arg.type === "integer");
  const convert = holder(needed, whole);
  if (convert === null) return context.unsupported(TOO_WIDE);
  const operands = context.args.map((arg, index) =>
    convert(arg.sql, (known[index] as Digits).scale),
  );
  return { sql: write(operands), type: context.call.type, digits: needed };
}

const wholePart = (digits: Digits): number => digits.precision - digits.scale;
const most = (values: number[]): number => Math.max(...values);

/** A sum or difference of `count` terms: as many whole digits as the largest, and one more for each carry. */
const added = (digits: Digits[]): Digits => {
  const scale = most(digits.map((each) => each.scale));
  return {
    precision: most(digits.map(wholePart)) + Math.max(1, digits.length - 1) + scale,
    scale,
  };
};

const native = (operator: string) => (context: CallContext) =>
  sql`(${join(
    context.args.map((arg) => arg.sql),
    ` ${operator} `,
  )})`;

/** One more whole digit than `digits`: a value rounded up past its largest. */
const grown = (digits: Digits): Digits => ({
  precision: digits.precision + 1,
  scale: digits.scale,
});

/** A function of one exact value computed where its result may grow by a digit. */
const growing =
  (name: string, fallback: FunctionWriter): FunctionWriter =>
  (context) => {
    const value = context.args[0] as Compiled;
    if (unplaceable(value)) return context.unsupported(WIDTH_UNKNOWN);
    if (!isExact(value)) return fallback(context);
    const digits = digitsOf(value);
    if (digits === null) return fallback(context);
    if (value.type === "integer" && (name === "floor" || name === "ceil")) {
      return { sql: value.sql, type: context.call.type, digits };
    }
    const needed = grown(digits);
    const convert = holder(needed, value.type === "integer");
    if (convert === null) return context.unsupported(TOO_WIDE);
    return {
      sql: sql`${raw(name)}(${convert(value.sql, digits.scale)})`,
      type: context.call.type,
      digits: needed,
    };
  };

/** The digits of the widest of `values` that is exact, for a choice between them (a case, a coalesce). */
function widest(values: readonly Compiled[]): Digits | undefined {
  const exact = values.filter(isExact).map(digitsOf);
  if (exact.length === 0 || exact.some((each) => each === null)) return undefined;
  const known = exact as Digits[];
  const scale = most(known.map((each) => each.scale));
  return { precision: most(known.map(wholePart)) + scale, scale };
}

const tagged =
  (writer: FunctionWriter, digits: (context: CallContext) => Digits | undefined): FunctionWriter =>
  (context) => {
    const written = writer(context);
    const known = isExact(written) ? digits(context) : undefined;
    return known === undefined ? written : { ...written, digits: known };
  };

/**
 * A choice between numbers (a case, a coalesce) with each in one type: for
 * an exact result the type that holds them all, for a double `Float64`.
 * ClickHouse makes a choice between numbers of different types with no
 * common one (an `UInt64` or a `Float32` column, a bound `Int64`) a
 * `Variant`, which it refuses to sort by. `values` are the arguments that
 * are values rather than conditions.
 */
const oneType =
  (writer: FunctionWriter, values: (context: CallContext) => number[]): FunctionWriter =>
  (context) => {
    const indexes = new Set(values(context));
    const number = (arg: Compiled) => isExact(arg) || arg.type === "float";
    if (context.call.type === "float") {
      const args = context.args.map((arg, index) =>
        indexes.has(index) && number(arg) ? { ...arg, sql: sql`toFloat64(${arg.sql})` } : arg,
      );
      return writer({ ...context, args });
    }
    const digits = isExactType(context.call.type)
      ? widest(context.args.filter((_, index) => indexes.has(index)))
      : undefined;
    const convert = digits === undefined ? null : holder(digits, context.call.type === "integer");
    if (digits === undefined || convert === null) return writer(context);
    const args = context.args.map((arg, index) =>
      indexes.has(index) && isExact(arg)
        ? { ...arg, sql: convert(arg.sql, digits.scale), digits }
        : arg,
    );
    return { ...writer({ ...context, args }), digits };
  };

const first = (context: CallContext): Compiled => context.args[0] as Compiled;

/**
 * The exact-number writers of the ClickHouse dialect. `sum` is given as the
 * aggregate ClickHouse should apply (`sumOrNull`), `round` as the writer of
 * doubles, so the dialect keeps how it writes those.
 */
export function exactWriters(options: {
  sum: (value: Sql, context: CallContext) => Sql;
  min: FunctionWriter;
  max: FunctionWriter;
  roundDouble: FunctionWriter;
}): Record<string, FunctionWriter> {
  const arithmetic =
    (operator: string, result: (digits: Digits[]) => Digits): FunctionWriter =>
    (context) =>
      exactly(context, result, (operands) => sql`(${join(operands, ` ${operator} `)})`) ?? {
        sql: native(operator)(context),
        type: context.call.type,
      };
  return {
    "+": arithmetic("+", added),
    "*": arithmetic("*", (digits) => ({
      precision: digits.reduce((total, each) => total + each.precision, 0),
      scale: digits.reduce((total, each) => total + each.scale, 0),
    })),
    "-": (context) => {
      if (context.args.length === 2) return arithmetic("-", added)(context);
      // Negating the smallest value of a type needs its largest plus one: as many digits.
      return (
        exactly(
          context,
          (digits) => digits[0] as Digits,
          (operands) => sql`(- ${operands[0] as Sql})`,
        ) ?? { sql: sql`(- ${first(context).sql})`, type: context.call.type }
      );
    },
    // An absolute value is unsigned in ClickHouse, so it holds the smallest value's.
    abs: tagged(
      (context) => ({ sql: sql`abs(${first(context).sql})`, type: context.call.type }),
      (context) => digitsOf(first(context)) ?? undefined,
    ),
    round: (context) => {
      const value = first(context);
      if (unplaceable(value)) return context.unsupported(WIDTH_UNKNOWN);
      if (!isExact(value)) return options.roundDouble(context);
      const digits = digitsOf(value);
      if (digits === null) return options.roundDouble(context);
      const places = roundDigits(context);
      if (places >= digits.scale) return { sql: value.sql, type: context.call.type, digits };
      const needed = grown(digits);
      const convert = holder(needed, value.type === "integer");
      if (convert === null) return context.unsupported(TOO_WIDE);
      return {
        sql: sql`round(${convert(value.sql, digits.scale)}, ${raw(String(places))})`,
        type: context.call.type,
        digits: needed,
      };
    },
    floor: growing("floor", STANDARD_FUNCTIONS.floor as FunctionWriter),
    ceil: growing("ceil", STANDARD_FUNCTIONS.ceil as FunctionWriter),
    bin: (context) => {
      const value = first(context);
      if (unplaceable(value)) return context.unsupported(WIDTH_UNKNOWN);
      const digits = isExact(value) ? digitsOf(value) : null;
      const binning = context.call.binning;
      const whole =
        binning !== undefined &&
        Number.isSafeInteger(binning.width) &&
        Number.isSafeInteger(binning.origin);
      // Other bins are found in doubles, and are not exact numbers.
      if (digits === null || binning === undefined || !whole) {
        return (STANDARD_FUNCTIONS.bin as FunctionWriter)(context);
      }
      if (value.type === "decimal") {
        // ClickHouse's `%` is wrong for decimals, and dividing one keeps its
        // scale, cutting digits off: with 19 more places (as many as a width
        // may have) the quotient's floor is exact.
        const scale = digits.scale + 19;
        const needed = { precision: digits.precision + 20, scale };
        if (needed.precision > 76) return context.unsupported(TOO_WIDE);
        const width = raw(String(binning.width));
        const origin = raw(String(binning.origin));
        return {
          sql: sql`(floor((toDecimal256(${value.sql}, ${raw(String(scale))}) - ${origin}) / ${width}) * ${width} + ${origin})`,
          type: context.call.type,
          digits: needed,
          binned: { width: binning.width, origin: binning.origin, of: value, exact: true },
        };
      }
      // The value less a remainder smaller than the width: one more digit holds it.
      const needed = grown(digits);
      const convert = holder(needed, value.type === "integer");
      if (convert === null) return context.unsupported(TOO_WIDE);
      const written = binWriter(undefined, (number) => convert(number.sql, digits.scale))(context);
      return { ...written, digits: needed };
    },
    sum: (context) => {
      const value = first(context);
      if (unplaceable(value)) return context.unsupported(WIDTH_UNKNOWN);
      if (value.type === "float") return { sql: options.sum(value.sql, context), type: "float" };
      // A column of 32 bits or fewer sums in 64 bits over fewer than 2^32
      // rows, which costs far less than 128 bits; a group of more rows is
      // missing rather than wrapped.
      if (value.digits === undefined && NARROW.has(bare(value.databaseType ?? ""))) {
        const summed = options.sum(sql`toInt64(${value.sql})`, context);
        return {
          sql: sql`if(count() < 4294967296, ${summed}, NULL)`,
          type: context.call.type,
          digits: { precision: 19, scale: 0 },
        };
      }
      const digits = isExact(value) ? digitsOf(value) : null;
      if (digits === null) return { sql: options.sum(value.sql, context), type: context.call.type };
      const needed = { precision: digits.precision + ROW_DIGITS, scale: digits.scale };
      const convert = holder(needed, value.type === "integer");
      if (convert === null) return context.unsupported(TOO_WIDE);
      return {
        sql: options.sum(convert(value.sql, digits.scale), context),
        type: context.call.type,
        digits: needed,
      };
    },
    // ClickHouse's average of whole numbers sums them in their own type.
    avg: (context) => {
      const value = first(context);
      if (value.type === "float") return { sql: sql`avgOrNull(${value.sql})`, type: "float" };
      const number = isExact(value) ? sql`toFloat64(${value.sql})` : value.sql;
      return { sql: sql`avgOrNull(${number})`, type: "float" };
    },
    min: tagged(options.min, (context) => digitsOf(first(context)) ?? undefined),
    max: tagged(options.max, (context) => digitsOf(first(context)) ?? undefined),
    coalesce: oneType(STANDARD_FUNCTIONS.coalesce as FunctionWriter, (context) =>
      context.args.map((_, index) => index),
    ),
    // A case's values follow its conditions, and the last stands alone when there is one.
    case: oneType(STANDARD_FUNCTIONS.case as FunctionWriter, (context) =>
      context.args.flatMap((_, index) =>
        index % 2 === 1 || (index === context.args.length - 1 && index % 2 === 0) ? [index] : [],
      ),
    ),
  };
}
