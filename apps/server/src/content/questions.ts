import {
  AUTO_VISUALIZATION,
  type ChangedQuestion,
  checkQuestionSize,
  documentBytes,
  isNoviError,
  kilobytes,
  MAX_QUESTION_BYTES,
  NoviError,
  nameSortKey,
  newId,
  type PersonSummary,
  type Query,
  type Question,
  type QuestionDependents,
  type Visualization,
} from "@novi/core";
import { requiredMetadata } from "@novi/query";
import { eq, sql } from "drizzle-orm";
import {
  actionsOf,
  type ContentAction,
  type ContentFacts,
  decideDependents,
  isTrashed,
  requireAction,
  requireMove,
} from "../access/actions.ts";
import {
  type AccessChecker,
  accessFor,
  contentAllows,
  refusal,
  unseen,
  unseenSource,
} from "../access/checker.ts";
import { authorizeQuery, canChangeQuery, canSeeData, queryAccess } from "../access/query-access.ts";
import { inIds } from "../db/arrays.ts";
import { type Executor, rowsOf } from "../db/database.ts";
import { isUnreadableDocument } from "../db/documents.ts";
import { readEachRow } from "../db/each-row.ts";
import { questions, users } from "../db/schema.ts";
import { type ChangeMode, changeOrDecide } from "../db/transactions.ts";
import type { UserSubject } from "../identity/subject.ts";
import { columnsFor } from "../pipeline/choices.ts";
import { lostNames } from "../pipeline/lost-names.ts";
import { columnsForSave, settingTexts } from "../pipeline/native-names.ts";
import { scopeFor } from "../pipeline/scope.ts";
import type { SourceGraph } from "../pipeline/sources.ts";
import { audit } from "../services/audit.ts";
import type { Actor, Services } from "../services.ts";
import { type CopyOf, chartToSave, newChart } from "./chart-choices.ts";
import { requireWritableCollection } from "./collections.ts";
import { Decided } from "./decided.ts";
import { type QuestionRow, recordView } from "./items.ts";
import { needsOf } from "./needs.ts";
import {
  intoOf,
  makingOf,
  type OwnerDashboard,
  ownerDashboards,
  questionFacts,
  questionPlace,
} from "./placement.ts";
import { questionReads } from "./reads.ts";
import { writePlacedRevision, writeQuestionRevision } from "./revisions.ts";
import { type DraftSave, savePrepared, type WithinChange } from "./save.ts";
import { newerVersion } from "./unreadable.ts";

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

async function people(
  executor: Executor,
  ids: (string | null)[],
): Promise<Map<string, PersonSummary>> {
  const wanted = [...new Set(ids.filter((id): id is string => id !== null))];
  if (wanted.length === 0) return new Map();
  const rows = await executor
    .select({ id: users.id, name: users.name })
    .from(users)
    .where(inIds(users.id, wanted));
  return new Map(rows.map((row) => [row.id, row]));
}

/**
 * A question, whole. One whose documents this version cannot read answers,
 * to someone who may see where it is, that it was saved by a newer
 * version; to anyone else, as one that does not exist.
 */
export async function loadQuestion(
  executor: Executor,
  checker: AccessChecker,
  id: string,
): Promise<QuestionRow> {
  try {
    const [row] = await executor.select().from(questions).where(eq(questions.id, id));
    if (!row) throw unseen("question");
    return row;
  } catch (error) {
    if (!isUnreadableDocument(error)) throw error;
    const [place] = await executor.select(placeColumns).from(questions).where(eq(questions.id, id));
    if (!place || !contentAllows(await checker.questionContentLevel(place), "view")) {
      throw unseen("question");
    }
    throw newerVersion("question");
  }
}

/** What a change of a question's place reads of it: where it is, its name and revision. */
const placeColumns = {
  id: questions.id,
  name: questions.name,
  collectionId: questions.collectionId,
  dashboardId: questions.dashboardId,
  archivedAt: questions.archivedAt,
  revision: questions.revision,
};

/** A question as a change of its place reads it. */
type PlacedQuestion = Pick<
  QuestionRow,
  "id" | "name" | "collectionId" | "dashboardId" | "archivedAt" | "revision"
>;

