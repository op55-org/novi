import { type FunctionDef, PLACE_COMPARE, PLACE_TEXT, type PlaceOperator } from "@novi/query";
import type { CallContext, Compiled, FunctionWriter } from "../dialect.ts";
import { raw, sql } from "../sql.ts";

/**
 * The writers of the functions a window's query calls to hold a place at a
 * time exactly (`PLACE_FUNCTIONS` of `@novi/query`), through the dialect's
 * `TimeDialect.exactTime`. Each reads its time as an order sorts it
 * (`TimeOps.sortable`), so a place compares what the order sorts by.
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
  };
};

/** The writer of a place function, or undefined for any other function. */
export function placeWriter(fn: FunctionDef): FunctionWriter | undefined {
  if (fn.name === PLACE_TEXT) return placeText;
  if (fn.name === PLACE_COMPARE) return placeCompare;
  return undefined;
}
