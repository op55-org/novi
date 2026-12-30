import { createHash } from "node:crypto";
import {
  type Card,
  type CardInput,
  type CardQuestion,
  type CardWiring,
  type ChangedDashboard,
  type CollectionAudience,
  checkDashboardDocument,
  checkDashboardWires,
  type Dashboard,
  type DashboardDocument,
  type DashboardDraftRun,
  type DraftRunCard,
  isNoviError,
  NoviError,
  nameSortKey,
  newId,
  type OwnedQuestion,
  type Parameter,
  type PersonSummary,
  parameterAsks,
  type Query,
  type QueryColumn,
  targetKey,
  type Visualization,
} from "@novi/core";
import { outputColumns, requiredMetadata } from "@novi/query";
import { type AnyColumn, and, asc, eq, isNotNull, isNull, type SQL, sql } from "drizzle-orm";
import {
  actionsOf,
  type ContentAction,
  type ContentFacts,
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
} from "../access/checker.ts";
import { authorizeWire, canSeeData, queryAccess } from "../access/query-access.ts";
import { onSteadyAccess } from "../access/steady.ts";
import { inIds, notInIds } from "../db/arrays.ts";
import type { Executor } from "../db/database.ts";
import { isUnreadableDocument } from "../db/documents.ts";
import { readEachRow } from "../db/each-row.ts";
import type { QuestionReads } from "../db/question-reads.ts";
import type { StoredColumns } from "../db/result-columns.ts";
import { dashboardCards, dashboards, dashboardTabs, questions, users } from "../db/schema.ts";
import { type ChangeMode, changeOrDecide, treeChange } from "../db/transactions.ts";
import type { UserSubject } from "../identity/subject.ts";
import { columnsFor } from "../pipeline/choices.ts";
import { lostNames } from "../pipeline/lost-names.ts";
import { columnsForSave, type LostNames, settingTexts } from "../pipeline/native-names.ts";
import { scopeFor } from "../pipeline/scope.ts";
import { audit } from "../services/audit.ts";
import type { Actor, Services } from "../services.ts";
import { chartToSave, copiedColumns } from "./chart-choices.ts";
import { requireWritableCollection } from "./collections.ts";
import { Decided } from "./decided.ts";
import { type QuestionRow, recordView } from "./items.ts";
import { needsOf } from "./needs.ts";
import {
  dashboardFacts,
  intoOf,
  makingOf,
  ownerDashboards,
  questionPlace,
  questionTrash,
  trashWords,
} from "./placement.ts";
import {
  authorizeQueryChange,
  authorizeSavedQuery,
  canSeeQuestion,
  moveQuestionIn,
} from "./questions.ts";
import { questionReads } from "./reads.ts";
import { writeDashboardRevision, writePlacedRevision, writeQuestionRevision } from "./revisions.ts";
import { type DraftSave, savePrepared, type WithinChange } from "./save.ts";
import { NEWER_QUESTION, newerVersion } from "./unreadable.ts";

/**
 * Dashboards, read and saved as one document: tabs, cards on a 24-column
 * grid, parameters, and each question card's wiring. Seeing one needs
 * `view` on its collection; each card's question is then judged as itself,
 * and one the person may not see becomes a placeholder with nothing of the
 * question in it.
 */

const PART_TAKEN =
  "Another dashboard has a card or tab with an id this save uses. Reload the dashboard, then make your change again.";

/** What a change, or a copy, of a dashboard at another revision than its latest is refused with. */
export const STALE =
  "Someone saved this dashboard since you opened it. Reload it to see their changes, then make yours again.";

/**
 * The one answer to a dashboard's question listed with an id another
 * question has, in a collection or on another dashboard, seen or not,
 * named by what the request sent alone.
 */
const ownIdTaken = (name: string) =>
  new NoviError(
    "conflict",
    `The dashboard's question “${name}” has an id another question has. Give it a new id, then save again.`,
  );

type DashboardRow = typeof dashboards.$inferSelect;
type CardRow = typeof dashboardCards.$inferSelect;

/**
 * A dashboard's row, whole. One whose documents this version cannot read
 * answers, to someone who may see where it is, that it was saved by a newer
 * version; to anyone else, as one that does not exist.
 */
export async function loadDashboard(
  executor: Executor,
  checker: AccessChecker,
  id: string,
): Promise<DashboardRow> {
  try {
    const [row] = await executor.select().from(dashboards).where(eq(dashboards.id, id));
    if (!row) throw unseen("dashboard");
    return row;
  } catch (error) {
    throw await unreadableDashboard(executor, checker, id, error);
  }
}

/** What reading a dashboard whose documents this version cannot read answers. */
async function unreadableDashboard(
  executor: Executor,
  checker: AccessChecker,
  id: string,
  error: unknown,
): Promise<unknown> {
  if (!isUnreadableDocument(error)) return error;
  const [place] = await executor
    .select({ collectionId: dashboards.collectionId })
    .from(dashboards)
    .where(eq(dashboards.id, id));
  if (!place || !contentAllows(await checker.collectionLevel(place.collectionId), "view")) {
    return unseen("dashboard");
  }
  return newerVersion("dashboard");
}

/** What a change of a dashboard's place reads of it: where it is, its name and revision. */
const placeColumns = {
  id: dashboards.id,
  name: dashboards.name,
  collectionId: dashboards.collectionId,
  archivedAt: dashboards.archivedAt,
  revision: dashboards.revision,
};

/** A dashboard as a change of its place reads it. */
type PlacedDashboard = Pick<
  DashboardRow,
  "id" | "name" | "collectionId" | "archivedAt" | "revision"
>;

async function person(executor: Executor, id: string | null): Promise<PersonSummary | null> {
  if (id === null) return null;
  const [row] = await executor
    .select({ id: users.id, name: users.name })
    .from(users)
    .where(eq(users.id, id));
  return row ?? null;
}

/** A card's question the subject may see and that may be shown. */
interface Shown {
  row: QuestionRow;
  canEdit: boolean;
}

/** The questions of a dashboard's cards as the subject may see them. */
interface CardQuestions {
  /** The questions the subject may see here, including removed ones only in their dashboard’s history. */
  visible: Map<string, Shown>;
  /** Why one the subject may see is not shown, by id. */
  unavailable: Map<string, string>;
  /**
   * Of those, the ones in the trash, by id: decided on all the subject
   * must be allowed to see a question, so a save may give it as the reason.
   */
  trashed: Map<string, string>;
  /** Every one the subject may see, as stored, in the trash or not. */
  seen: Map<string, QuestionRow>;
}

/**
 * Which of these questions the subject may see on a dashboard. One in the
 * trash, by the rule everything uses (`content/placement.ts`), is not
 * shown on the live dashboard. Its own history can name a removed question.
 */
export async function cardQuestions(
  services: { db: Executor },
  checker: AccessChecker,
  ids: readonly string[],
  /** A dashboard's history may name its own removed questions, after the same access check. */
  historyOf?: string,
): Promise<CardQuestions> {
  const visible = new Map<string, Shown>();
  const unavailable = new Map<string, string>();
  const trashed = new Map<string, string>();
  const seen = new Map<string, QuestionRow>();
  if (ids.length === 0) return { visible, unavailable, trashed, seen };
  const read = await readEachRow(services.db, questions, inIds(questions.id, [...new Set(ids)]));
  const owners = await ownerDashboards(
    services.db,
    read.map(({ known }) => known),
  );
  const placeOf = (known: Partial<QuestionRow>) => questionPlace(known, owners) ?? "";
  const levels = await checker.collectionLevels(read.flatMap(({ known }) => placeOf(known) || []));
  // Nothing more is read of one the subject may not open.
  const open = read.filter(({ known }) =>
    contentAllows(levels.get(placeOf(known)) ?? "none", "view"),
  );
  if (!checker.isAdmin) {
    await scopeFor(services, checker).loadTablesOf(open.flatMap(({ row }) => row?.query ?? []));
  }
  for (const { row, known } of open) {
    if (!row) {
      // One this version cannot read is not shown; whoever may see where it is is told why.
      if (known.id) unavailable.set(known.id, NEWER_QUESTION);
      continue;
    }
    if (!canSeeData(await queryAccess(services, checker, row.query))) continue;
    seen.set(row.id, row);
    const trash = await questionTrash(checker, row, owners.get(row.dashboardId ?? ""));
    if (isTrashed(trash) && row.dashboardId !== historyOf) {
      const words = trashWords(trash, row.dashboardId !== null);
      unavailable.set(row.id, words);
      trashed.set(row.id, words);
      continue;
    }
    visible.set(row.id, { row, canEdit: levels.get(placeOf(row)) === "edit" });
  }
  return { visible, unavailable, trashed, seen };
}

