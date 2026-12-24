import { type Dashboard, NoviError, nameSortKey, newId } from "@novi/core";
import { withQuestions } from "@novi/query";
import { and, asc, eq } from "drizzle-orm";
import { requireCopy } from "../access/actions.ts";
import { type AccessChecker, accessFor, contentAllows } from "../access/checker.ts";
import { inIds } from "../db/arrays.ts";
import type { Executor } from "../db/database.ts";
import { isUnreadableDocument } from "../db/documents.ts";
import { dashboardCards, dashboards, dashboardTabs, questions } from "../db/schema.ts";
import { treeChange } from "../db/transactions.ts";
import type { UserSubject } from "../identity/subject.ts";
import { audit } from "../services/audit.ts";
import type { Actor, Services } from "../services.ts";
import { describeDashboard, loadDashboard, requireDestination, STALE } from "./dashboards.ts";
import type { QuestionRow } from "./items.ts";
import { dashboardFacts } from "./placement.ts";
import { writeDashboardRevision, writeQuestionRevision } from "./revisions.ts";
import { newerVersion } from "./unreadable.ts";

/**
 * Copying a dashboard as it is saved: its layout, tabs, filters, wiring,
 * and the questions that belong to it, made as another dashboard in one
 * transaction. The copy is made of what is stored, not of what the person
 * may see: a card whose question they may not see is copied whole, stays
 * unavailable to them, and shows others what the first one shows them. So
 * nothing is authorized as a query the person composed, and every card is
 * decided when it runs, as on the dashboard copied. Public links,
 * subscriptions, history, and drafts are the first one's and stay there.
 */

/** The questions that belong to a dashboard and that its cards show, as `tx` sees them. */
async function ownQuestions(
  tx: Executor,
  dashboardId: string,
  shown: readonly string[],
): Promise<QuestionRow[]> {
  if (shown.length === 0) return [];
  return tx
    .select()
    .from(questions)
    .where(and(eq(questions.dashboardId, dashboardId), inIds(questions.id, shown)))
    .orderBy(asc(questions.id));
}

/**
 * What a copied question's row reads, naming the copies of the questions
 * copied with it. What its tables were worked out from holds for the copy
 * where each question read was at the revision copied; one that has changed
 * since is left named as it was, so the row stays due to be worked out
 * again (`content/reads.ts`).
 */
function copiedReads(
  row: QuestionRow,
  own: ReadonlyMap<string, QuestionRow>,
  copies: ReadonlyMap<string, string>,
): Pick<QuestionRow, "readsBasis" | "builtOn"> {
  return {
    builtOn: row.builtOn?.map((id) => copies.get(id) ?? id) ?? null,
    readsBasis:
      row.readsBasis === null
        ? null
        : {
            ...row.readsBasis,
            questions: row.readsBasis.questions.map((read) => {
              const copy = copies.get(read.id);
              return copy !== undefined && own.get(read.id)?.revision === read.revision
                ? { id: copy, revision: 1 }
                : read;
            }),
          },
  };
}

type DashboardRow = typeof dashboards.$inferSelect;

/** What the person chose for the copy. */
interface CopyInput {
  /** The revision of the dashboard they saw. */
  revision: number;
  name: string;
  /** Absent keeps the dashboard's own. */
  description?: string | null | undefined;
  collectionId: string;
}

/**
 * Makes a copy of the dashboard as saved at `input.revision`, all of it or
 * nothing, and answers with it. The person must be able to see the
 * dashboard (`requireCopy`) and to add to the collection the copy goes in;
 * whoever copied it is its maker.
 */
export async function copyDashboard(
  services: Services,
  checker: AccessChecker,
  actor: Actor & { subject: UserSubject },
  id: string,
  input: CopyInput,
): Promise<Dashboard> {
  try {
    const copy = await treeChange(services.db, "shared", async (tx) => {
      const decide = accessFor({ db: tx }, checker.subject);
      // A save of the dashboard, which writes its cards and questions too, waits for the copy.
      await tx
        .select({ id: dashboards.id })
        .from(dashboards)
        .where(eq(dashboards.id, id))
        .for("share");
      const source = await loadDashboard(tx, decide, id);
      const facts = await dashboardFacts(decide, source);
      // Someone who may not see it is told so before anything of its state.
      if (!contentAllows(facts.level, "view")) requireCopy(facts);
      if (source.revision !== input.revision) throw new NoviError("conflict", STALE);
      requireCopy(facts);
      await requireDestination(decide, input.collectionId);
      return writeCopy(services, tx, actor, source, input);
    });
    return await describeDashboard(services, accessFor(services, actor.subject), copy);
  } catch (error) {
    // A card's or a question's documents this version cannot read: it cannot be copied whole.
    if (isUnreadableDocument(error)) throw newerVersion("dashboard");
    throw error;
  }
}

