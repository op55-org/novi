import {
  AUTO_VISUALIZATION,
  type ChangedQuestion,
  type Json,
  NoviError,
  newId,
  type PersonSummary,
  type Query,
  type QueryColumn,
  type Question,
  type Visualization,
} from "@novi/core";
import { eq, inArray, sql } from "drizzle-orm";
import { actionsOf, type ContentAction, isTrashed, requireAction } from "../access/actions.ts";
import { type AccessChecker, accessFor, contentAllows, refusal } from "../access/checker.ts";
import { authorizeQuery, canChangeQuery, canSeeData, queryAccess } from "../access/query-access.ts";
import type { Executor } from "../db/database.ts";
import { dashboards, dataSources, questions, revisions, users } from "../db/schema.ts";
import type { UserSubject } from "../identity/subject.ts";
import { audit } from "../services/audit.ts";
import type { Actor, Services } from "../services.ts";
import { lockCollectionTree, requireWritableCollection } from "./collections.ts";
import { type QuestionRow, recordView } from "./items.ts";
import { dashboardFacts, ownerDashboards, questionFacts } from "./placement.ts";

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
  const owner = (await ownerDashboards(services.db, [row])).get(row.dashboardId ?? "");
  const facts = await questionFacts(checker, row, owner);
  const access = await queryAccess(services, checker, row.query);
  const names = await people(services.db, [row.createdBy, row.updatedBy]);
  const actions = actionsOf(facts);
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
    archived: isTrashed(facts.trash),
    createdBy: row.createdBy ? (names.get(row.createdBy) ?? null) : null,
    updatedBy: row.updatedBy ? (names.get(row.updatedBy) ?? null) : null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    actions,
    canEditQuery: actions.edit && canChangeQuery(access),
  };
}

/**
 * What a change to a question answers: the question, when the subject may
 * see it; otherwise its outline (where it is, its revision, and what they
 * may do), since changing a question's place or name needs only its
 * collection, and seeing its query needs its data too.
 */
