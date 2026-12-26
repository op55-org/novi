import {
  cardInputSchema,
  ownedQuestionSchema,
  parameterSchema,
  type Query,
  querySchema,
  tabSchema,
  visualizationSchema,
} from "@novi/core";
import { sql } from "drizzle-orm";
import { z } from "zod";
import { type Executor, rowsOf } from "./database.ts";
import { namedReads } from "./question-reads.ts";

/**
 * Agents' drafts as they are stored, and the saved questions one depends
 * on, kept beside its document (`drafts.uses`) so that deleting a question
 * for good finds the drafts that could not be opened without it
 * (`content/deletion.ts`). They are read from what the document says it
 * shows and is built on. An id written in a text, such as a description,
 * is part of that text and names nothing.
 */

/** A question draft as stored. */
export const questionDocumentSchema = z.strictObject({
  version: z.literal(1),
  name: z.string(),
  description: z.string().nullable(),
  query: querySchema,
  visualization: visualizationSchema,
});
export type QuestionDraftDocument = z.infer<typeof questionDocumentSchema>;

/** A dashboard draft as stored: its document without a revision, and its own questions. */
export const dashboardDocumentSchema = z.strictObject({
  version: z.literal(1),
  name: z.string(),
  description: z.string().nullable(),
  parameters: z.array(parameterSchema),
  tabs: z.array(tabSchema),
  cards: z.array(cardInputSchema),
  questions: z.array(ownedQuestionSchema),
});
export type DashboardDraftDocument = z.infer<typeof dashboardDocumentSchema>;

/** A draft to save, or one read back. */
export type DraftDocument =
  | { kind: "question"; document: Pick<QuestionDraftDocument, "query"> }
  | { kind: "dashboard"; document: Pick<DashboardDraftDocument, "cards" | "questions"> };

/** The saved questions a query is built on, directly. */
const builtOn = (query: Query): readonly string[] => namedReads(query).builtOn ?? [];

/** The saved questions a draft shows or is built on, each once, but those that are its own. */
export function draftUses(draft: DraftDocument): string[] {
  if (draft.kind === "question") return [...new Set(builtOn(draft.document.query))];
  const { cards, questions } = draft.document;
  const own = new Set(questions.map((question) => question.id));
  const named = [
    ...cards.flatMap((card) => (card.kind === "question" ? [card.questionId] : [])),
    ...questions.flatMap((question) => builtOn(question.query)),
  ];
  return [...new Set(named.filter((id) => !own.has(id)))];
}

/** A stored document's uses; null for one this release cannot read, which cannot be opened either. */
function storedUses(kind: unknown, document: unknown): string[] | null {
  if (kind === "question") {
    const read = questionDocumentSchema.safeParse(document);
    return read.success ? draftUses({ kind, document: read.data }) : null;
  }
  if (kind === "dashboard") {
    const read = dashboardDocumentSchema.safeParse(document);
    return read.success ? draftUses({ kind, document: read.data }) : null;
  }
  return null;
}

/** Drafts read per statement: a document can be large. */
const BATCH = 100;

/**
 * Writes what each draft uses where nothing is written yet: drafts saved
 * before the column was there. Run after migrating, before the first
 * request, as `fillQuestionReads` is. One this release cannot read is left
 * unwritten. Returns how many it wrote.
 */
export async function fillDraftUses(executor: Executor): Promise<number> {
  let written = 0;
  let after = "00000000-0000-0000-0000-000000000000";
  for (;;) {
    const rows = rowsOf(
      await executor.execute(sql`
        select id::text as id, kind, document from drafts
        where uses is null and id > ${after}::uuid
        order by id limit ${BATCH}`),
    );
    if (rows.length === 0) return written;
    after = String(rows.at(-1)?.id);
    const read = rows.flatMap((row) => {
      const uses = storedUses(row.kind, row.document);
      // A uuid[] as its text form, one parameter per batch whatever its size.
      return uses === null ? [] : [{ id: String(row.id), uses: `{${uses.join(",")}}` }];
    });
    if (read.length === 0) continue;
    await executor.execute(sql`
      update drafts set uses = r.uses::uuid[]
      from unnest(${sql.param(read.map((row) => row.id))}::uuid[],
        ${sql.param(read.map((row) => row.uses))}::text[]) as r(id, uses)
      where drafts.id = r.id`);
    written += read.length;
  }
}
