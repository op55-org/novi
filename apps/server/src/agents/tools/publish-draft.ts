import { NoviError, publishDraftInput, publishDraftOutput } from "@novi/core";
import { and, eq, isNull } from "drizzle-orm";
import { createDashboard, saveDashboard } from "../../content/dashboards.ts";
import { createQuestion, updateQuestion, type WithinChange } from "../../content/questions.ts";
import type { Executor } from "../../db/database.ts";
import { dashboards, drafts, questions, revisions } from "../../db/schema.ts";
import { appLink } from "../answers.ts";
import {
  type DraftRow,
  dashboardDocumentOf,
  noDraft,
  ownDraft,
  questionDocumentOf,
} from "../drafts.ts";
import { defineTool, refuse, type ToolContext } from "../registry.ts";

/** Thrown inside a save's transaction when another call published the draft first; undoes the save. */
class PublishedMeanwhile extends Error {}

/**
 * Marks the draft published by the save `changed` is, in that save's
 * transaction, and records the change's description with its revision.
 * Another call that published it first makes this one undo its save.
 */
function markPublished(
  context: ToolContext,
  row: DraftRow,
  change: string,
  done: () => void,
): WithinChange {
  return async (tx, changed) => {
    const marked = await tx
      .update(drafts)
      .set({
        publishedAt: new Date(context.now),
        publishedId: changed.id,
        publishedRevision: changed.revision,
      })
      .where(and(eq(drafts.id, row.id), isNull(drafts.publishedAt)))
      .returning({ id: drafts.id });
    if (marked.length === 0) throw new PublishedMeanwhile();
    await noteRevision(tx, context, row.kind, changed, change);
    done();
  };
}

/** Records what an agent said its change was, with the revision it wrote. */
async function noteRevision(
  tx: Executor,
  context: ToolContext,
  kind: "question" | "dashboard",
  changed: { id: string; revision: number },
  change: string,
): Promise<void> {
  await tx
    .update(revisions)
    .set({ note: change, agentTokenId: context.subject.invocation.tokenId })
    .where(
      and(
        eq(revisions.entityType, kind),
        eq(revisions.entityId, changed.id),
        eq(revisions.revision, changed.revision),
      ),
    );
}

/** What a published draft answers: what it saved, again and again. */
function answer(context: ToolContext, row: DraftRow, again: boolean) {
  if (row.publishedId === null || row.publishedRevision === null) {
    throw new Error("A draft marked published names nothing it saved.");
  }
  return {
    published: {
      kind: row.kind,
      id: row.publishedId,
      revision: row.publishedRevision,
      link: appLink(
        context.site,
        `/${row.kind === "question" ? "question" : "dashboard"}/${row.publishedId}`,
      ),
    },
    note: again
      ? "This draft was published already; nothing was saved again."
      : "Saved. Everyone who may see where it is can see it now.",
  };
}

