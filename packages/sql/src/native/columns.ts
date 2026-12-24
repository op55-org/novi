import { type BaseType, NoviError, type QueryColumn } from "@novi/core";
import type { Dialect } from "../dialect.ts";
import { ident, join, raw, render, type Sql, sql } from "../sql.ts";
import { type DerivedTable, derivedTable, sharedName } from "./derived.ts";

/** A reference to a SQL question, with the places used by the compiled select. */
export interface NativeSource {
  id: string;
  cte: string;
  prefix: string;
  text: Sql;
  columns: readonly QueryColumn[];
  used: Set<number>;
}

/** What to check at execution, once per SQL question even where the statement joins it to itself. */
export interface NativeRead extends Omit<NativeSource, "cte"> {
  /** A used output can only be identified by its place in the ordered list. */
  positional: boolean;
  /** Occurrences in the statement, including each side of a self-join. */
  sources: number[];
}

/**
 * All aliases visible to embedded SQL are a letter and a number. Reserve
 * a short prefix absent even inside quoted identifiers. Folding case also
 * covers unquoted references to the compiler's lower-case names. Collect
 * every candidate in one scan so a long list cannot force repeated scans.
 */
export function nativePrefix(
  sources: readonly NativeSource[],
  tables: ReadonlySet<string>,
  dialect: Dialect,
): string {
  let clash = false;
  const taken = new Set<string>();
  const reserve = (sql: string) => {
    const text = dialect.nativeColumns.key(sql).toLowerCase();
    if (/[a-z]\d/.test(text)) clash = true;
    for (const [prefix] of text.matchAll(/nv\d+_/g)) taken.add(prefix);
  };
  for (const table of tables) reserve(table);
  for (const source of sources) {
    const { text } = render(source.text, dialect);
    reserve(text);
    // A quoted name can spell an ASCII alias without writing it literally.
    // U&"..." permits any non-hex escape marker, doubled for itself. Only
    // a doubled v can split the inside of the prefix nv<number>_.
    if (/u&"/i.test(text)) {
      const decoded = text.replace(/[^0-9a-f](?:\+00)?00([0-7][0-9a-f])/giu, (_, hex: string) =>
        String.fromCharCode(Number.parseInt(hex, 16)),
      );
      reserve(decoded.replaceAll("vv", "v"));
    }
    if (dialect.syntax.identifierBackslash && text.includes("\\")) {
      reserve(
        text.replace(/\\x([0-9a-f]{2})/gi, (_, hex: string) =>
          String.fromCharCode(Number.parseInt(hex, 16)),
        ),
      );
    }
  }
  if (!clash) return "";
  let i = 0;
  while (taken.has(`nv${i}_`)) i++;
  return `nv${i}_`;
}

// Before exact labels were recorded, the display label is the candidate
// name. The first description must confirm that entire saved layout.
const label = (column: QueryColumn) => column.reportedName ?? column.displayName;

/**
 * A column list renames every output by place. Use one only when a name
 * cannot identify a single output. With unqualified names, introduce the
 * aliases outside the SELECT so they cannot shadow its other inputs.
 */
export function bindNative(
  sources: NativeSource[],
  dialect: Dialect,
  layouts?: ReadonlyMap<string, readonly string[]>,
): { ctes: Sql[]; reads: NativeRead[] } {
  const rules = dialect.nativeColumns;
  const reads = new Map<string, NativeRead>();
  const derived = rules.plainSubqueries ? derivedTables(sources, dialect) : undefined;
  const ctes = sources.map(({ id, cte, text: whole, columns, used, prefix }, source) => {
    const text = derived?.get(id)?.query ?? whole;
    const table = raw(`${prefix}d0`);
    const column = (i: number) => raw(`${prefix}c${i}`);
    const seen = new Set<string>();
    const repeated = new Set<string>();
    const labels = columns.map(label);
    for (const name of labels) {
      const key = rules.key(name);
      if (seen.has(key)) repeated.add(key);
      seen.add(key);
    }
    let positional = false;
    const select: Sql[] = [];
    for (const index of used) {
      const name = labels[index];
      if (name?.includes("\u0000")) {
        throw new NoviError(
          "invalid-query",
          "A column name contains a character that cannot be written. Give the column another name in the SQL question.",
        );
      }
      if (!name || repeated.has(rules.key(name))) positional = true;
      else if (rules.reference === "unqualified") select.push(ident(name));
      else select.push(sql`${table}.${ident(name)} AS ${column(index)}`);
    }
    if (used.size > 0 || rules.uniqueRequired) {
      const prior = reads.get(id);
      if (prior) {
        prior.positional ||= positional;
        prior.sources.push(source);
        for (const index of used) prior.used.add(index);
      } else
        reads.set(id, {
          id,
          prefix,
          columns,
          used: new Set(used),
          text: whole,
          positional,
          sources: [source],
        });
    }
    if (positional) {
      const names = columns.map((_, index) => column(index));
      return sql`${raw(cte)} (${join(names, ", ")}) AS (\n${text}\n)`;
    }
    // Some engines refuse even unused repeats, or invent names that
    // could shadow a real output. Give every place a distinct alias in
    // the order just described, after checking each used name is unique.
    const layout = layouts?.get(id);
    if (layout || (rules.uniqueRequired && repeated.size)) {
      const wanted = new Map([...used].map((i) => [labels[i], i]));
      const aliases = (layout ?? labels).map((name, i) => {
        const index = wanted.get(name);
        return index === undefined ? raw(`${prefix}u${i}`) : column(index);
      });
      return sql`${raw(cte)} (${join(aliases, ", ")}) AS (\n${text}\n)`;
    }
    if (select.length && rules.reference === "unqualified") {
      const names = [...used].map(column);
      return sql`${raw(cte)} (${join(names, ", ")}) AS (SELECT ${join(select, ", ")} FROM (\n${text}\n) AS ${table})`;
    }
    // COUNT(*) needs the rows alone.
    if (!select.length) select.push(sql`1 AS ${column(0)}`);
    return sql`${raw(cte)} AS (SELECT ${join(select, ", ")} FROM (\n${text}\n) AS ${table})`;
  });
  const heads = [...(derived?.values() ?? [])].flatMap(({ parts }) =>
    parts.map((part) => part.sql),
  );
  return { ctes: [...heads, ...ctes], reads: [...reads.values()] };
}

