import {
  AUTO_VISUALIZATION,
  type Json,
  NoviError,
  newId,
  type PersonSummary,
  type Query,
  type QueryColumn,
  type Question,
  type Visualization,
} from "@novi/core";
import { and, eq, inArray, sql } from "drizzle-orm";
import { type AccessChecker, accessFor, contentAllows, refusal } from "../access/checker.ts";
import { authorizeQuery, canChangeQuery, canSeeData, queryAccess } from "../access/query-access.ts";
import type { Executor } from "../db/database.ts";
import { dashboards, dataSources, questions, revisions, users } from "../db/schema.ts";
import type { UserSubject } from "../identity/subject.ts";
import { audit } from "../services/audit.ts";
import type { Actor, Services } from "../services.ts";
import { requireWritableCollection } from "./collections.ts";
import { inTrash, type QuestionRow, recordView } from "./items.ts";

/**
 * Questions: saved queries with their visualization and result columns. A
 * question is in a collection, or belongs to one dashboard and is judged by
 * that dashboard's collection.
 *
 * Seeing a question needs `view` on its collection and on its data.
 * Changing its name, description, or chart needs `edit` on its collection;
 * changing its query also needs `query` on the data it reads (`native` for
 * SQL). Saves name the revision they were read at; a stale one is refused.
 */

const NOT_FOUND = "There is no such question.";

async function people(
  executor: Executor,
  ids: (string | null)[],
): Promise<Map<string, PersonSummary>> {
  const wanted = [...new Set(ids.filter((id): id is string => id !== null))];
  if (wanted.length === 0) return new Map();
  const rows = await executor
    .select({ id: users.id, name: users.name })
    .from(users)
    .where(inArray(users.id, wanted));
  return new Map(rows.map((row) => [row.id, row]));
}

async function loadQuestion(executor: Executor, id: string): Promise<QuestionRow> {
  const [row] = await executor.select().from(questions).where(eq(questions.id, id));
  if (!row) throw new NoviError("not-found", NOT_FOUND);
  return row;
}

/** A question as the API returns it, with what the subject may do. */
export async function describeQuestion(
  services: Pick<Services, "db">,
  checker: AccessChecker,
  row: QuestionRow,
): Promise<Question> {
  const level = await checker.questionContentLevel(row);
  const access = await queryAccess(services, checker, row.query);
  const names = await people(services.db, [row.createdBy, row.updatedBy]);
  const place = await checker.questionCollection(row);
  const canEdit = level === "edit";
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    collectionId: row.collectionId,
    dashboardId: row.dashboardId,
    datasourceId: row.query.datasourceId,
    query: row.query,
    visualization: row.visualization,
    resultColumns: row.resultColumns,
    revision: row.revision,
    archived: row.archivedAt !== null || (place !== null && (await inTrash(checker, place))),
    createdBy: row.createdBy ? (names.get(row.createdBy) ?? null) : null,
    updatedBy: row.updatedBy ? (names.get(row.updatedBy) ?? null) : null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    canEdit,
    canEditQuery: canEdit && canChangeQuery(access),
  };
}

/**
 * Whether the subject may see a question: `view` on its collection (or its
 * dashboard's) and on the data it reads.
 */
export async function canSeeQuestion(
  services: Pick<Services, "db">,
  checker: AccessChecker,
  row: Pick<QuestionRow, "collectionId" | "dashboardId" | "query">,
): Promise<boolean> {
  if (!contentAllows(await checker.questionContentLevel(row), "view")) return false;
  return canSeeData(await queryAccess(services, checker, row.query));
}

/**
 * Refuses a query the subject may not build or change, as running it from
 * the builder would be refused (`authorizeQuery`). Returns a structured
 * query's result columns, as `describe()` gives them, to store.
 */
export async function authorizeQueryChange(
  services: Services,
  checker: AccessChecker,
  query: Query,
  questionId?: string,
): Promise<{ resultColumns: QueryColumn[] | null }> {
  const [source] = await services.db
    .select({ id: dataSources.id })
    .from(dataSources)
    .where(eq(dataSources.id, query.datasourceId));
  if (!source) throw new NoviError("invalid-request", "The question's data source does not exist.");
  return authorizeQuery(services, checker, query, questionId);
}

