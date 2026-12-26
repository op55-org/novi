import type {
  MetadataProvider,
  NoviError,
  Query,
  QueryColumn,
  RelationInfo,
  StructuredQuery,
  TableAccess,
} from "@novi/core";
import { toRelationInfo } from "@novi/core";
import { type ResolvedQuery, type ResolveOptions, resolve } from "@novi/query";
import { and, asc, eq, isNull, or } from "drizzle-orm";
import type { AccessChecker } from "../access/checker.ts";
import { describeField } from "../datasources/field.ts";
import { inIds } from "../db/arrays.ts";
import type { Executor } from "../db/database.ts";
import { readEachRow } from "../db/each-row.ts";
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
    mainTime: row.mainTime,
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

/** A table a query reads, with its data source. */
export interface SourceTableRef extends TableRef {
  datasourceId: string;
}

/** The key of a table among every source's a run reads: its source, schema, and name, exactly. */
export const readKey = (ref: SourceTableRef): string =>
  JSON.stringify([ref.datasourceId, ref.schema, ref.table]);

/** A table Novi knows, with what the query library needs of it and the subject's access. */
export interface LoadedTable {
  id: string;
  datasourceId: string;
  schema: string | null;
  name: string;
  displayName: string;
  relation: RelationInfo;
  access: TableAccess;
}

/** Which tables a provider offers. */
export type TableScope = "all" | "visible";

/** A question read as a source: its name, the columns it returns, and its data source. */
export interface QuestionColumns {
  name: string;
  columns: QueryColumn[];
  /** Its data source; absent for one of the reading query's own. */
  datasourceId?: string | undefined;
  /** Whether it reads more than one data source. */
  combined?: boolean | undefined;
  /** What it asks (`QuestionInfo.query`). */
  query?: Query | undefined;
}

/**
 * Another data source a query's joins name, as a request may offer it: its
 * name, its tables, and whether the subject may use it at all. One the
 * subject may not use is offered only to resolve what someone saved (scope
 * `all`), whose access is decided table by table when it runs.
 */
export interface OtherSource {
  name: string;
  metadata: SourceMetadata;
  usable: boolean;
}