/**
 * Of the questions that belong to a dashboard and that a person may see
 * (`seen`), those a copy they make of it holds: every one but those built,
 * at any depth, on a question of a dashboard that is not in the copy. It
 * may be one of this dashboard's that they may not see or that is in the
 * trash, or another dashboard's: a save names none of those
 * (`requireOwnSources` in `content/questions.ts`), a stored row may.
 *
 * So no question of a copy names a question of another dashboard: a copy is
 * built on nothing of the one it was made from, and keeps no question there
 * from being deleted. A question in a collection is named as it is, in
 * whatever state.
 */
async function questionsInCopy(
  executor: Executor,
  seen: readonly Pick<QuestionRow, "id" | "query">[],
): Promise<Set<string>> {
  const named = new Map(seen.map(({ id, query }) => [id, requiredMetadata(query).questions]));
  const held = new Set(named.keys());
  const others = [...new Set([...named.values()].flat())].filter((id) => !held.has(id));
  if (others.length === 0) return held;
  const belonging = await executor
    .select({ id: questions.id })
    .from(questions)
    .where(and(inIds(questions.id, others), isNotNull(questions.dashboardId)));
  const missing = new Set(belonging.map((question) => question.id));
  // One left out leaves out what is built on it, until nothing more is.
  let before: number;
  do {
    before = held.size;
    for (const id of held) {
      if (!named.get(id)?.some((each) => missing.has(each))) continue;
      held.delete(id);
      missing.add(id);
    }
  } while (held.size < before);
  return held;
}

/**
 * What a copy of a dashboard holds of its cards when a person makes it, and
 * the questions of the dashboard's own that come along. `seen` is what they
 * may see of the questions the cards show (`cardQuestions`).
 *
 * One rule for every card: one whose question they may not see is not in
 * the copy, wherever the question lives, for what the dashboard says of it
 * there (its title, its settings, its wires) is not theirs to hand on
 * either. Nor is one of the dashboard's own questions that does not come
 * along (`questionsInCopy`).
 */
export async function cardsInCopy(
  executor: Executor,
  cards: readonly CardRow[],
  seen: ReadonlyMap<string, QuestionRow>,
): Promise<{ cards: CardRow[]; own: QuestionRow[] }> {
  // One in the trash is not brought back by a copy of it.
  const belonging = [...seen.values()].filter(
    (question) => question.dashboardId !== null && question.archivedAt === null,
  );
  const held = await questionsInCopy(executor, belonging);
  return {
    cards: cards.filter((card) => {
      if (card.questionId === null) return true;
      const question = seen.get(card.questionId);
      return question !== undefined && (question.dashboardId === null || held.has(question.id));
    }),
    own: belonging.filter((question) => held.has(question.id)),
  };
}

/** The columns of each question shown, by its id, as the subject is told them. */
async function columnsShown(
  services: Services,
  checker: AccessChecker,
  { visible }: CardQuestions,
): Promise<Map<string, QueryColumn[]>> {
  const columns = new Map<string, QueryColumn[]>();
  for (const [id, { row }] of visible) columns.set(id, await columnsFor(services, checker, row));
  return columns;
}

/** A question that belongs to a dashboard, in the shape the dashboard's document reads and saves. */
export function ownedDocument(row: QuestionRow): OwnedQuestion {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    query: row.query,
    visualization: row.visualization,
    revision: row.revision,
  };
}

function layoutOf(card: CardRow) {
  return { id: card.id, tabId: card.tabId, x: card.x, y: card.y, w: card.w, h: card.h };
}

function describeCard(
  card: CardRow,
  dashboardId: string,
  shown: CardQuestions & {
    /** Who can open each question shown, by its id. */
    audiences: Map<string, CollectionAudience>;
    /** The columns of each, by its id (`columnsShown`). */
    columns: Map<string, QueryColumn[]>;
    needs: Awaited<ReturnType<typeof needsOf>>;
  },
  editing: "as-granted" | "read-only",
): Card {
  const layout = layoutOf(card);
  const content = card.content as { text?: string; url?: string; title?: string };
  if (card.kind === "text" || card.kind === "heading") {
    return { ...layout, kind: card.kind, text: content.text ?? "" };
  }
  if (card.kind === "link") {
    return {
      ...layout,
      kind: "link",
      url: content.url ?? "",
      ...(content.title !== undefined ? { title: content.title } : {}),
    };
  }
  const question = card.questionId ? shown.visible.get(card.questionId) : undefined;
  if (!question) {
    const why = card.questionId ? shown.unavailable.get(card.questionId) : undefined;
    const unavailable: CardQuestion = {
      available: false,
      ...(why ? { message: why } : {}),
    };
    return {
      ...layout,
      kind: "question",
      questionId: card.questionId ?? "",
      question: unavailable,
      overrides: {},
      wiring: [],
    };
  }
  const { row, canEdit } = question;
  const owned = row.dashboardId === dashboardId;
  return {
    ...layout,
    kind: "question",
    questionId: row.id,
    question: {
      available: true,
      name: row.name,
      description: row.description,
      queryType: row.queryType,
      datasourceId: row.query.datasourceId,
      visualization: row.visualization,
      resultColumns: shown.columns.get(row.id) ?? [],
      ...shown.needs(row.query),
      ownedByDashboard: owned,
      canEdit: canEdit && editing === "as-granted",
      revision: row.revision,
      audience: shown.audiences.get(row.id) ?? { kind: "groups", groups: [], more: 0 },
    },
    overrides: card.overrides,
    wiring: card.wiring,
  };
}

/**
 * The cards of a dashboard that is not saved yet (an agent's draft), as
 * the dashboard's page shows them to the subject: a saved question's card
 * as `describeDashboard` would show it, and a card of one of `owned` (the
 * draft's own questions) from the draft, with its columns where the
 * subject may build its query; the page runs it either way, and is told
 * then what it may not. Each says who can open it, as a saved card does:
 * the draft's own questions by `place`, where the dashboard is or would go.
 */
export async function draftCards(
  services: Services,
  checker: AccessChecker,
  dashboard: { id: string | null; place: string },
  cards: readonly CardInput[],
  owned: readonly OwnedQuestion[],
): Promise<Card[]> {
  const dashboardId = dashboard.id;
  const mine = new Map(owned.map((question) => [question.id, question]));
  const saved = cards.flatMap((card) =>
    card.kind === "question" && !mine.has(card.questionId) ? [card.questionId] : [],
  );
  const shown = await cardQuestions(services, checker, saved);
  const placeOf = (row: QuestionRow) =>
    dashboardId !== null && row.dashboardId === dashboardId
      ? dashboard.place
      : (row.collectionId ?? null);
  const places = [
    dashboard.place,
    ...[...shown.visible.values()].flatMap((each) => placeOf(each.row) ?? []),
  ];
  const byPlace = await checker.collectionAudiences([...new Set(places)]);
  const nobody: CollectionAudience = { kind: "groups", groups: [], more: 0 };
  const audienceOf = (place: string | null) =>
    (place === null ? undefined : byPlace.get(place)) ?? nobody;
  const columns = await columnsShown(services, checker, shown);
  for (const question of owned) {
    const resolved = await authorizeQueryChange(services, checker, question.query).then(
      ({ graph }) => graph.root.resolved,
      (error: unknown) => {
        if (error instanceof NoviError) return null;
        throw error;
      },
    );
    columns.set(question.id, resolved ? outputColumns(resolved) : []);
  }
  const needs = await needsOf(services, [
    ...owned.map((question) => question.query),
    ...[...shown.visible.values()].map(({ row }) => row.query),
  ]);
  return cards.map((card): Card => {
    if (card.kind !== "question") return card;
    const layout = { id: card.id, tabId: card.tabId, x: card.x, y: card.y, w: card.w, h: card.h };
    const draft = mine.get(card.questionId);
    if (draft) {
      return {
        ...layout,
        kind: "question",
        questionId: card.questionId,
        question: {
          available: true,
          name: draft.name,
          description: draft.description,
          queryType: draft.query.type,
          datasourceId: draft.query.datasourceId,
          visualization: draft.visualization,
          resultColumns: columns.get(draft.id) ?? [],
          ...needs(draft.query),
          ownedByDashboard: true,
          canEdit: true,
          // Not saved yet, it runs as its query, which no revision is asked of.
          revision: draft.revision ?? 1,
          audience: audienceOf(dashboard.place),
        },
        overrides: card.overrides ?? {},
        wiring: card.wiring ?? [],
      };
    }
    const seen = shown.visible.get(card.questionId);
    if (!seen) {
      const why = shown.unavailable.get(card.questionId);
      return {
        ...layout,
        kind: "question",
        questionId: card.questionId,
        question: { available: false, ...(why ? { message: why } : {}) },
        overrides: {},
        wiring: [],
      };
    }
    const { row, canEdit } = seen;
    return {
      ...layout,
      kind: "question",
      questionId: row.id,
      question: {
        available: true,
        name: row.name,
        description: row.description,
        queryType: row.queryType,
        datasourceId: row.query.datasourceId,
        visualization: row.visualization,
        resultColumns: columns.get(row.id) ?? [],
        ...needs(row.query),
        ownedByDashboard: dashboardId !== null && row.dashboardId === dashboardId,
        canEdit,
        revision: row.revision,
        audience: audienceOf(placeOf(row)),
      },
      overrides: card.overrides ?? {},
      wiring: card.wiring ?? [],
    };
  });
}

