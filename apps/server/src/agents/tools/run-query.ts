import { runQueryInput, runQueryOutput } from "@novi/core";
import { ROW_BYTES_PER_CALL, toolColumn } from "../answers.ts";
import { defineTool } from "../registry.ts";
import { runForCall } from "../runs.ts";

/** Runs a query document, or a saved question, through the pipeline; a bounded answer. */
export const runQuery = defineTool({
  name: "run_query",
  title: "Run a query",
  description:
    "Runs a query document (as check_query takes it), or a saved question as it is saved, and answers with its columns and rows: at most the installation's rows per call, and at most 64 KB of them, with a note of what was left out, which says too where the rows given come in no particular order (a query with no sort): those are not the top or the first of anything. The person's row policies apply. It takes a statement of the day's budget, or one for each part it is read in when it reads several data sources (see check_query): all before any runs, or none when the budget cannot hold them all. One the cache answers costs the same: a statement, or one for each part. Ask for what matters (filters, groupings, aggregations, a limit) rather than for every row. An answer may be one kept from some minutes before (`fromCache`), and `computedAt` then says from when: say so when you answer from it. Pass `fresh` to have the data source asked now, where the person wants the numbers of this moment or has just changed the data; it costs the same. For a data source Novi copies, `asOf` says when the copy was taken: say so when you answer from it.",
  scope: "data:read",
  discloses: "rows",
  effects: { readOnly: true, idempotent: true },
  askForLess:
    "Ask for fewer rows with a smaller `limit`, or run a `query` that answers with fewer columns.",
  input: runQueryInput,
  output: runQueryOutput,
  // A saved question runs as it is saved, however it is written.
  composes: (input) => (input.query === undefined ? [] : [input.query]),
  handler(context, input) {
    const { limit, parameters, fresh } = input;
    const asked =
      input.questionId !== undefined
        ? { questionId: input.questionId }
        : // The input's refinement guarantees one of the two.
          { query: input.query ?? never() };
    return runForCall(
      context,
      { ...asked, parameters, limit, fresh },
      ({ result, rows, rowLimit, truncated }) => {
        // Rows cut from rows in no particular order are some rows, not the top of anything.
        const some =
          result.someRows === undefined
            ? ""
            : " They come in no particular order: they are not the top or the first of anything. Sort the query to get those.";
        const kept = result.fromCache
          ? ` This answer was kept from an earlier run, computed ${result.computedAt}: say so when you answer from it, or pass \`fresh\` to ask the data source now.`
          : "";
        return {
          data: { columns: result.columns.map(toolColumn), rows },
          rowCount: rows.length,
          truncated,
          computedAt: result.computedAt,
          fromCache: result.fromCache,
          asOf: result.asOf ?? null,
          note: truncated
            ? `${rows.length} row${rows.length === 1 ? "" : "s"}; more were left out: an answer here holds at most ${rowLimit} rows and ${ROW_BYTES_PER_CALL / 1024} KB.${some} Narrow the query (filters, a grouping, a limit) to get what matters.${kept}`
            : `${rows.length} row${rows.length === 1 ? "" : "s"}, all of them.${kept}`,
        };
      },
    );
  },
});

function never(): never {
  throw new Error("A run needs a query or a question.");
}
