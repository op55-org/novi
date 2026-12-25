import type { RunRead } from "@novi/connectors";
import { newId, runQueryInput, runQueryOutput } from "@novi/core";
import { eq } from "drizzle-orm";
import { queryExecutions } from "../../db/schema.ts";
import { runHeld } from "../../pipeline/run.ts";
import { scopeFor } from "../../pipeline/scope.ts";
import { ROW_BYTES_PER_CALL, rowsWithin, toolColumn } from "../answers.ts";
import { defineTool } from "../registry.ts";

/** Runs a query document, or a saved question, through the pipeline; a bounded answer. */
export const runQuery = defineTool({
  name: "run_query",
  title: "Run a query",
  description:
    "Runs a query document (as check_query takes it), or a saved question as it is saved, and answers with its columns and rows: at most the installation's rows per call, and at most 64 KB of them, with a note of what was left out, which says too where the rows given come in no particular order (a query with no sort): those are not the top or the first of anything. The person's row policies apply. It takes a statement of the day's budget, or one for each part it is read in when it reads several data sources (see check_query): all before any runs, or none when the budget cannot hold them all. One the cache answers costs the same: a statement, or one for each part. Ask for what matters (filters, groupings, aggregations, a limit) rather than for every row. For a data source Novi copies, `asOf` says when the copy was taken: say so when you answer from it.",
  scope: "data:read",
  discloses: "rows",
  effects: { readOnly: true, idempotent: true },
  input: runQueryInput,
  output: runQueryOutput,
  async handler(context, input) {
    const rowLimit = Math.min(input.limit ?? context.rowsPerCall, context.rowsPerCall);
    const runId = newId(context.now);
    let charged = 0;
    /** Charges what the run is known to have read: once, and what a later account adds to it. */
    const charge = (bytes: number) => {
      if (bytes <= charged) return;
      context.used({ bytesRead: bytes - charged });
      charged = bytes;
    };
    const env = {
      services: context.services,
      subject: context.subject,
      scope: scopeFor(context.services, context.checker),
      signal: context.signal,
      now: context.now,
      // Taken from the day's budgets once it is planned, before any runs, so calls at once
      // cannot pass them: one, or one for each input of a question over several data sources.
      statements: (count: number) => context.takeStatements(count),
      // A stopped statement's data source may say only once the call has ended what it billed.
      readLater: (read: RunRead) => charge(read.billedBytes ?? read.bytes ?? 0),
    };
    let held: Awaited<ReturnType<typeof runHeld>>;
    try {
      held = await runHeld(
        env,
        input.questionId !== undefined
          ? {
              kind: "question",
              origin: "saved",
              source: { type: "question", questionId: input.questionId },
              values: input.parameters ?? {},
              rowLimit,
              runId,
            }
          : {
              kind: "ad-hoc",
              origin: "composed",
              // The input's refinement guarantees one of the two.
              source: { type: "query", query: input.query ?? never() },
              values: input.parameters ?? {},
              rowLimit,
              runId,
            },
      );
    } finally {
      charge(await bytesReadBy(context.services, runId));
    }
    try {
      const result = held.result;
      const { rows, cut } = rowsWithin(result, rowLimit, ROW_BYTES_PER_CALL);
      context.used({ rows: rows.length });
      const truncated = result.truncated || cut;
      // Rows cut from rows in no particular order are some rows, not the top of anything.
      const some =
        result.someRows === undefined
          ? ""
          : " They come in no particular order: they are not the top or the first of anything. Sort the query to get those.";
      return {
        data: { columns: result.columns.map(toolColumn), rows },
        rowCount: rows.length,
        truncated,
        computedAt: result.computedAt,
        fromCache: result.fromCache,
        asOf: result.asOf ?? null,
        note: truncated
          ? `${rows.length} row${rows.length === 1 ? "" : "s"}; more were left out: an answer here holds at most ${rowLimit} rows and ${ROW_BYTES_PER_CALL / 1024} KB.${some} Narrow the query (filters, a grouping, a limit) to get what matters.`
          : `${rows.length} row${rows.length === 1 ? "" : "s"}, all of them.`,
      };
    } finally {
      held.release();
    }
  },
});

/** What a run's statement read at its data source, where the engine says; 0 otherwise. */
async function bytesReadBy(
  services: Parameters<typeof runHeld>[0]["services"],
  runId: string,
): Promise<number> {
  const [row] = await services.db
    .select({ bytesRead: queryExecutions.bytesRead, bytesBilled: queryExecutions.bytesBilled })
    .from(queryExecutions)
    .where(eq(queryExecutions.id, runId));
  return row?.bytesBilled ?? row?.bytesRead ?? 0;
}

function never(): never {
  throw new Error("A run needs a query or a question.");
}
