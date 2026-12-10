import type {
  MetadataProvider,
  QueryColumn,
  RelationInfo,
  StructuredQuery,
  TableAccess,
} from "@novi/core";
import { toRelationInfo } from "@novi/core";
import { type ResolvedQuery, type ResolveOptions, resolve } from "@novi/query";
import { and, asc, eq, isNull, or } from "drizzle-orm";
import type { AccessChecker } from "../access/checker.ts";
import { describeField } from "../datasources/metadata.ts";
import { inIds } from "../db/arrays.ts";
import type { Executor } from "../db/database.ts";
import { fields, tables } from "../db/schema.ts";

/**
 * The metadata queries are resolved against, read from the server's own
 * tables. `@novi/query` reads metadata synchronously, so it is loaded first:
 * a query is resolved, the tables it looked for and did not find are
 * loaded, and it is resolved again, until it asks for nothing new. That
 * finds every table a query reaches, including through foreign keys from a
 * saved question's columns, without a separate list of what it reads.
 *
 * Each table is loaded with the subject's access to it. A provider offers
 * either every active table of the source (to expand saved questions,
 * whose author chose what they read) or only those the subject may see
 * (to resolve what the client sent, so it cannot learn of others). The
 * latter gives the query library nothing the subject may not see: a key to
 * a table they may not see is no key in it, so no problem it reports can
 * tell such a key from a column that is none.
 */

/** A table's row and its fields' as the relation the query library resolves against. */
function relationOf(
  row: typeof tables.$inferSelect,
  fieldRows: readonly (typeof fields.$inferSelect)[],
  withoutProfiles: boolean,
): RelationInfo {
  return toRelationInfo({
    id: row.id,
    datasourceId: row.datasourceId,
    schema: row.schema,
    name: row.name,
    displayName: row.displayName,
    description: row.description,
    kind: row.kind,
    visible: row.visible,
    active: row.active,
    rowEstimate: row.rowEstimate,
    partitionKey: row.partitionKey,
    sortKey: row.sortKey,
    fields: fieldRows
      .filter((field) => field.tableId === row.id)
      .map(describeField)
      .map((field) => (withoutProfiles ? { ...field, fingerprint: null } : field)),
  });
}

/**
 * Active tables of a data source by id, each with its name for people and
 * its relation, without profiles: for work that reads a table's columns
 * outside a run and for no one in particular (checking a row policy).
 */
export async function loadRelations(
  db: Executor,
  datasourceId: string,
  tableIds: readonly string[],
): Promise<Map<string, { displayName: string; relation: RelationInfo }>> {
  const found = new Map<string, { displayName: string; relation: RelationInfo }>();
  for (let start = 0; start < tableIds.length; start += LOOKUP_CHUNK) {
    const chunk = tableIds.slice(start, start + LOOKUP_CHUNK);
    const rows = await db
      .select()
      .from(tables)
      .where(
        and(
          eq(tables.datasourceId, datasourceId),
          eq(tables.active, true),
          inIds(tables.id, chunk),
        ),
      );
    if (rows.length === 0) continue;
    const fieldRows = await db
      .select()
      .from(fields)
      .where(
        and(
          inIds(
            fields.tableId,
            rows.map((row) => row.id),
          ),
          eq(fields.active, true),
        ),
      )
      .orderBy(asc(fields.position));
    for (const row of rows) {
      found.set(row.id, {
        displayName: row.displayName,
        relation: relationOf(row, fieldRows, true),
      });
    }
  }
  return found;
}

/** A table as a query names it. */
export interface TableRef {
  schema: string | null;
  table: string;
}

/** The key of a table among a source's: its schema and name, exactly. */
export const tableKey = (ref: TableRef): string => JSON.stringify([ref.schema, ref.table]);

/** A table Novi knows, with what the query library needs of it and the subject's access. */
export interface LoadedTable {
  id: string;
  schema: string | null;
  name: string;
  displayName: string;
  relation: RelationInfo;
  access: TableAccess;
}

/** Which tables a provider offers. */
export type TableScope = "all" | "visible";

/** A question read as a source: its name and the columns it returns. */
export interface QuestionColumns {
  name: string;
  columns: QueryColumn[];
}

/** Rounds of loading before a query that keeps asking for new tables is resolved as it is. */
const MAX_ROUNDS = 8;
/** Tables named in one lookup statement. */
const LOOKUP_CHUNK = 200;

/** The tables of one data source a request has needed, loaded once each. */
export class SourceMetadata {
  readonly datasourceId: string;
  readonly #db: Executor;
  readonly #checker: AccessChecker;
  /** By key; null when looked up and not found among the source's active tables. */
  readonly #tables = new Map<string, LoadedTable | null>();