/** The dashboard document as the subject may see it. */
export async function describeDashboard(
  services: Services,
  checker: AccessChecker,
  row: DashboardRow,
): Promise<Dashboard> {
  const facts = await dashboardFacts(checker, row);
  const [tabs, cards] = await Promise.all([
    services.db
      .select({ id: dashboardTabs.id, name: dashboardTabs.name })
      .from(dashboardTabs)
      .where(eq(dashboardTabs.dashboardId, row.id))
      .orderBy(asc(dashboardTabs.position)),
    services.db
      .select()
      .from(dashboardCards)
      .where(eq(dashboardCards.dashboardId, row.id))
      .orderBy(asc(dashboardCards.y), asc(dashboardCards.x)),
  ]);
  const shown = await cardQuestions(
    services,
    checker,
    cards.flatMap((card) => (card.questionId ? [card.questionId] : [])),
  );
  const owned = [...shown.visible.values()].filter((each) => each.row.dashboardId === row.id);
  const inCopy = await cardsInCopy(services.db, cards, shown.seen);
  // Each question shown is opened by who can open what is in its collection; the dashboard's
  // own, by who can open the dashboard.
  const placeOf = (question: QuestionRow) =>
    question.dashboardId === row.id ? row.collectionId : (question.collectionId ?? null);
  const places = [
    row.collectionId,
    ...[...shown.visible.values()].flatMap((each) => placeOf(each.row) ?? []),
  ];
  const byPlace = await checker.collectionAudiences([...new Set(places)]);
  const nobody: CollectionAudience = { kind: "groups", groups: [], more: 0 };
  const audiences = new Map(
    [...shown.visible.values()].map((each) => {
      const place = placeOf(each.row);
      return [each.row.id, (place === null ? undefined : byPlace.get(place)) ?? nobody] as const;
    }),
  );
  const columns = await columnsShown(services, checker, shown);
  const needs = await needsOf(
    services,
    [...shown.visible.values()].map((each) => each.row.query),
  );
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    collectionId: row.collectionId,
    parameters: row.parameters,
    tabs,
    // Nothing on a dashboard in the trash is changed from it: its cards say so.
    cards: cards.map((card) =>
      describeCard(
        card,
        row.id,
        { ...shown, audiences, columns, needs },
        isTrashed(facts.trash) ? "read-only" : "as-granted",
      ),
    ),
    questions: owned.map((each) => ownedDocument(each.row)),
    revision: row.revision,
    archived: isTrashed(facts.trash),
    createdBy: await person(services.db, row.createdBy),
    updatedBy: await person(services.db, row.updatedBy),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    actions: actionsOf(facts),
    audience: byPlace.get(row.collectionId) ?? nobody,
    copyLeavesOut: isTrashed(facts.trash) ? 0 : cards.length - inCopy.cards.length,
  };
}

async function requireLevel(checker: AccessChecker, row: DashboardRow, need: "view" | "edit") {
  const level = await checker.collectionLevel(row.collectionId);
  if (!contentAllows(level, need)) throw refusal(level, need, "dashboard");
}

export async function getDashboard(
  services: Services,
  checker: AccessChecker,
  subject: UserSubject,
  id: string,
  /** `remember: false` reads it without adding it to the person's recent items (an agent's read). */
  options: { remember?: boolean } = {},
): Promise<Dashboard> {
  checker.requireReportItem("dashboard", id);
  const dashboard = await onSteadyAccess(checker, async () => {
    const row = await loadDashboard(services.db, checker, id);
    await requireLevel(checker, row, "view");
    try {
      return await describeDashboard(services, checker, row);
    } catch (error) {
      // A card's own documents this version cannot read: the dashboard cannot be shown whole.
      if (isUnreadableDocument(error)) throw newerVersion("dashboard");
      throw error;
    }
  });
  if (options.remember !== false) {
    await recordView(services, services.db, subject.userId, "dashboard", id);
  }
  return dashboard;
}

export async function createDashboard(
  services: Services,
  checker: AccessChecker,
  actor: Actor & { subject: UserSubject },
  input: { name: string; description?: string | null; collectionId: string },
): Promise<Dashboard> {
  await requireWritableCollection(checker, input.collectionId);
  const now = services.clock.now();
  const id = newId(now.getTime());
  const row = await treeChange(services.db, "shared", async (tx) => {
    await requireWritableCollection(accessFor({ db: tx }, checker.subject), input.collectionId);
    const [inserted] = await tx
      .insert(dashboards)
      .values({
        id,
        collectionId: input.collectionId,
        name: input.name,
        sortKey: nameSortKey(input.name),
        description: input.description ?? null,
        parameters: [],
        revision: 1,
        createdBy: actor.subject.userId,
        updatedBy: actor.subject.userId,
        createdAt: now,
        updatedAt: now,
      })
      .returning();
    await writeDashboardRevision(services, tx, id, 1, actor.subject.userId);
    await audit(services, tx, actor, {
      action: "dashboard.create",
      entityType: "dashboard",
      entityId: id,
      details: { collectionId: input.collectionId },
    });
    return inserted!;
  });
  return describeDashboard(services, accessFor(services, actor.subject), row);
}

/**
 * Refuses unless a dashboard may be made in the collection its first save,
 * or the copy of another, names. The refusal says it is the place that was refused
 * (`details.collectionId`, the id as sent), so the page asks for another.
 */
export async function requireDestination(
  checker: AccessChecker,
  collectionId: string,
): Promise<void> {
  try {
    await requireWritableCollection(checker, collectionId);
  } catch (error) {
    if (!isNoviError(error)) throw error;
    const { code, message, details } = error;
    throw new NoviError(code, message, { details: { ...details, collectionId }, cause: error });
  }
}

/**
 * Makes a dashboard with its whole document in one transaction: made with
 * its filters, tabs, cards, and own questions, or not at all, whatever
 * refuses or fails. Decided as a save of a dashboard not made yet is
 * (`prepareSave`), and again on where it goes under the tree's lock.
 * A draft is decided before the write and finished with it.
 */
export async function createDashboardWith(
  services: Services,
  checker: AccessChecker,
  actor: Actor & { subject: UserSubject },
  input: Omit<DashboardDocument, "revision"> & { collectionId: string },
  options: { draft?: DraftSave | undefined } = {},
): Promise<Dashboard> {
  const { collectionId, ...fields } = input;
  const id = newId(services.clock.now().getTime());
  const document: DashboardDocument = { ...fields, revision: 1 };
  const row = await savePrepared(
    services.db,
    id,
    options.draft,
    async () => {
      await requireDestination(checker, collectionId);
      return prepareSave(services, checker, id, null, document);
    },
    async (tx, prepared) => {
      const { now } = prepared;
      const userId = actor.subject.userId;
      await requireDestination(accessFor({ db: tx }, checker.subject), collectionId);
      const [inserted] = await tx
        .insert(dashboards)
        .values({
          id,
          collectionId,
          name: document.name,
          sortKey: nameSortKey(document.name),
          description: document.description,
          parameters: document.parameters,
          revision: 1,
          createdBy: userId,
          updatedBy: userId,
          createdAt: now,
          updatedAt: now,
        })
        .returning();
      await writeDocument(services, tx, actor, id, document, prepared);
      await writeDashboardRevision(services, tx, id, 1, userId);
      await audit(services, tx, actor, {
        action: "dashboard.create",
        entityType: "dashboard",
        entityId: id,
        details: {
          collectionId,
          cards: prepared.rows.length,
          tabs: document.tabs.length,
          questions: prepared.owned.map((change) => change.input.id),
        },
      });
      return inserted!;
    },
  );
  return describeDashboard(services, accessFor(services, actor.subject), row);
}

