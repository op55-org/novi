import type { RunRead } from "@novi/connectors";
import { newId, type ParameterValues, type Query, type ResultSet } from "@novi/core";
import { eq } from "drizzle-orm";
import { queryExecutions } from "../db/schema.ts";
import { type RunSource, type RunSpec, runHeld } from "../pipeline/run.ts";
import { scopeFor } from "../pipeline/scope.ts";
import { plainResult } from "../pipeline/stream.ts";
import type { Services } from "../services.ts";
import { type Cell, ROW_BYTES_PER_CALL, rowsWithin } from "./answers.ts";
import { refuse, type ToolContext } from "./registry.ts";

/** What a tool asks of a data source: a query document, or a saved question as it is saved. */
export type CallQuery = ({ query: Query } | { questionId: string }) & {
  /** Values for its parameters, by name. */
  parameters?: ParameterValues | undefined;
  /** At most this many rows, within what the call may still answer with. */
  limit?: number | undefined;
  /** Whether the data source is asked even where an answer is kept. */
  fresh?: boolean | undefined;
};

/** The answer of a tool's query, as far as one call may return it. */
export interface CallAnswer {
  /** What the result is, without its rows: its columns, when it was computed, how many rows it had. */
  result: Omit<ResultSet, "data">;
  /** Its rows in its columns' order, as many as the call may still answer with. */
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
 *
 * A call has one allowance of rows and their bytes (`context.allowance`),
 * which each read takes from, however many a tool makes, one after another
 * or at once. A read of a call that has none left is refused before it runs.
 */
export async function runForCall<T>(
  context: ToolContext,
  asked: CallQuery,
  read: (answer: CallAnswer) => T,
): Promise<T> {
  const { allowance, rowsPerCall } = context;
  const asksFor = Math.min(asked.limit ?? rowsPerCall, allowance.rows);
  if (asksFor < 1) {
    throw refuse(
      "invalid-request",
      `This needs more than one call may answer with: ${rowsPerCall} rows, and ${ROW_BYTES_PER_CALL / 1024} KB of them. ${context.askForLess}`,
    );
  }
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
    rowLimit: asksFor,
    fresh: asked.fresh,
    runId,
  };
  let charged = 0;
  /** Charges what the run is known to have read: once, and what a later account adds to it. */
  const charge = (bytes: number) => {
    if (bytes <= charged) return;
    context.used({ bytesRead: bytes - charged });
    charged = bytes;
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
        // A stopped statement's data source may say only once the call has ended what it billed.
        readLater: (read: RunRead) => charge(read.billedBytes ?? read.bytes ?? 0),
      },
      spec,
    );
  } finally {
    charge(await bytesReadBy(context.services, runId));
  }
  try {
    // What is left now: another read of the call may have ended since this one began.
    const rowLimit = Math.min(asksFor, allowance.rows);
    const { rows, bytes, cut } = rowsWithin(plainResult(held.result), rowLimit, allowance.bytes);
    allowance.rows -= rows.length;
    allowance.bytes -= bytes;
    context.used({ rows: rows.length });
    const { data: _, ...result } = held.result;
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