/**
 * Each question's text as a subquery, by its id: a question joined to
 * itself is read once, so the parts of its `WITH` are named once.
 */
function derivedTables(
  sources: readonly NativeSource[],
  dialect: Dialect,
): ReadonlyMap<string, DerivedTable> {
  const tables = new Map<string, DerivedTable>();
  for (const { id, text } of sources) {
    if (!tables.has(id)) tables.set(id, derivedTable(text, dialect));
  }
  for (const [id, { parts }] of tables) {
    for (const [other, { names }] of tables) {
      const shared = other === id ? undefined : parts.find((part) => names.has(part.key));
      if (shared !== undefined) throw sharedName(shared.name, dialect.displayName);
    }
  }
  return tables;
}

/** The very same rendered SQL and tags, numbered from the start of this question. */
export function describeNative(read: NativeRead, dialect: Dialect) {
  const { text, params, kinds, describeOnly } = dialect.nativeColumns.describe(
    read.text,
    dialect,
    raw(`${read.prefix}d0`),
  );
  return { kind: "sql" as const, text, params, kinds, ...(describeOnly ? { describeOnly } : {}) };
}

/** An added or removed qualification can move a name to the other side of a join. */
export function changedQualifications(
  before: readonly string[],
  after: readonly string[],
  dialect: Dialect,
): Set<string> {
  const names = new Set<string>();
  const unqualify = dialect.nativeColumns.unqualifiedName;
  if (unqualify) {
    const old = new Set(before);
    const now = new Set(after);
    for (const name of new Set([...old, ...now])) {
      if (old.has(name) === now.has(name)) continue;
      const base = unqualify(name);
      if (base && old.has(base) && now.has(base)) names.add(base);
    }
  }
  return names;
}

/** The original labels and kinds the driver sees, before subquery renaming. */
interface DescribedColumn {
  name: string;
  baseType?: BaseType;
  databaseType?: string;
}

/** A changed kind, including a database type the compiler reads differently. */
export interface ChangedKind {
  column: QueryColumn;
  now: BaseType;
}

/** A missing or ambiguous used name, a changed kind, or a difference that makes positions unsafe. */
export function changedColumn(
  read: NativeRead,
  found: readonly DescribedColumn[],
  dialect: Dialect,
  confirmed?: readonly string[],
): QueryColumn | ChangedKind | "shape" | null {
  const { columns, positional, used } = read;
  const rules = dialect.nativeColumns;
  const before = columns.map(label);
  const names = found.map((c) => c.name);
  // A signed-in refresh can update kinds and drop missing columns. Only
  // the review remembers which side of a join kept the unqualified name.
  const allowed = confirmed && new Set(confirmed);
  const qualified = changedQualifications(confirmed ?? before, names, dialect);
  const byName = new Map<string, DescribedColumn | null>();
  for (const column of found) {
    const key = rules.key(column.name);
    byName.set(key, byName.has(key) ? null : column);
  }
  const same =
    (!positional && !columns.some((c) => c.reportedName === undefined)) ||
    (before.length === names.length &&
      before.every((n, i) => n === names[i]) &&
      (!positional || rules.canPosition?.(names) !== false));
  for (const index of used) {
    const column = columns[index];
    const name = before[index];
    if (!column || name === undefined) return "shape";
    const named = byName.get(rules.key(name));
    if (
      named === undefined ||
      qualified.has(name) ||
      (allowed && !allowed.has(name)) ||
      ((!positional || allowed) && named?.name !== name)
    )
      return column;
    if (!same) continue;
    const now = positional ? found[index] : named;
    if (!now) return "shape";
    if (now.baseType === undefined) continue;
    const old = column.databaseType ?? "";
    const current = now.databaseType ?? "";
    if (!current && !old && rules.checkValue) continue;
    if (
      now.baseType !== column.baseType ||
      (old !== current && !rules.compatible?.(column.baseType, old, current))
    ) {
      return { column, now: now.baseType };
    }
  }
  return same ? null : "shape";
}

/** Whether this engine needs a column list even when every used name is unique. */
export function needsAliases(
  read: NativeRead,
  names: readonly string[],
  dialect: Dialect,
): boolean {
  if (read.positional) return false;
  const { key, synthetic, uniqueRequired } = dialect.nativeColumns;
  if (!uniqueRequired && !synthetic) return false;
  const labels = read.columns.map(label);
  if (uniqueRequired && new Set(labels.map(key)).size !== labels.length) return true;
  if (new Set(names.map(key)).size === names.length) return false;
  return (
    !!uniqueRequired || (!!synthetic && [...read.used].some((i) => synthetic(labels[i] ?? "")))
  );
}
