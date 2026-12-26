import { roundDigits } from "../compile/functions.ts";
import type { CallContext, Compiled, FunctionWriter } from "../dialect.ts";
import { join, raw, type Sql, sql } from "../sql.ts";
import { fullDigits, quotientOf } from "./common.ts";

/**
 * Exact numbers in Snowflake. A `NUMBER` has at most 38 digits, and a
 * result past them fails rather than wrap. A sum, a difference, and a total
 * keep every place of their operands. A product does not: it keeps at most
 * 12 places (or its operands' own, where one has more), and drops the rest
 * without an error, so 0.1 times 0.0000000000001 is zero
 * (docs.snowflake.com/en/sql-reference/operators-arithmetic). The dialect
 * therefore works out the places each operand may have, from a column's
 * type, a constant's digits, or its own earlier results, and multiplies in
 * `DECFLOAT` where the product may need more: that holds 38 significant
 * digits at any place, and the cast back to a `NUMBER` with the product's
 * places fails past 38 digits, so nothing is rounded unsaid.
 *
 * A column that is a `DECFLOAT` itself may hold its 38 digits at any place,
 * and Snowflake rounds a result that would need more, without an error
 * (docs.snowflake.com/en/sql-reference/data-types-numeric): 99…9 (38 nines)
 * plus 2, less 99…9, is not 2. Which values do is known only once they are
 * read, so a sum, a difference, a product, or a total of such a column is
 * refused before it runs. What adds no digits is not: a sign, a rounding, a
 * least or greatest, a choice, a comparison.
 */

/** The most digits a `NUMBER` has, and the most of them that follow the point. */
const MOST_DIGITS = 38;
const MOST_PLACES = 37;
/** The places a product keeps whatever its operands' own. */
const KEPT_PLACES = 12;

const WIDTH_UNKNOWN =
  "The database did not say how many digits follow the point in these numbers, so Novi does not multiply them here: the database could drop digits without saying so.";
const TOO_MANY_PLACES =
  "Together these numbers have more digits after the point than Snowflake computes exactly. Round one of them first, or use “As a number” on one of them to compute approximately.";

const ROUNDED_UNSAID =
  "The database keeps 38 digits of these numbers and rounds what needs more without saying so, so Novi does not add or multiply them here. Use “As a number” on them to compute approximately.";

/** How a `DECFLOAT` is named by the driver: `DECFLOAT(38)`. */
const DECFLOAT = /^DECFLOAT\b/i;

/** The name the dialect gives a `DECFLOAT` it computed. */
const COMPUTED_DECFLOAT = "DECFLOAT(38)";

/** Whether a value is a `DECFLOAT`, whose places vary by value. */
export const isDecfloat = (value: Compiled): boolean => DECFLOAT.test(value.databaseType ?? "");

/** Whether a `NUMBER` holds a decimal of these digits exactly. */
export const holdsDigits = (digits: { precision: number; scale: number }): boolean =>
  digits.precision <= MOST_DIGITS && digits.scale <= MOST_PLACES;

/** The most places an exact value may have; undefined where that is not known. */
function placesOf(value: Compiled): number | undefined {
  if (value.digits !== undefined) return value.digits.scale;
  const literal = value.literal?.value;
  if (typeof literal === "number" || typeof literal === "string") {
    return fullDigits(literal)?.places.length;
  }
  if (value.type === "integer") return 0;
  const typed = /^(?:NUMBER|DECIMAL|NUMERIC)\(\d+,\s*(\d+)\)$/i.exec(value.databaseType ?? "");
  return typed === null ? undefined : Number(typed[1]);
}

/** A result of at most `places` digits after the point. */
const withPlaces = (written: Compiled, places: number | undefined): Compiled =>
  places === undefined || (written.type !== "decimal" && written.type !== "integer")
    ? written
    : { ...written, digits: { precision: MOST_DIGITS, scale: Math.min(places, MOST_PLACES) } };

/** `written`, computed from `values`: a `DECFLOAT` where one of them is, else of the most places of any. */
function widest(written: Compiled, values: readonly Compiled[]): Compiled {
  // A missing value (`NULL`) has no type of its own.
  const typed = values.filter((value) => value.literal?.value !== null);
  if (typed.some(isDecfloat)) return { ...written, databaseType: COMPUTED_DECFLOAT };
  const places = typed.map(placesOf);
  return withPlaces(
    written,
    places.some((each) => each === undefined)
      ? undefined
      : Math.max(0, ...places.map((each) => each ?? 0)),
  );
}

/**
 * An operand of arithmetic in doubles: a stored column of doubles as it is,
 * and anything else as a double, so no step is computed as `NUMBER`s and
 * loses places. A constant is bound as a `NUMBER` where its digits fit one,
 * and what is computed from constants and exact numbers may be one too,
 * whatever Novi calls its type.
 */
const asDouble = (value: Compiled): Sql =>
  value.type === "float" && value.storedRead !== undefined
    ? value.sql
    : sql`CAST(${value.sql} AS FLOAT)`;

/**
 * `a / b` in doubles, missing where `b` is zero, or is not finite (`finite`
 * makes it missing). Of two `NUMBER`s Snowflake keeps six places more than
 * the first has, up to 12, and rounds the rest away, so 1.2 / 3.4 would be
 * 0.3529412.
 */
export function divideDoubles(a: Compiled, b: Compiled, finite: (value: Sql) => Sql): Sql {
  const divisor = asDouble(b.nonFinite === true ? { ...b, sql: finite(b.sql) } : b);
  return quotientOf(asDouble(a), divisor, b, (value) => sql`NULLIF(${value}, 0)`);
}

const infix = (operands: readonly Sql[], operator: string): Sql =>
  sql`(${join(operands, ` ${operator} `)})`;

