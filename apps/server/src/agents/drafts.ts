import {
  AUTO_VISUALIZATION,
  cardInputSchema,
  type Draft,
  type DraftSummary,
  draftPath,
  type Json,
  NoviError,
  newId,
  ownedQuestionSchema,
  parameterSchema,
  type Query,
  querySchema,
  tabSchema,
  visualizationSchema,
} from "@novi/core";
import { and, eq, getTableColumns, gt, isNotNull, isNull, lt, type SQL, sql } from "drizzle-orm";
import { z } from "zod";
import { type AccessChecker, accessFor, contentAllows } from "../access/checker.ts";
import { draftCards } from "../content/dashboards.ts";
import type { QuestionRow } from "../content/items.ts";
import { listedColumns, visibleItems } from "../content/items.ts";
import { canSeeQuestion, type WithinChange } from "../content/questions.ts";
import { inIds } from "../db/arrays.ts";
import type { Executor } from "../db/database.ts";
import { isUnreadableDocument } from "../db/documents.ts";
import { holdContent } from "../db/held-content.ts";
import { cursorSeal, judgedPart, type KeyPart, type Part, readKeyed } from "../db/pages.ts";
import { namedReads } from "../db/question-reads.ts";
import { dashboards, drafts, questions, users } from "../db/schema.ts";
import { transaction } from "../db/transactions.ts";
import type { UserSubject } from "../identity/subject.ts";
import type { Services } from "../services.ts";
import { appLink } from "./answers.ts";
import { refuse, type ToolContext } from "./registry.ts";

/**
 * Drafts: questions and dashboards agents propose. A draft is its person's
 * alone, made by one token, and listed to no one but them (on their account
 * page, where they may discard it): its link opens the page the person
 * knows (the question page, the dashboard's editor) holding it as unsaved
 * changes, and they save it as they save anything. A token with
 * `content:publish` may save its own drafts itself (`tools/publish-draft.ts`).
 * Either save finishes the draft (`finishDraft`): it is then listed no
 * more, opens no more, and counts toward nothing.
 *
 * What drafts may weigh is bounded three ways: a person has at most
 * `MAX_DRAFTS_WAITING` drafts they have not opened; a draft nobody opened
 * or made for `DRAFT_LIFETIME_MS` expires and the pruning job deletes it;
 * and what a draft keeps counts against its token's and person's budget of
 * bytes, as what an answer returns does.
 */

/** How long a draft lives after it was made, or last opened by its person. */
export const DRAFT_LIFETIME_MS = 30 * 24 * 60 * 60_000;

/** The most drafts a person may have waiting to be opened, across their tokens. */
export const MAX_DRAFTS_WAITING = 100;

/** Where in the web app a person finds their drafts. */
const ACCOUNT_PATH = "/account";

/** How long after an opening another opening is not written down: one person's page, opened again. */
const OPENING_KEPT_MS = 60 * 60_000;

/** A question draft as stored. */
const questionDocumentSchema = z.strictObject({
  version: z.literal(1),
  name: z.string(),
  description: z.string().nullable(),
  query: querySchema,
  visualization: visualizationSchema,
});
export type QuestionDraftDocument = z.infer<typeof questionDocumentSchema>;

/** A dashboard draft as stored: its document without a revision, and its own questions. */
const dashboardDocumentSchema = z.strictObject({
  version: z.literal(1),
  name: z.string(),
  description: z.string().nullable(),
  parameters: z.array(parameterSchema),
  tabs: z.array(tabSchema),
  cards: z.array(cardInputSchema),
  questions: z.array(ownedQuestionSchema),
});
export type DashboardDraftDocument = z.infer<typeof dashboardDocumentSchema>;

export type DraftRow = typeof drafts.$inferSelect;

