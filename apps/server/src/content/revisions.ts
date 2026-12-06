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
import { and, asc, eq, isNull } from "drizzle-orm";
import { inIds } from "../db/arrays.ts";
import type { Executor } from "../db/database.ts";
import { dashboardCards, dashboards, dashboardTabs, questions, revisions } from "../db/schema.ts";
import type { Services } from "../services.ts";
import type { QuestionRow } from "./items.ts";

/**
 * The history of questions and dashboards: a snapshot at every revision,
 * creation included, in one versioned format per kind (`core`'s
 * `questionSnapshotSchema` and `dashboardSnapshotSchema`). A snapshot is
 * made from what is stored, as the change's own transaction sees it, and
 * checked against its schema before it is written, so every snapshot reads
 * back as its kind's document.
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
    resultColumns: row.resultColumns,
    archived: row.archivedAt !== null,
  });
}

/** Writes the snapshot of a question at the revision its row holds. */
export async function writeQuestionRevision(
  services: Pick<Services, "clock">,
  tx: Executor,
  row: QuestionRow,
  userId: string,
): Promise<void> {
  await insert(services, tx, "question", row.id, row.revision, questionSnapshot(row), userId);
}

/** A dashboard's snapshot, read from what is stored of it through `tx`. */
export async function dashboardSnapshot(tx: Executor, id: string): Promise<DashboardSnapshot> {
  const [row] = await tx.select().from(dashboards).where(eq(dashboards.id, id));
  if (!row) throw new NoviError("not-found", "There is no such dashboard.");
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
          .select()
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
    cards: cards.map((card): CardInput => {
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
    }),
    questions: owned.map((question) => ({
      id: question.id,
      name: question.name,
      description: question.description,
      query: question.query,
      visualization: question.visualization,
      revision: question.revision,
    })),
    archived: row.archivedAt !== null,
  });
}

/** Writes the snapshot of a dashboard at the revision it holds, as `tx` sees it. */
export async function writeDashboardRevision(
  services: Pick<Services, "clock">,
  tx: Executor,
  id: string,
  revision: number,
  userId: string,
): Promise<void> {
  await insert(services, tx, "dashboard", id, revision, await dashboardSnapshot(tx, id), userId);
}

async function insert(
  services: Pick<Services, "clock">,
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
}