async function writeRevision(
  services: Pick<Services, "clock">,
  executor: Executor,
  row: QuestionRow,
  userId: string,
): Promise<void> {
  const snapshot: Json = {
    name: row.name,
    description: row.description,
    collectionId: row.collectionId,
    dashboardId: row.dashboardId,
    query: row.query as unknown as Json,
    visualization: row.visualization as unknown as Json,
    resultColumns: row.resultColumns as unknown as Json,
  };
  await executor.insert(revisions).values({
    id: newId(services.clock.now().getTime()),
    entityType: "question",
    entityId: row.id,
    revision: row.revision,
    snapshot,
    createdBy: userId,
    createdAt: services.clock.now(),
  });
}

/** The collection a question goes in, or the live dashboard it will belong to, checked for `edit`. */
async function requirePlacement(
  services: Pick<Services, "db">,
  checker: AccessChecker,
  place: { collectionId?: string | undefined; dashboardId?: string | undefined },
): Promise<void> {
  if (place.collectionId !== undefined) {
    await requireWritableCollection(checker, place.collectionId);
    return;
  }
  const [dashboard] = await services.db
    .select({ collectionId: dashboards.collectionId, archivedAt: dashboards.archivedAt })
    .from(dashboards)
    .where(eq(dashboards.id, place.dashboardId ?? ""));
  if (!dashboard) throw new NoviError("not-found", "There is no such dashboard.");
  if (dashboard.archivedAt !== null) {
    throw new NoviError("conflict", "That dashboard is in the trash. Restore it first.");
  }
  await requireWritableCollection(checker, dashboard.collectionId);
}

export async function createQuestion(
  services: Services,
  checker: AccessChecker,
  actor: Actor & { subject: UserSubject },
  input: {
    name: string;
    description?: string | null;
    collectionId?: string;
    dashboardId?: string;
    query: Query;
    visualization?: Visualization;
    resultColumns?: QueryColumn[];
  },
): Promise<Question> {
  await requirePlacement(services, checker, input);
  // A structured question stores the columns `describe()` gives; a native one
  // none until a run of it stores them (never the client's).
  const { resultColumns } = await authorizeQueryChange(services, checker, input.query);
  const now = services.clock.now();
  const id = newId(now.getTime());
  const row = await services.db.transaction(async (tx) => {
    const [inserted] = await tx
      .insert(questions)
      .values({
        id,
        collectionId: input.collectionId ?? null,
        dashboardId: input.dashboardId ?? null,
        name: input.name,
        description: input.description ?? null,
        datasourceId: input.query.datasourceId,
        queryType: input.query.type,
        query: input.query,
        visualization: input.visualization ?? AUTO_VISUALIZATION,
        resultColumns: resultColumns ?? [],
        revision: 1,
        createdBy: actor.subject.userId,
        updatedBy: actor.subject.userId,
        createdAt: now,
        updatedAt: now,
      })
      .returning();
    await writeRevision(services, tx, inserted!, actor.subject.userId);
    await audit(services, tx, actor, {
      action: "question.create",
      entityType: "question",
      entityId: id,
      details: { queryType: input.query.type },
    });
    return inserted!;
  });
  return describeQuestion(services, accessFor(services, actor.subject), row);
}

export async function getQuestion(
  services: Services,
  checker: AccessChecker,
  subject: UserSubject,
  id: string,
): Promise<Question> {
  const row = await loadQuestion(services.db, id);
  const level = await checker.questionContentLevel(row);
  if (!contentAllows(level, "view")) throw refusal(level, "view", "question");
  if (!canSeeData(await queryAccess(services, checker, row.query))) {
    throw new NoviError(
      "forbidden",
      "You may see this question's collection, but not the data it reads. Ask an administrator for access to the data.",
    );
  }
  await recordView(services, services.db, subject.userId, "question", id);
  return describeQuestion(services, checker, row);
}

const sameJson = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

const STALE =
  "Someone saved this question since you opened it. Reload it to see their changes, then make yours again.";