/** The actions that change only where a question is, which read nothing else of it. */
const PLACE_ACTIONS: ReadonlySet<ContentAction> = new Set(["move", "trash", "restore"]);

/**
 * How many questions not put in the trash are built directly on each of
 * these, by id, of any data source: a question joins one of another data
 * source as it joins one of its own. Each count reads the questions whose
 * row says they are built on it (`built_on`, written with every query this
 * release can read).
 */
export async function countDependents(
  executor: Executor,
  ids: readonly string[],
): Promise<Map<string, number>> {
  const counts = new Map<string, number>();
  if (ids.length === 0) return counts;
  const result = await executor.execute(sql`
    select t.id::text as id, count(q.id)::int as dependents
    from unnest(${sql.param([...new Set(ids)])}::uuid[]) as t(id)
    join questions target on target.id = t.id
    left join questions q
      on q.built_on @> array[t.id] and q.id <> t.id and q.archived_at is null
    group by t.id`);
  for (const row of rowsOf(result)) counts.set(String(row.id), Number(row.dependents));
  return counts;
}

/** A question as the API returns it, with what the subject may do. */
export async function describeQuestion(
  services: Services,
  checker: AccessChecker,
  row: QuestionRow,
): Promise<Question> {
  const owners = await ownerDashboards(services.db, [row]);
  const [question] = await describeQuestions(services, checker, [row], owners);
  if (!question) throw unseen("question");
  return question;
}

/**
 * Questions as the API returns them, in the order given, `owners` being
 * the dashboards they belong to. The people who changed them and who can
 * open where they are is read once for all.
 */
async function describeQuestions(
  services: Services,
  checker: AccessChecker,
  rows: readonly QuestionRow[],
  owners: ReadonlyMap<string, OwnerDashboard>,
): Promise<Question[]> {
  const names = await people(
    services.db,
    rows.flatMap((row) => [row.createdBy, row.updatedBy]),
  );
  const audiences = await checker.collectionAudiences([
    ...new Set(rows.flatMap((row) => questionPlace(row, owners) ?? [])),
  ]);
  const needs = await needsOf(
    services,
    rows.map((row) => row.query),
  );
  const described: Question[] = [];
  for (const row of rows) {
    const facts = await questionFacts(checker, row, owners.get(row.dashboardId ?? ""));
    const access = await queryAccess(services, checker, row.query);
    const actions = actionsOf(facts);
    described.push({
      id: row.id,
      name: row.name,
      description: row.description,
      collectionId: row.collectionId,
      dashboardId: row.dashboardId,
      datasourceId: row.query.datasourceId,
      query: row.query,
      visualization: row.visualization,
      resultColumns: await columnsFor(services, checker, row),
      ...needs(row.query),
      revision: row.revision,
      archived: isTrashed(facts.trash),
      createdBy: row.createdBy ? (names.get(row.createdBy) ?? null) : null,
      updatedBy: row.updatedBy ? (names.get(row.updatedBy) ?? null) : null,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
      actions,
      canEditQuery: actions.edit && canChangeQuery(access),
      // One in no collection that is there is open to administrators alone.
      audience: audiences.get(questionPlace(row, owners) ?? "") ?? {
        kind: "groups",
        groups: [],
        more: 0,
      },
    });
  }
  return described;
}

/**
 * What a change to a question answers: the question, when the subject may
 * see it; otherwise its outline (where it is, its revision, and what they
 * may do), since changing a question's place or name needs only its
 * collection, and seeing its query needs its data too.
 */
export async function answerChange(
  services: Services,
  checker: AccessChecker,
  row: QuestionRow,
): Promise<ChangedQuestion> {
  if (await canSeeQuestion(services, checker, row)) {
    return describeQuestion(services, checker, row);
  }
  return outlineOf(services, checker, row);
}

/** A question's outline: where it is, its revision, and what the subject may do. */
async function outlineOf(
  services: Pick<Services, "db">,
  checker: AccessChecker,
  row: PlacedQuestion,
): Promise<ChangedQuestion> {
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
  services: { db: Executor },
  checker: AccessChecker,
  row: Pick<QuestionRow, "collectionId" | "dashboardId" | "query">,
): Promise<boolean> {
  if (!contentAllows(await checker.questionContentLevel(row), "view")) return false;
  return canSeeData(await queryAccess(services, checker, row.query));
}