/** Tables a round of resolving asked for and that were never looked up, by their source. */
export type Misses = Map<SourceMetadata, TableRef[]>;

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
  readonly #loaded = new Map<string, LoadedTable | null>();
  /** By key, why this version cannot read a table's documents or one of its fields'. */
  readonly #refused = new Map<string, NoviError>();
  /** Loads on their way, by the key of each table they bring. */
  readonly #loading = new Map<string, Promise<void>>();

  readonly #project: (id: string, relation: RelationInfo) => RelationInfo;

  constructor(
    db: Executor,
    checker: AccessChecker,
    datasourceId: string,
    project: (id: string, relation: RelationInfo) => RelationInfo = (_, relation) => relation,
  ) {
    this.#project = project;
    this.#db = db;
    this.#checker = checker;
    this.datasourceId = datasourceId;
  }

  /** A table already loaded; undefined when it was not looked up or does not exist. */
  get(ref: TableRef): LoadedTable | undefined {
    return this.#loaded.get(tableKey(ref)) ?? undefined;
  }

  /** In a private scope, resolve against a proposed schema or a removal.
   * An overlay cannot introduce a table or change its access. */
  async preview(ref: TableRef, relation: RelationInfo | null) {
    await this.load([ref]);
    const current = this.get(ref);
    if (current)
      this.#loaded.set(
        tableKey(ref),
        relation ? { ...current, relation: this.#project(current.id, relation) } : null,
      );
  }

  /**
   * Loads the active tables among `refs` that were not looked up before,
   * with their fields. Refuses when one of them has a document this version
   * cannot read.
   */
  async load(refs: readonly TableRef[]): Promise<void> {
    await this.prepare(refs);
    for (const ref of refs) {
      const refused = this.#refused.get(tableKey(ref));
      if (refused) throw refused;
    }
  }

  /**
   * Reads together tables that several things about to be decided name, as
   * `load` would for each. A table that cannot be read is no failure here:
   * it refuses what asks for it, and nothing beside it. One that another
   * caller is reading is waited for, not read again; a read that fails
   * fails for all who wait, and what it was to bring is read again when
   * next asked for.
   */
  async prepare(refs: readonly TableRef[]): Promise<void> {
    const missing = new Map<string, TableRef>();
    const waits = new Set<Promise<void>>();
    for (const ref of refs) {
      const key = tableKey(ref);
      if (this.#loaded.has(key) || this.#refused.has(key)) continue;
      const loading = this.#loading.get(key);
      if (loading) waits.add(loading);
      else missing.set(key, ref);
    }
    if (missing.size > 0) {
      const loading = this.#read([...missing.values()]).finally(() => {
        for (const key of missing.keys()) this.#loading.delete(key);
      });
      for (const key of missing.keys()) this.#loading.set(key, loading);
      waits.add(loading);
    }
    await Promise.all(waits);
  }

  /** Reads tables not looked up yet, each named once, a chunk at a time. */
  async #read(missing: readonly TableRef[]): Promise<void> {
    for (let start = 0; start < missing.length; start += LOOKUP_CHUNK) {
      const chunk = missing.slice(start, start + LOOKUP_CHUNK);
      const found = await readEachRow(
        this.#db,
        tables,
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
      const foundFields =
        found.length === 0
          ? []
          : await readEachRow(
              this.#db,
              fields,
              and(
                inIds(
                  fields.tableId,
                  found.flatMap(({ known }) => known.id ?? []),
                ),
                eq(fields.active, true),
              ),
              [asc(fields.position)],
            );
      const fieldRows = foundFields.flatMap(({ row }) => row ?? []);
      for (const { row, known, error } of found) {
        const refused =
          error ?? foundFields.find((f) => f.error && f.known.tableId === known.id)?.error;
        if (refused || !row) {
          const { schema = null, name = "" } = known;
          if (refused) this.#refused.set(tableKey({ schema, table: name }), refused);
          continue;
        }
        const access = await this.#checker.tableAccess(this.datasourceId, {
          tableId: row.id,
          schema: row.schema,
        });
        // Profiles are made from all rows: someone whose rows are limited is
        // not given them, so automatic bins are made without them too.
        const limited = access.rows !== "all";
        const relation = this.#project(row.id, relationOf(row, fieldRows, limited));
        this.#loaded.set(tableKey({ schema: row.schema, table: row.name }), {
          id: row.id,
          datasourceId: this.datasourceId,
          schema: row.schema,
          name: row.name,
          displayName: row.displayName,
          relation,
          access,
        });
      }
      for (const ref of chunk) {
        const key = tableKey(ref);
        if (!this.#loaded.has(key) && !this.#refused.has(key)) this.#loaded.set(key, null);
      }
    }
  }

  /**
   * A provider over the loaded tables of `scope`, the questions given, and
   * the other data sources `others` offers. Tables it is asked for that
   * were never looked up are added to `misses`, under their source.
   */
  provider(
    questions: ReadonlyMap<string, QuestionColumns>,
    scope: TableScope,
    misses?: Misses,
    others?: (datasourceId: string) => OtherSource | undefined,
  ): MetadataProvider {
    const own = this.#tables(scope, misses);
    return {
      table: own,
      question: (id) => {
        const found = questions.get(id);
        if (found === undefined) return undefined;
        const { datasourceId, ...rest } = found;
        // A question of this source names none; the query library reads another's as another's.
        return datasourceId === undefined || datasourceId === this.datasourceId ? rest : found;
      },
      ...(others === undefined
        ? {}
        : {
            source: (id: string) => {
              if (id === this.datasourceId) return undefined;
              const other = others(id);
              if (other === undefined || (scope === "visible" && !other.usable)) return undefined;
              return { name: other.name, table: other.metadata.#tables(scope, misses) };
            },
          }),
    };
  }

  /** This source's tables of `scope`, as a provider looks them up. */
  #tables(scope: TableScope, misses: Misses | undefined): MetadataProvider["table"] {
    const missed = (ref: TableRef) => {
      if (misses === undefined) return;
      const list = misses.get(this) ?? [];
      list.push({ schema: ref.schema, table: ref.table });
      misses.set(this, list);
    };
    return (ref) => {
      const entry = this.#loaded.get(tableKey(ref));
      if (entry === undefined) {
        missed(ref);
        return undefined;
      }
      if (entry === null) return undefined;
      if (scope === "all") {
        if (this.#checker.isAdmin) return entry.relation;
        // A vanished target has no access decision. Do not name it in a saved question's errors.
        return {
          ...entry.relation,
          columns: entry.relation.columns.map((column) => {
            const key = column.foreignKey;
            if (!key) return column;
            const target = this.#loaded.get(tableKey(key));
            // An unloaded table must remain reachable for the next pass.
            return target === undefined ||
              target?.relation.columns.some((c) => c.name === key.column)
              ? column
              : { ...column, foreignKey: null };
          }),
        };
      }
      if (entry.access.level === "none") return undefined;
      return this.#seen(entry.relation, missed);
    };
  }

  /**
   * A relation as the subject may see it: each foreign key to a table they
   * may not see, or that is not there, left out. A key whose table was not
   * looked up yet is left out this time, and the table is told to
   * `missed`, so the next round of resolving decides it.
   */
  #seen(relation: RelationInfo, missed: (ref: TableRef) => void): RelationInfo {
    let changed = false;
    const columns = relation.columns.map((column) => {
      const key = column.foreignKey;
      if (key === null) return column;
      const target = this.#loaded.get(tableKey({ schema: key.schema, table: key.table }));
      if (target === undefined) missed({ schema: key.schema, table: key.table });
      if (
        this.#checker.isAdmin ||
        (target &&
          target.access.level !== "none" &&
          target.relation.columns.some((c) => c.name === key.column))
      )
        return column;
      changed = true;
      return { ...column, foreignKey: null };
    });
    return changed ? { ...relation, columns } : relation;
  }

  /**
   * Resolves a structured query, loading the tables it reaches as it asks
   * for them, of this source and of the others `others` offers. Questions
   * it reads must be in `questions` already.
   */
  async resolve(
    query: StructuredQuery,
    questions: ReadonlyMap<string, QuestionColumns>,
    scope: TableScope,
    options: ResolveOptions,
    others?: (datasourceId: string) => OtherSource | undefined,
  ): Promise<ResolvedQuery> {
    for (let round = 0; ; round++) {
      const misses: Misses = new Map();
      const resolved = resolve(query, this.provider(questions, scope, misses, others), options);
      if (misses.size === 0 || round + 1 >= MAX_ROUNDS) return resolved;
      for (const [metadata, refs] of misses) await metadata.load(refs);
    }
  }
}