export async function updateQuestion(
  services: Services,
  checker: AccessChecker,
  actor: Actor & { subject: UserSubject },
  id: string,
  changes: {
    revision: number;
    name?: string;
    description?: string | null;
    query?: Query;
    visualization?: Visualization;
    resultColumns?: QueryColumn[];
  },
): Promise<Question> {
  const current = await loadQuestion(services.db, id);
  const level = await checker.questionContentLevel(current);
  if (level !== "edit") throw refusal(level, "edit", "question");
  if (current.revision !== changes.revision) throw new NoviError("conflict", STALE);
  const queryChanged = changes.query !== undefined && !sameJson(changes.query, current.query);
  const described =
    queryChanged && changes.query
      ? (await authorizeQueryChange(services, checker, changes.query, id)).resultColumns
      : null;
  const { revision: expected, ...fields } = changes;
  // Columns are never the client's. A structured question's are described
  // from its query; a native question's belong to one revision of its query,
  // so changing the query clears them until a run of it stores them again.
  const resultColumns = queryChanged ? (described ?? []) : undefined;
  const row = await services.db.transaction(async (tx) => {
    const [updated] = await tx
      .update(questions)
      .set({
        ...(fields.name !== undefined ? { name: fields.name } : {}),
        ...(fields.description !== undefined ? { description: fields.description } : {}),
        ...(fields.query !== undefined
          ? {
              query: fields.query,
              queryType: fields.query.type,
              datasourceId: fields.query.datasourceId,
            }
          : {}),
        ...(fields.visualization !== undefined ? { visualization: fields.visualization } : {}),
        ...(resultColumns !== undefined ? { resultColumns } : {}),
        revision: sql`${questions.revision} + 1`,
        updatedBy: actor.subject.userId,
        updatedAt: services.clock.now(),
      })
      .where(and(eq(questions.id, id), eq(questions.revision, expected)))
      .returning();
    if (!updated) throw new NoviError("conflict", STALE);
    await writeRevision(services, tx, updated, actor.subject.userId);
    await audit(services, tx, actor, {
      action: "question.update",
      entityType: "question",
      entityId: id,
      details: { changed: Object.keys(fields), revision: updated.revision },
    });
    return updated;
  });
  return describeQuestion(services, accessFor(services, actor.subject), row);
}

export async function moveQuestion(
  services: Services,
  checker: AccessChecker,
  actor: Actor & { subject: UserSubject },
  id: string,
  collectionId: string,
): Promise<Question> {
  const current = await loadQuestion(services.db, id);
  if (current.dashboardId !== null) {
    throw new NoviError(
      "invalid-request",
      "This question belongs to a dashboard and moves with it. Move the dashboard instead.",
    );
  }
  const level = await checker.questionContentLevel(current);
  if (level !== "edit") throw refusal(level, "edit", "question");
  await requireWritableCollection(checker, collectionId);
  const row = await services.db.transaction(async (tx) => {
    const [updated] = await tx
      .update(questions)
      .set({ collectionId, updatedAt: services.clock.now(), updatedBy: actor.subject.userId })
      .where(eq(questions.id, id))
      .returning();
    await audit(services, tx, actor, {
      action: "question.move",
      entityType: "question",
      entityId: id,
      details: { from: current.collectionId, to: collectionId },
    });
    return updated!;
  });
  return describeQuestion(services, accessFor(services, actor.subject), row);
}

export async function setQuestionTrashed(
  services: Services,
  checker: AccessChecker,
  actor: Actor & { subject: UserSubject },
  id: string,
  trashed: boolean,
): Promise<QuestionRow> {
  const current = await loadQuestion(services.db, id);
  const level = await checker.questionContentLevel(current);
  if (level !== "edit") throw refusal(level, "edit", "question");
  if (!trashed && current.dashboardId !== null) {
    const [dashboard] = await services.db
      .select({ archivedAt: dashboards.archivedAt })
      .from(dashboards)
      .where(eq(dashboards.id, current.dashboardId));
    if (dashboard?.archivedAt) {
      throw new NoviError(
        "conflict",
        "The dashboard this question belongs to is in the trash. Restore it first.",
      );
    }
  }
  return services.db.transaction(async (tx) => {
    const [updated] = await tx
      .update(questions)
      .set(
        trashed
          ? { archivedAt: services.clock.now(), archivedBy: actor.subject.userId }
          : { archivedAt: null, archivedBy: null, updatedAt: services.clock.now() },
      )
      .where(eq(questions.id, id))
      .returning();
    await audit(services, tx, actor, {
      action: trashed ? "question.trash" : "question.restore",
      entityType: "question",
      entityId: id,
    });
    return updated!;
  });
}