/**
 * Refuses a restore or an agent change to a question whose data is out of sight. Decided in the
 * change's transaction, on the question as it locked it.
 */
async function requireSeen(
  tx: Executor,
  decide: AccessChecker,
  current: Pick<QuestionRow, "id" | "collectionId" | "dashboardId">,
): Promise<void> {
  const [read] = await tx
    .select({ query: questions.query })
    .from(questions)
    .where(eq(questions.id, current.id));
  if (read && (await canSeeQuestion({ db: tx }, decide, { ...current, query: read.query }))) {
    return;
  }
  if (!decide.changesOnlyWhatItSees) throw unseen("question");
  throw new NoviError("forbidden", UNSEEN_CHANGE);
}

/** Why an agent may not change something it may not see. */
export const UNSEEN_CHANGE =
  "An agent changes only what it may see, and this reads data its token may not read.";

/**
 * Refuses chart settings sent by someone who may not see the question
 * they change, held to `MAX_QUESTION_BYTES` alone: nothing stored is read
 * for the check or named in its words. With the query stored, the
 * question may then take up to twice the limit.
 */
function checkSentChart(visualization: Visualization): void {
  if (documentBytes(visualization) <= MAX_QUESTION_BYTES) return;
  throw new NoviError(
    "invalid-request",
    `These chart settings are too large to save: chart settings can take up to ${kilobytes(MAX_QUESTION_BYTES)}. Make them smaller.`,
  );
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
): ReturnType<typeof authorizeQuery> {
  // A source the subject may not use answers as one that does not exist.
  if (!(await checker.hasAnyDataAccess(query.datasourceId))) throw unseenSource();
  if (!(await scopeFor(services, checker).source(query.datasourceId))) throw unseenSource();
  return authorizeQuery(services, checker, query, questionId);
}

/** The question a query is saved as. */
interface SavedAs {
  /** Its id, once there is one: the query may not read it, directly or not. */
  id?: string | undefined;
  /** The dashboard whose own save brings it; null for a question in a collection. */
  dashboardId: string | null;
  /** The query it is stored with; undefined for one being made. */
  stored?: Query | undefined;
}

/**
 * Refuses a query being saved that names a question that belongs to a
 * dashboard as what it is built on, from anywhere but that dashboard's own
 * save. Nobody there could see the tie: taking the question's card off
 * would break something elsewhere without a word, and what is elsewhere
 * would keep it from being deleted.
 *
 * `graph` is the query authorized for its saver, so what is named here is a
 * question they may see. A query saved as it is stored keeps what it names.
 */
export function requireOwnSources(query: Query, graph: SourceGraph, as: SavedAs): void {
  if (as.stored !== undefined && sameJson(as.stored, query)) return;
  for (const id of requiredMetadata(query).questions) {
    const source = graph.questions.get(id)?.row;
    if (!source || source.dashboardId === null || source.dashboardId === as.dashboardId) continue;
    throw new NoviError(
      "invalid-request",
      `“${source.name}” belongs to a dashboard, and only that dashboard's own questions can be built on it. Build on a question saved in a collection instead.`,
      { details: { questionId: source.id } },
    );
  }
}

/**
 * Refuses a query the subject may not save as `as`: one they may not build
 * or change (`authorizeQueryChange`), or that is built on another
 * dashboard's question. Every save of a query asks this. Returns what
 * `authorizeQueryChange` does.
 */