/** `+` and `-`: exact, or failed past 38 digits, by Snowflake's own rules; refused of a `DECFLOAT`. */
const sum =
  (operator: "+" | "-"): FunctionWriter =>
  (context) => {
    const { args, call } = context;
    const float = call.type === "float";
    if (!float && args.length > 1 && args.some(isDecfloat)) {
      return context.unsupported(ROUNDED_UNSAID);
    }
    const operands = args.map((arg) => (float ? asDouble(arg) : arg.sql));
    const [only] = operands;
    const written: Compiled = {
      sql:
        operator === "-" && operands.length === 1 && only !== undefined
          ? sql`(- ${only})`
          : infix(operands, operator),
      type: call.type,
    };
    return float ? written : widest(written, args);
  };

/** `*`, exact in every place, computed in `DECFLOAT` where a `NUMBER` would drop some. */
const product: FunctionWriter = (context) => {
  const { args, call } = context;
  if (call.type === "float") return { sql: infix(args.map(asDouble), "*"), type: "float" };
  if (args.some(isDecfloat)) return context.unsupported(ROUNDED_UNSAID);
  const places = args.map(placesOf);
  if (places.some((each) => each === undefined)) return context.unsupported(WIDTH_UNKNOWN);
  const fractions = places.map((each) => each ?? 0).filter((each) => each > 0);
  const needed = fractions.reduce((total, each) => total + each, 0);
  if (needed > MOST_PLACES) return context.unsupported(TOO_MANY_PLACES);
  const native = infix(
    args.map((arg) => arg.sql),
    "*",
  );
  const written: Compiled =
    fractions.length < 2 || needed <= KEPT_PLACES
      ? { sql: native, type: call.type }
      : {
          sql: sql`CAST(${infix(
            args.map((arg) => sql`CAST(${arg.sql} AS DECFLOAT)`),
            "*",
          )} AS NUMBER(${raw(String(MOST_DIGITS))}, ${raw(String(needed))}))`,
          type: call.type,
        };
  return withPlaces(written, needed);
};

/** A writer whose result has the places of the values it chooses among or adds. */
const keeping =
  (
    writer: FunctionWriter,
    values: (context: CallContext) => readonly Compiled[] = (context) => context.args,
  ): FunctionWriter =>
  (context) =>
    widest(writer(context), values(context));

/** Whether an argument of a case is one of its values: one after a condition, or the last where it stands alone. */
const caseValue = (index: number, args: readonly Compiled[]): boolean =>
  index % 2 === 1 || index === args.length - 1;

/**
 * A writer that chooses among values. Which type a choice among exact
 * numbers of different places has is not documented, and one of too few
 * would drop digits, so each is cast to the most places of any: a value the
 * type does not hold then fails.
 */
const choosing =
  (
    writer: FunctionWriter,
    chosen: (index: number, args: readonly Compiled[]) => boolean = () => true,
  ): FunctionWriter =>
  (context) => {
    const { args } = context;
    const values = args.filter((_, index) => chosen(index, args));
    const type = commonType(values);
    const written = writer(
      type === undefined
        ? context
        : {
            ...context,
            args: args.map((arg, index) =>
              chosen(index, args) ? { ...arg, sql: sql`CAST(${arg.sql} AS ${raw(type)})` } : arg,
            ),
          },
    );
    return widest(written, values);
  };

/** The type exact numbers of different places are cast to before one is chosen; undefined where they need none. */
function commonType(values: readonly Compiled[]): string | undefined {
  const typed = values.filter((value) => value.literal?.value !== null);
  if (typed.some((value) => value.type !== "integer" && value.type !== "decimal")) return undefined;
  if (typed.some(isDecfloat)) return typed.every(isDecfloat) ? undefined : "DECFLOAT";
  const places = typed.map(placesOf);
  if (new Set(places).size < 2 || places.some((each) => each === undefined)) return undefined;
  const most = Math.max(...places.map((each) => each ?? 0));
  return `NUMBER(${MOST_DIGITS}, ${Math.min(most, MOST_PLACES)})`;
}

/** The writers of the functions whose result is an exact number with places to keep track of. */
export function exactWriters(
  writers: Record<
    "abs" | "min" | "max" | "sum" | "round" | "floor" | "ceil" | "coalesce" | "case" | "bin",
    FunctionWriter
  >,
): Record<string, FunctionWriter> {
  const whole =
    (writer: FunctionWriter): FunctionWriter =>
    (context) => {
      const [value] = context.args as [Compiled];
      if (isDecfloat(value)) return { ...writer(context), databaseType: COMPUTED_DECFLOAT };
      // A number without places is its own floor.
      const { type } = context.call;
      const itself = value.type !== "float" && placesOf(value) === 0;
      return withPlaces(itself ? { sql: value.sql, type } : writer(context), 0);
    };
  return {
    "+": sum("+"),
    "-": sum("-"),
    "*": product,
    abs: keeping(writers.abs),
    min: keeping(writers.min),
    max: keeping(writers.max),
    sum: (context) =>
      isDecfloat(context.args[0] as Compiled)
        ? context.unsupported(ROUNDED_UNSAID)
        : widest(writers.sum(context), context.args),
    floor: whole(writers.floor),
    ceil: whole(writers.ceil),
    round: (context) => {
      const value = context.args[0] as Compiled;
      const written = writers.round(context);
      if (isDecfloat(value)) return { ...written, databaseType: COMPUTED_DECFLOAT };
      const places = placesOf(value);
      const kept = Math.max(0, roundDigits(context));
      return withPlaces(written, places === undefined ? kept : Math.min(places, kept));
    },
    coalesce: choosing(writers.coalesce),
    case: choosing(writers.case, caseValue),
    bin: keeping(writers.bin, (context) => context.args.slice(0, 1)),
  };
}
