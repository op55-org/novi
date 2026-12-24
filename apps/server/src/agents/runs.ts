import { newId, type ParameterValues, type Query, type ResultSet } from "@novi/core";
import { eq } from "drizzle-orm";
import { queryExecutions } from "../db/schema.ts";
import { type RunSource, type RunSpec, runHeld } from "../pipeline/run.ts";
import { scopeFor } from "../pipeline/scope.ts";
import type { Services } from "../services.ts";
import { type Cell, ROW_BYTES_PER_CALL, rowsWithin } from "./answers.ts";
import type { ToolContext } from "./registry.ts";

/** What a tool asks of a data source: a query document, or a saved question as it is saved. */
export type CallQuery = ({ query: Query } | { questionId: string }) & {
  /** Values for its parameters, by name. */
  parameters?: ParameterValues | undefined;
  /** At most this many rows, within the installation's rows per call. */
  limit?: number | undefined;
};

/** The answer of a tool's query, as far as one call may return it. */
export interface CallAnswer {
  /** The result; its rows are held only until `read` returns. */
  result: ResultSet;
  /** Its rows in its columns' order, as many as the answer of one call holds. */
  rows: Cell[][];
  /** The most rows it could hold. */
  rowLimit: number;
  /** Whether rows were left out. */
  truncated: boolean;
}

/**
 * Runs a query for a tool's call through the query pipeline, as the person
 * the call acts for: their access and row policies, the installation's
 * limits, and the budgets apply (a statement for each part it is read in,
 * all taken before any runs), and the budgets are told what it read and
 * returned. This is how a tool reads a data source; `read` makes the tool's
 * answer from the result.
 */
export async function runForCall<T>(
  context: ToolContext,
  asked: CallQuery,
  read: (answer: CallAnswer) => T,
): Promise<T> {
  const rowLimit = Math.min(asked.limit ?? context.rowsPerCall, context.rowsPerCall);
  const runId = newId(context.now);
  const saved = "questionId" in asked;
  const source: RunSource = saved
    ? { type: "question", questionId: asked.questionId }
    : { type: "query", query: asked.query };
  const spec: RunSpec = {
    kind: saved ? "question" : "ad-hoc",
    origin: saved ? "saved" : "composed",
    source,
    values: asked.parameters ?? {},
    rowLimit,
    runId,
  };
  let held: Awaited<ReturnType<typeof runHeld>>;
  try {
    held = await runHeld(
      {
        services: context.services,
        subject: context.subject,
        scope: scopeFor(context.services, context.checker),
        signal: context.signal,
        now: context.now,
        // Taken from the day's budgets once it is planned, before any runs, so calls at once
        // cannot pass them: one, or one for each input of a question over several data sources.
        statements: (count: number) => context.takeStatements(count),
      },
      spec,
    );
  } finally {
    context.used({ bytesRead: await bytesReadBy(context.services, runId) });
  }
  try {
    const { result } = held;
    const { rows, cut } = rowsWithin(result, rowLimit, ROW_BYTES_PER_CALL);
    context.used({ rows: rows.length });
    return read({ result, rows, rowLimit, truncated: result.truncated || cut });
  } finally {
    held.release();
  }
}

/** What a run's statement read at its data source, where the engine says; 0 otherwise. */
async function bytesReadBy(services: Services, runId: string): Promise<number> {
  const [row] = await services.db
    .select({ bytesRead: queryExecutions.bytesRead, bytesBilled: queryExecutions.bytesBilled })
    .from(queryExecutions)
    .where(eq(queryExecutions.id, runId));
  return row?.bytesBilled ?? row?.bytesRead ?? 0;
}
