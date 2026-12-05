import type { InstanceSettings } from "@novi/core";
import { eq } from "drizzle-orm";
import { type AccessChecker, contentAllows } from "../access/checker.ts";
import { inTrash, type QuestionRow } from "../content/items.ts";
import type { Executor } from "../db/database.ts";
import { dashboards, questions } from "../db/schema.ts";
import { readInstanceSettings } from "../services/settings.ts";
import type { Services } from "../services.ts";
import { SourceMetadata } from "./metadata.ts";

/**
 * What one request (or job) has loaded to decide and run queries: the
 * metadata of each data source it touched, the saved questions it read, and
 * whether the subject may see each of them. Everything is loaded at most
 * once per request, so a dashboard's cards and a listing's questions share
 * the work, and nothing outlives the request: a change of grants or content
 * applies to the next one.
 */
export class QueryScope {
  readonly db: Executor;
  readonly checker: AccessChecker;
  readonly #metadata = new Map<string, SourceMetadata>();
  readonly #questions = new Map<string, Promise<QuestionRow | undefined>>();
  readonly #viewable = new Map<string, Promise<boolean>>();
  #settings: Promise<InstanceSettings> | undefined;

  constructor(db: Executor, checker: AccessChecker) {
    this.db = db;
    this.checker = checker;
  }

  /** The metadata loaded so far for a data source, with the subject's access to each table. */
  metadata(datasourceId: string): SourceMetadata {
    let metadata = this.#metadata.get(datasourceId);
    if (!metadata) {
      metadata = new SourceMetadata(this.db, this.checker, datasourceId);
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
   * A saved question, from the database; undefined when there is none or it
   * is in the trash (itself, its dashboard, or a collection it is in), so a
   * question in the trash runs for no one, as the source of another neither.
   */
  question(id: string): Promise<QuestionRow | undefined> {
    let row = this.#questions.get(id);
    if (!row) {
      row = this.db
        .select()
        .from(questions)
        .where(eq(questions.id, id))
        .then(async ([found]) => (found && !(await this.#trashed(found)) ? found : undefined));
      this.#questions.set(id, row);
    }
    return row;
  }

  async #trashed(row: QuestionRow): Promise<boolean> {
    if (row.archivedAt !== null) return true;
    if (row.dashboardId !== null) {
      const [dashboard] = await this.db
        .select({ archivedAt: dashboards.archivedAt })
        .from(dashboards)
        .where(eq(dashboards.id, row.dashboardId));
      if (!dashboard || dashboard.archivedAt !== null) return true;
    }
    const collectionId = await this.checker.questionCollection(row);
    return collectionId !== null && (await inTrash(this.checker, collectionId));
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

const scopes = new WeakMap<AccessChecker, QueryScope>();

/**
 * The scope of a checker's request. A checker belongs to one subject and one
 * request, so its scope does too; it goes when the checker does.
 */
export function scopeFor(services: Pick<Services, "db">, checker: AccessChecker): QueryScope {
  let scope = scopes.get(checker);
  if (!scope) {
    scope = new QueryScope(services.db, checker);
    scopes.set(checker, scope);
  }
  return scope;
}
