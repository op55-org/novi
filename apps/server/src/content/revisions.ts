import {
  type CardInput,
  DASHBOARD_SNAPSHOT_VERSION,
  type DashboardSnapshot,
  dashboardSnapshotSchema,
  type Json,
  NoviError,
  newId,
  QUESTION_SNAPSHOT_VERSION,
  type QuestionSnapshot,
  questionSnapshotSchema,
} from "@novi/core";
import { and, asc, eq, isNull, sql } from "drizzle-orm";
import { unseen } from "../access/checker.ts";
import { inIds, inWrittenIds } from "../db/arrays.ts";
import { type Executor, rowsOf } from "../db/database.ts";
import { writeDepths } from "../db/question-reads.ts";
import { dashboardCards, dashboards, dashboardTabs, questions, revisions } from "../db/schema.ts";
import { availableColumns } from "../pipeline/native-names.ts";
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
    resultColumns: availableColumns(row),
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
  await requireSourcesThere(tx, row.id);
  await insert(services, tx, "question", row.id, row.revision, questionSnapshot(row), userId);
  await questionChanged(services, tx, row.id);
}

/**
 * Refuses a question saved over one deleted for good since its save began:
 * a save holds the collection tree's lock, which a deletion takes alone,
 * so what it finds here is there when it commits.
 */
async function requireSourcesThere(tx: Executor, id: string): Promise<void> {
  const missing = await tx.execute(sql`
    select 1 from questions q cross join lateral unnest(q.built_on) as b(id)
    where q.id = ${id}::uuid and not exists (select 1 from questions s where s.id = b.id)
    limit 1`);
  if (rowsOf(missing).length === 0) return;
  throw new NoviError(
    "conflict",
    "The question this one is built on was deleted. Choose something else to build it on.",
  );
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

/**
 * Takes the cards that show any of `gone` off dashboards that stay, each at
 * a new revision with its snapshot: the snapshot before it without those
 * cards, so nothing else of a dashboard is read. A null `userId` is Novi
 * itself, which leaves who last changed it as it was. Answers each
 * dashboard's revision and how many cards it lost. Run before the questions
 * are deleted.
 */
export async function takeCardsOff(
  services: Pick<Services, "clock" | "jobs">,
  tx: Executor,
  dashboardIds: readonly string[],
  gone: readonly string[],
  userId: string | null,
): Promise<{ id: string; revision: number; cards: number }[]> {
  if (dashboardIds.length === 0) return [];
  const now = services.clock.now();
  const ids = [...dashboardIds];
  const removed = rowsOf(
    await tx.execute(sql`
      with off as (
        delete from dashboard_cards
        where dashboard_id = any(${sql.param(ids)}::uuid[])
          and question_id = any(${sql.param([...gone])}::uuid[])
        returning dashboard_id
      )
      update dashboards d
      set revision = d.revision + 1, updated_at = ${now}::timestamptz,
        updated_by = coalesce(${userId}::uuid, d.updated_by)
      from (select dashboard_id, count(*)::int as cards from off group by dashboard_id) o
      where d.id = o.dashboard_id
      returning d.id::text as id, d.revision, o.cards`),
  ).map((row) => ({
    id: String(row.id),
    revision: Number(row.revision),
    cards: Number(row.cards),
  }));
  const written = new Set(
    rowsOf(
      await tx.execute(sql`
        insert into revisions
          (id, entity_type, entity_id, revision, snapshot, created_by, created_at, automatic)
        select n.id, r.entity_type, r.entity_id, n.revision,
          jsonb_set(r.snapshot, '{cards}', coalesce((
            select jsonb_agg(c.card order by c.at)
            from jsonb_array_elements(r.snapshot->'cards') with ordinality as c(card, at)
            where (${inWrittenIds(sql`c.card->>'questionId'`, gone)}) is not true
          ), '[]'::jsonb)),
          ${userId}::uuid, ${now}::timestamptz, ${userId === null}::boolean
        from unnest(
          ${sql.param(removed.map(() => newId(now.getTime())))}::uuid[],
          ${sql.param(removed.map((each) => each.id))}::uuid[],
          ${sql.param(removed.map((each) => each.revision))}::int[]
        ) as n(id, dashboard_id, revision)
        join revisions r on r.entity_type = 'dashboard' and r.entity_id = n.dashboard_id
          and r.revision = n.revision - 1
        returning entity_id::text as id`),
    ).map((row) => String(row.id)),
  );
  for (const { id, revision } of removed) {
    if (written.has(id)) {
      await supersede(tx, "dashboard", id, revision);
      await queueHistoryPrune(services, tx, "dashboard", id, revision);
    } else {
      // Without a snapshot before it, it is made whole.
      await insert(
        services,
        tx,
        "dashboard",
        id,
        revision,
        await dashboardSnapshot(tx, id),
        userId,
      );
    }
  }
  return removed;
}

async function insert(
  services: Pick<Services, "clock" | "jobs">,
  tx: Executor,
  entityType: "question" | "dashboard",
  entityId: string,
  revision: number,
  snapshot: QuestionSnapshot | DashboardSnapshot,
  /** Null for Novi itself. */
  userId: string | null,
): Promise<void> {
  await tx.insert(revisions).values({
    id: newId(services.clock.now().getTime()),
    entityType,
    entityId,
    revision,
    snapshot: snapshot as unknown as Json,
    createdBy: userId,
    createdAt: services.clock.now(),
    automatic: userId === null,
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