export async function authorizeSavedQuery(
  services: Services,
  checker: AccessChecker,
  query: Query,
  as: SavedAs,
): ReturnType<typeof authorizeQuery> {
  const authorized = await authorizeQueryChange(services, checker, query, as.id);
  requireOwnSources(query, authorized.graph, as);
  return authorized;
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
    copyOf?: CopyOf;
  },
  options: { draft?: DraftSave | undefined } = {},
): Promise<Question> {
  const collectionId = input.collectionId ?? "";
  const now = services.clock.now();
  const id = newId(now.getTime());
  const row = await savePrepared(
    services.db,
    id,
    options.draft,
    async () => {
      if (input.dashboardId !== undefined) {
        throw new NoviError(
          "invalid-request",
          "A question that belongs to a dashboard is made on the dashboard and saved with it. Add it there.",
        );
      }
      await requireWritableCollection(checker, collectionId);
      checkQuestionSize(input.name, { query: input.query, visualization: input.visualization });
      // A structured question stores the columns `describe()` gives; a native one
      // those of the question its chart was copied from, or none until a run of it
      // stores them (never the client's).
      const { resultColumns: described } = await authorizeSavedQuery(
        services,
        checker,
        input.query,
        { dashboardId: null },
      );
      const { resultColumns, visualization } = await newChart(
        services,
        checker,
        { id, name: input.name, query: input.query, described },
        input.visualization,
        input.copyOf,
      );
      const reads = await questionReads(services.db, input.query, id, services.engines);
      return { resultColumns, visualization, reads };
    },
    async (tx, { resultColumns, visualization, reads }) => {
      await requireWritableCollection(accessFor({ db: tx }, checker.subject), collectionId);
      const [inserted] = await tx
        .insert(questions)
        .values({
          id,
          collectionId,
          dashboardId: null,
          name: input.name,
          sortKey: nameSortKey(input.name),
          description: input.description ?? null,
          datasourceId: input.query.datasourceId,
          queryType: input.query.type,
          query: input.query,
          ...reads,
          visualization: visualization ?? AUTO_VISUALIZATION,
          resultColumns,
          revision: 1,
          createdBy: actor.subject.userId,
          updatedBy: actor.subject.userId,
          createdAt: now,
          updatedAt: now,
        })
        .returning();
      await writeQuestionRevision(services, tx, inserted!, actor.subject.userId);
      await audit(services, tx, actor, {
        action: "question.create",
        entityType: "question",
        entityId: id,
        details: { queryType: input.query.type },
      });
      return inserted!;
    },
  );
  return describeQuestion(services, accessFor(services, actor.subject), row);
}

export async function getQuestion(
  services: Services,
  checker: AccessChecker,
  subject: UserSubject,
  id: string,
  /** `remember: false` reads it without adding it to the person's recent items (an agent's read). */
  options: { remember?: boolean } = {},
): Promise<Question> {
  const [read] = await readQuestions(services, checker, [id]);
  if (!read) throw unseen("question");
  if ("error" in read) throw read.error;
  // A dashboard's own question is opened from its dashboard, and listed with it alone.
  if (options.remember !== false && read.question.dashboardId === null) {
    await recordView(services, services.db, subject.userId, "question", id);
  }
  return read.question;
}

/** A question read with others, or why it is refused. */
type ReadQuestion = { question: Question } | { id: string; error: NoviError };

/**
 * Several questions, in the order asked: each decided apart, as reading it
 * alone is, and answered as the question or as why it is refused. What
 * they have in common is read once for all of them, and what one of them
 * cannot give costs the others nothing. The questions are read first, then
 * where each is, and then what decides it, so none is let out on access
 * read before it was. None of them is opened by it: a screen that shows
 * many was opened itself, and a dashboard's cards would leave no room for
 * it among the recent items.
 */
export async function readQuestions(
  services: Services,
  checker: AccessChecker,
  ids: readonly string[],
): Promise<ReadQuestion[]> {
  const refused = new Map<string, NoviError>();
  /** Decides one question; a refusal is that question's alone. */
  const decide = async (id: string, work: () => void | Promise<void>): Promise<void> => {
    try {
      await work();
    } catch (error) {
      if (!isNoviError(error)) throw error;
      refused.set(id, error);
    }
  };
  const found = new Map(
    (await readEachRow(services.db, questions, inIds(questions.id, ids))).map(
      (each) => [each.known.id, each] as const,
    ),
  );
  const owners = await ownerDashboards(
    services.db,
    [...found.values()].map(({ known }) => known),
  );
  const levels = await checker.collectionLevels(
    [...found.values()].flatMap(({ known }) => questionPlace(known, owners) ?? []),
  );
  const placed: QuestionRow[] = [];
  for (const id of new Set(ids)) {
    await decide(id, () => {
      checker.requireReportItem("question", id);
      const each = found.get(id);
      if (!each) throw unseen("question");
      const level = levels.get(questionPlace(each.known, owners) ?? "") ?? "none";
      if (!contentAllows(level, "view")) throw refusal(level, "view", "question");
      // Only someone who may see where it is is told that it cannot be read.
      if (!each.row) throw newerVersion("question");
      placed.push(each.row);
    });
  }
  if (!checker.isAdmin) {
    await scopeFor(services, checker).loadTablesOf(placed.map((row) => row.query));
  }
  const seen: QuestionRow[] = [];
  for (const row of placed) {
    await decide(row.id, async () => {
      if (!canSeeData(await queryAccess(services, checker, row.query))) {
        throw new NoviError(
          "forbidden",
          "You may see this question's collection, but not the data it reads. Ask an administrator for access to the data.",
        );
      }
      seen.push(row);
    });
  }
  const described = new Map(
    (await describeQuestions(services, checker, seen, owners)).map((each) => [each.id, each]),
  );
  return ids.map((id) => {
    const question = described.get(id);
    return question ? { question } : { id, error: refused.get(id) ?? unseen("question") };
  });
}