  constructor(db: Executor, checker: AccessChecker, datasourceId: string) {
    this.#db = db;
    this.#checker = checker;
    this.datasourceId = datasourceId;
  }

  /** A table already loaded; undefined when it was not looked up or does not exist. */
  get(ref: TableRef): LoadedTable | undefined {
    return this.#tables.get(tableKey(ref)) ?? undefined;
  }

  /** Loads the active tables among `refs` that were not looked up before, with their fields. */
  async load(refs: readonly TableRef[]): Promise<void> {
    const wanted = new Map<string, TableRef>();
    for (const ref of refs) {
      const key = tableKey(ref);
      if (!this.#tables.has(key)) wanted.set(key, ref);
    }
    const missing = [...wanted.values()];
    for (let start = 0; start < missing.length; start += LOOKUP_CHUNK) {
      const chunk = missing.slice(start, start + LOOKUP_CHUNK);
      const rows = await this.#db
        .select()
        .from(tables)
        .where(
          and(
            eq(tables.datasourceId, this.datasourceId),
            eq(tables.active, true),
            or(
              ...chunk.map((ref) =>
                and(
                  ref.schema === null ? isNull(tables.schema) : eq(tables.schema, ref.schema),
                  eq(tables.name, ref.table),
                ),
              ),
            ),
          ),
        );
      const fieldRows =
        rows.length === 0
          ? []
          : await this.#db
              .select()
              .from(fields)
              .where(
                and(
                  inIds(
                    fields.tableId,
                    rows.map((row) => row.id),
                  ),
                  eq(fields.active, true),
                ),
              )
              .orderBy(asc(fields.position));
      for (const row of rows) {
        const access = await this.#checker.tableAccess(this.datasourceId, {
          tableId: row.id,
          schema: row.schema,
        });
        // Profiles are made from all rows: someone whose rows are limited is
        // not given them, so automatic bins are made without them too.
        const limited = access.rows !== "all";
        const relation = relationOf(row, fieldRows, limited);
        this.#tables.set(tableKey({ schema: row.schema, table: row.name }), {
          id: row.id,
          schema: row.schema,
          name: row.name,
          displayName: row.displayName,
          relation,
          access,
        });
      }
      for (const ref of chunk) {
        const key = tableKey(ref);
        if (!this.#tables.has(key)) this.#tables.set(key, null);
      }
    }
  }

  /**
   * A provider over the loaded tables of `scope`, and the questions given.
   * Tables it is asked for that were never looked up are added to `misses`.
   */
  provider(
    questions: ReadonlyMap<string, QuestionColumns>,
    scope: TableScope,
    misses?: TableRef[],
  ): MetadataProvider {
    return {
      table: (ref) => {
        const entry = this.#tables.get(tableKey(ref));
        if (entry === undefined) {
          misses?.push({ schema: ref.schema, table: ref.table });
          return undefined;
        }
        if (entry === null) return undefined;
        if (scope === "all") return entry.relation;
        if (entry.access.level === "none") return undefined;
        return this.#seen(entry.relation, misses);
      },
      question: (id) => questions.get(id),
    };
  }

  /**
   * A relation as the subject may see it: each foreign key to a table they
   * may not see, or that is not there, left out. A key whose table was not
   * looked up yet is left out this time, and the table is added to
   * `misses`, so the next round of resolving decides it.
   */
  #seen(relation: RelationInfo, misses: TableRef[] | undefined): RelationInfo {
    let changed = false;
    const columns = relation.columns.map((column) => {
      const key = column.foreignKey;
      if (key === null) return column;
      const target = this.#tables.get(tableKey({ schema: key.schema, table: key.table }));
      if (target === undefined) misses?.push({ schema: key.schema, table: key.table });
      if (target && target.access.level !== "none") return column;
      changed = true;
      return { ...column, foreignKey: null };
    });
    return changed ? { ...relation, columns } : relation;
  }

  /**
   * Resolves a structured query, loading the tables it reaches as it asks
   * for them. Questions it reads must be in `questions` already.
   */
  async resolve(
    query: StructuredQuery,
    questions: ReadonlyMap<string, QuestionColumns>,
    scope: TableScope,
    options: ResolveOptions,
  ): Promise<ResolvedQuery> {
    for (let round = 0; ; round++) {
      const misses: TableRef[] = [];
      const resolved = resolve(query, this.provider(questions, scope, misses), options);
      if (misses.length === 0 || round + 1 >= MAX_ROUNDS) return resolved;
      await this.load(misses);
    }
  }
}