/** Saves a draft for the acting agent's person; returns its id, link, and expiry. */
export async function saveDraft(
  context: ToolContext,
  draft:
    | { kind: "question"; document: Omit<QuestionDraftDocument, "version"> }
    | { kind: "dashboard"; document: Omit<DashboardDraftDocument, "version"> },
  replaces: { id: string; revision: number } | null,
  collectionId: string | null,
): Promise<{ id: string; link: string; expiresAt: string }> {
  const now = new Date(context.now);
  const id = newId(context.now);
  const expiresAt = new Date(context.now + DRAFT_LIFETIME_MS);
  const invocation = context.subject.invocation;
  const userId = context.subject.userId;
  // Typed documents are JSON; they are checked against their schemas when read back.
  const document = { version: 1, ...draft.document } as unknown as Record<string, Json>;
  await transaction(context.services.db, async (tx) => {
    // What it uses is there, and stays until the draft names it: a deletion finds it by that.
    const needed = {
      questions: [
        ...(draft.kind === "question"
          ? builtOn(draft.document.query)
          : shownQuestions(draft.document)),
        ...(draft.kind === "question" && replaces ? [replaces.id] : []),
      ],
      dashboards: draft.kind === "dashboard" && replaces ? [replaces.id] : [],
      collections: collectionId === null ? [] : [collectionId],
    };
    const there = await holdContent(tx, needed);
    if (Object.values(needed).some((ids) => ids.some((each) => !there.has(each)))) {
      throw refuse(
        "conflict",
        "Something this draft uses was deleted meanwhile. Read what it is built on again, and draft it anew.",
      );
    }
    // A person's drafts are counted under a lock on their row, so drafts saved at once cannot pass the limit.
    await tx.select({ id: users.id }).from(users).where(eq(users.id, userId)).for("update");
    const [waiting] = await tx
      .select({ count: sql<number>`count(*)::int` })
      .from(drafts)
      .where(
        and(
          eq(drafts.userId, userId),
          notDone(),
          isNull(drafts.openedAt),
          gt(drafts.expiresAt, now),
        ),
      );
    if ((waiting?.count ?? 0) >= MAX_DRAFTS_WAITING) {
      throw refuse(
        "conflict",
        `The person has ${MAX_DRAFTS_WAITING} drafts they have not opened, the most there may be. Ask them to open or discard some: every one is listed on their account page in Novi (${appLink(context.site, ACCOUNT_PATH)}). A draft nobody opens for ${DRAFT_LIFETIME_MS / (24 * 60 * 60_000)} days is removed.`,
      );
    }
    await tx.insert(drafts).values({
      id,
      userId,
      kind: draft.kind,
      document,
      uses: idsIn(document),
      replacesId: replaces?.id ?? null,
      replacesRevision: replaces?.revision ?? null,
      collectionId,
      tokenId: invocation.tokenId,
      client: invocation.client.name,
      tool: invocation.tool ?? "unknown",
      createdAt: now,
      expiresAt,
    });
  });
  // What it keeps, as the database is sent it, counts as an answer's bytes do.
  context.used({ bytes: Buffer.byteLength(JSON.stringify(document), "utf8") });
  return {
    id,
    link: appLink(context.site, draftPath(id)),
    expiresAt: expiresAt.toISOString(),
  };
}

/** A uuid wherever a document writes one, in a value or inside a text. */
const WRITTEN_ID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

/** Every id a draft's document writes, for `drafts.uses`. */
export function idsIn(document: Record<string, Json>): string[] {
  const written = JSON.stringify(document).match(WRITTEN_ID) ?? [];
  return [...new Set(written.map((id) => id.toLowerCase()))];
}

/** The saved questions a query is built on, directly. */
const builtOn = (query: Query): readonly string[] => namedReads(query).builtOn ?? [];

/** The saved questions a dashboard's draft shows or builds on, but those that are its own. */
function shownQuestions(document: Omit<DashboardDraftDocument, "version">): string[] {
  const own = new Set(document.questions.map((question) => question.id));
  return [
    ...document.cards.flatMap((card) => (card.kind === "question" ? [card.questionId] : [])),
    ...document.questions.flatMap((question) => builtOn(question.query)),
  ].filter((id) => !own.has(id));
}