/**
 * How many questions not in the trash are built directly on one: told to
 * someone who may put it in the trash or change its query
 * (`access/actions.ts`, `decideDependents`); `forbidden` to anyone else who
 * may see it, and as absent to anyone who may not.
 */
export async function questionDependents(
  services: Services,
  checker: AccessChecker,
  id: string,
): Promise<QuestionDependents> {
  const row = await loadQuestion(services.db, checker, id);
  const level = await checker.questionContentLevel(row);
  if (!contentAllows(level, "view")) throw refusal(level, "view", "question");
  const owner = (await ownerDashboards(services.db, [row])).get(row.dashboardId ?? "");
  const facts = await questionFacts(checker, row, owner);
  const changesQuery =
    actionsOf(facts).edit && canChangeQuery(await queryAccess(services, checker, row.query));
  const refused = decideDependents(facts, changesQuery);
  if (refused) throw refused;
  return { count: (await countDependents(services.db, [row.id])).get(row.id) ?? 0 };
}

const sameJson = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

const STALE =
  "Someone changed this question since you opened it. Reload it to see their changes, then make yours again.";

/**
 * Runs one change to a question in its own transaction: the collection
 * tree's shared lock, its dashboard's row (if it has one) and then its own
 * locked, the
 * revision the client read checked, and the action decided on its place as
 * the transaction sees it. `change` returns what to write; the change
 * raises the revision and writes a snapshot of it.
 */
async function changeQuestion(
  services: Services,
  checker: AccessChecker,
  actor: Actor & { subject: UserSubject },
  id: string,
  revision: number | null,
  action: ContentAction,
  change: QuestionChange,
  mode: ChangeMode = "change",
): Promise<ChangedQuestion> {
  const placed = await changeOrDecide(services.db, mode, "shared", (tx) =>
    changeQuestionIn(tx, services, checker, actor, id, revision, action, change, undefined, mode),
  );
  return changedQuestion(services, actor.subject, placed);
}

async function changedQuestion(services: Services, subject: UserSubject, placed: PlacedQuestion) {
  const checkerAfter = accessFor(services, subject);
  const id = placed.id;
  try {
    const [row] = await services.db.select().from(questions).where(eq(questions.id, id));
    return answerChange(services, checkerAfter, row!);
  } catch (error) {
    if (!isUnreadableDocument(error)) throw error;
    return outlineOf(services, checkerAfter, placed);
  }
}

/** What a change to a question writes, decided in its transaction on its place and facts. */
type QuestionChange = (
  tx: Executor,
  decide: AccessChecker,
  current: PlacedQuestion,
  facts: ContentFacts,
) => Promise<Partial<typeof questions.$inferInsert>>;

/**
 * `changeQuestion`'s work, in a transaction that holds the collection
 * tree's lock already: a dashboard's move runs it for the questions it
 * takes along. A null `revision` decides on the question as it is; to
 * `decide` only (a move's account), it reads without locking and writes
 * nothing.
 */
