import type { FieldOrigin } from "@novi/core";

/**
 * Structural equality of query documents: two values are the same when they
 * have the same JSON shape. A property set to `undefined` counts as absent,
 * as it does once a document is stored.
 */
export function sameExpr(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((item, index) => sameExpr(item, b[index]));
  }
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  const keys = new Set([...Object.keys(left), ...Object.keys(right)]);
  for (const key of keys) {
    if (!sameExpr(left[key], right[key])) return false;
  }
  return true;
}

/**
 * Whether two columns of one query are the same field: the same column of
 * the same table, reached through the same foreign keys from the query's
 * source. Two keys to one table (a shipping and a billing address) reach
 * two fields, though they read one column of it.
 */
export function sameField(a: FieldOrigin | undefined, b: FieldOrigin | undefined): boolean {
  return sameTableColumn(a, b) && samePath(a?.via, b?.via);
}

/**
 * Whether a field of one question and a field of another read the same
 * column of the same table of the same data source, however each was
 * reached: a path of keys means something only from its own question's
 * source, so it is not compared. Each field is of the data source it names
 * (`FieldOrigin.datasourceId`: a table a join reads of another data
 * source), or else of its own question's (`aSource`, `bSource`). So a
 * question of Ledger reading `accounts` and a question of Shop joining
 * Ledger's `accounts` read one column, and two tables of one name in two
 * data sources are two tables. Within one question, `sameField` says it.
 */
export function sameColumnAcross(
  a: FieldOrigin | undefined,
  aSource: string,
  b: FieldOrigin | undefined,
  bSource: string,
): boolean {
  return (
    a !== undefined &&
    b !== undefined &&
    (a.datasourceId ?? aSource) === (b.datasourceId ?? bSource) &&
    a.schema === b.schema &&
    a.table === b.table &&
    a.column === b.column
  );
}

/**
 * Whether two columns of one query read the same column of the same table,
 * however it was reached. A table of another data source than the query's
 * names it (`FieldOrigin.datasourceId`), so it is never one of the query's
 * own.
 */
function sameTableColumn(a: FieldOrigin | undefined, b: FieldOrigin | undefined): boolean {
  return (
    a !== undefined &&
    b !== undefined &&
    a.datasourceId === b.datasourceId &&
    a.schema === b.schema &&
    a.table === b.table &&
    a.column === b.column
  );
}

/** Two paths of foreign keys; none and an empty one are the same: the column is the source's own. */
function samePath(a: readonly string[] | undefined, b: readonly string[] | undefined): boolean {
  const left = a ?? [];
  const right = b ?? [];
  return left.length === right.length && left.every((key, index) => key === right[index]);
}