export async function answerChange(
  services: Pick<Services, "db">,
  checker: AccessChecker,
  row: QuestionRow,
): Promise<ChangedQuestion> {
  if (await canSeeQuestion(services, checker, row)) {
    return describeQuestion(services, checker, row);
  }
  const owner = (await ownerDashboards(services.db, [row])).get(row.dashboardId ?? "");
  const facts = await questionFacts(checker, row, owner);
  return {
    outline: true,
    id: row.id,
    name: row.name,
    collectionId: row.collectionId,
    dashboardId: row.dashboardId,
    revision: row.revision,
    archived: isTrashed(facts.trash),
    actions: actionsOf(facts),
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
  executor: Executor,
  checker: AccessChecker,
  place: { collectionId?: string | undefined; dashboardId?: string | undefined },
): Promise<void> {
  if (place.collectionId !== undefined) {
    await requireWritableCollection(checker, place.collectionId);
    return;
  }
  const [dashboard] = await executor
    .select({ collectionId: dashboards.collectionId, archivedAt: dashboards.archivedAt })
    .from(dashboards)
    .where(eq(dashboards.id, place.dashboardId ?? ""))
    .for("share");
  if (!dashboard) throw new NoviError("not-found", "There is no such dashboard.");
  requireAction(await dashboardFacts(checker, dashboard), "edit");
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
  await requirePlacement(services.db, checker, input);
  // A structured question stores the columns `describe()` gives; a native one
  // none until a run of it stores them (never the client's).
  const { resultColumns } = await authorizeQueryChange(services, checker, input.query);
  const now = services.clock.now();
  const id = newId(now.getTime());
  const row = await services.db.transaction(async (tx) => {
    await lockCollectionTree(tx, "shared");
    await requirePlacement(tx, accessFor({ db: tx }, checker.subject), input);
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
  "Someone changed this question since you opened it. Reload it to see their changes, then make yours again.";

/**
 * Runs one change to a question in its own transaction: the collection
 * tree's shared lock, the question's row (and its dashboard's) locked, the
 * revision the client read checked, and the action decided on its place as
 * the transaction sees it. `change` returns what to write; the change
 * raises the revision and writes a snapshot of it.
 */
async function changeQuestion(
  services: Services,
  checker: AccessChecker,
  actor: Actor & { subject: UserSubject },
  id: string,
  revision: number,
  action: ContentAction,
  change: (
    tx: Executor,
    decide: AccessChecker,
    current: QuestionRow,
  ) => Promise<Partial<typeof questions.$inferInsert>>,
): Promise<ChangedQuestion> {
  const row = await services.db.transaction(async (tx) => {
    await lockCollectionTree(tx, "shared");
    const [current] = await tx.select().from(questions).where(eq(questions.id, id)).for("update");
    if (!current) throw new NoviError("not-found", NOT_FOUND);
    const decide = accessFor({ db: tx }, checker.subject);
    const owner = (await ownerDashboards(tx, [current], true)).get(current.dashboardId ?? "");
    const facts = await questionFacts(decide, current, owner);
    // Someone who may not change it is told so before anything of its state.
    if (!contentAllows(facts.level, "edit")) requireAction(facts, action);
    if (current.revision !== revision) throw new NoviError("conflict", STALE);
    requireAction(facts, action);
    const set = await change(tx, decide, current);
    const [updated] = await tx
      .update(questions)
      .set({
        ...set,
        revision: sql`${questions.revision} + 1`,
        updatedBy: actor.subject.userId,
        updatedAt: services.clock.now(),
      })
      .where(eq(questions.id, id))
      .returning();
    await writeRevision(services, tx, updated!, actor.subject.userId);
    return updated!;
  });
  return answerChange(services, accessFor(services, actor.subject), row);
}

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
): Promise<ChangedQuestion> {
  const { revision, resultColumns: _ignored, ...fields } = changes;
  const before = await loadQuestion(services.db, id);
  const queryChanged = fields.query !== undefined && !sameJson(fields.query, before.query);
  // Data access is decided as a run of the new query would be, before the change's transaction.
  const described =
    queryChanged && fields.query
      ? (await authorizeQueryChange(services, checker, fields.query, id)).resultColumns
      : null;
  const action =
    fields.query !== undefined || fields.visualization !== undefined ? "edit" : "rename";
  return changeQuestion(
    services,
    checker,
    actor,
    id,
    revision,
    action,
    async (tx, _decide, current) => {
      // The query authorized is the one written: a query saved meanwhile is a newer revision.
      // Columns are never the client's. A structured question's are described
      // from its query; a native question's belong to one revision of its query,
      // so changing the query clears them until a run of it stores them again.
      const resultColumns = queryChanged ? (described ?? []) : undefined;
      await audit(services, tx, actor, {
        action: "question.update",
        entityType: "question",
        entityId: id,
        details: { changed: Object.keys(fields), revision: current.revision + 1 },
      });
      return {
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
      };
    },
  );
}

export function moveQuestion(
  services: Services,
  checker: AccessChecker,
  actor: Actor & { subject: UserSubject },
  id: string,
  input: { revision: number; collectionId: string },
): Promise<ChangedQuestion> {
  const { collectionId } = input;
  return changeQuestion(
    services,
    checker,
    actor,
    id,
    input.revision,
    "move",
    async (tx, decide, current) => {
      await requireWritableCollection(decide, collectionId);
      await audit(services, tx, actor, {
        action: "question.move",
        entityType: "question",
        entityId: id,
        details: { from: current.collectionId, to: collectionId },
      });
      return { collectionId };
    },
  );
}

export function setQuestionTrashed(
  services: Services,
  checker: AccessChecker,
  actor: Actor & { subject: UserSubject },
  id: string,
  revision: number,
  trashed: boolean,
): Promise<ChangedQuestion> {
  return changeQuestion(
    services,
    checker,
    actor,
    id,
    revision,
    trashed ? "trash" : "restore",
    async (tx) => {
      await audit(services, tx, actor, {
        action: trashed ? "question.trash" : "question.restore",
        entityType: "question",
        entityId: id,
      });
      return trashed
        ? { archivedAt: services.clock.now(), archivedBy: actor.subject.userId }
        : { archivedAt: null, archivedBy: null };
    },
  );
}
