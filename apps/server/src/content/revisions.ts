import {
  type CardInput,
  DASHBOARD_SNAPSHOT_VERSION,
  type DashboardSnapshot,
  dashboardSnapshotSchema,
  type Json,
  newId,
  QUESTION_SNAPSHOT_VERSION,
  type QuestionSnapshot,
  questionSnapshotSchema,
} from "@novi/core";
import { and, asc, eq, isNull, sql } from "drizzle-orm";
import { unseen } from "../access/checker.ts";
import { inIds } from "../db/arrays.ts";
import { type Executor, rowsOf } from "../db/database.ts";
import { writeDepths } from "../db/question-reads.ts";
import { knownColumns } from "../db/result-columns.ts";
import { dashboardCards, dashboards, dashboardTabs, questions, revisions } from "../db/schema.ts";
import type { Services } from "../services.ts";
import { queueHistoryPrune } from "./history.ts";
import type { QuestionRow } from "./items.ts";
import { queueReadsIfDue, queueReadsOfDependents } from "./reads.ts";

/**
 * The history of questions and dashboards: a snapshot at every revision,
 * creation included, in one versioned format per kind (`core`'s
 * `questionSnapshotSchema` and `dashboardSnapshotSchema`). A snapshot is
 * made from what is stored, as the change's own transaction sees it, and
 * checked against its schema before it is written, so every snapshot reads
 * back as its kind's document. How much of it is kept: `history.ts`.
 */

/** A question's snapshot, from its row as saved. */
export function questionSnapshot(row: QuestionRow): QuestionSnapshot {
  return questionSnapshotSchema.parse({
    version: QUESTION_SNAPSHOT_VERSION,
    name: row.name,
    description: row.description,
    collectionId: row.collectionId,
    dashboardId: row.dashboardId,
    query: row.query,
    visualization: row.visualization,
    resultColumns: knownColumns(row.resultColumns),
    archived: row.archivedAt !== null,
  });
}

/** Writes the snapshot of a question at the revision its row holds. */
export async function writeQuestionRevision(
  services: Pick<Services, "clock" | "jobs">,
  tx: Executor,
  row: QuestionRow,
  userId: string,
): Promise<void> {
  await insert(services, tx, "question", row.id, row.revision, questionSnapshot(row), userId);
  await questionChanged(services, tx, row.id);
}

/**
 * What every new revision of a question asks for, since every one records
 * its snapshot here: its depth and that of the questions built on it are
 * written (`db/question-reads.ts`), and what they read through keys is
 * worked out again where it may have changed (`content/reads.ts`).
 */
async function questionChanged(
  services: Pick<Services, "jobs">,
  tx: Executor,
  id: string,
): Promise<void> {
  await writeDepths(tx, id);
  await queueReadsIfDue(services, tx, id);
  await queueReadsOfDependents(services, tx, id);
}

/** A card as a dashboard's document has it, from its row. */
export function cardInputOf(card: typeof dashboardCards.$inferSelect): CardInput {
  const box = { id: card.id, tabId: card.tabId, x: card.x, y: card.y, w: card.w, h: card.h };
  const content = card.content as { text?: string; url?: string; title?: string };
  if (card.kind === "text" || card.kind === "heading") {
    return { ...box, kind: card.kind, text: content.text ?? "" };
  }
  if (card.kind === "link") {
    return {
      ...box,
      kind: "link",
      url: content.url ?? "",
      ...(content.title !== undefined ? { title: content.title } : {}),
    };
  }
  return {
    ...box,
    kind: "question",
    questionId: card.questionId ?? "",
    overrides: card.overrides,
    wiring: card.wiring,
  };
}