async function changeQuestionIn(
  tx: Executor,
  services: Services,
  checker: AccessChecker,
  actor: Actor & { subject: UserSubject },
  id: string,
  revision: number | null,
  action: ContentAction,
  change: QuestionChange,
  within?: WithinChange,
  mode: ChangeMode = "change",
  restoring = false,
): Promise<PlacedQuestion> {
  // Locks in the one order (`db/transactions.ts`): its dashboard's row before its own. Which
  // dashboard a question belongs to never changes, so it is read before either is locked.
  const [placed] = await tx
    .select({ dashboardId: questions.dashboardId })
    .from(questions)
    .where(eq(questions.id, id));
  if (!placed) throw unseen("question");
  const owners = await ownerDashboards(tx, [placed], mode === "change");
  const read = tx.select(placeColumns).from(questions).where(eq(questions.id, id));
  const [current] = mode === "decide" ? await read : await read.for("update");
  if (!current) throw unseen("question");
  const decide = accessFor({ db: tx }, checker.subject);
  const owner = owners.get(current.dashboardId ?? "");
  const facts = await questionFacts(decide, current, owner);
  // Someone who may not change it is told so before anything of its state.
  if (!contentAllows(facts.level, "edit")) requireAction(facts, action);
  if (decide.changesOnlyWhatItSees || restoring) await requireSeen(tx, decide, current);
  if (revision !== null && current.revision !== revision) throw new NoviError("conflict", STALE);
  requireAction(facts, action);
  const set = await change(tx, decide, current, facts);
  const [updated] = await tx
    .update(questions)
    .set({
      ...set,
      revision: sql`${questions.revision} + 1`,
      updatedBy: actor.subject.userId,
      updatedAt: services.clock.now(),
    })
    .where(eq(questions.id, id))
    .returning(placeColumns);
  const userId = actor.subject.userId;
  if (PLACE_ACTIONS.has(action)) {
    // The last snapshot with the new place: nothing else of the question is read, so one whose
    // documents this version cannot read can still be put away.
    await writePlacedRevision(services, tx, "question", updated!, userId);
  } else {
    const [whole] = await tx.select().from(questions).where(eq(questions.id, id));
    await writeQuestionRevision(services, tx, whole!, userId);
  }
  await within?.(tx, { id, revision: updated!.revision });
  return updated!;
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
  },
  options: { draft?: DraftSave | undefined; within?: WithinChange; restoring?: boolean } = {},
): Promise<ChangedQuestion> {
  const { revision, ...fields } = changes;
  const action =
    fields.query !== undefined || fields.visualization !== undefined ? "edit" : "rename";
  const sent = fields.query;
  const placed = await savePrepared(
    services.db,
    id,
    options.draft,
    async () => {
      // Access first: nothing of the question is read for, compared with, or told to someone
      // who may not see it or change it. It is decided again in the change's transaction.
      const before = await loadQuestion(services.db, checker, id);
      const owner = (await ownerDashboards(services.db, [before])).get(before.dashboardId ?? "");
      const facts = await questionFacts(checker, before, owner);
      if (!contentAllows(facts.level, "edit")) requireAction(facts, action);
      const seen = await canSeeQuestion(services, checker, before);
      if (fields.query !== undefined && !seen) {
        throw new NoviError(
          "forbidden",
          "You may not see the data this question reads, so you cannot change its query. Ask an administrator for access to the data.",
        );
      }
      if (seen) {
        checkQuestionSize(fields.name ?? before.name, {
          query: fields.query ?? before.query,
          visualization: fields.visualization ?? before.visualization,
        });
      } else if (fields.visualization !== undefined) {
        // Someone who may not see the question is held to what they sent alone, in words that
        // name nothing of it: a bound on what is stored would tell its size.
        checkSentChart(fields.visualization);
      }
      const authorized = sent !== undefined && (options.restoring || !sameJson(sent, before.query));
      // Data access is decided as a run of the new query would be, before the change's transaction.
      const saved = { id, dashboardId: before.dashboardId, stored: before.query };
      const described = authorized
        ? (await authorizeSavedQuery(services, checker, sent, saved)).resultColumns
        : null;
      const reads = authorized
        ? await questionReads(services.db, sent, id, services.engines)
        : null;
      const lost = authorized ? await lostNames(services, checker, before) : null;
      return { before, seen, described, reads, lost };
    },
    (tx, { before, seen, described, reads, lost }) =>
      changeQuestionIn(
        tx,
        services,
        checker,
        actor,
        id,
        revision,
        action,
        async (tx, _decide, placed) => {
          // What is compared is the row locked here. A query that differs from it is written only
          // when this request authorized it: one sent as it was, over a query saved meanwhile, is not.
          const [current] = await tx.select().from(questions).where(eq(questions.id, id));
          if (!current) throw unseen("question");
          const writes = sent !== undefined && !sameJson(sent, current.query);
          // What the old query lost was asked of the revision read before, too.
          if (writes && placed.revision !== before.revision) throw new NoviError("conflict", STALE);
          if (writes && !lost)
            throw new NoviError("forbidden", "You may not change this question's query.");
          // Columns are never the client's: those of the query written. A structured question's
          // are described from its query; a native question's belong to one revision of its
          // query, so changing the query clears them until a run of it stores them again.
          await audit(services, tx, actor, {
            action: "question.update",
            entityType: "question",
            entityId: id,
            details: { changed: Object.keys(fields), revision: current.revision + 1 },
          });
          const next = writes && lost ? { query: sent, lost } : null;
          const resultColumns = next
            ? await columnsForSave(tx, services.engines, current, described, next.query, next.lost)
            : current.resultColumns;
          // A restored chart is as it was. Someone who may not see the question is told nothing of
          // its columns, so what they send is stored as sent.
          const visualization =
            fields.visualization && seen && !options.restoring
              ? await chartToSave(
                  services,
                  {
                    id,
                    name: fields.name ?? current.name,
                    query: next?.query ?? current.query,
                    resultColumns,
                  },
                  fields.visualization,
                  settingTexts(current.visualization.settings),
                )
              : fields.visualization;
          return {
            ...(fields.name !== undefined
              ? { name: fields.name, sortKey: nameSortKey(fields.name) }
              : {}),
            ...(fields.description !== undefined ? { description: fields.description } : {}),
            ...(next
              ? {
                  query: next.query,
                  ...reads,
                  queryType: next.query.type,
                  datasourceId: next.query.datasourceId,
                  resultColumns,
                }
              : {}),
            ...(visualization !== undefined ? { visualization } : {}),
          };
        },
        options.within,
        "change",
        options.restoring,
      ),
  );
  return changedQuestion(services, actor.subject, placed);
}