/** Refuses a save whose new or changed wires the saver may not make; see `saveDashboard`. */
async function checkWiring(
  services: Services,
  checker: AccessChecker,
  filters: WiredFilters,
  rows: readonly (typeof dashboardCards.$inferInsert)[],
  visible: ReadonlyMap<string, { row: QuestionRow }>,
  storedById: ReadonlyMap<string, CardRow>,
  owned: readonly OwnedChange[],
): Promise<void> {
  // A question whose query this save makes or changes is one the saver composed.
  const composed = new Set(
    owned.flatMap((change) => (change.queryChanged ? [change.input.id] : [])),
  );
  const judged: Judged = new Map();
  for (const card of rows) {
    if (card.kind !== "question" || card.questionId === null || card.questionId === undefined)
      continue;
    // A card the saver may not see keeps its stored wiring, which is not theirs to judge.
    const question = visible.get(card.questionId);
    if (!question) continue;
    const compared = comparedCard(storedById.get(card.id), {
      questionId: card.questionId,
      composed: composed.has(card.questionId),
      seen: true,
    });
    await authorizeCardWires(
      services,
      checker,
      {
        query: question.row.query,
        runs: runsKey(question.row.query),
        wiring: card.wiring ?? [],
      },
      compared,
      filters,
      judged,
    );
  }
}

/**
 * A document's filters by id, and which of them ask what they asked as
 * stored (`parameterAsks`): what decides a wire's being kept.
 */
interface WiredFilters {
  parameters: ReadonlyMap<string, Parameter>;
  asStored(parameter: Parameter): boolean;
}

function wiredFilters(
  current: DashboardRow | null,
  parameters: readonly Parameter[],
): WiredFilters {
  const stored = new Map(
    (current?.parameters ?? []).map((parameter) => [parameter.id, parameterAsks(parameter)]),
  );
  return {
    parameters: new Map(parameters.map((parameter) => [parameter.id, parameter])),
    asStored: (parameter) => stored.get(parameter.id) === parameterAsks(parameter),
  };
}

/**
 * The wires judged in one request (a save, or a run of a draft), each
 * judged once for each question or query it is on, filter, and target:
 * a document that repeats a wire on many cards costs one judgment of it.
 * Keyed by `wireKey`; a refusal is kept and given again.
 */
type Judged = Map<string, ReturnType<typeof authorizeWire>>;

/**
 * What a card's wires are judged on, as a key: the query judged, whether a
 * saved question's as read or one a person composed. Two cards that read
 * one question at two revisions in one request are judged apart.
 */
function runsKey(query: Query): string {
  return `query:${createHash("sha256").update(JSON.stringify(query)).digest("base64url")}`;
}

/**
 * Refuses a question card's wires that are not the stored card's own and
 * that the subject may not make: the one rule a save holds each card it
 * saves to, and a run of a draft each card it runs. A wire is the stored
 * card's own when `compared` (see `comparedCard`) holds that wire and its
 * filter asks what it asked as stored (`parameterAsks`: its type, its
 * operator, whether it takes several values, where its values come from);
 * such a wire was judged when it was saved.
 * Any other is judged by `authorizeWire` on the query the card runs. Each
 * refusal names its filter.
 */
async function authorizeCardWires(
  services: Services,
  checker: AccessChecker,
  card: { query: Query; runs: string; wiring: readonly CardWiring[] },
  compared: CardRow | undefined,
  filters: WiredFilters,
  judged: Judged,
): Promise<void> {
  const own = storedOwn(compared, filters);
  for (const wire of card.wiring) {
    const parameter = filters.parameters.get(wire.parameterId);
    if (!parameter || own(wire)) continue;
    const key = JSON.stringify([card.runs, wire.parameterId, targetKey(wire.target)]);
    let judging = judged.get(key);
    if (judging === undefined) {
      judging = authorizeWire(services, checker, card.query, parameter, wire.target);
      judged.set(key, judging);
    }
    await judging;
  }
}

/**
 * The stored card whose wires a card of a save or of a draft's run keeps
 * without judging them again, or none: the card stored under the same id
 * showing the same question, and only where the card runs that question as
 * stored (`composed` false) and the person may see it (`seen`).
 *
 * A stored card's wiring is part of what its question's run reads, and is
 * read only for someone who may see that question: compared with a card
 * of someone who may not, which of their wires pass unjudged would tell
 * them how the card they may not see is wired, and to which columns. A
 * card that runs a query the person composed (a draft's, or one a save
 * makes or changes) is compared with none: each of its wires is judged
 * with that query.
 */
function comparedCard(
  stored: CardRow | undefined,
  card: { questionId: string; composed: boolean; seen: boolean },
): CardRow | undefined {
  if (card.composed || !card.seen) return undefined;
  return stored?.kind === "question" && stored.questionId === card.questionId ? stored : undefined;
}

/** Whether a wire is the stored card's own; see `authorizeCardWires`. */
function storedOwn(
  compared: CardRow | undefined,
  filters: WiredFilters,
): (wire: CardWiring) => boolean {
  const kept = new Set(
    (compared?.wiring ?? []).map((wire) =>
      JSON.stringify([wire.parameterId, targetKey(wire.target)]),
    ),
  );
  return (wire) => {
    const parameter = filters.parameters.get(wire.parameterId);
    return (
      parameter !== undefined &&
      kept.has(JSON.stringify([wire.parameterId, targetKey(wire.target)])) &&
      filters.asStored(parameter)
    );
  };
}

/** How a run of a dashboard's draft judges its cards before running them; see `draftRunJudge`. */
export interface DraftRunJudge {
  /** Whether the dashboard as stored shows the question on a card: one the person may not see is refused there, not hidden. */
  shows(questionId: string): boolean;
  /**
   * Judges a card of the draft as saving the draft would judge its
   * wiring, and returns the wires its run may apply. Refuses a wire to a
   * filter the draft does not have, and one that is not the stored card's
   * own and that the person may not make, judged by the save's own rule on
   * the query the card runs: a query of the draft is judged whole, with
   * every wire it carries; a saved question as stored, against the stored
   * card that `comparedCard` gives. A card whose saved question the person
   * may not see is not judged (that would tell of the question) and
   * applies no wire: no stored card's wiring is read for it, and its run
   * refuses it as the dashboard's run does.
   */
  card(card: DraftRunCard): Promise<CardWiring[]>;
}

/** A dashboard being edited, or the collection where the editor would make it. */
export type DashboardTarget = { id: string } | { collectionId: string };

/**
 * A draft run needs what saving it needs. Only an existing dashboard
 * supplies stored filters and wires. A new one has no stored grants on
 * wires, even when a card or question id matches one elsewhere.
 */
export async function draftRunJudge(
  services: Services,
  checker: AccessChecker,
  target: DashboardTarget,
  draft: DashboardDraftRun,
): Promise<DraftRunJudge> {
  let current: DashboardRow | null = null;
  if ("id" in target) {
    current = await loadDashboard(services.db, checker, target.id);
    await requireCurrent(checker, current, null, "edit");
  } else await requireWritableCollection(checker, target.collectionId);
  checkDashboardDocument(draft);
  const storedCards = current
    ? await services.db
        .select()
        .from(dashboardCards)
        .where(eq(dashboardCards.dashboardId, current.id))
    : [];
  const storedById = new Map(storedCards.map((card) => [card.id, card]));
  const shown = new Set(storedCards.flatMap((card) => (card.questionId ? [card.questionId] : [])));
  if (current)
    requireStoredFilters(current.parameters, draft.parameters, {
      seesEveryCard: seesEveryCard(storedCards, await cardQuestions(services, checker, [...shown])),
    });
  const filters = wiredFilters(current, draft.parameters);
  const judged: Judged = new Map();
  return {
    shows: (questionId) => shown.has(questionId),
    async card(card) {
      const composed = card.query !== undefined;
      const query = card.query ?? (await seenQuery(services, checker, card.questionId));
      if (query === undefined) return [];
      const compared = comparedCard(storedById.get(card.id), {
        questionId: card.questionId,
        composed,
        seen: true,
      });
      await authorizeCardWires(
        services,
        checker,
        { query, runs: runsKey(query), wiring: card.wiring },
        compared,
        filters,
        judged,
      );
      return card.wiring;
    },
  };
}

