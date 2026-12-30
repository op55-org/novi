import type { InstanceSettings, Query, RelationInfo, WeekStart } from "@novi/core";
import { requiredMetadata } from "@novi/query";
import { eq } from "drizzle-orm";
import { isTrashed } from "../access/actions.ts";
import { type AccessChecker, contentAllows, type QuestionPlace } from "../access/checker.ts";
import type { QuestionRow } from "../content/items.ts";
import {
  type OwnerDashboard,
  ownerDashboards,
  questionPlace,
  questionTrash,
} from "../content/placement.ts";
import { newerVersion } from "../content/unreadable.ts";
import { inIds } from "../db/arrays.ts";
import type { Executor } from "../db/database.ts";
import { readEachRow } from "../db/each-row.ts";
import { MAX_DEPTH } from "../db/question-reads.ts";
import { dataSources, questions, syncedCopies } from "../db/schema.ts";
import { readInstanceSettings } from "../services/settings.ts";
import { SourceMetadata, type TableRef } from "./metadata.ts";
import { MAX_QUESTIONS } from "./sources.ts";

/** What resolving a query reads of a data source's row (`QueryScope.source`). */
const SOURCE_COLUMNS = {
  id: dataSources.id,
  name: dataSources.name,
  engine: dataSources.engine,
  timeZone: dataSources.timeZone,
  settingsVersion: dataSources.settingsVersion,
  metadataGeneration: dataSources.metadataGeneration,
  grantsRevision: dataSources.grantsRevision,
};

/** A data source as resolving a query reads it. */
export type ScopeSource = Pick<typeof dataSources.$inferSelect, keyof typeof SOURCE_COLUMNS>;

/** What a run reads of its data source's row as it starts; undefined when there is none. */
export async function readRunSource(db: Executor, id: string) {
  const [source] = await db
    .select({
      id: dataSources.id,
      engine: dataSources.engine,
      timeZone: dataSources.timeZone,
      cacheTtlSeconds: dataSources.cacheTtlSeconds,
      settingsVersion: dataSources.settingsVersion,
      metadataGeneration: dataSources.metadataGeneration,
      statementLimit: dataSources.statementLimit,
      revision: dataSources.revision,
      copy: syncedCopies.file,
    })
    .from(dataSources)
    .leftJoin(syncedCopies, eq(syncedCopies.datasourceId, dataSources.id))
    .where(eq(dataSources.id, id));
  return source;
}

/**
 * The zone a query's times are reported in, which cuts its days and in
 * which its answer and its sentence say them: the one it names, else its
 * data source's, else the instance's.
 */
