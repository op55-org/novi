import {
  AUTO_VISUALIZATION,
  cardInputSchema,
  type Draft,
  draftPath,
  type Json,
  NoviError,
  newId,
  ownedQuestionSchema,
  parameterSchema,
  querySchema,
  tabSchema,
  visualizationSchema,
} from "@novi/core";
import { and, eq, gt, isNull, lt, sql } from "drizzle-orm";
import { z } from "zod";
import { accessFor } from "../access/checker.ts";
import { draftCards } from "../content/dashboards.ts";
import type { Executor } from "../db/database.ts";
import { dashboards, drafts, users } from "../db/schema.ts";
import { transaction } from "../db/transactions.ts";
import type { UserSubject } from "../identity/subject.ts";
import type { Services } from "../services.ts";
import { appLink } from "./answers.ts";
import { refuse, type ToolContext } from "./registry.ts";

/**
 * Drafts: questions and dashboards agents propose. A draft is its person's
 * alone, made by one token, and shown on no list: its link opens the page
 * the person knows (the question page, the dashboard's editor) holding it
 * as unsaved changes, and they save it as they save anything. A token with
 * `content:publish` may save its own drafts itself (`tools/publish-draft.ts`).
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
    // A person's drafts are counted under a lock on their row, so drafts saved at once cannot pass the limit.
    await tx.select({ id: users.id }).from(users).where(eq(users.id, userId)).for("update");
    const [waiting] = await tx
      .select({ count: sql<number>`count(*)::int` })
      .from(drafts)
      .where(
        and(
          eq(drafts.userId, userId),
          isNull(drafts.publishedAt),
          isNull(drafts.openedAt),
          gt(drafts.expiresAt, now),
        ),
      );
    if ((waiting?.count ?? 0) >= MAX_DRAFTS_WAITING) {
      throw refuse(
        "conflict",
        `The person has ${MAX_DRAFTS_WAITING} drafts they have not opened, the most there may be. Ask them to open some from the links you gave, and save or discard what each holds; a draft nobody opens for ${DRAFT_LIFETIME_MS / (24 * 60 * 60_000)} days is removed.`,
      );
    }
    await tx.insert(drafts).values({
      id,
      userId,
      kind: draft.kind,
      document,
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
      .where(and(eq(drafts.id, row.id), isNull(drafts.publishedAt)));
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