/** A saved question's query, where the subject may see the question; undefined otherwise. */
async function seenQuery(
  services: Services,
  checker: AccessChecker,
  questionId: string,
): Promise<Query | undefined> {
  let row: QuestionRow | undefined;
  try {
    [row] = await services.db.select().from(questions).where(eq(questions.id, questionId));
  } catch (error) {
    // One this version cannot read is judged by nobody here; its run says why.
    if (isUnreadableDocument(error)) return undefined;
    throw error;
  }
  return row && (await canSeeQuestion(services, checker, row)) ? row.query : undefined;
}

/** A card as stored: what text, heading, and link cards show in `content`. */
function contentOf(card: CardInput): CardRow["content"] {
  if (card.kind === "text" || card.kind === "heading") return { text: card.text };
  if (card.kind === "link")
    return card.title === undefined ? { url: card.url } : { url: card.url, title: card.title };
  return {};
}

const sameJson = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** What a save does to one question that belongs to the dashboard. */
interface OwnedChange {
  input: OwnedQuestion;
  /** What is stored of it; undefined for a question the save makes. */
  stored: QuestionRow | undefined;
  /** For a structured query that is new or changed: its columns, as `describe()` gives them. */
  resultColumns: QueryColumn[] | null;
  /** For a question the save makes: the columns it starts with, and its chart as stored. */
  made: { resultColumns: StoredColumns; visualization: Visualization } | null;
  /** For a query that is new or changed: what it reads, for its row (`content/reads.ts`). */
  reads: QuestionReads | null;
  /** The names the stored query no longer gives, which a changed one may not give out again. */
  lost: LostNames;
  queryChanged: boolean;
}

/** What a save finds of a question its document lists: why it refuses it, or what it does to its query. */
type FoundListed =
  | { refused: NoviError }
  | {
      refused: null;
      /** What is stored of it; undefined for a question the save makes. */
      row: QuestionRow | undefined;
      /** Whether its query is one the saver composes: new, or not as it is stored. */
      queryChanged: boolean;
    };

/**
 * Finds what is stored of the questions a save of a dashboard lists
 * (`dashboardId`, or null for one it makes), and answers for each. The one
 * place that says whether a listed query is composed anew: the save
 * authorizes by it, and an app is told by it what the save will need.
 */
async function findListed(
  services: Services,
  checker: AccessChecker,
  dashboardId: string | null,
  listed: readonly OwnedQuestion[],
): Promise<(input: OwnedQuestion) => Promise<FoundListed>> {
  const rows =
    listed.length === 0
      ? []
      : await services.db
          .select()
          .from(questions)
          .where(
            inIds(
              questions.id,
              listed.map((question) => question.id),
            ),
          );
  const stored = new Map(rows.map((row) => [row.id, row]));
  return async (input) => {
    const row = stored.get(input.id);
    // A question the saver may not see is, to them, one that does not exist: wherever it
    // lives, listing it tells nothing of it and changes nothing of it. An id another question
    // has is answered one way, whatever that question is and whoever may see it, before anything
    // of it is decided.
    if (row && (dashboardId === null || row.dashboardId !== dashboardId)) {
      return { refused: ownIdTaken(input.name) };
    }
    if (row && !(await canSeeQuestion(services, checker, row))) {
      return { refused: unseen("question") };
    }
    if (!row && input.revision !== undefined) return { refused: unseen("question") };
    return { refused: null, row, queryChanged: !row || !sameJson(row.query, input.query) };
  };
}

/**
 * The queries that saving a dashboard with the questions `listed` would
 * have its saver compose: those of the questions it makes, and of those
 * whose query it changes. One the save refuses, whoever may write what,
 * adds none.
 */
export async function queriesComposed(
  services: Services,
  checker: AccessChecker,
  dashboardId: string | null,
  listed: readonly OwnedQuestion[],
): Promise<Query[]> {
  const find = await findListed(services, checker, dashboardId, listed);
  const composed: Query[] = [];
  for (const input of listed) {
    const found = await find(input);
    if (found.refused === null && found.queryChanged) composed.push(input.query);
  }
  return composed;
}

/**
 * The questions a document says belong to the dashboard, checked against
 * what is stored: each shown by a card, none belonging elsewhere, a new
 * one without a revision. Returns those the save makes or changes, each
 * authorized as a query the saver composed when its query is new or
 * changed, and built on no other dashboard's question. One listed as it is
 * stored is left alone.
 */
async function ownedChanges(
  services: Services,
  checker: AccessChecker,
  dashboardId: string,
  document: DashboardDocument,
  restoring: boolean,
): Promise<OwnedChange[]> {
  const listed = document.questions ?? [];
  const find = await findListed(services, checker, dashboardId, listed);
  const changes: OwnedChange[] = [];
  for (const input of listed) {
    const found = await find(input);
    if (found.refused !== null) throw found.refused;
    const { row, queryChanged } = found;
    const changed =
      !row ||
      queryChanged ||
      row.archivedAt !== null ||
      row.name !== input.name ||
      row.description !== input.description ||
      !sameJson(row.visualization, input.visualization);
    const described =
      queryChanged || restoring
        ? (
            await authorizeSavedQuery(services, checker, input.query, {
              id: row?.id,
              dashboardId,
              stored: row?.query,
            })
          ).resultColumns
        : null;
    if (!changed) continue;
    const reads = queryChanged
      ? await questionReads(services.db, input.query, input.id, services.engines)
      : null;
    const lost = row && queryChanged ? await lostNames(services, checker, row) : () => false;
    changes.push({
      input,
      stored: row,
      resultColumns: described,
      made: row ? null : await madeWith(services, checker, input, described, restoring),
      reads,
      lost,
      queryChanged,
    });
  }
  return changes;
}

/** The columns a question the save makes starts with, and its chart as it is stored with them. */
async function madeWith(
  services: Services,
  checker: AccessChecker,
  { id, name, query, visualization }: OwnedQuestion,
  described: QueryColumn[] | null,
  restoring: boolean,
): Promise<NonNullable<OwnedChange["made"]>> {
  const { resultColumns: copied, held } = await copiedColumns(
    services,
    checker,
    query,
    visualization,
  );
  const resultColumns = described ?? copied;
  if (restoring) return { resultColumns, visualization };
  const row = { id, name, query, resultColumns };
  return { resultColumns, visualization: await chartToSave(services, row, visualization, held) };
}

/** A question row as a change will leave it, for judging the cards and wires that show it. */
function asSaved(dashboardId: string, change: OwnedChange, now: Date): QuestionRow {
  const { input, stored } = change;
  return {
    ...(stored ?? {
      id: input.id,
      collectionId: null,
      createdBy: null,
      createdAt: now,
      archivedBy: null,
      revision: 0,
      resultColumns: [],
    }),
    id: input.id,
    dashboardId,
    collectionId: null,
    name: input.name,
    description: input.description,
    datasourceId: input.query.datasourceId,
    queryType: input.query.type,
    query: input.query,
    ...(change.reads ?? {}),
    visualization: input.visualization,
    archivedAt: null,
    updatedBy: stored?.updatedBy ?? null,
    updatedAt: stored?.updatedAt ?? now,
  } as QuestionRow;
}

/**
 * Whether the subject may see the question of every question card the
 * dashboard stores: one shown to them, or one in the trash they may see
 * (and are told so).
 */
function seesEveryCard(
  storedCards: readonly CardRow[],
  questions: Pick<CardQuestions, "visible" | "trashed">,
): boolean {
  return storedCards.every(
    (card) =>
      card.kind !== "question" ||
      card.questionId === null ||
      questions.visible.has(card.questionId) ||
      questions.trashed.has(card.questionId),
  );
}

/**
 * Refuses a document (a save's, or the draft a run takes) from a subject
 * who may not see every question card the dashboard stores, when it leaves
 * out a stored filter or changes what one asks (`parameterAsks`): such a
 * card may be wired to it, and changing or removing it would change what
 * that card shows to everyone, unseen by the one who did it. Decided
 * before any wire is judged and without reading any card's wiring, so the
 * refusal is the same whether or not a card they may not see is wired to
 * the filter. A filter's name, its place in the address, whether it needs
 * a value, and its default stay theirs to change, and a filter of their
 * own theirs to add. One rule for a person and an agent.
 */
function requireStoredFilters(
  stored: readonly Parameter[],
  parameters: readonly Parameter[],
  saver: { seesEveryCard: boolean },
): void {
  if (saver.seesEveryCard) return;
  const given = new Map(parameters.map((parameter) => [parameter.id, parameter]));
  for (const filter of stored) {
    const kept = given.get(filter.id);
    if (kept !== undefined && parameterAsks(kept) === parameterAsks(filter)) continue;
    throw new NoviError(
      "forbidden",
      "This dashboard has cards you do not have access to, and this filter may apply to them. Ask someone who can see every card to change or remove it; you can add a filter of your own.",
      { details: { parameterId: filter.id } },
    );
  }
}