/** Saves one of this token's own drafts as a question or dashboard. */
export const publishDraft = defineTool({
  name: "publish_draft",
  title: "Publish a draft",
  description:
    "Saves a draft this token made as a question or dashboard everyone who may see its collection sees: a new one, or replacing the one it was drafted from, naming that revision. It publishes only into the person's own collection, or into the collections this token is limited to; for anywhere else, give the person the draft's link to save it themselves. `change` says what it changes, and is recorded with the revision. Calling it again for the same draft saves nothing more. When the item changed since the draft was made, it is refused: read it again and make a new draft.",
  scope: "content:publish",
  discloses: "metadata",
  effects: { readOnly: false, idempotent: true },
  input: publishDraftInput,
  output: publishDraftOutput,
  async handler(context, input) {
    const { services, subject, actor, checker } = context;
    const who = { userId: subject.userId, tokenId: subject.invocation.tokenId };
    const row = await ownDraft(services.db, who, input.draftId);
    if (!row) throw noDraft();
    if (row.publishedAt !== null) return answer(context, row, true);
    if (row.expiresAt.getTime() <= context.now) throw noDraft();
    if (row.replacesId !== null && input.revision !== row.replacesRevision) {
      throw refuse(
        input.revision === undefined ? "invalid-request" : "conflict",
        input.revision === undefined
          ? `This draft replaces something at revision ${row.replacesRevision}: give that revision.`
          : `This draft was made from revision ${row.replacesRevision}, so it replaces only that revision. Read it again and make a new draft.`,
      );
    }
    // An agent publishes into the person's own collection, or into those its token is limited to;
    // anywhere else, the person saves it from the draft's link.
    const target =
      row.replacesId === null
        ? (input.collectionId ?? row.collectionId ?? subject.personalCollectionId)
        : await placeOf(context, row);
    if (target === null || !(await checker.mayPublishIn(target))) {
      throw refuse(
        "forbidden",
        "This token publishes only into the person's own collection, or into the collections it is limited to. Give the person the draft's link to save it there themselves.",
      );
    }
    // Whether this call's save is the one that published it; a save undone later never says so.
    let mine = false;
    const within = markPublished(context, row, input.change, () => {
      mine = true;
    });
    const collectionId = input.collectionId ?? row.collectionId ?? subject.personalCollectionId;
    try {
      if (row.kind === "question") {
        const document = questionDocumentOf(row);
        const fields = {
          name: document.name,
          description: document.description,
          query: document.query,
          visualization: document.visualization,
        };
        if (row.replacesId === null) {
          await createQuestion(services, checker, actor, { ...fields, collectionId }, { within });
        } else {
          await updateQuestion(
            services,
            checker,
            actor,
            row.replacesId,
            { ...fields, revision: row.replacesRevision ?? 1 },
            { within },
          );
        }
      } else {
        const document = dashboardDocumentOf(row);
        const fields = {
          name: document.name,
          description: document.description,
          parameters: document.parameters,
          tabs: document.tabs,
          cards: document.cards,
          questions: document.questions,
        };
        if (row.replacesId !== null) {
          await saveDashboard(
            services,
            checker,
            actor,
            row.replacesId,
            { ...fields, revision: row.replacesRevision ?? 1 },
            { within },
          );
        } else {
          await publishNewDashboard(context, row, fields, collectionId, within);
        }
      }
    } catch (error) {
      if (!(error instanceof PublishedMeanwhile)) throw error;
    }
    const [published] = await services.db.select().from(drafts).where(eq(drafts.id, row.id));
    if (!published || published.publishedAt === null) {
      throw new NoviError("conflict", "The draft could not be published. Try again.");
    }
    return answer(context, published, !mine);
  },
});

/** Where what a draft replaces is: its collection, or its dashboard's; null when it is not there. */
async function placeOf(context: ToolContext, row: DraftRow): Promise<string | null> {
  if (row.replacesId === null) return null;
  const db = context.services.db;
  if (row.kind === "dashboard") {
    const [dashboard] = await db
      .select({ collectionId: dashboards.collectionId })
      .from(dashboards)
      .where(eq(dashboards.id, row.replacesId));
    return dashboard?.collectionId ?? null;
  }
  const [question] = await db
    .select({ collectionId: questions.collectionId, dashboardId: questions.dashboardId })
    .from(questions)
    .where(eq(questions.id, row.replacesId));
  return question ? context.checker.questionCollection(question) : null;
}

/**
 * A new dashboard is made empty, then its document saved: the draft names
 * the dashboard it made in the first step's transaction, so a publish
 * called again after the second step failed saves onto that dashboard
 * rather than making another.
 */
async function publishNewDashboard(
  context: ToolContext,
  row: DraftRow,
  fields: Omit<Parameters<typeof saveDashboard>[4], "revision">,
  collectionId: string,
  within: WithinChange,
): Promise<void> {
  const { services, checker, actor } = context;
  let dashboardId = row.publishedId;
  if (dashboardId === null) {
    try {
      const made = await createDashboard(
        services,
        checker,
        actor,
        { name: fields.name, description: fields.description, collectionId },
        {
          within: async (tx, changed) => {
            const claimed = await tx
              .update(drafts)
              .set({ publishedId: changed.id })
              .where(and(eq(drafts.id, row.id), isNull(drafts.publishedId)))
              .returning({ id: drafts.id });
            if (claimed.length === 0) throw new PublishedMeanwhile();
          },
        },
      );
      dashboardId = made.id;
    } catch (error) {
      if (!(error instanceof PublishedMeanwhile)) throw error;
      const [now] = await services.db
        .select({ publishedId: drafts.publishedId })
        .from(drafts)
        .where(eq(drafts.id, row.id));
      dashboardId = now?.publishedId ?? null;
      if (dashboardId === null)
        throw new NoviError("conflict", "The draft could not be published. Try again.");
    }
  }
  await saveDashboard(
    services,
    checker,
    actor,
    dashboardId,
    { ...fields, revision: 1 },
    { within },
  );
}