export function moveQuestion(
  services: Services,
  checker: AccessChecker,
  actor: Actor & { subject: UserSubject },
  id: string,
  input: { revision: number | null; collectionId: string },
  options: { decideOnly?: boolean } = {},
): Promise<ChangedQuestion> {
  return changeQuestion(
    services,
    checker,
    actor,
    id,
    input.revision,
    "move",
    moving(services, actor, id, input.collectionId, options),
    options.decideOnly ? "decide" : "change",
  );
}

/**
 * Moves a question in a transaction that holds the collection tree's lock
 * already, as `moveQuestion` decides it: a dashboard's move takes the
 * questions named with it so, all in its one transaction.
 */
export function moveQuestionIn(
  tx: Executor,
  services: Services,
  checker: AccessChecker,
  actor: Actor & { subject: UserSubject },
  id: string,
  input: { revision: number; collectionId: string },
): Promise<PlacedQuestion> {
  return changeQuestionIn(
    tx,
    services,
    checker,
    actor,
    id,
    input.revision,
    "move",
    moving(services, actor, id, input.collectionId, {}),
  );
}

/** A question's move to a collection: decided on where it goes and who made it, then written. */
function moving(
  services: Services,
  actor: Actor & { subject: UserSubject },
  id: string,
  collectionId: string,
  options: { decideOnly?: boolean },
): QuestionChange {
  return async (tx, decide, current, facts) => {
    await requireWritableCollection(decide, collectionId);
    requireMove(
      facts,
      await makingOf(tx, decide, "question", id, current.collectionId ?? ""),
      await intoOf(decide, collectionId),
    );
    if (options.decideOnly) throw new Decided();
    await audit(services, tx, actor, {
      action: "question.move",
      entityType: "question",
      entityId: id,
      details: { from: current.collectionId, to: collectionId },
    });
    return { collectionId };
  };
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