/** A stored draft's question document; refused, never guessed at, when it does not read. */
export function questionDocumentOf(row: DraftRow): QuestionDraftDocument {
  const parsed = questionDocumentSchema.safeParse(row.document);
  if (row.kind !== "question" || !parsed.success) throw unreadable();
  return parsed.data;
}

/** A stored draft's dashboard document; refused when it does not read. */
export function dashboardDocumentOf(row: DraftRow): DashboardDraftDocument {
  const parsed = dashboardDocumentSchema.safeParse(row.document);
  if (row.kind !== "dashboard" || !parsed.success) throw unreadable();
  return parsed.data;
}

const unreadable = () =>
  new NoviError(
    "unsupported",
    "This draft was saved by another version of Novi and cannot be opened here.",
  );

/** The one answer for a draft that is not the person's, does not exist, or has expired. */
export const noDraft = () =>
  new NoviError("not-found", "There is no such draft, or it has expired.");

/**
 * A draft as its person's page opens it. Anyone else's, one past its
 * expiry, and one already published answer as one that does not exist.
 * Opening it takes it off the drafts waiting to be opened and keeps it
 * `DRAFT_LIFETIME_MS` more.
 */
export async function readDraft(
  services: Services,
  subject: UserSubject,
  id: string,
): Promise<Draft> {
  const userId = subject.userId;
  const [row] = await services.db
    .select()
    .from(drafts)
    .where(
      and(eq(drafts.id, id), eq(drafts.userId, userId), gt(drafts.expiresAt, services.clock.now())),
    );
  if (!row || row.publishedAt !== null) throw noDraft();
  const now = services.clock.now();
  let expiresAt = row.expiresAt;
  if (row.openedAt === null || now.getTime() - row.openedAt.getTime() >= OPENING_KEPT_MS) {
    expiresAt = new Date(now.getTime() + DRAFT_LIFETIME_MS);
    await services.db
      .update(drafts)
      .set({ openedAt: now, expiresAt })
      .where(and(eq(drafts.id, row.id), notDone()));
  }
  const replaces =
    row.replacesId !== null && row.replacesRevision !== null
      ? { id: row.replacesId, revision: row.replacesRevision }
      : null;
  const base = {
    id: row.id,
    replaces,
    collectionId: row.collectionId,
    expiresAt: expiresAt.toISOString(),
  };
  if (row.kind === "question") {
    const document = questionDocumentOf(row);
    return {
      ...base,
      kind: "question",
      name: document.name,
      description: document.description,
      query: document.query,
      visualization: document.visualization ?? AUTO_VISUALIZATION,
    };
  }
  const document = dashboardDocumentOf(row);
  return {
    ...base,
    kind: "dashboard",
    name: document.name,
    description: document.description,
    parameters: document.parameters,
    tabs: document.tabs,
    cards: await draftCards(
      services,
      accessFor(services, subject),
      { id: row.replacesId, place: await placeOfDraft(services, subject, row) },
      document.cards,
      document.questions,
    ),
    questions: document.questions,
  };
}

/** Where a dashboard's draft is or would be: the dashboard's collection, or where a new one would go. */
async function placeOfDraft(
  services: Pick<Services, "db">,
  subject: UserSubject,
  row: DraftRow,
): Promise<string> {
  if (row.replacesId !== null) {
    const [replaced] = await services.db
      .select({ collectionId: dashboards.collectionId })
      .from(dashboards)
      .where(eq(dashboards.id, row.replacesId));
    if (replaced) return replaced.collectionId;
  }
  return row.collectionId ?? subject.personalCollectionId;
}

/** Whose a draft is and that it may still be opened: neither expired nor done. */
function openable(userId: string, now: Date) {
  return and(eq(drafts.userId, userId), gt(drafts.expiresAt, now), notDone());
}

/** That a draft is not done: no save has finished it (`finishDraft`). */
const notDone = () => isNull(drafts.publishedAt);

