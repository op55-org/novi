import type { InstanceSettings, Query, RelationInfo } from "@novi/core";
import { requiredMetadata } from "@novi/query";
import { eq } from "drizzle-orm";
import { isTrashed } from "../access/actions.ts";
import { type AccessChecker, contentAllows } from "../access/checker.ts";
import type { QuestionRow } from "../content/items.ts";
import { type OwnerDashboard, ownerDashboards, questionTrash } from "../content/placement.ts";
import { newerVersion } from "../content/unreadable.ts";
import { inIds } from "../db/arrays.ts";
import type { Executor } from "../db/database.ts";
import { isUnreadableDocument } from "../db/documents.ts";
import { dataSources, questions } from "../db/schema.ts";
import { readInstanceSettings } from "../services/settings.ts";
import { SourceMetadata, type TableRef } from "./metadata.ts";

/** What resolving a query reads of a data source's row (`QueryScope.source`). */
const SOURCE_COLUMNS = {
  id: dataSources.id,
  name: dataSources.name,
  engine: dataSources.engine,
  settingsVersion: dataSources.settingsVersion,
  metadataGeneration: dataSources.metadataGeneration,
  grantsRevision: dataSources.grantsRevision,
};

/** A data source as resolving a query reads it. */
export type ScopeSource = Pick<typeof dataSources.$inferSelect, keyof typeof SOURCE_COLUMNS>;

/**
 * What one request (or job) has loaded to decide and run queries: the
 * data sources it touched with their metadata, the saved questions it
 * read, and whether the subject may see each of them. Everything is loaded
 * at most once per request, so a dashboard's cards and a listing's
 * questions share the work, and nothing outlives the request: a change of
 * grants or content applies to the next one.
 */
export class QueryScope {
  readonly db: Executor;
  readonly checker: AccessChecker;
  readonly #sources = new Map<string, Promise<ScopeSource | undefined>>();
  readonly #metadata = new Map<string, SourceMetadata>();
  readonly #questions = new Map<string, Promise<StoredQuestion | undefined>>();
  readonly #viewable = new Map<string, Promise<boolean>>();
  #settings: Promise<InstanceSettings> | undefined;

  constructor(db: Executor, checker: AccessChecker) {
    this.db = db;
    this.checker = checker;
  }

  /** Reported names reviewed for a saved question. A public run without its copy can read none. */
  confirmed(_id: string): readonly string[] | undefined {
    return this.checker.link ? [] : undefined;
  }

  /** A private scope may narrow a table before the query library expands all fields. */
  project(_id: string, relation: RelationInfo): RelationInfo {
    return relation;
  }

  /**
   * A data source as it was when this scope first asked for it; undefined
   * when there is none. It says nothing of access: ask the checker.
   */
  source(id: string): Promise<ScopeSource | undefined> {
    let source = this.#sources.get(id);
    if (!source) {
      source = this.db
        .select(SOURCE_COLUMNS)
        .from(dataSources)
        .where(eq(dataSources.id, id))
        .then(([row]) => row);
      this.#sources.set(id, source);
    }
    return source;
  }

  /**
   * Loads together the tables that queries about to be decided name, of
   * each data source, so that deciding them one by one reads no table of
   * its own but those reached through foreign keys. It decides nothing.
   */
  async loadTablesOf(queries: readonly Query[]): Promise<void> {
    const named = new Map<string, TableRef[]>();
    const add = (datasourceId: string, refs: readonly TableRef[]) =>
      named.set(datasourceId, [...(named.get(datasourceId) ?? []), ...refs]);
    for (const query of queries) {
      if (query.type !== "structured") continue;
      const needs = requiredMetadata(query);
      add(query.datasourceId, needs.tables);
      for (const other of needs.sources) add(other.datasourceId, other.tables);
    }
    for (const [datasourceId, refs] of named) await this.metadata(datasourceId).load(refs);
  }

  /** The metadata loaded so far for a data source, with the subject's access to each table. */
  metadata(datasourceId: string): SourceMetadata {
    let metadata = this.#metadata.get(datasourceId);
    if (!metadata) {
      metadata = new SourceMetadata(this.db, this.checker, datasourceId, (id, relation) =>
        this.project(id, relation),
      );
      this.#metadata.set(datasourceId, metadata);
    }
    return metadata;
  }

