import { type CopiedDashboard, NoviError, nameSortKey, newId } from "@novi/core";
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
import {
  describeDashboard,
  loadDashboard,
  questionsInCopy,
  requireDestination,
  STALE,
} from "./dashboards.ts";
import type { QuestionRow } from "./items.ts";
import { dashboardFacts } from "./placement.ts";
import { canSeeQuestion } from "./questions.ts";
import { writeDashboardRevision, writeQuestionRevision } from "./revisions.ts";
import { newerVersion } from "./unreadable.ts";

/**
 * Copying a dashboard as it is saved: its layout, tabs, filters, wiring,
 * and the questions that belong to it, made as another dashboard in one
 * transaction.
 *
 * **A copy holds what its copier may see.** It goes where they choose, to
 * people the first one may be closed to, so a question that belongs to the
 * dashboard comes along only if they may run it as saved, decided as a run
 * of its card is. Otherwise someone who may open the dashboard and not the
 * data could hand a question to someone who may read the data and not open
 * the dashboard.
 *
 * **No question of a copy names a question of another dashboard.** One
 * built on a question of a dashboard that is not in the copy is not in it
 * either (`questionsInCopy`), so a copy is built on nothing of the first
 * one, which it could not say, and keeps no question there from being
 * deleted.
 *
 * The cards of a question that does not come along are left out. A card of
 * a question in a collection is copied whether or not they may see it: it
 * shows that same question, decided for each person where it is.
 *
 * What is copied is as stored: nothing is authorized as a query the person
 * composed, and every card is decided when it runs, for whoever runs it,
 * under their own row policies. Public links, subscriptions, history, and
 * drafts are the first one's and stay there.
 *
 * Each row a copy makes names every column of its table, as its type asks,
 * so a column a later change adds does not compile until it is decided here
 * whether a copy carries it; `dashboard-copy.test.ts` asks the same of the
 * tables as they are. What was decided of the first one (that it is
 * published, reviewed, or in the trash) never comes along.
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
 * since is named at revision 0, which no question has, so the row stays due
 * to be worked out again (`content/reads.ts`).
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
              if (copy === undefined) return read;
              return { id: copy, revision: own.get(read.id)?.revision === read.revision ? 1 : 0 };
            }),
          },
  };
}

type DashboardRow = typeof dashboards.$inferSelect;
type TabRow = typeof dashboardTabs.$inferSelect;
type CardRow = typeof dashboardCards.$inferSelect;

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
 * nothing, and answers with it and with how many cards were left out. The
 * person must be able to see the dashboard (`requireCopy`) and to add to the
 * collection the copy goes in; whoever copied it is its maker.
 */
export async function copyDashboard(
  services: Services,
  checker: AccessChecker,
  actor: Actor & { subject: UserSubject },
  id: string,
  input: CopyInput,
): Promise<CopiedDashboard> {
  try {
    const { copy, leftOut } = await treeChange(services.db, "shared", async (tx) => {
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
      return writeCopy(services, tx, decide, actor, source, input);
    });
    const maker = accessFor(services, actor.subject);
    return { dashboard: await describeDashboard(services, maker, copy), leftOut };
  } catch (error) {
    // A card's or a question's documents this version cannot read: it cannot be copied whole.
    if (isUnreadableDocument(error)) throw newerVersion("dashboard");
    throw error;
  }
}

/** The rows of a dashboard that its copy is made of, and how many cards are not among them. */
interface Copied {
  tabs: TabRow[];
  cards: CardRow[];
  /** The questions that belong to the dashboard, on `cards`. */
  own: QuestionRow[];
  leftOut: number;
}

/**
 * What a copy by the person `decide` is for holds of a dashboard: all but
 * the questions that belong to it and that they may not see, or that are
 * built on one not in the copy, and the cards that show one of those.
 */