/**
 * Finishes a draft with the save `changed` is, inside that save's
 * transaction: an agent's publish of it (`tools/publish-draft.ts`), or its
 * person's save on the page it opened on (`finishedByPage`). The one rule
 * of a draft done, whoever saved it: it is listed no more, opens no more,
 * counts toward no bound, and publishing it again answers with what this
 * save saved. Whether this call finished it: false when a save did first,
 * or `only` does not hold.
 */
export async function finishDraft(
  tx: Executor,
  id: string,
  changed: { id: string; revision: number },
  at: Date,
  only?: SQL,
): Promise<boolean> {
  const finished = await tx
    .update(drafts)
    .set({ publishedAt: at, publishedId: changed.id, publishedRevision: changed.revision })
    .where(and(eq(drafts.id, id), notDone(), only))
    .returning({ id: drafts.id });
  return finished.length > 0;
}

/**
 * What a save through the page does, in its transaction, for the draft the
 * page opened it from (the save's `draftId`): finishes it, when it is the
 * person's own, of the kind saved, and neither expired nor done. One of
 * theirs that another save already finished as something else (their
 * agent's publish of a new one, or another page's save) is saved once:
 * this save is refused, undone with its transaction, saying so
 * (`draftSavedAlready`); the save that finished it, made again, is taken
 * as before. Any other id changes nothing and the save answers the same,
 * so a save tells nothing of drafts that are not the person's.
 */
export function finishedByPage(
  services: Pick<Services, "clock">,
  subject: UserSubject,
  kind: DraftRow["kind"],
  draftId: string | undefined,
): WithinChange | undefined {
  if (draftId === undefined) return undefined;
  return async (tx, changed) => {
    const now = services.clock.now();
    const theirs = and(
      eq(drafts.userId, subject.userId),
      eq(drafts.kind, kind),
      gt(drafts.expiresAt, now),
    );
    if (await finishDraft(tx, draftId, changed, now, theirs)) return;
    // Read after the update, which waited for any save finishing it at once to end.
    const [done] = await tx
      .select({ publishedId: drafts.publishedId })
      .from(drafts)
      .where(and(eq(drafts.id, draftId), theirs, isNotNull(drafts.publishedAt)));
    if (!done?.publishedId || done.publishedId === changed.id) return;
    throw await draftSavedAlready(tx, subject, kind, done.publishedId);
  };
}

/**
 * The refusal of a page save of a draft another save finished as `savedId`:
 * a `conflict` that says so (`details.draftSaved`), naming what it was
 * saved as (`details.savedAs`) only where the person may see it now.
 */
async function draftSavedAlready(
  tx: Executor,
  subject: UserSubject,
  kind: DraftRow["kind"],
  savedId: string,
): Promise<NoviError> {
  const seen = await seesSaved(tx, accessFor({ db: tx }, subject), kind, savedId);
  return new NoviError(
    "conflict",
    kind === "question"
      ? "This draft was saved already, as another question, so nothing was saved now."
      : "This draft was saved already, as another dashboard, so nothing was saved now.",
    { details: { draftSaved: true, ...(seen ? { savedAs: { kind, id: savedId } } : {}) } },
  );
}

/**
 * Whether `checker`'s subject may see now what a draft was saved as: a
 * question it may see with its data, or a dashboard in a collection it may
 * see. A token's checker holds the token's limits too. What it may not see
 * is not named to it.
 */
export async function seesSaved(
  executor: Executor,
  checker: AccessChecker,
  kind: DraftRow["kind"],
  id: string,
): Promise<boolean> {
  if (kind === "question") {
    let row: QuestionRow | undefined;
    try {
      [row] = await executor.select().from(questions).where(eq(questions.id, id));
    } catch (error) {
      // One this version cannot read is not decided here, so it is not named.
      if (isUnreadableDocument(error)) return false;
      throw error;
    }
    return row !== undefined && (await canSeeQuestion({ db: executor }, checker, row));
  }
  const [row] = await executor
    .select({ collectionId: dashboards.collectionId })
    .from(dashboards)
    .where(eq(dashboards.id, id));
  return (
    row !== undefined && contentAllows(await checker.collectionLevel(row.collectionId), "view")
  );
}

