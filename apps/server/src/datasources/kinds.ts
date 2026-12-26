import type { IntrospectedColumn, IntrospectedTable } from "@novi/connectors";
import { isNoviError, isStorable, SQL_LANGUAGE, type SyncProgress, valueAt } from "@novi/core";
import { type Dialect, render, VALUE_KINDS, type ValueKind } from "@novi/sql";
import { accessFor } from "../access/checker.ts";
import { systemSubject } from "../identity/subject.ts";
import { type RunEnvironment, runQuery } from "../pipeline/run.ts";
import { scopeFor } from "../pipeline/scope.ts";
import type { Services } from "../services.ts";

/**
 * What a table's columns hold, where the type the database names says
 * nothing of it (`IntrospectedColumn.typeAssumed`), read by a sync before it
 * records the table, so nobody meets the column under a type its values do
 * not have.
 *
 * - The dialect declares the statement (`Dialect.readKinds`). It gives only
 *   kinds, and is run through the pipeline as the system's upkeep, as a
 *   profile's samples are: with a place of its own at the data source,
 *   apart from people's, limited in rows and time, stopped with the sync,
 *   and recorded without its text.
 * - Every row counts, those a row policy hides from someone included: a
 *   column's type is the table's.
 * - Where the statement fails, each column is read by itself, so one that
 *   cannot be read leaves the others theirs. A column that could not be
 *   read, like one that holds nothing, keeps `typeAssumed`: the sync keeps
 *   the type it knew for it.
 */

/** Rows of a table read for the kinds of its values. */
export const KIND_ROWS = 10_000;
const COLUMNS_PER_QUERY = 50;
/** How long one table may take, whatever its statements. */
const TABLE_BUDGET_MS = 30_000;

/** Refusals that the next table would meet too: the source cannot run upkeep now. */
const WHOLE_SOURCE: ReadonlySet<string> = new Set(["datasource-unavailable", "unsupported"]);

export type Untyped = NonNullable<SyncProgress["untyped"]>;

/** The columns whose values tell their types; none of one whose name Novi's database cannot hold, which is not recorded. */
const toAsk = (table: IntrospectedTable): string[] =>
  [table.schema ?? "", table.name].every(isStorable)
    ? table.columns.flatMap(({ name, typeAssumed }) =>
        typeAssumed && isStorable(name) ? [name] : [],
      )
    : [];

/** Whether a sync has to read a table's values to type its columns. */
export const asksKinds = (table: IntrospectedTable): boolean => toAsk(table).length > 0;

export interface KindsRead {
  /** The tables with what was read in their columns: the first of those given, where time ran out. */
  tables: IntrospectedTable[];
  /** Those of them with a column that could not be read, by name. */
  untyped: string[];
  /** Why the source could not be read at all, in words for an administrator. */
  refused: string | null;
}

/** Types the columns of `page` that ask for it. At least one table is read however late it is. */
export async function readPageKinds(
  services: Services,
  datasourceId: string,
  dialect: Dialect | null | undefined,
  page: readonly IntrospectedTable[],
  limits: { until: number; signal?: AbortSignal | undefined },
): Promise<KindsRead> {
  const read: KindsRead = { tables: [], untyped: [], refused: null };
  const subject = systemSubject("sync");
  const scope = scopeFor(services, accessFor(services, subject));
  for (const table of page) {
    if (!asksKinds(table) || !dialect?.readKinds) {
      read.tables.push(table);
      continue;
    }
    if (limits.signal?.aborted || (read.tables.length > 0 && Date.now() >= limits.until)) break;
    const env: RunEnvironment = {
      services,
      subject,
      scope,
      signal: AbortSignal.any([
        AbortSignal.timeout(TABLE_BUDGET_MS),
        ...(limits.signal ? [limits.signal] : []),
      ]),
      now: services.clock.now().getTime(),
    };
    const names = toAsk(table);
    const kinds = new Map<string, ValueKind | null>();
    for (let i = 0; i < names.length && read.refused === null; i += COLUMNS_PER_QUERY) {
      const refused = await readKinds(
        env,
        datasourceId,
        dialect,
        table,
        names.slice(i, i + COLUMNS_PER_QUERY),
        kinds,
      );
      if (refused !== null) read.refused = refused;
    }
    // Stopped while it read: the next pass reads the table again.
    if (limits.signal?.aborted) break;
    if (names.some((name) => !kinds.has(name))) read.untyped.push(table.name);
    read.tables.push({
      ...table,
      columns: table.columns.map((column) => typed(column, kinds.get(column.name) ?? null)),
    });
  }
  return read;
}

/** A column with the type its values have. Numbers are of the type the engine took it for. */
function typed(column: IntrospectedColumn, kind: ValueKind | null): IntrospectedColumn {
  if (!column.typeAssumed || kind === null) return column;
  const { typeAssumed: _, ...known } = column;
  if (kind === "number") return known;
  return { ...known, baseType: kind === "text" ? "string" : "binary", temporalStorage: null };
}

/**
 * Reads what `names` hold into `kinds`, missing for a column of no value,
 * and leaves out what could not be read. Returns why, where the source
 * runs no upkeep at all.
 */
async function readKinds(
  env: RunEnvironment,
  datasourceId: string,
  dialect: Dialect,
  table: IntrospectedTable,
  names: readonly string[],
  kinds: Map<string, ValueKind | null>,
): Promise<string | null> {
  if (!dialect.readKinds) return null;
  try {
    const { text } = render(dialect.readKinds(table, names, KIND_ROWS), dialect);
    const result = await runQuery(env, {
      kind: "profile",
      origin: "composed",
      source: {
        type: "query",
        query: {
          type: "native",
          version: 1,
          datasourceId,
          language: SQL_LANGUAGE,
          text,
          tags: [],
        },
      },
      rowLimit: 1,
      timeoutMs: TABLE_BUDGET_MS,
      fresh: true,
    });
    for (const [index, name] of names.entries()) {
      const data = result.data[index];
      const found = data && result.rowCount > 0 ? valueAt(data, 0) : null;
      kinds.set(name, VALUE_KINDS.find((kind) => kind === found) ?? null);
    }
    return null;
  } catch (error) {
    if (env.signal.aborted) return null;
    const code = isNoviError(error) ? error.code : "internal";
    if (isNoviError(error) && WHOLE_SOURCE.has(code)) return error.message;
    if (code === "query-failed" && names.length > 1) {
      for (const name of names) {
        const refused = await readKinds(env, datasourceId, dialect, table, [name], kinds);
        if (refused !== null) return refused;
      }
      return null;
    }
    env.services.logger.warn("What a table's columns hold could not be read.", {
      datasourceId,
      columns: names.length,
      code,
    });
    return null;
  }
}

/** The tables of a pass that could not be typed, with those of the passes before it. */
export function addUntyped(before: Untyped | undefined, names: readonly string[]) {
  if (names.length === 0) return before;
  const first = [...(before?.first ?? []), ...names].slice(0, 3);
  return { count: (before?.count ?? 0) + names.length, first };
}

/** What an administrator reads of tables that could not be typed. */
export function untypedWords({ count, first }: Untyped, refused: string | null): string {
  const listed = first.map((name) => `“${name}”`).join(", ");
  const which =
    count === 1
      ? `some columns of ${listed}`
      : `some columns of ${count} tables (${count > first.length ? `${listed} and others` : listed})`;
  return `Novi could not read the values of ${which}, which tell their types. Those columns keep the type they had, or the one the database declares.${refused === null ? "" : ` ${refused}`}`;
}
