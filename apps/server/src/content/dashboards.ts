import {
  type Card,
  type CardInput,
  type CardQuestion,
  type Dashboard,
  type DashboardDocument,
  type Json,
  NoviError,
  newId,
  type PersonSummary,
} from "@novi/core";
import { and, asc, eq, inArray, isNull, notInArray, sql } from "drizzle-orm";
import { actionsOf, type ContentAction, isTrashed, requireAction } from "../access/actions.ts";
import { type AccessChecker, accessFor, contentAllows, refusal } from "../access/checker.ts";
import { authorizeWire } from "../access/query-access.ts";
import type { Executor } from "../db/database.ts";
import {
  dashboardCards,
  dashboards,
  dashboardTabs,
  questions,
  revisions,
  users,
} from "../db/schema.ts";
import type { UserSubject } from "../identity/subject.ts";
import { targetKey } from "../pipeline/parameters.ts";
import { audit } from "../services/audit.ts";
import type { Actor, Services } from "../services.ts";
import { lockCollectionTree, requireWritableCollection } from "./collections.ts";
import { type QuestionRow, recordView } from "./items.ts";
import { dashboardFacts } from "./placement.ts";
import { canSeeQuestion } from "./questions.ts";

/**
 * Dashboards, read and saved as one document: tabs, cards on a 24-column
 * grid, parameters, and each question card's wiring. Seeing one needs
 * `view` on its collection; each card's question is then judged as itself,
 * and one the person may not see becomes a placeholder with nothing of the
 * question in it.
 */

const NOT_FOUND = "There is no such dashboard.";
const STALE =
  "Someone saved this dashboard since you opened it. Reload it to see their changes, then make yours again.";

type DashboardRow = typeof dashboards.$inferSelect;
type CardRow = typeof dashboardCards.$inferSelect;

async function loadDashboard(executor: Executor, id: string): Promise<DashboardRow> {
  const [row] = await executor.select().from(dashboards).where(eq(dashboards.id, id));
  if (!row) throw new NoviError("not-found", NOT_FOUND);
  return row;
}

async function person(executor: Executor, id: string | null): Promise<PersonSummary | null> {
  if (id === null) return null;
  const [row] = await executor
    .select({ id: users.id, name: users.name })
    .from(users)
    .where(eq(users.id, id));
  return row ?? null;
}

/** Which of these questions the subject may see on the dashboard (live ones only). */
async function visibleQuestions(
  services: Pick<Services, "db">,
  checker: AccessChecker,
  ids: readonly string[],
): Promise<Map<string, { row: QuestionRow; canEdit: boolean }>> {
  const visible = new Map<string, { row: QuestionRow; canEdit: boolean }>();
  if (ids.length === 0) return visible;
  const rows = await services.db
    .select()
    .from(questions)
    .where(inArray(questions.id, [...new Set(ids)]));
  for (const row of rows) {
    if (row.archivedAt !== null) continue;
    if (!(await canSeeQuestion(services, checker, row))) continue;
    visible.set(row.id, { row, canEdit: (await checker.questionContentLevel(row)) === "edit" });
  }
  return visible;
}

function layoutOf(card: CardRow) {
  return { id: card.id, tabId: card.tabId, x: card.x, y: card.y, w: card.w, h: card.h };
}

function describeCard(
  card: CardRow,
  dashboardId: string,
  visible: Map<string, { row: QuestionRow; canEdit: boolean }>,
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
  const shown = card.questionId ? visible.get(card.questionId) : undefined;
  if (!shown) {
    const unavailable: CardQuestion = { available: false };
    return {
      ...layout,
      kind: "question",
      questionId: card.questionId ?? "",
      question: unavailable,
      overrides: {},
      wiring: [],
    };
  }
  const { row, canEdit } = shown;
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
      resultColumns: row.resultColumns,
      ownedByDashboard: row.dashboardId === dashboardId,
      canEdit,
    },
    overrides: card.overrides,
    wiring: card.wiring,
  };
}

