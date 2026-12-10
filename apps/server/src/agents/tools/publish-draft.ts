import {
  dashboardDocumentSchema,
  entityNameSchema,
  isNoviError,
  NoviError,
  publishDraftInput,
  publishDraftOutput,
} from "@novi/core";
import { and, eq, isNull } from "drizzle-orm";
import type { z } from "zod";
import { createDashboard, saveDashboard } from "../../content/dashboards.ts";
import { createQuestion, updateQuestion, type WithinChange } from "../../content/questions.ts";
import type { Executor } from "../../db/database.ts";
import { drafts, revisions } from "../../db/schema.ts";
import { appLink } from "../answers.ts";
import {
  type DraftRow,
  dashboardDocumentOf,
  noDraft,
  ownDraft,
  questionDocumentOf,
} from "../drafts.ts";
import { defineTool, refuse, type ToolContext } from "../registry.ts";

/** What an agent is told when a publish is refused: what it may do, and what to do instead. */
const ELSEWHERE =
  "This token publishes only into the person's own collection, or into the collections it is limited to, and changes only what it may see. Give the person the draft's link to save it themselves. data.reason says what refused it.";

/**
 * Refuses a draft whose document the app would not save now (a name kept
 * from before the rule on names' characters): drafted again, it is judged
 * as a new one.
 */
function requireNames(parsed: { success: boolean; error?: z.ZodError }): void {
  if (parsed.success) return;
  throw refuse(
    "invalid-request",
    "This draft holds something Novi does not save any more, such as a name with characters a name cannot hold. Make a new draft. data.problems says where.",
    {
      issues: (parsed.error?.issues ?? []).slice(0, 20).map((issue) => ({
        path: issue.path.map(String).join(".") || "(draft)",
        message: issue.message,
      })),
    },
  );
}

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
    // Where it may write, and that it changes nothing it may not see, each save decides in its
    // own transaction through the token's checker; a refusal is told with what to do instead.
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
        requireNames(entityNameSchema.safeParse(fields.name));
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
        // Its names as the app saves a dashboard's: the dashboard's, its tabs', its questions'.
        requireNames(dashboardDocumentSchema.safeParse({ ...fields, revision: 1 }));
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
      if (isNoviError(error) && error.code === "forbidden") {
        throw refuse("forbidden", ELSEWHERE, { reason: error.message });
      }
      if (!(error instanceof PublishedMeanwhile)) throw error;
    }
    const [published] = await services.db.select().from(drafts).where(eq(drafts.id, row.id));
    if (!published || published.publishedAt === null) {
      throw new NoviError("conflict", "The draft could not be published. Try again.");
    }
    return answer(context, published, !mine);
  },
});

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