/**
 * The person's own drafts that may still be opened, newest first, a part
 * at a time. Each says what it would replace by the name the person may see
 * now, or none when they no longer may (or it is gone).
 */
export async function listDrafts(
  services: Services,
  subject: UserSubject,
  page: { cursor?: string | undefined; limit?: number | undefined },
): Promise<Part<DraftSummary>> {
  const parts: KeyPart[] = [
    { expr: sql`${drafts.createdAt}`, kind: "instant", direction: "desc" },
    { expr: sql`${drafts.id}`, kind: "text", direction: "desc" },
  ];
  const where = openable(subject.userId, services.clock.now());
  return judgedPart<DraftRow, DraftSummary>({
    parts,
    sources: [
      (cursor, limit) =>
        readKeyed<DraftRow>(
          services.db,
          drafts,
          getTableColumns(drafts),
          parts,
          where,
          cursor,
          limit,
        ),
    ],
    cursor: page.cursor,
    limit: page.limit ?? 50,
    judge: async (rows) => {
      const names = await replacedNames(services, accessFor(services, subject), rows);
      return rows.map((row) => ({
        id: row.id,
        kind: row.kind,
        name: storedName(row),
        replaces:
          row.replacesId === null
            ? null
            : { id: row.replacesId, name: names.get(row.replacesId) ?? null },
        createdAt: row.createdAt.toISOString(),
        expiresAt: row.expiresAt.toISOString(),
      }));
    },
    seal: cursorSeal(services.secrets, subject, "drafts"),
  });
}

/** A draft's name as stored, whatever version of Novi stored it. */
function storedName(row: DraftRow): string {
  const name = row.document.name;
  return typeof name === "string" ? name : "";
}

/** The names of what these drafts would replace, of those the person may see now. */
async function replacedNames(
  services: Services,
  checker: AccessChecker,
  rows: readonly DraftRow[],
): Promise<Map<string, string>> {
  const idsOf = (kind: DraftRow["kind"]) =>
    rows.flatMap((row) => (row.kind === kind && row.replacesId !== null ? [row.replacesId] : []));
  const questionIds = idsOf("question");
  const dashboardIds = idsOf("dashboard");
  const items = await visibleItems(services, checker, {
    questions:
      questionIds.length === 0
        ? []
        : await services.db
            .select(listedColumns.question)
            .from(questions)
            .where(and(inIds(questions.id, questionIds), isNull(questions.dashboardId))),
    dashboards:
      dashboardIds.length === 0
        ? []
        : await services.db
            .select(listedColumns.dashboard)
            .from(dashboards)
            .where(inIds(dashboards.id, dashboardIds)),
  });
  return new Map(items.map((item) => [item.id, item.name]));
}

/**
 * Discards one of the person's drafts that may still be opened. Anyone
 * else's, one past its expiry, and one already saved answer as one that
 * does not exist, by the same statement.
 */
export async function discardDraft(
  services: Services,
  subject: UserSubject,
  id: string,
): Promise<void> {
  const gone = await services.db
    .delete(drafts)
    .where(and(eq(drafts.id, id), openable(subject.userId, services.clock.now())))
    .returning({ id: drafts.id });
  if (gone.length === 0) throw noDraft();
}

/** The draft one token made for its person, locked for the rest of the transaction when `tx` is one. */
export async function ownDraft(
  executor: Executor,
  who: { userId: string; tokenId: string },
  id: string,
): Promise<DraftRow | undefined> {
  const [row] = await executor
    .select()
    .from(drafts)
    .where(and(eq(drafts.id, id), eq(drafts.userId, who.userId), eq(drafts.tokenId, who.tokenId)));
  return row;
}

/**
 * Deletes drafts past their expiry, published or not: until then, publishing
 * one again answers with what it saved. Run by the pruning job.
 */
export async function pruneDrafts(services: Pick<Services, "db" | "clock">): Promise<void> {
  await services.db.delete(drafts).where(lt(drafts.expiresAt, services.clock.now()));
}
