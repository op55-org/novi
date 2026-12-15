import {
  type Json,
  NoviError,
  type ParameterValues,
  type Query,
  type ResultSet,
  routeUrl,
  runRoutes,
  type ViewWindowAnswer,
} from "@novi/core";
import type { WindowAsk } from "@novi/viz";
import { runStream } from "../../api/index.ts";
import { t } from "../../i18n/index.ts";
import type { TableReads } from "../visualization/contracts.ts";
import type { KeptView } from "../visualization/keptView.ts";
import { type RunPhase, runError, runPhaseAfter } from "./events.ts";

/**
 * Reading a table a window at a time ("Large tables" in the architecture):
 * what a page's answer is, as a window route names it, and the reader the
 * table's source asks windows of. A window is a run: it streams as one,
 * its `result` followed by the `window` event that says where its list
 * goes on.
 */

/**
 * What a table's windows are of: the answer a page shows, as the route
 * beside the one that ran it names it.
 *
 * - `question`: a saved question as saved, at the revision the page shows.
 * - `card`: a dashboard's card as the dashboard saved it, under the
 *   filters' values its answer ran with, at the revisions the page read.
 * - `query`: a query the page composed.
 *
 * A table of SQL sends its answer's columns as the server sealed them
 * (`WindowAsk.columns`), which the reading holds.
 */
export type WindowTarget =
  | {
      kind: "question";
      questionId: string;
      revision: number;
      parameters?: ParameterValues | undefined;
    }
  | {
      kind: "card";
      dashboardId: string;
      cardId: string;
      revision: number;
      questionRevision: number;
      parameters?: ParameterValues | undefined;
    }
  | {
      kind: "query";
      query: Query;
      parameters?: ParameterValues | undefined;
    };

/** The target of a composed query's table. */
export function queryTarget(query: Query, parameters: ParameterValues | undefined): WindowTarget {
  return { kind: "query", query, ...(parameters === undefined ? {} : { parameters }) };
}

/**
 * Reads windows of `target` through its window route; `refresh` and `view`
 * are the page's (`TableReads`).
 */
export function tableReads(
  target: WindowTarget,
  refresh: () => void,
  view?: KeptView | undefined,
  onFailure?: (error: unknown) => void,
  answerKey = 0,
): TableReads {
  return {
    key: JSON.stringify([target, answerKey]),
    read: (ask, signal, onPhase) =>
      readWindow(target, ask, signal, onPhase).catch((error: unknown) => {
        if (!signal.aborted) onFailure?.(error);
        throw error;
      }),
    refresh,
    ...(view === undefined ? {} : { view }),
  };
}

/**
 * One window of `target`: its rows and where its list goes on, or the
 * server's refusal or failure as a `NoviError` (an expired reading is a
 * `conflict` whose details say `reading: "expired"`). Aborting `signal`
 * closes the connection, which stops the window's statement.
 */
export async function readWindow(
  target: WindowTarget,
  ask: WindowAsk,
  signal: AbortSignal,
  onPhase?: (phase: RunPhase | null) => void,
): Promise<ViewWindowAnswer> {
  const shape = {
    view: ask.view,
    window: ask.window,
    reading: ask.reading,
    ...(ask.fresh ? { fresh: true } : {}),
    ...(ask.columns === undefined ? {} : { columns: ask.columns }),
  };
  const values = target.parameters === undefined ? {} : { parameters: target.parameters };
  let url: string;
  let body: Record<string, Json | undefined>;
  switch (target.kind) {
    case "question":
      url = routeUrl(runRoutes.questionWindow.path, { id: target.questionId });
      body = { revision: target.revision, ...values, ...shape };
      break;
    case "card":
      url = routeUrl(runRoutes.cardWindow.path, { id: target.dashboardId, cardId: target.cardId });
      body = {
        revision: target.revision,
        questionRevision: target.questionRevision,
        ...values,
        ...shape,
      };
      break;
    case "query":
      url = runRoutes.queryWindow.path;
      body = {
        query: target.query as unknown as Json,
        ...values,
        ...shape,
      };
      break;
  }
  // What the stream said, filled in by its events.
  const got: { result?: ResultSet; answer?: ViewWindowAnswer; failure?: NoviError } = {};
  let phase: RunPhase | null = null;
  await runStream(url, body, {
    signal,
    onEvent: (event) => {
      const next = runPhaseAfter(event, phase);
      if (next !== phase && !signal.aborted) {
        phase = next;
        onPhase?.(phase);
      }
      if (event.type === "result" && event.key === undefined) got.result = event.result;
      else if (event.type === "error" && event.key === undefined) got.failure = runError(event);
      else if (event.type === "window" && got.result !== undefined) {
        const { type: _type, ...end } = event;
        got.answer = { ...end, result: got.result };
      }
    },
  });
  if (got.failure !== undefined) throw got.failure;
  const answer = got.answer;
  if (answer === undefined) {
    throw new NoviError(
      "unavailable",
      t("The connection to Novi's server closed before the rows arrived. Try again."),
    );
  }
  return answer;
}