/** The dashboard document as the subject may see it. */
export async function describeDashboard(
  services: Pick<Services, "db">,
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
  const visible = await visibleQuestions(
    services,
    checker,
    cards.flatMap((card) => (card.questionId ? [card.questionId] : [])),
  );
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    collectionId: row.collectionId,
    parameters: row.parameters,
    tabs,
    cards: cards.map((card) => describeCard(card, row.id, visible)),
    revision: row.revision,
    archived: isTrashed(facts.trash),
    createdBy: await person(services.db, row.createdBy),
    updatedBy: await person(services.db, row.updatedBy),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    actions: actionsOf(facts),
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
): Promise<Dashboard> {
  const row = await loadDashboard(services.db, id);
  await requireLevel(checker, row, "view");
  await recordView(services, services.db, subject.userId, "dashboard", id);
  return describeDashboard(services, checker, row);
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
  const row = await services.db.transaction(async (tx) => {
    await lockCollectionTree(tx, "shared");
    await requireWritableCollection(accessFor({ db: tx }, checker.subject), input.collectionId);
    const [inserted] = await tx
      .insert(dashboards)
      .values({
        id,
        collectionId: input.collectionId,
        name: input.name,
        description: input.description ?? null,
        parameters: [],
        revision: 1,
        createdBy: actor.subject.userId,
        updatedBy: actor.subject.userId,
        createdAt: now,
        updatedAt: now,
      })
      .returning();
    await writeRevision(
      services,
      tx,
      id,
      1,
      { name: input.name, tabs: [], cards: [], parameters: [] },
      actor.subject.userId,
    );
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

async function writeRevision(
  services: Pick<Services, "clock">,
  executor: Executor,
  dashboardId: string,
  revision: number,
  snapshot: Json,
  userId: string,
): Promise<void> {
  await executor.insert(revisions).values({
    id: newId(services.clock.now().getTime()),
    entityType: "dashboard",
    entityId: dashboardId,
    revision,
    snapshot,
    createdBy: userId,
    createdAt: services.clock.now(),
  });
}

/** Checks a document's own consistency: ids, tabs, parameters, and wiring. */
function checkDocument(document: DashboardDocument): void {
  const invalid = (message: string) => new NoviError("invalid-request", message);
  const tabIds = new Set(document.tabs.map((tab) => tab.id));
  if (tabIds.size !== document.tabs.length) throw invalid("Two tabs have the same id.");
  const cardIds = new Set(document.cards.map((card) => card.id));
  if (cardIds.size !== document.cards.length) throw invalid("Two cards have the same id.");
  for (const id of cardIds) if (tabIds.has(id)) throw invalid("A card and a tab have the same id.");
  for (const card of document.cards) {
    if (card.x + card.w > 24) throw invalid("A card reaches past the 24th column.");
    if (
      document.tabs.length === 0
        ? card.tabId !== null
        : card.tabId === null || !tabIds.has(card.tabId)
    ) {
      throw invalid(
        document.tabs.length === 0
          ? "A card names a tab, but the dashboard has none."
          : "Every card must be on one of the dashboard's tabs.",
      );
    }
  }
  const parameterIds = new Set(document.parameters.map((parameter) => parameter.id));
  if (parameterIds.size !== document.parameters.length)
    throw invalid("Two filters have the same id.");
  const slugs = new Set(document.parameters.map((parameter) => parameter.slug));
  if (slugs.size !== document.parameters.length)
    throw invalid("Two filters have the same name in the address.");
  for (const card of document.cards) {
    if (card.kind !== "question") continue;
    for (const wire of card.wiring ?? []) {
      if (!parameterIds.has(wire.parameterId)) {
        throw invalid("A card is wired to a filter the dashboard does not have.");
      }
    }
  }
}

/** Refuses a save whose new or changed wires the saver may not make; see `saveDashboard`. */
async function checkWiring(
  services: Services,
  checker: AccessChecker,
  current: DashboardRow,
  document: DashboardDocument,
  rows: readonly (typeof dashboardCards.$inferInsert)[],
  visible: ReadonlyMap<string, { row: QuestionRow }>,
  storedById: ReadonlyMap<string, CardRow>,
): Promise<void> {
  const parameters = new Map(document.parameters.map((parameter) => [parameter.id, parameter]));
  const storedTypes = new Map(
    current.parameters.map((parameter) => [parameter.id, parameter.type]),
  );
  for (const card of rows) {
    if (card.kind !== "question" || card.questionId === null || card.questionId === undefined)
      continue;
    const stored = storedById.get(card.id);
    const sameQuestion = stored?.kind === "question" && stored.questionId === card.questionId;
    // A card the saver may not see keeps its stored wiring, which is not theirs to judge.
    const question = visible.get(card.questionId);
    if (!question) continue;
    const kept = new Set(
      sameQuestion
        ? stored.wiring.map((wire) => JSON.stringify([wire.parameterId, targetKey(wire.target)]))
        : [],
    );
    for (const wire of card.wiring ?? []) {
      const parameter = parameters.get(wire.parameterId);
      if (!parameter) continue;
      const unchanged =
        kept.has(JSON.stringify([wire.parameterId, targetKey(wire.target)])) &&
        storedTypes.get(parameter.id) === parameter.type;
      if (unchanged) continue;
      await authorizeWire(services, checker, question.row.query, parameter, wire.target);
    }
  }
}

/** A card as stored: what text, heading, and link cards show in `content`. */
function contentOf(card: CardInput): CardRow["content"] {
  if (card.kind === "text" || card.kind === "heading") return { text: card.text };
  if (card.kind === "link")
    return card.title === undefined ? { url: card.url } : { url: card.url, title: card.title };
  return {};
}

/**
 * Saves the whole document. A question card whose stored question the
 * saver may not see keeps its question, overrides, and wiring; only its
 * place changes, or it is removed. A new or changed question card must
 * show a live question the saver may see, from a collection or owned by
 * this dashboard. Questions owned by the dashboard that no card shows any
 * more go to the trash.
 *
 * Wiring is part of a query: each wire that is new or changed (another
 * question, filter, target, or filter type than stored) must fit the card's
 * question as it is now and is authorized as a query the saver composed
 * (`authorizeWire`). Wires kept as they were are not judged again; one
 * that no longer fits fails its card when its filter has a value.
 */
export async function saveDashboard(
  services: Services,
  checker: AccessChecker,
  actor: Actor & { subject: UserSubject },
  id: string,
  document: DashboardDocument,
): Promise<Dashboard> {
  const current = await loadDashboard(services.db, id);
  await requireCurrent(checker, current, document.revision, "edit");
  checkDocument(document);

  const storedCards = await services.db
    .select()
    .from(dashboardCards)
    .where(eq(dashboardCards.dashboardId, id));
  const storedById = new Map(storedCards.map((card) => [card.id, card]));
  const ids = [...document.tabs.map((tab) => tab.id), ...document.cards.map((card) => card.id)];
  const elsewhere = await services.db
    .select({ id: dashboardCards.id })
    .from(dashboardCards)
    .where(and(inArray(dashboardCards.id, ids), sql`${dashboardCards.dashboardId} <> ${id}`))
    .union(
      services.db
        .select({ id: dashboardTabs.id })
        .from(dashboardTabs)
        .where(and(inArray(dashboardTabs.id, ids), sql`${dashboardTabs.dashboardId} <> ${id}`)),
    );
  if (elsewhere.length > 0) {
    throw new NoviError(
      "invalid-request",
      "A card or tab id belongs to another dashboard. Make new ids for new parts.",
    );
  }

  const questionIds = [
    ...document.cards.flatMap((card) => (card.kind === "question" ? [card.questionId] : [])),
    ...storedCards.flatMap((card) => (card.questionId ? [card.questionId] : [])),
  ];
  const visible = await visibleQuestions(services, checker, questionIds);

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
      return {
        ...base,
        questionId: stored.questionId,
        content: {},
        overrides: stored.overrides,
        wiring: stored.wiring,
      };
    }
    const shown = visible.get(card.questionId);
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

  await checkWiring(services, checker, current, document, rows, visible, storedById);

  const row = await services.db.transaction(async (tx) => {
    // Decided again on the dashboard's place as this transaction sees it.
    await lockCollectionTree(tx, "shared");
    await requireCurrent(
      accessFor({ db: tx }, checker.subject),
      await lockDashboard(tx, id),
      document.revision,
      "edit",
    );
    const [updated] = await tx
      .update(dashboards)
      .set({
        name: document.name,
        description: document.description,
        parameters: document.parameters,
        revision: sql`${dashboards.revision} + 1`,
        updatedBy: actor.subject.userId,
        updatedAt: services.clock.now(),
      })
      .where(and(eq(dashboards.id, id), eq(dashboards.revision, document.revision)))
      .returning();
    if (!updated) throw new NoviError("conflict", STALE);

    const keepCards = document.cards.map((card) => card.id);
    await tx
      .delete(dashboardCards)
      .where(
        keepCards.length === 0
          ? eq(dashboardCards.dashboardId, id)
          : and(eq(dashboardCards.dashboardId, id), notInArray(dashboardCards.id, keepCards)),
      );
    const keepTabs = document.tabs.map((tab) => tab.id);
    await tx
      .delete(dashboardTabs)
      .where(
        keepTabs.length === 0
          ? eq(dashboardTabs.dashboardId, id)
          : and(eq(dashboardTabs.dashboardId, id), notInArray(dashboardTabs.id, keepTabs)),
      );
    for (const [position, tab] of document.tabs.entries()) {
      await tx
        .insert(dashboardTabs)
        .values({ id: tab.id, dashboardId: id, name: tab.name, position })
        .onConflictDoUpdate({ target: dashboardTabs.id, set: { name: tab.name, position } });
    }
    for (const card of rows) {
      await tx
        .insert(dashboardCards)
        .values(card)
        .onConflictDoUpdate({
          target: dashboardCards.id,
          set: {
            tabId: card.tabId,
            kind: card.kind,
            questionId: card.questionId,
            x: card.x,
            y: card.y,
            w: card.w,
            h: card.h,
            content: card.content,
            overrides: card.overrides,
            wiring: card.wiring,
          },
        });
    }

    // Questions made on this dashboard go to the trash when no card shows them any more.
    const shownIds = rows.flatMap((card) => (card.questionId ? [card.questionId] : []));
    await tx
      .update(questions)
      .set({ archivedAt: services.clock.now(), archivedBy: actor.subject.userId })
      .where(
        and(
          eq(questions.dashboardId, id),
          isNull(questions.archivedAt),
          ...(shownIds.length > 0 ? [notInArray(questions.id, shownIds)] : []),
        ),
      );

    await writeRevision(
      services,
      tx,
      id,
      updated.revision,
      JSON.parse(JSON.stringify({ ...document, revision: updated.revision, cards: rows })) as Json,
      actor.subject.userId,
    );
    await audit(services, tx, actor, {
      action: "dashboard.update",
      entityType: "dashboard",
      entityId: id,
      details: { revision: updated.revision, cards: rows.length, tabs: document.tabs.length },
    });
    return updated;
  });
  return describeDashboard(services, accessFor(services, actor.subject), row);
}

/**
 * Refuses unless the dashboard is at `revision` and the subject may take
 * `action` on it. Someone who may not change it is told so before anything
 * of its state.
 */
async function requireCurrent(
  checker: AccessChecker,
  row: DashboardRow,
  revision: number,
  action: ContentAction,
): Promise<void> {
  const facts = await dashboardFacts(checker, row);
  if (!contentAllows(facts.level, "edit")) requireAction(facts, action);
  if (row.revision !== revision) throw new NoviError("conflict", STALE);
  requireAction(facts, action);
}

/** A dashboard's row, locked for the rest of the transaction. */
async function lockDashboard(tx: Executor, id: string): Promise<DashboardRow> {
  const [row] = await tx.select().from(dashboards).where(eq(dashboards.id, id)).for("update");
  if (!row) throw new NoviError("not-found", NOT_FOUND);
  return row;
}

/**
 * Runs one change to a dashboard's place or trash state in its own
 * transaction: the collection tree's shared lock, the dashboard's row
 * locked against the revision the client read, and the action decided as
 * the transaction sees it. The change raises the revision.
 */
async function changeDashboard(
  services: Services,
  checker: AccessChecker,
  actor: Actor & { subject: UserSubject },
  id: string,
  revision: number,
  action: ContentAction,
  change: (
    tx: Executor,
    decide: AccessChecker,
    current: DashboardRow,
  ) => Promise<Partial<typeof dashboards.$inferInsert>>,
): Promise<Dashboard> {
  const row = await services.db.transaction(async (tx) => {
    await lockCollectionTree(tx, "shared");
    const current = await lockDashboard(tx, id);
    const decide = accessFor({ db: tx }, checker.subject);
    await requireCurrent(decide, current, revision, action);
    const set = await change(tx, decide, current);
    const [updated] = await tx
      .update(dashboards)
      .set({
        ...set,
        revision: sql`${dashboards.revision} + 1`,
        updatedBy: actor.subject.userId,
        updatedAt: services.clock.now(),
      })
      .where(eq(dashboards.id, id))
      .returning();
    return updated!;
  });
  return describeDashboard(services, accessFor(services, actor.subject), row);
}

export function moveDashboard(
  services: Services,
  checker: AccessChecker,
  actor: Actor & { subject: UserSubject },
  id: string,
  input: { revision: number; collectionId: string },
): Promise<Dashboard> {
  const { collectionId } = input;
  return changeDashboard(
    services,
    checker,
    actor,
    id,
    input.revision,
    "move",
    async (tx, decide, current) => {
      await requireWritableCollection(decide, collectionId);
      await audit(services, tx, actor, {
        action: "dashboard.move",
        entityType: "dashboard",
        entityId: id,
        details: { from: current.collectionId, to: collectionId },
      });
      return { collectionId };
    },
  );
}

export function setDashboardTrashed(
  services: Services,
  checker: AccessChecker,
  actor: Actor & { subject: UserSubject },
  id: string,
  revision: number,
  trashed: boolean,
): Promise<Dashboard> {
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