  /** The instance's settings: the report time zone and week start when a query and its source name none. */
  settings(): Promise<InstanceSettings> {
    this.#settings ??= readInstanceSettings(this.db);
    return this.#settings;
  }

  /**
   * A saved question as stored, and whether it is in the trash (itself, its
   * dashboard, or a collection it is in, as `content/placement.ts` decides
   * for everything); undefined when there is none.
   */
  stored(id: string): Promise<StoredQuestion | undefined> {
    let stored = this.#questions.get(id);
    if (!stored) {
      stored = this.db
        .select()
        .from(questions)
        .where(eq(questions.id, id))
        .then(
          async ([row]) => row && this.#placed(row, await ownerDashboards(this.db, [row])),
          (error: unknown) => this.#unreadable(id, error),
        );
      this.#questions.set(id, stored);
    }
    return stored;
  }

  /**
   * Reads together saved questions about to be asked for one by one (a
   * dashboard's cards), as `stored` reads each. When this version cannot
   * read a document of one, none is kept, and each is read when asked for,
   * so that one alone is refused.
   */
  async loadQuestions(ids: readonly string[]): Promise<void> {
    const missing = [...new Set(ids)].filter((id) => !this.#questions.has(id));
    if (missing.length === 0) return;
    let rows: QuestionRow[];
    try {
      rows = await this.db.select().from(questions).where(inIds(questions.id, missing));
    } catch (error) {
      if (!isUnreadableDocument(error)) throw error;
      return;
    }
    const owners = await ownerDashboards(this.db, rows);
    // One read of every path these need.
    await this.checker.collectionLevels(
      rows.flatMap(
        (row) => row.collectionId ?? owners.get(row.dashboardId ?? "")?.collectionId ?? [],
      ),
    );
    const read = new Map(rows.map((row) => [row.id, row]));
    for (const id of missing) {
      const row = read.get(id);
      const stored = row && (await this.#placed(row, owners));
      if (!this.#questions.has(id)) this.#questions.set(id, Promise.resolve(stored));
    }
  }

  /** A question's row with whether it is in the trash, `owners` holding the dashboard it belongs to. */
  async #placed(
    row: QuestionRow,
    owners: ReadonlyMap<string, OwnerDashboard>,
  ): Promise<StoredQuestion> {
    const trash = await questionTrash(this.checker, row, owners.get(row.dashboardId ?? ""));
    return { row, trashed: isTrashed(trash) };
  }

  /**
   * A question whose documents this version cannot read: to someone who may
   * see where it is, refused saying so; to anyone else, as one that does not
   * exist.
   */
  async #unreadable(id: string, error: unknown): Promise<undefined> {
    if (!isUnreadableDocument(error)) throw error;
    const [place] = await this.db
      .select({ collectionId: questions.collectionId, dashboardId: questions.dashboardId })
      .from(questions)
      .where(eq(questions.id, id));
    if (place && contentAllows(await this.checker.questionContentLevel(place), "view")) {
      throw newerVersion("question");
    }
    return undefined;
  }

  /**
   * A saved question that may run; undefined when there is none or it is in
   * the trash, so a question in the trash runs for no one, as the source of
   * another neither.
   */
  async question(id: string): Promise<QuestionRow | undefined> {
    const stored = await this.stored(id);
    return stored && !stored.trashed ? stored.row : undefined;
  }

  /** Whether the subject may see a question's collection (or its dashboard's): `view` or more. */
  canViewQuestion(row: QuestionRow): Promise<boolean> {
    let viewable = this.#viewable.get(row.id);
    if (!viewable) {
      viewable = this.checker
        .questionContentLevel(row)
        .then((level) => contentAllows(level, "view"));
      this.#viewable.set(row.id, viewable);
    }
    return viewable;
  }
}

/** A saved question as stored, with whether it is in the trash. */
export interface StoredQuestion {
  row: QuestionRow;
  trashed: boolean;
}

const scopes = new WeakMap<AccessChecker, QueryScope>();

/**
 * The scope of a checker's request. A checker belongs to one subject and one
 * request, so its scope does too; it goes when the checker does.
 */
export function scopeFor(services: { db: Executor }, checker: AccessChecker): QueryScope {
  let scope = scopes.get(checker);
  if (!scope) {
    scope = new QueryScope(services.db, checker);
    scopes.set(checker, scope);
  }
  return scope;
}
