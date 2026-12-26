import {
  NoviError,
  newId,
  type ParameterValues,
  type Query,
  type TableView,
  type ViewWindow,
} from "@novi/core";
import { savedCard } from "./card.ts";
import { requireQuestionAt } from "./operations.ts";
import { changedSince, readerOf, readingTarget } from "./readings.ts";
import { inTurn, type RunEnvironment, type RunSpec, runHeld, startingRun } from "./run.ts";
import { errorEvent, type RunStream } from "./stream.ts";

/**
 * The window operations ("Large tables" in the architecture): a window of
 * a table's reading of a saved question, of a dashboard card under its
 * filters, or of a query the client composed. Each needs what running the
 * same needs, and is a run through the pipeline as the person (`run.ts`),
 * streamed as a run is: `started`, heartbeats, the window's `result`, then
 * its `window` event; or `error`. The run opens the reading's token for the
 * person and what is read once it is authorized, and computes the answer's
 * relative periods from the instant the reading holds.
 */

/** What a window request asks, beside what is read. */
export interface WindowRequest {
  view: TableView;
  window: ViewWindow;
  /** The reading's token from an earlier window; null begins a reading. */
  reading: string | null;
  /** Skip the cache (Refresh). */
  fresh?: boolean | undefined;
  values: ParameterValues;
  /** For a table of SQL: its columns as the run that answered the page read them, sealed. */
  columns?: string | undefined;
}

/** Begins a window's stream as a run's begins, before anything is checked; returns its run's id. */
async function begin(env: RunEnvironment, stream: RunStream): Promise<string> {
  const runId = newId(env.services.clock.now().getTime());
  await stream.emit({ type: "started", runId });
  return runId;
}

/** Runs one window and writes it to the stream. */
async function runWindow(
  env: RunEnvironment,
  stream: RunStream,
  runId: string,
  spec: Omit<RunSpec, "runId" | "window" | "values" | "fresh">,
  target: string,
  request: WindowRequest,
): Promise<void> {
  try {
    const subject = env.subject;
    if (subject.type !== "user") {
      throw new NoviError("forbidden", "Only a person signed in reads a table on.");
    }
    const held = await runHeld(
      { ...env, progress: (state) => stream.state("", state) },
      {
        ...spec,
        runId,
        values: request.values,
        fresh: request.fresh,
        window: {
          view: request.view,
          window: request.window,
          token: request.reading,
          columns: request.columns ?? null,
          binding: { reader: readerOf(subject.userId), target },
        },
      },
    );
    try {
      await stream.result(held.result, undefined, held.questionRevision ?? undefined);
      if (held.window !== null) await stream.emit({ type: "window", ...held.window });
    } finally {
      held.release();
    }
  } catch (error) {
    await stream.emit(errorEvent(error));
  }
}

/** A window of a saved question's table, as saved, at `revision`. */
export async function questionWindow(
  env: RunEnvironment,
  stream: RunStream,
  questionId: string,
  revision: number,
  request: WindowRequest,
): Promise<void> {
  const runId = await begin(env, stream);
  try {
    env = startingRun(env);
    await inTurn(env, () =>
      requireQuestionAt(env, questionId, revision, changedSince("This question")),
    );
  } catch (error) {
    await stream.emit(errorEvent(error));
    return;
  }
  await runWindow(
    env,
    stream,
    runId,
    { kind: "question", origin: "saved", source: { type: "question", questionId } },
    readingTarget({ type: "question", questionId, revision, values: request.values }),
    request,
  );
}

/**
 * A window of a dashboard card's table, with the dashboard's filters
 * through its wiring, for the dashboard at `revisions.dashboard` and the
 * card's question at `revisions.question`.
 */
export async function cardWindow(
  env: RunEnvironment,
  stream: RunStream,
  dashboardId: string,
  cardId: string,
  revisions: { dashboard: number; question: number },
  request: WindowRequest,
): Promise<void> {
  const runId = await begin(env, stream);
  let spec: Omit<RunSpec, "runId" | "window" | "values" | "fresh">;
  try {
    env = startingRun(env);
    const { run } = await inTurn(env, () =>
      savedCard(env, dashboardId, cardId, revisions, request.values, {
        dashboard: changedSince("This dashboard"),
        question: changedSince("This card's question"),
      }),
    );
    spec = { kind: "card", ...run };
  } catch (error) {
    await stream.emit(errorEvent(error));
    return;
  }
  await runWindow(
    env,
    stream,
    runId,
    spec,
    readingTarget({
      type: "card",
      dashboardId,
      cardId,
      revision: revisions.dashboard,
      questionRevision: revisions.question,
      values: request.values,
    }),
    request,
  );
}

/** A window of the table of a query the client composed. */
export async function queryWindow(
  env: RunEnvironment,
  stream: RunStream,
  query: Query,
  request: WindowRequest,
): Promise<void> {
  await runWindow(
    env,
    stream,
    await begin(env, stream),
    { kind: "ad-hoc", origin: "composed", source: { type: "query", query } },
    readingTarget({ type: "query", query, values: request.values }),
    request,
  );
}