/** What a save writes, decided before its transaction. */
interface PreparedSave {
  rows: (typeof dashboardCards.$inferInsert)[];
  owned: OwnedChange[];
  storedCards: CardRow[];
  /** The document is a version of the dashboard put back: its charts are stored as they were. */
  restoring: boolean;
  now: Date;
}

/**
 * Decides everything a save of `document` decides before its transaction:
 * the document holds together, the questions it makes or changes are
 * authorized as queries the saver composed, its cards show questions the
 * saver may see, and its new or changed wires are theirs to make.
 * `current` is null for a dashboard not made yet, which has nothing stored.
 */
async function prepareSave(
  services: Services,
  checker: AccessChecker,
  id: string,
  current: DashboardRow | null,
  document: DashboardDocument,
  restoring = false,
): Promise<PreparedSave> {
  checkDashboardDocument(document);

  const storedCards =
    current === null
      ? []
      : await services.db.select().from(dashboardCards).where(eq(dashboardCards.dashboardId, id));
  const storedById = new Map(storedCards.map((card) => [card.id, card]));
  const owned = await ownedChanges(services, checker, id, document, restoring);
  const now = services.clock.now();
  const questionIds = [
    ...document.cards.flatMap((card) => (card.kind === "question" ? [card.questionId] : [])),
    ...storedCards.flatMap((card) => (card.questionId ? [card.questionId] : [])),
  ];
  const { visible, trashed } = await cardQuestions(services, checker, questionIds);
  requireStoredFilters(current?.parameters ?? [], document.parameters, {
    seesEveryCard: seesEveryCard(storedCards, { visible, trashed }),
  });
  // A question the save makes or changes is shown, and wired, as it will be.
  for (const change of owned) {
    visible.set(change.input.id, { row: asSaved(id, change, now), canEdit: true });
  }

  const parameterIds = new Set(document.parameters.map((parameter) => parameter.id));
  const filters = wiredFilters(current, document.parameters);
  const rows: (typeof dashboardCards.$inferInsert)[] = document.cards.map((card) => {
    const stored = storedById.get(card.id);
    const base = {
      id: card.id,
      dashboardId: id,
      tabId: card.tabId,
      kind: card.kind,
      x: card.x,
      y: card.y,
      w: card.w,
      h: card.h,
    };
    if (card.kind !== "question") {
      return { ...base, questionId: null, content: contentOf(card), overrides: {}, wiring: [] };
    }
    const hidden =
      stored?.kind === "question" && stored.questionId !== null && !visible.has(stored.questionId);
    if (hidden && stored) {
      // Kept whole: every filter its wires name is kept asking what it asked
      // (`requireStoredFilters`), so each wire stays the one that was judged.
      return {
        ...base,
        questionId: stored.questionId,
        content: {},
        overrides: stored.overrides,
        wiring: stored.wiring,
      };
    }
    const shown = visible.get(card.questionId);
    // That one the saver may see is in the trash is theirs to be told, as its own reason (not a
    // conflict, which the editor takes as someone else's save).
    const why = trashed.get(card.questionId);
    if (!shown && why !== undefined) {
      throw new NoviError("invalid-request", `${why} Take its card off the dashboard to save it.`);
    }
    if (!shown) {
      throw new NoviError(
        "forbidden",
        "A card shows a question you do not have access to, or one in the trash.",
      );
    }
    if (shown.row.dashboardId !== null && shown.row.dashboardId !== id) {
      throw new NoviError(
        "invalid-request",
        "A card shows a question that belongs to another dashboard.",
      );
    }
    return {
      ...base,
      questionId: card.questionId,
      content: {},
      overrides: card.overrides ?? {},
      wiring: card.wiring ?? [],
    };
  });

  // The document as it will be stored, hidden cards' wiring included, holds together.
  checkDashboardWires(
    parameterIds,
    rows.map((card) => card.wiring ?? []),
  );
  await checkWiring(services, checker, filters, rows, visible, storedById, owned);
  return { rows, owned, storedCards, restoring, now };
}

/**
 * Refuses a save, by a subject that changes only what it sees (an agent),
 * that changes a card whose question it may not see in anything but its
 * place (its tab and its box): its kind, its question, its overrides, its
 * wiring, its content, or its being there. Taking it off, or putting
 * another card under its id, would change what everyone sees there, and
 * send a question of the dashboard's own it shows to the trash. Decided in
 * the save's transaction on the rows as the save will store them, against
 * the cards read at the revision it holds.
 */
async function requireUnseenCardsKept(
  tx: Executor,
  decide: AccessChecker,
  storedCards: readonly CardRow[],
  rows: readonly (typeof dashboardCards.$inferInsert)[],
): Promise<void> {
  const saved = new Map(rows.map((card) => [card.id, card]));
  const what = (card: {
    kind: string;
    questionId?: string | null;
    overrides?: unknown;
    wiring?: unknown;
    content?: unknown;
  }) =>
    JSON.stringify([
      card.kind,
      card.questionId ?? null,
      card.overrides ?? {},
      card.wiring ?? [],
      card.content ?? {},
    ]);
  const changed = storedCards.filter((card) => {
    const row = saved.get(card.id);
    return card.questionId !== null && (row === undefined || what(row) !== what(card));
  });
  if (changed.length === 0) return;
  const shown = await tx
    .select()
    .from(questions)
    .where(inIds(questions.id, [...new Set(changed.flatMap((card) => card.questionId ?? []))]));
  const seen = new Set<string>();
  for (const question of shown) {
    if (await canSeeQuestion({ db: tx }, decide, question)) seen.add(question.id);
  }
  if (changed.every((card) => card.questionId !== null && seen.has(card.questionId))) return;
  throw new NoviError(
    "forbidden",
    "An agent changes only what it may see, and this changes or takes off a card whose question its token may not read.",
  );
}

/**
 * Decides whether `document` could be saved, as saving it would, and saves
 * nothing: over the dashboard `target.id` (which the subject must be able
 * to change, at whatever revision), or as a new one in
 * `target.collectionId`. An agent's dashboard draft is checked so.
 */
export async function checkDashboardSave(
  services: Services,
  checker: AccessChecker,
  target: DashboardTarget,
  document: Omit<DashboardDocument, "revision">,
): Promise<void> {
  if ("id" in target) {
    const current = await loadDashboard(services.db, checker, target.id);
    requireAction(await dashboardFacts(checker, current), "edit");
    await prepareSave(services, checker, target.id, current, {
      ...document,
      revision: current.revision,
    });
    return;
  }
  await requireWritableCollection(checker, target.collectionId);
  await prepareSave(services, checker, newId(services.clock.now().getTime()), null, {
    ...document,
    revision: 1,
  });
}

/**
 * Saves the whole document. A question card whose stored question the
 * saver may not see keeps its question, overrides, and wiring; only its
 * place changes, or it is removed. A new or changed question card must
 * show a live question the saver may see, from a collection or belonging
 * to this dashboard.
 *
 * The questions that belong to the dashboard are part of its document:
 * the save makes, changes, and trashes them in its own transaction, so a
 * draft discarded is discarded whole. A question it makes or whose query
 * it changes is authorized as a query the saver composed; one listed with
 * a stale revision is refused with `conflict`. Only a question that
 * belonged to the dashboard at the revision read, and that the save takes
 * off every card, goes to the trash.
 *
 * Wiring is part of a query: each wire that is new or changed (another
 * question, filter, target, or filter type than stored, or on a question
 * whose query the save makes or changes) must fit the card's question as
 * it is now and is authorized as a query the saver composed
 * (`authorizeWire`). Wires kept as they were are not judged again; one
 * that no longer fits fails its card when its filter has a value.
 */