async function copiedBy(
  services: Services,
  tx: Executor,
  decide: AccessChecker,
  dashboardId: string,
): Promise<Copied> {
  const tabs = await tx
    .select()
    .from(dashboardTabs)
    .where(eq(dashboardTabs.dashboardId, dashboardId))
    .orderBy(asc(dashboardTabs.position));
  const stored = await tx
    .select()
    .from(dashboardCards)
    .where(eq(dashboardCards.dashboardId, dashboardId))
    .orderBy(asc(dashboardCards.y), asc(dashboardCards.x), asc(dashboardCards.id));
  const all = await ownQuestions(tx, dashboardId, [
    ...new Set(stored.flatMap((card) => (card.questionId === null ? [] : [card.questionId]))),
  ]);
  const within = { db: tx, engines: services.engines };
  const seen: QuestionRow[] = [];
  for (const question of all) {
    if (await canSeeQuestion(within, decide, question)) seen.push(question);
  }
  const held = await questionsInCopy(tx, seen);
  const belongs = new Set(all.map((question) => question.id));
  const cards = stored.filter(
    ({ questionId }) => questionId === null || !belongs.has(questionId) || held.has(questionId),
  );
  const own = seen.filter((question) => held.has(question.id));
  return { tabs, cards, own, leftOut: stored.length - cards.length };
}

/** Writes the copy of `source`, decided and held still by its caller. */
async function writeCopy(
  services: Services,
  tx: Executor,
  decide: AccessChecker,
  actor: Actor & { subject: UserSubject },
  source: DashboardRow,
  input: CopyInput,
): Promise<{ copy: DashboardRow; leftOut: number }> {
  const userId = actor.subject.userId;
  const now = services.clock.now();
  /** What every row made here has: nobody's work before the copier's, and not in the trash. */
  const made = {
    revision: 1,
    createdBy: userId,
    updatedBy: userId,
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
    archivedBy: null,
  };
  const { tabs, cards, own, leftOut } = await copiedBy(services, tx, decide, source.id);

  const id = newId(now.getTime());
  const idsFor = (rows: readonly { id: string }[]) =>
    new Map(rows.map((row) => [row.id, newId(now.getTime())]));
  const tabIds = idsFor(tabs);
  const cardIds = idsFor(cards);
  const questionIds = idsFor(own);
  // What a row of the first one names, as the copy names it: a question in a collection is itself.
  const inCopy = (ids: ReadonlyMap<string, string>, named: string) => ids.get(named) ?? named;

  const copy: DashboardRow = {
    id,
    collectionId: input.collectionId,
    name: input.name,
    sortKey: nameSortKey(input.name),
    description: input.description === undefined ? source.description : input.description,
    // A filter's id is its document's own, so the wires that name it keep.
    parameters: source.parameters,
    ...made,
  };
  await tx.insert(dashboards).values(copy);
  if (tabs.length > 0) {
    await tx.insert(dashboardTabs).values(
      tabs.map(
        (tab): TabRow => ({
          id: inCopy(tabIds, tab.id),
          dashboardId: id,
          name: tab.name,
          position: tab.position,
        }),
      ),
    );
  }
  // Every question is there before the cards that show it, and before any is recorded: one may
  // be built on another, and its depth is worked out from the rows there are.
  const ownById = new Map(own.map((question) => [question.id, question]));
  const copied = own.map(
    (question): QuestionRow => ({
      id: inCopy(questionIds, question.id),
      collectionId: null,
      dashboardId: id,
      name: question.name,
      sortKey: question.sortKey,
      description: question.description,
      datasourceId: question.datasourceId,
      queryType: question.queryType,
      query: withQuestions(question.query, questionIds),
      readTables: question.readTables,
      ...copiedReads(question, ownById, questionIds),
      depth: null,
      visualization: question.visualization,
      resultColumns: question.resultColumns,
      ...made,
    }),
  );
  if (copied.length > 0) await tx.insert(questions).values(copied);
  if (cards.length > 0) {
    await tx.insert(dashboardCards).values(
      cards.map(
        (card): CardRow => ({
          id: inCopy(cardIds, card.id),
          dashboardId: id,
          tabId: card.tabId === null ? null : inCopy(tabIds, card.tabId),
          kind: card.kind,
          questionId: card.questionId === null ? null : inCopy(questionIds, card.questionId),
          x: card.x,
          y: card.y,
          w: card.w,
          h: card.h,
          content: card.content,
          overrides: card.overrides,
          wiring: card.wiring,
        }),
      ),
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
      leftOut,
    },
  });
  return { copy, leftOut };
}
