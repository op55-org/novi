import { type BaseType, NoviError, type QueryColumn } from "@novi/core";
import { blankColumn, legacyFallback } from "@novi/query";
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
  /** Whether the statement reads it in more than one place (`NativeColumns.again`). */
  again?: boolean;
}

/** What to check at execution, once per SQL question even where the statement joins it to itself. */
export interface NativeRead extends Omit<NativeSource, "cte" | "again"> {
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
 * Project single names explicitly, even alongside positions. In a mixed
 * read the star supplies the original layout after the named projection.
 * Only blank or repeated outputs can be read from that tail. An engine that
 * renames outputs by place alone (`NativeColumns.byPlace`) reads every
 * output by its place where any is read so.
 */
export function bindNative(
  sources: NativeSource[],
  dialect: Dialect,
  layouts?: ReadonlyMap<string, readonly string[]>,
): { ctes: Sql[]; reads: NativeRead[] } {
  const rules = dialect.nativeColumns;
  const reads = new Map<string, NativeRead>();
  const derived = rules.plainSubqueries ? derivedTables(sources, dialect) : undefined;
  const ctes = sources.map(({ id, cte, text: whole, columns, used, prefix, again }, source) => {
    const statement = derived?.get(id)?.query ?? whole;
    const table = raw(`${prefix}d0`);
    const as = raw(again && rules.again !== undefined ? `AS ${rules.again}` : "AS");
    // A dynamic value can be read for its kind, its bytes and its
    // projection. A volatile expression must supply one value to all three.
    const text =
      used.size && rules.checkValue && dialect.fence
        ? sql`SELECT * FROM (\n${statement}\n) AS ${table} ${raw(dialect.fence)}`
        : statement;
    const column = (i: number) => raw(`${prefix}c${i}`);
    const seen = new Set<string>();
    const repeated = new Set<string>();
    const labels = columns.map(label);
    for (const name of labels) {
      const key = rules.key(name);
      if (seen.has(key)) repeated.add(key);
      seen.add(key);
    }
    const positions = new Set<number>();
    const named: number[] = [];
    const select: Sql[] = [];
    for (const index of used) {
      const name = labels[index];
      if (name?.includes("\u0000")) {
        throw new NoviError(
          "invalid-query",
          "A column name contains a character that cannot be written. Give the column another name in the SQL question.",
        );
      }
      if (
        name === undefined ||
        blankColumn(name) ||
        rules.unnamed?.(name, labels) ||
        repeated.has(rules.key(name))
      ) {
        positions.add(index);
        continue;
      }
      named.push(index);
      if (rules.reference === "unqualified") select.push(ident(name));
      else select.push(sql`${table}.${ident(name)} AS ${column(index)}`);
    }
    const positional = positions.size > 0;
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
    // With no names to select, a plain column list suffices. A count
    // can use a fresh layout on engines that reject even unused repeats.
    const layout = layouts?.get(id);
    const { byPlace } = rules;
    if (
      ((!named.length || byPlace !== undefined) && positional) ||
      (!named.length && (layout || (rules.uniqueRequired && repeated.size)))
    ) {
      const names = (layout ?? labels).map((_, index) => column(index));
      if (byPlace !== undefined) return sql`${raw(cte)} ${as} (${byPlace(text, names)})`;
      return sql`${raw(cte)} (${join(names, ", ")}) ${as} (\n${text}\n)`;
    }
    if (positional || (select.length && rules.reference === "unqualified")) {
      const names = named.map(column);
      if (positional) {
        select.push(sql`${table}.*`);
        for (const index of columns.keys())
          names.push(positions.has(index) ? column(index) : raw(`${prefix}u${index}`));
      }
      return sql`${raw(cte)} (${join(names, ", ")}) ${as} (SELECT ${join(select, ", ")} FROM (\n${text}\n) AS ${table})`;
    }
    // COUNT(*) needs the rows alone.
    if (!select.length) select.push(sql`1 AS ${column(0)}`);
    return sql`${raw(cte)} ${as} (SELECT ${join(select, ", ")} FROM (\n${text}\n) AS ${table})`;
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
): QueryColumn | ChangedKind | "shape" | "distinct" | null {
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
  const repeats = byName.size !== names.length;
  const shadowed = repeats ? rules.shadowed?.(names.map(rules.key)) : undefined;
  const same =
    (!positional && !columns.some((c) => c.reportedName === undefined)) ||
    (before.length === names.length &&
      before.every((n, i) => n === names[i]) &&
      (!positional || rules.canPosition?.(names) !== false));
  for (const index of used) {
    const column = columns[index];
    const name = before[index];
    if (!column || name === undefined) return "shape";
    if (legacyFallback(column, index)) return column;
    const key = rules.key(name);
    const named = byName.get(key);
    if (
      named === undefined ||
      qualified.has(name) ||
      (allowed && !allowed.has(name)) ||
      ((!positional || allowed) && named?.name !== name)
    )
      return column;
    if (!same) continue;
    // A positional read requires the full layout above to match. Only
    // its blanks and repeats use that position for the kind check too.
    const byPlace = positional && (blankColumn(name) || named === null);
    if (!byPlace && repeats && (rules.uniqueRequired || shadowed?.has(key))) return "distinct";
    const now = byPlace ? found[index] : named;
    if (!now) return "shape";
    if (now.baseType === undefined) continue;
    const old = column.databaseType ?? "";
    const current = now.databaseType ?? "";
    // Nothing is declared now, so the check is of the values, as they are read. A decimal
    // takes any number, so its declaration said no more than that; a whole number's does.
    if (!current && rules.checkValue && (!old || column.baseType === "decimal")) continue;
    if (
      now.baseType !== column.baseType ||
      (old !== current && !rules.compatible?.(column.baseType, old, current))
    ) {
      return { column, now: now.baseType };
    }
  }
  return same ? null : "shape";
}

/** Rebind a count of rows alone where duplicate names would prevent the read. */
export function needsAliases(
  read: NativeRead,
  names: readonly string[],
  dialect: Dialect,
): boolean {
  const { key, uniqueRequired } = dialect.nativeColumns;
  if (!uniqueRequired || read.used.size) return false;
  const labels = read.columns.map(label);
  return (
    new Set(labels.map(key)).size !== labels.length || new Set(names.map(key)).size !== names.length
  );
}