export async function saveDashboard(
  services: Services,
  checker: AccessChecker,
  actor: Actor & { subject: UserSubject },
  id: string,
  document: DashboardDocument,
  options: { draft?: DraftSave | undefined; within?: WithinChange; restoring?: boolean } = {},
): Promise<Dashboard> {
  const row = await savePrepared(
    services.db,
    id,
    options.draft,
    async () => {
      const current = await loadDashboard(services.db, checker, id);
      await requireCurrent(checker, current, document.revision, "edit");
      return prepareSave(services, checker, id, current, document, options.restoring);
    },
    async (tx, prepared) => {
      const { rows, owned, storedCards, now } = prepared;
      // Decided again on the dashboard's place as this transaction sees it.
      const decide = accessFor({ db: tx }, checker.subject);
      await requireCurrent(decide, await lockDashboard(tx, id), document.revision, "edit");
      if (decide.changesOnlyWhatItSees) {
        await requireUnseenCardsKept(tx, decide, storedCards, rows);
      }
      const [updated] = await tx
        .update(dashboards)
        .set({
          name: document.name,
          sortKey: nameSortKey(document.name),
          description: document.description,
          parameters: document.parameters,
          revision: sql`${dashboards.revision} + 1`,
          updatedBy: actor.subject.userId,
          updatedAt: now,
        })
        .where(and(eq(dashboards.id, id), eq(dashboards.revision, document.revision)))
        .returning();
      if (!updated) throw new NoviError("conflict", STALE);

      await writeDocument(services, tx, actor, id, document, prepared);

      await writeDashboardRevision(services, tx, id, updated.revision, actor.subject.userId);
      await audit(services, tx, actor, {
        action: "dashboard.update",
        entityType: "dashboard",
        entityId: id,
        details: {
          revision: updated.revision,
          cards: rows.length,
          tabs: document.tabs.length,
          questions: owned.map((change) => change.input.id),
        },
      });
      await options.within?.(tx, { id, revision: updated.revision });
      return updated;
    },
  );
  return describeDashboard(services, accessFor(services, actor.subject), row);
}

/** What an insert gave a column of a row that is there already, for writing many rows at once. */
const given = (column: AnyColumn): SQL => sql`excluded.${sql.identifier(column.name)}`;

/**
 * Writes a dashboard's document in a save's transaction, after its row:
 * its own questions first (so the cards that show them can refer to
 * them), its tabs and cards (none another dashboard holds), and to the
 * trash its own questions that the cards read at the revision read showed
 * and no card shows now.
 */
async function writeDocument(
  services: Services,
  tx: Executor,
  actor: Actor & { subject: UserSubject },
  id: string,
  document: Pick<DashboardDocument, "cards" | "tabs">,
  prepared: PreparedSave,
): Promise<void> {
  const { storedCards, now } = prepared;
  // Its questions first, so the cards that show them can refer to them.
  await writeOwned(services, tx, actor, id, prepared);
  const rows = await withCharts(services, tx, prepared);
  await requireShownThere(tx, rows);

  const keepCards = document.cards.map((card) => card.id);
  await tx
    .delete(dashboardCards)
    .where(
      keepCards.length === 0
        ? eq(dashboardCards.dashboardId, id)
        : and(eq(dashboardCards.dashboardId, id), notInIds(dashboardCards.id, keepCards)),
    );
  const keepTabs = document.tabs.map((tab) => tab.id);
  await tx
    .delete(dashboardTabs)
    .where(
      keepTabs.length === 0
        ? eq(dashboardTabs.dashboardId, id)
        : and(eq(dashboardTabs.dashboardId, id), notInIds(dashboardTabs.id, keepTabs)),
    );
  // A tab or card is written only as this dashboard's: one another dashboard holds is not.
  if (document.tabs.length > 0) {
    const written = await tx
      .insert(dashboardTabs)
      .values(
        document.tabs.map((tab, position) => ({
          id: tab.id,
          dashboardId: id,
          name: tab.name,
          position,
        })),
      )
      .onConflictDoUpdate({
        target: dashboardTabs.id,
        set: { name: given(dashboardTabs.name), position: given(dashboardTabs.position) },
        setWhere: eq(dashboardTabs.dashboardId, id),
      })
      .returning({ id: dashboardTabs.id });
    if (written.length < document.tabs.length) throw new NoviError("conflict", PART_TAKEN);
  }
  if (rows.length > 0) {
    const written = await tx
      .insert(dashboardCards)
      .values(rows)
      .onConflictDoUpdate({
        target: dashboardCards.id,
        setWhere: eq(dashboardCards.dashboardId, id),
        set: {
          tabId: given(dashboardCards.tabId),
          kind: given(dashboardCards.kind),
          questionId: given(dashboardCards.questionId),
          x: given(dashboardCards.x),
          y: given(dashboardCards.y),
          w: given(dashboardCards.w),
          h: given(dashboardCards.h),
          content: given(dashboardCards.content),
          overrides: given(dashboardCards.overrides),
          wiring: given(dashboardCards.wiring),
        },
      })
      .returning({ id: dashboardCards.id });
    if (written.length < rows.length) throw new NoviError("conflict", PART_TAKEN);
  }

  // Its questions that the cards read at the revision read showed, and that no card shows now.
  const before = new Set(storedCards.flatMap((card) => (card.questionId ? [card.questionId] : [])));
  const after = new Set(rows.flatMap((card) => (card.questionId ? [card.questionId] : [])));
  const removed = [...before].filter((questionId) => !after.has(questionId));
  if (removed.length > 0) {
    const trashed = await tx
      .update(questions)
      .set({
        archivedAt: now,
        archivedBy: actor.subject.userId,
        revision: sql`${questions.revision} + 1`,
        updatedBy: actor.subject.userId,
        updatedAt: now,
      })
      .where(
        and(
          eq(questions.dashboardId, id),
          isNull(questions.archivedAt),
          inIds(questions.id, removed),
        ),
      )
      .returning();
    for (const question of trashed) {
      await writeQuestionRevision(services, tx, question, actor.subject.userId);
      await audit(services, tx, actor, {
        action: "question.trash",
        entityType: "question",
        entityId: question.id,
        details: { dashboardId: id },
      });
    }
  }
}

/**
 * Refuses cards that show a question deleted for good since the save read
 * it: the save holds the collection tree's lock, which a deletion takes
 * alone, so what it finds here stays.
 */
async function requireShownThere(
  tx: Executor,
  rows: readonly { questionId?: string | null }[],
): Promise<void> {
  const shown = [...new Set(rows.flatMap((row) => (row.questionId ? [row.questionId] : [])))];
  if (shown.length === 0) return;
  const there = await tx
    .select({ id: questions.id })
    .from(questions)
    .where(inIds(questions.id, shown));
  if (there.length === shown.length) return;
  throw new NoviError(
    "conflict",
    "A question on this dashboard was deleted while you were editing. Reload it, then make your changes again.",
  );
}

/**
 * The save's cards, each chart of a card's own checked against the question
 * it draws, as the save leaves that one (`chartToSave`). One the dashboard
 * already had on a card of that question is not chosen now, nor is what the
 * question's own chart holds.
 */
async function withCharts(
  services: Services,
  tx: Executor,
  { rows, storedCards, restoring }: PreparedSave,
): Promise<PreparedSave["rows"]> {
  if (restoring) return rows;
  const had = (questionId: string) =>
    storedCards.flatMap((card) =>
      card.questionId === questionId && card.overrides.visualization
        ? [card.overrides.visualization]
        : [],
    );
  const given = rows.flatMap(({ questionId, overrides }) => {
    const chart = overrides?.visualization;
    if (!questionId || !chart) return [];
    return had(questionId).some((each) => sameJson(each, chart)) ? [] : [questionId];
  });
  if (given.length === 0) return rows;
  const drawn = await tx
    .select()
    .from(questions)
    .where(inIds(questions.id, [...new Set(given)]));
  const byId = new Map(drawn.map((question) => [question.id, question]));
  const checked: PreparedSave["rows"] = [];
  for (const card of rows) {
    const chart = card.overrides?.visualization;
    const question = byId.get(card.questionId ?? "");
    if (!chart || !question) {
      checked.push(card);
      continue;
    }
    const held = new Set(
      [question.visualization, ...had(question.id)].flatMap(({ settings }) => [
        ...settingTexts(settings),
      ]),
    );
    const visualization = await chartToSave(services, question, chart, held);
    checked.push({ ...card, overrides: { ...card.overrides, visualization } });
  }
  return checked;
}

/**
 * Makes and changes the dashboard's questions a save brings, in its
 * transaction: each changed one locked and checked against the revision
 * read, written with a new revision and its snapshot.
 */
