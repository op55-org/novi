import {
  dashboardDocumentSchema,
  entityNameSchema,
  isNoviError,
  NoviError,
  publishDraftInput,
  publishDraftOutput,
  visualizationInputSchema,
} from "@novi/core";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { createDashboardWith, saveDashboard } from "../../content/dashboards.ts";
import { createQuestion, updateQuestion, type WithinChange } from "../../content/questions.ts";
import type { Executor } from "../../db/database.ts";
import { drafts, revisions } from "../../db/schema.ts";
import { appLink } from "../answers.ts";
import {
  type DraftRow,
  dashboardDocumentOf,
  finishDraft,
  noDraft,
  ownDraft,
  questionDocumentOf,
  seesSaved,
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

/** Thrown inside a save's transaction when another save finished the draft first; undoes the save. */
class PublishedMeanwhile extends Error {}

/**
 * Finishes the draft with the save `changed` is, in that save's
 * transaction (`finishDraft`), and records the change's description with
 * its revision. Another save that finished it first, another call's or its
 * person's on the page, makes this one undo its save.
 */
function markPublished(
  context: ToolContext,
  row: DraftRow,
  change: string,
  done: () => void,
): WithinChange {
  return async (tx, changed) => {
    if (!(await finishDraft(tx, row.id, changed, new Date(context.now)))) {
      throw new PublishedMeanwhile();
    }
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

/**
 * What a done draft answers, whoever saved it: what was saved, by its id
 * and link, where this token may see it now (its person's access and the
 * token's limits, `seesSaved`); otherwise only who saved it. Its person's
 * save on the page is told apart from this token's publish by the revision
 * it wrote, which a publish marks with its token.
 */
async function answer(context: ToolContext, row: DraftRow, again: boolean) {
  if (row.publishedId === null || row.publishedRevision === null) {
    throw new Error("A draft marked published names nothing it saved.");
  }
  const [written] = again
    ? await context.services.db
        .select({ tokenId: revisions.agentTokenId })
        .from(revisions)
        .where(
          and(
            eq(revisions.entityType, row.kind),
            eq(revisions.entityId, row.publishedId),
            eq(revisions.revision, row.publishedRevision),
          ),
        )
    : [{ tokenId: context.subject.invocation.tokenId }];
  const byThisToken = written?.tokenId === context.subject.invocation.tokenId;
  const note = !again
    ? "Saved. Everyone who may see where it is can see it now."
    : byThisToken
      ? "This draft was published already; nothing was saved again."
      : "Its person saved this draft themselves; nothing was saved again.";
  if (!(await seesSaved(context.services.db, context.checker, row.kind, row.publishedId))) {
    return {
      note: byThisToken
        ? "This draft was published already, where this token may not see it now; nothing was saved again."
        : note,
    };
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
    note,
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
        requireNames(
          z
            .strictObject({ name: entityNameSchema, visualization: visualizationInputSchema })
            .safeParse({ name: fields.name, visualization: fields.visualization }),
        );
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
        // Its names as the app saves a dashboard's: the dashboard's, its filters', tabs', cards', questions'.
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
 * A new dashboard is made with its document, and the draft marked
 * published, in one transaction (`createDashboardWith`): made whole or not
 * at all. A draft an earlier release left with a dashboard made but its
 * document not saved is saved onto that dashboard, in one transaction too.
 */
async function publishNewDashboard(
  context: ToolContext,
  row: DraftRow,
  fields: Omit<Parameters<typeof saveDashboard>[4], "revision">,
  collectionId: string,
  within: WithinChange,
): Promise<void> {
  const { services, checker, actor } = context;
  if (row.publishedId !== null) {
    await saveDashboard(
      services,
      checker,
      actor,
      row.publishedId,
      { ...fields, revision: 1 },
      { within },
    );
    return;
  }
  await createDashboardWith(services, checker, actor, { ...fields, collectionId }, { within });
}