/** A dashboard's snapshot, read from what is stored of it through `tx`. */
export async function dashboardSnapshot(tx: Executor, id: string): Promise<DashboardSnapshot> {
  const [row] = await tx.select().from(dashboards).where(eq(dashboards.id, id));
  if (!row) throw unseen("dashboard");
  const [tabs, cards] = await Promise.all([
    tx
      .select({ id: dashboardTabs.id, name: dashboardTabs.name })
      .from(dashboardTabs)
      .where(eq(dashboardTabs.dashboardId, id))
      .orderBy(asc(dashboardTabs.position)),
    tx
      .select()
      .from(dashboardCards)
      .where(eq(dashboardCards.dashboardId, id))
      .orderBy(asc(dashboardCards.y), asc(dashboardCards.x), asc(dashboardCards.id)),
  ]);
  const shown = [...new Set(cards.flatMap((card) => (card.questionId ? [card.questionId] : [])))];
  const owned =
    shown.length === 0
      ? []
      : await tx
          .select({ id: questions.id, revision: questions.revision })
          .from(questions)
          .where(
            and(
              eq(questions.dashboardId, id),
              isNull(questions.archivedAt),
              inIds(questions.id, shown),
            ),
          )
          .orderBy(asc(questions.id));
  return dashboardSnapshotSchema.parse({
    version: DASHBOARD_SNAPSHOT_VERSION,
    name: row.name,
    description: row.description,
    collectionId: row.collectionId,
    parameters: row.parameters,
    tabs,
    cards: cards.map(cardInputOf),
    questions: owned.map((question) => ({ id: question.id, revision: question.revision })),
    archived: row.archivedAt !== null,
  });
}

/** Writes the snapshot of a dashboard at the revision it holds, as `tx` sees it. */
export async function writeDashboardRevision(
  services: Pick<Services, "clock" | "jobs">,
  tx: Executor,
  id: string,
  revision: number,
  userId: string,
): Promise<void> {
  await insert(services, tx, "dashboard", id, revision, await dashboardSnapshot(tx, id), userId);
}

/**
 * Writes the snapshot of a change of place (a move, the trash, a restore)
 * at the revision `placed` holds: the snapshot before it, with where the
 * thing is now. Nothing else of it is read, so one whose documents this
 * version cannot read can still be put away. Without a snapshot before it,
 * the snapshot is made whole.
 */
export async function writePlacedRevision(
  services: Pick<Services, "clock" | "jobs">,
  tx: Executor,
  entityType: "question" | "dashboard",
  placed: { id: string; revision: number; collectionId: string | null; archivedAt: Date | null },
  userId: string,
): Promise<void> {
  const now = services.clock.now();
  const result = await tx.execute(sql`
    insert into revisions (id, entity_type, entity_id, revision, snapshot, created_by, created_at)
    select ${newId(now.getTime())}::uuid, r.entity_type, r.entity_id, ${placed.revision}::int,
      r.snapshot || jsonb_build_object(
        'collectionId', ${placed.collectionId}::uuid,
        'archived', ${placed.archivedAt !== null}::boolean
      ),
      ${userId}::uuid, ${now}
    from revisions r
    where r.entity_type = ${entityType} and r.entity_id = ${placed.id}::uuid
      and r.revision = ${placed.revision - 1}::int
    returning id`);
  if (rowsOf(result).length > 0) {
    await supersede(tx, entityType, placed.id, placed.revision);
    await queueHistoryPrune(services, tx, entityType, placed.id, placed.revision);
    if (entityType === "question") await questionChanged(services, tx, placed.id);
    return;
  }
  if (entityType === "dashboard") {
    await writeDashboardRevision(services, tx, placed.id, placed.revision, userId);
    return;
  }
  const [row] = await tx.select().from(questions).where(eq(questions.id, placed.id));
  if (!row) throw unseen("question");
  await writeQuestionRevision(services, tx, row, userId);
}

async function insert(
  services: Pick<Services, "clock" | "jobs">,
  tx: Executor,
  entityType: "question" | "dashboard",
  entityId: string,
  revision: number,
  snapshot: QuestionSnapshot | DashboardSnapshot,
  userId: string,
): Promise<void> {
  await tx.insert(revisions).values({
    id: newId(services.clock.now().getTime()),
    entityType,
    entityId,
    revision,
    snapshot: snapshot as unknown as Json,
    createdBy: userId,
    createdAt: services.clock.now(),
  });
  await supersede(tx, entityType, entityId, revision);
  await queueHistoryPrune(services, tx, entityType, entityId, revision);
}

/** Marks a thing's snapshots before `revision` as followed by a newer one (`superseded`). */
async function supersede(
  tx: Executor,
  entityType: "question" | "dashboard",
  entityId: string,
  revision: number,
): Promise<void> {
  // Found on the table's unique key: in practice the one snapshot before it.
  await tx.execute(sql`
    update revisions set superseded = true
    where entity_type = ${entityType} and entity_id = ${entityId}::uuid
      and revision < ${revision}::int and not superseded`);
}