/** Writes the copy of `source`, decided and held still by its caller, and returns its row. */
async function writeCopy(
  services: Services,
  tx: Executor,
  actor: Actor & { subject: UserSubject },
  source: DashboardRow,
  input: CopyInput,
): Promise<DashboardRow> {
  const userId = actor.subject.userId;
  const now = services.clock.now();
  const written = { createdBy: userId, updatedBy: userId, createdAt: now, updatedAt: now };
  const tabs = await tx
    .select()
    .from(dashboardTabs)
    .where(eq(dashboardTabs.dashboardId, source.id))
    .orderBy(asc(dashboardTabs.position));
  const cards = await tx
    .select()
    .from(dashboardCards)
    .where(eq(dashboardCards.dashboardId, source.id))
    .orderBy(asc(dashboardCards.y), asc(dashboardCards.x), asc(dashboardCards.id));
  const own = await ownQuestions(tx, source.id, [
    ...new Set(cards.flatMap((card) => (card.questionId === null ? [] : [card.questionId]))),
  ]);

  const id = newId(now.getTime());
  const idsFor = (rows: readonly { id: string }[]) =>
    new Map(rows.map((row) => [row.id, newId(now.getTime())]));
  const tabIds = idsFor(tabs);
  const cardIds = idsFor(cards);
  const questionIds = idsFor(own);
  // What a row of the first one names, as the copy names it: what was not copied stays itself.
  const inCopy = (ids: ReadonlyMap<string, string>, named: string) => ids.get(named) ?? named;

  const [copy] = await tx
    .insert(dashboards)
    .values({
      id,
      collectionId: input.collectionId,
      name: input.name,
      sortKey: nameSortKey(input.name),
      description: input.description === undefined ? source.description : input.description,
      // A filter's id is its document's own, so the wires that name it keep.
      parameters: source.parameters,
      revision: 1,
      ...written,
    })
    .returning();
  if (tabs.length > 0) {
    await tx
      .insert(dashboardTabs)
      .values(tabs.map((tab) => ({ ...tab, id: inCopy(tabIds, tab.id), dashboardId: id })));
  }
  // Every question is there before the cards that show it, and before any is recorded: one may
  // be built on another, and its depth is worked out from the rows there are.
  const ownById = new Map(own.map((question) => [question.id, question]));
  const copied =
    own.length === 0
      ? []
      : await tx
          .insert(questions)
          .values(
            own.map((question) => ({
              ...question,
              id: inCopy(questionIds, question.id),
              dashboardId: id,
              query: withQuestions(question.query, questionIds),
              ...copiedReads(question, ownById, questionIds),
              depth: null,
              revision: 1,
              ...written,
              archivedAt: null,
              archivedBy: null,
            })),
          )
          .returning();
  if (cards.length > 0) {
    await tx.insert(dashboardCards).values(
      cards.map((card) => ({
        ...card,
        id: inCopy(cardIds, card.id),
        dashboardId: id,
        tabId: card.tabId === null ? null : inCopy(tabIds, card.tabId),
        questionId: card.questionId === null ? null : inCopy(questionIds, card.questionId),
      })),
    );
  }

  for (const question of copied) {
    await writeQuestionRevision(services, tx, question, userId);
    await audit(services, tx, actor, {
      action: "question.create",
      entityType: "question",
      entityId: question.id,
      details: { queryType: question.queryType, dashboardId: id },
    });
  }
  await writeDashboardRevision(services, tx, id, 1, userId);
  await audit(services, tx, actor, {
    action: "dashboard.create",
    entityType: "dashboard",
    entityId: id,
    details: {
      collectionId: input.collectionId,
      copyOf: source.id,
      cards: cards.length,
      tabs: tabs.length,
      questions: copied.map((question) => question.id),
    },
  });
  return copy!;
}