async function writeOwned(
  services: Services,
  tx: Executor,
  actor: Actor & { subject: UserSubject },
  dashboardId: string,
  { owned, restoring, now }: PreparedSave,
): Promise<void> {
  const userId = actor.subject.userId;
  for (const change of owned) {
    const { input } = change;
    if (change.made) {
      const [made] = await tx
        .insert(questions)
        .values({
          id: input.id,
          collectionId: null,
          dashboardId,
          name: input.name,
          sortKey: nameSortKey(input.name),
          description: input.description,
          datasourceId: input.query.datasourceId,
          queryType: input.query.type,
          query: input.query,
          ...(change.reads ?? {}),
          ...change.made,
          revision: 1,
          createdBy: userId,
          updatedBy: userId,
          createdAt: now,
          updatedAt: now,
        })
        .onConflictDoNothing({ target: questions.id })
        .returning();
      if (!made) throw ownIdTaken(input.name);
      await writeQuestionRevision(services, tx, made, userId);
      await audit(services, tx, actor, {
        action: "question.create",
        entityType: "question",
        entityId: input.id,
        details: { queryType: input.query.type, dashboardId },
      });
      continue;
    }
    const [locked] = await tx
      .select()
      .from(questions)
      .where(and(eq(questions.id, input.id), eq(questions.dashboardId, dashboardId)))
      .for("update");
    // Nothing changes a question in the trash, so one coming back takes what is sent. What was
    // decided of a changed query was decided of the revision read before.
    if (
      !locked ||
      (locked.archivedAt === null && locked.revision !== input.revision) ||
      (change.queryChanged && locked.revision !== change.stored?.revision)
    ) {
      throw new NoviError(
        "conflict",
        `Someone changed the question “${input.name}” since you opened the dashboard. Reload it to see their changes, then make yours again.`,
      );
    }
    const resultColumns = change.queryChanged
      ? await columnsForSave(
          tx,
          services.engines,
          locked,
          change.resultColumns,
          input.query,
          change.lost,
        )
      : locked.resultColumns;
    const [changed] = await tx
      .update(questions)
      .set({
        name: input.name,
        sortKey: nameSortKey(input.name),
        description: input.description,
        datasourceId: input.query.datasourceId,
        queryType: input.query.type,
        query: input.query,
        ...(change.reads ?? {}),
        visualization: restoring
          ? input.visualization
          : await chartToSave(
              services,
              { id: input.id, name: input.name, query: input.query, resultColumns },
              input.visualization,
              settingTexts(locked.visualization.settings),
            ),
        resultColumns,
        archivedAt: null,
        archivedBy: null,
        revision: sql`${questions.revision} + 1`,
        updatedBy: userId,
        updatedAt: now,
      })
      .where(and(eq(questions.id, input.id), eq(questions.dashboardId, dashboardId)))
      .returning();
    await writeQuestionRevision(services, tx, changed!, userId);
    await audit(services, tx, actor, {
      action: "question.update",
      entityType: "question",
      entityId: input.id,
      details: { revision: changed!.revision, dashboardId },
    });
  }
}

/**
 * Refuses unless the dashboard is at `revision` and the subject may take
 * `action` on it. Someone who may not change it is told so before anything
 * of its state.
 */
async function requireCurrent(
  checker: AccessChecker,
  row: Pick<DashboardRow, "collectionId" | "archivedAt" | "revision">,
  revision: number | null,
  action: ContentAction,
): Promise<ContentFacts> {
  const facts = await dashboardFacts(checker, row);
  if (!contentAllows(facts.level, "edit")) requireAction(facts, action);
  if (revision !== null && row.revision !== revision) throw new NoviError("conflict", STALE);
  requireAction(facts, action);
  return facts;
}

/** A dashboard's row, locked for the rest of the transaction. */
async function lockDashboard(tx: Executor, id: string): Promise<DashboardRow> {
  const [row] = await tx.select().from(dashboards).where(eq(dashboards.id, id)).for("update");
  if (!row) throw unseen("dashboard");
  return row;
}

/**
 * Runs one change to a dashboard's place or trash state in its own
 * transaction: the collection tree's shared lock, the dashboard's row
 * locked against the revision the client read (a null one decides on it
 * as it is, for a move's account, which writes nothing), and the action
 * decided as the transaction sees it. The change raises the revision.
 */
async function changeDashboard(
  services: Services,
  checker: AccessChecker,
  actor: Actor & { subject: UserSubject },
  id: string,
  revision: number | null,
  action: ContentAction,
  change: (
    tx: Executor,
    decide: AccessChecker,
    current: PlacedDashboard,
    facts: ContentFacts,
  ) => Promise<Partial<typeof dashboards.$inferInsert>>,
  mode: ChangeMode = "change",
): Promise<ChangedDashboard> {
  const placed = await changeOrDecide(services.db, mode, "shared", async (tx) => {
    // Only where it is: one whose documents this version cannot read can still be put away.
    const read = tx.select(placeColumns).from(dashboards).where(eq(dashboards.id, id));
    const [current] = mode === "decide" ? await read : await read.for("update");
    if (!current) throw unseen("dashboard");
    const decide = accessFor({ db: tx }, checker.subject);
    const facts = await requireCurrent(decide, current, revision, action);
    const set = await change(tx, decide, current, facts);
    const [updated] = await tx
      .update(dashboards)
      .set({
        ...set,
        revision: sql`${dashboards.revision} + 1`,
        updatedBy: actor.subject.userId,
        updatedAt: services.clock.now(),
      })
      .where(eq(dashboards.id, id))
      .returning(placeColumns);
    await writePlacedRevision(services, tx, "dashboard", updated!, actor.subject.userId);
    return updated!;
  });
  const after = accessFor(services, actor.subject);
  try {
    const [row] = await services.db.select().from(dashboards).where(eq(dashboards.id, id));
    return await describeDashboard(services, after, row!);
  } catch (error) {
    if (!isUnreadableDocument(error)) throw error;
    const facts = await dashboardFacts(after, placed);
    return {
      outline: true,
      id: placed.id,
      name: placed.name,
      collectionId: placed.collectionId,
      revision: placed.revision,
      archived: isTrashed(facts.trash),
      actions: actionsOf(facts),
    };
  }
}

/**
 * Moves a dashboard, with its own questions, to a collection, and the
 * questions its cards show that are named with it, each decided as its
 * own move is (`moveQuestionIn`): all in one transaction, so all of it
 * moves or none. Where it is already, only the named questions move.
 */
export function moveDashboard(
  services: Services,
  checker: AccessChecker,
  actor: Actor & { subject: UserSubject },
  id: string,
  input: {
    revision: number | null;
    collectionId: string;
    questions?: readonly { id: string; revision: number }[] | undefined;
  },
  options: { decideOnly?: boolean } = {},
): Promise<ChangedDashboard> {
  const { collectionId } = input;
  const along = input.questions ?? [];
  if (new Set(along.map((question) => question.id)).size !== along.length) {
    throw new NoviError("invalid-request", "A question is named twice to move with the dashboard.");
  }
  return changeDashboard(
    services,
    checker,
    actor,
    id,
    input.revision,
    "move",
    async (tx, decide, current, facts) => {
      await requireWritableCollection(decide, collectionId);
      requireMove(
        facts,
        await makingOf(tx, decide, "dashboard", id, current.collectionId),
        await intoOf(decide, collectionId),
      );
      if (options.decideOnly) throw new Decided();
      for (const question of along) {
        // Only a question one of its cards shows goes with it; each is decided as its own move.
        const [shown] = await tx
          .select({ id: dashboardCards.id })
          .from(dashboardCards)
          .where(
            and(eq(dashboardCards.dashboardId, id), eq(dashboardCards.questionId, question.id)),
          )
          .limit(1);
        if (!shown) {
          throw new NoviError(
            "invalid-request",
            "A question named to move with the dashboard is not on one of its cards.",
          );
        }
        await moveQuestionIn(tx, services, checker, actor, question.id, {
          revision: question.revision,
          collectionId,
        });
      }
      await audit(services, tx, actor, {
        action: "dashboard.move",
        entityType: "dashboard",
        entityId: id,
        details: { from: current.collectionId, to: collectionId },
      });
      return { collectionId };
    },
    options.decideOnly ? "decide" : "change",
  );
}

export function setDashboardTrashed(
  services: Services,
  checker: AccessChecker,
  actor: Actor & { subject: UserSubject },
  id: string,
  revision: number,
  trashed: boolean,
): Promise<ChangedDashboard> {
  return changeDashboard(
    services,
    checker,
    actor,
    id,
    revision,
    trashed ? "trash" : "restore",
    async (tx) => {
      await audit(services, tx, actor, {
        action: trashed ? "dashboard.trash" : "dashboard.restore",
        entityType: "dashboard",
        entityId: id,
      });
      return trashed
        ? { archivedAt: services.clock.now(), archivedBy: actor.subject.userId }
        : { archivedAt: null, archivedBy: null };
    },
  );
}
