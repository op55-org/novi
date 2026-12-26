import { NoviError } from "@novi/core";
import type { Dialect, RowWindow } from "../dialect.ts";
import { empty, isEmpty, join, type Sql, sql } from "../sql.ts";

/**
 * Where a select's row limit is written: at its end on most engines, and
 * where the dialect says on the others (`Dialect.window`). Every select
 * the compiler limits is written through here.
 */

/**
 * The parts of a select that limits it to `rows` rows after skipping
 * `skip`; `ordered` whether it has an `ORDER BY`. Refused where the engine
 * cannot skip rows.
 */
export function rowWindow(
  dialect: Dialect,
  rows: number,
  skip: number,
  ordered: boolean,
): RowWindow {
  if (skip > 0 && dialect.offset === null)
    throw new NoviError(
      "unsupported",
      `${dialect.displayName} cannot read a table a part at a time, so this table shows its first rows only.`,
    );
  if (dialect.window !== undefined) return dialect.window(rows, skip, ordered);
  const limit = dialect.limit(rows);
  if (skip === 0 || dialect.offset === null) return { head: empty, tail: limit };
  const offset = dialect.offset(skip);
  return {
    head: empty,
    tail: dialect.offsetFirst === true ? sql`${offset} ${limit}` : sql`${limit} ${offset}`,
  };
}

/** A select from its parts, limited to `rows` rows where given. */
export function limited(
  dialect: Dialect,
  select: {
    /** What it selects: its columns, after `SELECT`. */
    columns: Sql;
    distinct?: boolean | undefined;
    /** Its clauses from `FROM` to the last before `ORDER BY`; empty ones are left out. */
    clauses: readonly Sql[];
    /** Its sort keys; none for no `ORDER BY`. */
    order: readonly Sql[];
  },
  rows: number | undefined,
  skip = 0,
): Sql {
  const ordered = select.order.length > 0;
  const window = rows === undefined ? undefined : rowWindow(dialect, rows, skip, ordered);
  const words = [
    sql`SELECT`,
    select.distinct === true ? sql`DISTINCT` : empty,
    window?.head ?? empty,
    select.columns,
  ].filter((part) => !isEmpty(part));
  return join(
    [
      join(words, " "),
      ...select.clauses,
      ordered ? sql`ORDER BY ${join(select.order, ", ")}` : empty,
      window?.tail ?? empty,
    ].filter((clause) => !isEmpty(clause)),
    "\n",
  );
}
