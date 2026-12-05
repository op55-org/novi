import {
  type BaseType,
  call,
  type Expr,
  type FilterValue,
  lit,
  type ResultSet,
  type StructuredQuery,
  typeFamily,
  valueAt,
} from "@novi/core";

/**
 * What value lists for filter widgets are made of. A value list is a
 * statement the engine can stop early: the distinct values of one column,
 * missing ones left out, narrowed by a search, with a limit and no order
 * (runs ask for one more than they keep, so they know whether there are
 * more). A list that is complete is sorted afterwards on the server; one
 * that is not stays in the engine's order.
 */

/**
 * The condition that a column's values hold `search` (a substring, ignoring
 * case), for types that can be searched; null otherwise.
 */
export function searchFilter(
  column: Expr,
  type: BaseType | null,
  search: string | null | undefined,
): Expr | null {
  if (search === undefined || search === null || search === "") return null;
  const family = type === null ? "string" : typeFamily(type);
  if (family === "string") return call("contains", [column, lit(search)]);
  if (family === "number") return call("contains", [call("to-text", [column]), lit(search)]);
  return null;
}

/** The distinct values of one column of a table, without missing ones, narrowed by `searched`. */
export function distinctValuesQuery(
  datasourceId: string,
  table: { schema: string | null; name: string },
  column: Expr,
  searched: Expr | null,
): StructuredQuery {
  return {
    type: "structured",
    version: 1,
    datasourceId,
    source: { type: "table", schema: table.schema, table: table.name },
    stages: [
      {
        filters: [call("not-null", [column]), ...(searched ? [searched] : [])],
        breakouts: [{ name: "value", expr: column }],
      },
    ],
  };
}

/** The values in a result's first column, without missing ones, in the result's order. */
export function valuesOf(result: ResultSet): FilterValue[] {
  const data = result.data[0];
  if (data === undefined) return [];
  const out: FilterValue[] = [];
  for (let row = 0; row < result.rowCount; row++) {
    const value = valueAt(data, row);
    if (value !== null) out.push({ value });
  }
  return out;
}

/** Orders filter values: booleans, then numbers, then text, each in its own order. */
export function compareValues(a: FilterValue["value"], b: FilterValue["value"]): number {
  const rank = (value: FilterValue["value"]) =>
    typeof value === "boolean" ? 0 : typeof value === "number" ? 1 : 2;
  if (rank(a) !== rank(b)) return rank(a) - rank(b);
  if (typeof a === "string" && typeof b === "string") return a.localeCompare(b);
  return Number(a) - Number(b);
}
