import {
  type FunctionDef,
  PIVOT_COUNT,
  PLACE_BYTES,
  PLACE_BYTES_COMPARE,
  PLACE_BYTES_TEXT,
  PLACE_COMPARE,
  PLACE_MISSING,
  PLACE_TEXT,
  type PlaceOperator,
  VIEW_MILLISECOND,
  type ViewEngine,
} from "@novi/query";
import type { CallContext, Compiled, Dialect, FunctionWriter, TextBytes } from "../dialect.ts";
import { raw, sql } from "../sql.ts";

/**
 * The writers of the functions a window's query calls to hold a place
 * (`PLACE_FUNCTIONS` of `@novi/query`): at a time exactly, through the
 * dialect's `TimeDialect.exactTime`, each reading its time as an order
 * sorts it (`TimeOps.sortable`), so a place compares what the order sorts
 * by; and at text by its bytes, through `Dialect.textBytes`.
 */

const OPERATORS: ReadonlySet<string> = new Set<PlaceOperator>(["<", "<=", "=", ">=", ">"]);

/**
 * The time a place function reads, as the order sorts it. A time the order
 * converts (a wall-clock reading on a zone that skips some) is an instant
 * the dialect computed, not the column, so it names no database type.
 */
function sortedTime(context: CallContext): Compiled | undefined {
  const value = context.args[0];
  if (value === undefined) return undefined;
  const sorted = context.time.sortable(value);
  return sorted === value ? value : { ...sorted, databaseType: undefined, stored: undefined };
}

const UNSUPPORTED =
  "This database cannot give a time back exactly, so a table cannot hold its place at one.";

/** `PLACE_TEXT`: a time as text the engine reads back as the same time. */
const placeText: FunctionWriter = (context) => {
  const exact = context.dialect.time.exactTime;
  const value = sortedTime(context);
  if (exact === null || value === undefined) return context.unsupported(UNSUPPORTED);
  return { sql: exact.write(value), type: "string" };
};

/** `PLACE_COMPARE`: a time compared with the time `PLACE_TEXT` wrote, read back. */
const placeCompare: FunctionWriter = (context) => {
  const exact = context.dialect.time.exactTime;
  const value = sortedTime(context);
  const text = context.call.args[1];
  const operator = context.call.options.operator;
  if (exact === null || value === undefined) return context.unsupported(UNSUPPORTED);
  if (text?.kind !== "literal" || typeof text.value !== "string")
    return context.unsupported("A place's time is compared with text.");
  if (typeof operator !== "string" || !OPERATORS.has(operator))
    return context.unsupported("A place's time is compared with a comparison.");
  return {
    sql: sql`(${value.sql} ${raw(operator)} ${exact.read(text.value, value)})`,
    type: "boolean",
    condition: true,
  };
};

/** `PLACE_MISSING`: whether the engine holds no time where the order sorts one. */
const placeMissing: FunctionWriter = (context) => {
  const value = sortedTime(context);
  if (value === undefined) return context.unsupported(UNSUPPORTED);
  return { sql: sql`(${value.sql} IS NULL)`, type: "boolean", condition: true, definite: true };
};

const NO_BYTES =
  "This database cannot compare text by its bytes, so a table cannot hold its place at it.";

/** The dialect's way of comparing text by its bytes, where it writes one. */
const bytesOf = (context: CallContext): TextBytes | undefined => {
  const bytes = context.dialect.textBytes ?? context.dialect.groupedText;
  return bytes === null || bytes === "own" ? undefined : bytes;
};

/** `PLACE_BYTES`: text as a value that sorts by its bytes. */
const placeBytes: FunctionWriter = (context) => {
  const bytes = bytesOf(context);
  const value = context.args[0];
  if (bytes === undefined || value === undefined) return context.unsupported(NO_BYTES);
  return { sql: bytes.order(value.sql), type: "string" };
};

/** `PLACE_BYTES_TEXT`: the text a value is compared by its bytes as, for a place to hold. */
const placeBytesText: FunctionWriter = (context) => {
  const bytes = bytesOf(context);
  const value = context.args[0];
  if (bytes === undefined || value === undefined) return context.unsupported(NO_BYTES);
  return { sql: bytes.text === undefined ? value.sql : bytes.text(value.sql), type: "string" };
};

/** `PLACE_BYTES_COMPARE`: text compared by its bytes with the text a place holds, bound. */
const placeBytesCompare: FunctionWriter = (context) => {
  const bytes = bytesOf(context);
  const [value, text] = context.args;
  const operator = context.call.options.operator;
  if (bytes === undefined || value === undefined || text === undefined)
    return context.unsupported(NO_BYTES);
  if (context.call.args[1]?.kind !== "literal")
    return context.unsupported("A place's text is compared with text.");
  if (typeof operator !== "string" || !OPERATORS.has(operator))
    return context.unsupported("A place's text is compared with a comparison.");
  return {
    sql: sql`(${bytes.order(value.sql)} ${raw(operator)} ${bytes.order(text.sql)})`,
    type: "boolean",
    condition: true,
  };
};

/** What reading a view of a question needs of a dialect (`ViewEngine` of `@novi/query`). */
export function viewEngine(dialect: Dialect): ViewEngine {
  const bytes = dialect.textBytes;
  return {
    freeOrder: dialect.freeOrder ?? (() => []),
    textBytes:
      bytes === null || bytes === "own" ? bytes : bytes.text === undefined ? "written" : "read",
    groupedText: dialect.groupedText !== undefined,
    exactTimes: dialect.time.exactTime !== null,
    exactDecimals: dialect.doubleDecimals !== true,
  };
}

/** The writer of a place function, or undefined for any other function. */
export function placeWriter(fn: FunctionDef): FunctionWriter | undefined {
  if (fn.name === PIVOT_COUNT)
    return ({ args: [value], call, dialect }) => {
      const rows = sql`${raw(dialect.count64 ?? "COUNT")}(${value?.sql ?? raw("*")})`;
      return {
        sql:
          call.options.of === "records"
            ? sql`SUM(${rows}) OVER ()`
            : call.options.of === "groups"
              ? sql`${rows} OVER ()`
              : rows,
        type: "integer",
      };
    };
  if (fn.name === VIEW_MILLISECOND)
    return (context) => {
      const time = context.args[0];
      if (!time) return context.unsupported("Choose a time to group by.");
      return {
        sql: context.dialect.time.epochMilliseconds(context.time.toInstant(time)),
        type: "integer",
      };
    };
  if (fn.name === PLACE_TEXT) return placeText;
  if (fn.name === PLACE_COMPARE) return placeCompare;
  if (fn.name === PLACE_MISSING) return placeMissing;
  if (fn.name === PLACE_BYTES) return placeBytes;
  if (fn.name === PLACE_BYTES_TEXT) return placeBytesText;
  if (fn.name === PLACE_BYTES_COMPARE) return placeBytesCompare;
  return undefined;
}
