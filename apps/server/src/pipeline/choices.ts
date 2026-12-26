import { isNoviError, type Query, type QueryColumn } from "@novi/core";
import { leavesChoices, outputColumns, requiredMetadata, withChoices } from "@novi/query";
import type { AccessChecker } from "../access/checker.ts";
import type { QuestionRow } from "../content/items.ts";
import type { Services } from "../services.ts";
import { sourceOptions } from "./combine.ts";
import { availableColumns } from "./native-names.ts";
import { type QueryScope, scopeFor } from "./scope.ts";
import { resolveSources, type SourceGraph } from "./sources.ts";

/**
 * What Novi chooses for a question's columns, kept and read.
 *
 * The unit of an automatic grouping and the width of a number of bins come
 * from what is known of the data, and what may be known differs from one
 * person to another: a profile is made from every row, so it is not given
 * to someone whose rows are limited. A question is stored once for
 * everyone, so its columns are kept with nothing chosen ("Created at:
 * Automatic"), and each place that reads them out says what its reader's
 * own run would (`columnsFor`), by the resolving that run does.
 */

type Resolving = Pick<Services, "db" | "pipeline" | "engines">;

/** Whether a graph leaves a choice to Novi, in its query or in a question it reads. */
export const choosing = (graph: SourceGraph): boolean =>
  leavesChoices(graph.root.query) ||
  [...graph.questions.values()].some(({ row }) => leavesChoices(row.query));

/** The columns of a structured query as saved, resolved for the subject of `scope`. */
async function described(
  services: Resolving,
  scope: QueryScope,
  query: Query,
  questionId: string | undefined,
  unchosen: boolean,
): Promise<{ graph: SourceGraph; columns: QueryColumn[] }> {
  const calendar = await scope.calendar(query);
  const graph = await resolveSources(scope, query, {
    rootQuestionId: questionId,
    rootScope: "all",
    trash: "read",
    resolve: ({ engine }) => ({
      ...sourceOptions(services, services.engines.get(engine)?.dialect),
      ...calendar,
      unchosen,
    }),
  });
  return { graph, columns: graph.root.resolved ? outputColumns(graph.root.resolved) : [] };
}

/**
 * The columns of a query as they are kept for everyone, with nothing
 * chosen; null where `graph`, the query resolved, leaves nothing to
 * choose, so that its own columns are as good.
 */
export async function unchosenColumns(
  services: Resolving,
  scope: QueryScope,
  graph: SourceGraph,
  query: Query,
  questionId?: string,
): Promise<QueryColumn[] | null> {
  if (!choosing(graph)) return null;
  return (await described(services, scope, query, questionId, true)).columns;
}

/**
 * The columns kept of a saved question, or of a version of it, as the
 * subject is told them: each with the unit or the bins their own run of it
 * takes. The caller has decided that they may see the question.
 */
export async function columnsFor(
  services: Resolving,
  checker: AccessChecker,
  /** Its id where it is read as it is now: it may not read itself. */
  question: Pick<QuestionRow, "query" | "resultColumns"> & { id?: string },
): Promise<QueryColumn[]> {
  const { id, query, resultColumns } = question;
  const kept = availableColumns({ id: id ?? "", query, resultColumns });
  if (!leavesChoices(query) && requiredMetadata(query).questions.length === 0) return kept;
  try {
    const { graph, columns } = await described(
      services,
      scopeFor(services, checker),
      query,
      id,
      false,
    );
    return choosing(graph) ? withChoices(kept, columns) : kept;
  } catch (error) {
    // One that cannot be resolved for them does not run for them either: no choice is made.
    if (isNoviError(error)) return withChoices(kept, []);
    throw error;
  }
}
