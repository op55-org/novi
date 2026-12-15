import { type BaseType, NoviError, type QueryColumn } from "@novi/core";
import type { Dialect } from "../dialect.ts";
import { ident, join, raw, type Sql, sql } from "../sql.ts";

/** A reference to a SQL question, with the places used by the compiled select. */
export interface NativeSource {
  id: string;
  cte: string;
  text: Sql;
  columns: readonly QueryColumn[];
  used: Set<number>;
}

/** What to check at execution, once per SQL question even where the statement joins it to itself. */
export interface NativeRead extends Omit<NativeSource, "cte"> {
  /** Check the entire ordered list before trusting any position. Otherwise check used names only on failure. */
  positional: boolean;
}

/**
 * A column list renames every output by place. Use one only when a name
 * cannot identify a single output. With unqualified names, introduce the
 * aliases outside the SELECT so they cannot shadow its other inputs.
 */
export function bindNative(
  sources: NativeSource[],
  dialect: Dialect,
): { ctes: Sql[]; reads: NativeRead[] } {
  const rules = dialect.nativeColumns;
  const reads = new Map<string, NativeRead>();
  const ctes = sources.map(({ id, cte, text, columns, used }) => {
    const seen = new Set<string>();
    const repeated = new Set<string>();
    for (const { reportedName } of columns) {
      if (reportedName === undefined) continue;
      const key = rules.key(reportedName);
      if (seen.has(key)) repeated.add(key);
      seen.add(key);
    }
    let positional = rules.uniqueRequired === true && repeated.size > 0;
    const select: Sql[] = [];
    for (const index of used) {
      const name = columns[index]?.reportedName;
      if (name?.includes("\u0000")) {
        throw new NoviError(
          "invalid-query",
          "A column name contains a character that cannot be written. Give the column another name in the SQL question.",
        );
      }
      if (!name || repeated.has(rules.key(name)) || rules.synthetic?.(name)) positional = true;
      else if (rules.reference === "unqualified") select.push(ident(name));
      else select.push(sql`d0.${ident(name)} AS ${raw(`c${index}`)}`);
    }
    if (used.size > 0) {
      const prior = reads.get(id);
      if (prior) {
        prior.positional ||= positional;
        for (const index of used) prior.used.add(index);
      } else reads.set(id, { id, columns, used, text, positional });
    }
    if (positional) {
      const names = columns.map((_, index) => raw(`c${index}`));
      return sql`${raw(cte)} (${join(names, ", ")}) AS (\n${text}\n)`;
    }
    if (select.length && rules.reference === "unqualified") {
      const names = [...used].map((index) => raw(`c${index}`));
      return sql`${raw(cte)} (${join(names, ", ")}) AS (SELECT ${join(select, ", ")} FROM (\n${text}\n) AS d0)`;
    }
    // COUNT(*) needs the rows alone.
    if (!select.length) select.push(raw("1 AS c0"));
    return sql`${raw(cte)} AS (SELECT ${join(select, ", ")} FROM (\n${text}\n) AS d0)`;
  });
  return { ctes, reads: [...reads.values()] };
}

/** The very same rendered SQL and tags, numbered from the start of this question. */
export function describeNative(read: NativeRead, dialect: Dialect) {
  const { text, params, kinds, describeOnly } = dialect.nativeColumns.describe(read.text, dialect);
  return { kind: "sql" as const, text, params, kinds, ...(describeOnly ? { describeOnly } : {}) };
}

/** A new qualified sibling can mean that a name has moved to another side of a join. */
export function newlyQualified(
  before: readonly string[],
  after: readonly string[],
  dialect: Dialect,
): Set<string> {
  const names = new Set<string>();
  const unqualify = dialect.nativeColumns.unqualifiedName;
  if (unqualify) {
    const known = new Set(before);
    for (const name of after) {
      const base = unqualify(name);
      if (base && known.has(base) && !known.has(name)) names.add(base);
    }
  }
  return names;
}

/** A missing or ambiguous used name, or a difference that makes positions unsafe. */
export function changedColumn(
  read: NativeRead,
  found: readonly { name: string; baseType?: BaseType; databaseType?: string }[],
  dialect: Dialect,
): QueryColumn | "shape" | null {
  const { columns, positional, used } = read;
  const rules = dialect.nativeColumns;
  if (positional) {
    const same =
      columns.length === found.length &&
      columns.every((column, index) => {
        const now = found[index];
        // Without the exact name the only evidence is the original display label.
        if (!now || now.name !== (column.reportedName ?? column.displayName)) return false;
        return !now.databaseType || !column.databaseType || now.baseType === column.baseType;
      });
    if (same && rules.canPosition?.(found.map((column) => column.name)) !== false) return null;
  }

  // A change in order or width alone does not identify a missing column.
  const counts = new Map<string, number>();
  for (const { name } of found) {
    const key = rules.key(name);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  for (const index of used) {
    const column = columns[index];
    if (!column) return "shape";
    const count = counts.get(rules.key(column.reportedName ?? column.displayName));
    if (count === undefined || (!positional && count !== 1)) return column;
  }
  return positional ? "shape" : null;
}