export function reportZone(
  query: Query,
  source: { timeZone: string | null } | undefined,
  settings: Pick<InstanceSettings, "reportTimeZone">,
): string {
  const named = query.type === "structured" ? query.options?.timeZone : undefined;
  return named ?? source?.timeZone ?? settings.reportTimeZone;
}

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
  readonly #runSources = new Map<string, ReturnType<typeof readRunSource>>();
  readonly #metadata = new Map<string, SourceMetadata>();
  /** Saved questions as read, by id: null for one that does not exist. */
  readonly #read = new Map<string, ReadQuestion | null>();
  readonly #questions = new Map<string, Promise<StoredQuestion | undefined>>();
  readonly #viewable = new Map<string, Promise<boolean>>();
  readonly #sourceZones = new Map<string, Promise<string | null>>();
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
   * What a run would read of a data source's row, as it was when this scope
   * first asked: for deciding whether queries may run (`authorizeOnly`),
   * where it says that the source is there and what its engine takes. It
   * says nothing of access: ask the checker. What runs reads its own.
   */
  runSource(id: string): ReturnType<typeof readRunSource> {
    let source = this.#runSources.get(id);
    if (!source) {
      source = readRunSource(this.db, id);
      this.#runSources.set(id, source);
    }
    return source;
  }

  /**
   * Loads together what queries about to be decided read: the questions
   * they are built on, a step down at a time, and the tables all of these
   * name, of each data source. So deciding them one by one reads no table
   * of its own but those reached through foreign keys, and no question. It
   * decides and refuses nothing: a table that cannot be read refuses the
   * query that reads it, and whether the subject may see a question another
   * is built on is asked when that one is decided (`resolveSources`).
   * Give it the queries of what the subject may otherwise see.
   */
  async loadTablesOf(queries: readonly Query[]): Promise<void> {
    const read = await this.#withBuiltOn(queries);
    const named = new Map<string, TableRef[]>();
    const add = (datasourceId: string, refs: readonly TableRef[]) =>
      named.set(datasourceId, [...(named.get(datasourceId) ?? []), ...refs]);
    for (const query of read) {
      if (query.type !== "structured") continue;
      const needs = requiredMetadata(query);
      add(query.datasourceId, needs.tables);
      for (const other of needs.sources) add(other.datasourceId, other.tables);
    }
    for (const [datasourceId, refs] of named) await this.metadata(datasourceId).prepare(refs);
  }

  /**
   * These queries, and those of the questions they are built on, which it
   * reads together: no deeper than a query is followed, and no more of them
   * than deciding the queries one by one may read.
   */
  async #withBuiltOn(queries: readonly Query[]): Promise<Query[]> {
    const all = [...queries];
    const met = new Set<string>();
    let step = queries;
    for (let depth = 0; depth < MAX_DEPTH && step.length > 0; depth++) {
      const ids = new Set(
        step.flatMap((query) =>
          query.type === "structured" ? requiredMetadata(query).questions : [],
        ),
      );
      const room = MAX_QUESTIONS * queries.length - met.size;
      const next = [...ids].filter((id) => !met.has(id)).slice(0, room);
      for (const id of next) met.add(id);
      await this.loadQuestions(next);
      step = next.flatMap((id) => this.#read.get(id)?.row?.query ?? []);
      all.push(...step);
    }
    return all;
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

  /** The calendar a query is reported on (`calendarOf`), its data source's zone looked up. */
  async calendar(query: Query): Promise<ReportCalendar> {
    const id = query.datasourceId;
    let zone = this.#sourceZones.get(id);
    if (!zone) {
      zone = this.db
        .select({ timeZone: dataSources.timeZone })
        .from(dataSources)
        .where(eq(dataSources.id, id))
        .then(([source]) => source?.timeZone ?? null);
      this.#sourceZones.set(id, zone);
    }
    return calendarOf(query, await zone, await this.settings());
  }

  /**
   * A saved question as stored, and whether it is in the trash (itself, its
   * dashboard, or a collection it is in, as `content/placement.ts` decides
   * for everything); undefined when there is none. One whose documents this
   * version cannot read is refused saying so, to someone who may see where
   * it is; to anyone else it is as one that does not exist.
   */
  stored(id: string): Promise<StoredQuestion | undefined> {
    let stored = this.#questions.get(id);
    if (!stored) {
      stored = this.#store(id);
      this.#questions.set(id, stored);
    }
    return stored;
  }

  async #store(id: string): Promise<StoredQuestion | undefined> {
    await this.loadQuestions([id]);
    const read = this.#read.get(id);
    if (!read) return undefined;
    const { row, owner, place } = read;
    if (row) return { row, trashed: isTrashed(await questionTrash(this.checker, row, owner)) };
    const level = await this.checker.questionContentLevel(place);
    if (contentAllows(level, "view")) throw newerVersion("question");
    return undefined;
  }

  /**
   * Reads together saved questions about to be asked for one by one (a
   * dashboard's cards), each with the dashboard it belongs to, which is
   * read after it, and the access their places need. It decides nothing:
   * a dashboard may move before a question of its is asked for, so where
   * it is then is asked then (`canViewQuestion`).
   */
  async loadQuestions(ids: readonly string[]): Promise<void> {
    const missing = [...new Set(ids)].filter((id) => !this.#read.has(id));
    if (missing.length === 0) return;
    const rows = await readEachRow(this.db, questions, inIds(questions.id, missing));
    const owners = await ownerDashboards(
      this.db,
      rows.map(({ known }) => known),
    );
    const read = new Map(
      rows.map(({ row, known }) => [
        known.id,
        {
          row,
          owner: owners.get(known.dashboardId ?? ""),
          place: {
            collectionId: known.collectionId ?? null,
            dashboardId: known.dashboardId ?? null,
          },
        },
      ]),
    );
    // One read of every path these need.
    await this.checker.collectionLevels(
      rows.flatMap(({ known }) => questionPlace(known, owners) ?? []),
    );
    for (const id of missing) if (!this.#read.has(id)) this.#read.set(id, read.get(id) ?? null);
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

  /**
   * Decides together, for questions read together that are all about to be
   * asked for, what `canViewQuestion` decides of each: where their
   * dashboards are is read again now, once for all of them.
   */
  async decideViewable(ids: readonly string[]): Promise<void> {
    const undecided = ids.flatMap((id) => {
      const row = this.#read.get(id)?.row;
      return row && !this.#viewable.has(id) ? [row] : [];
    });
    const owners = await ownerDashboards(this.db, undecided);
    const placeOf = (row: QuestionRow) => questionPlace(row, owners) ?? "";
    const levels = await this.checker.collectionLevels(undecided.flatMap((r) => placeOf(r) || []));
    for (const row of undecided) {
      const seen = contentAllows(levels.get(placeOf(row)) ?? "none", "view");
      if (!this.#viewable.has(row.id)) this.#viewable.set(row.id, Promise.resolve(seen));
    }
  }

  /**
   * Whether the subject may see a question's collection (or its dashboard's,
   * as it is when this is first asked): `view` or more.
   */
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

/** A saved question's row (null when this version cannot read it) and where it is. */
interface ReadQuestion {
  row: QuestionRow | null;
  owner: OwnerDashboard | undefined;
  /** What its row says of where it is. */
  place: QuestionPlace;
}

/** The calendar a report's days and weeks are read on. */
export interface ReportCalendar {
  timeZone: string;
  weekStart: WeekStart;
}

/**
 * The calendar a query is reported on: the days of its zone (`reportZone`),
 * and the weeks it names, else the installation's.
 */
export function calendarOf(
  query: Query,
  sourceZone: string | null,
  settings: InstanceSettings,
): ReportCalendar {
  const own = query.type === "structured" ? query.options : undefined;
  return {
    timeZone: reportZone(query, { timeZone: sourceZone }, settings),
    weekStart: (own?.weekStart ?? settings.weekStart) as WeekStart,
  };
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

/** Drops what a checker's request has loaded, when its access is read again (`access/steady.ts`). */
export function forgetScope(checker: AccessChecker): void {
  scopes.delete(checker);
}
