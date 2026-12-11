import {
  type Json,
  NoviError,
  type ParameterValues,
  type Query,
  type QueryColumn,
  type ResultColumn,
  type ResultSet,
  routeUrl,
  runRoutes,
  type ViewWindowAnswer,
} from "@novi/core";
import type { WindowAsk } from "@novi/viz";
import { runStream } from "../../api/index.ts";
import { t } from "../../i18n/index.ts";
import type { TableReads } from "../visualization/contracts.ts";
import { runError } from "./events.ts";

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
 * - `query`: a query the page composed; for SQL, with the columns its run
 *   described, which the reading holds.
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
      columns?: QueryColumn[] | undefined;
    };

/** A composed SQL query's columns as its run described them, as a window route takes them. */
export function queryColumns(columns: readonly ResultColumn[]): QueryColumn[] {
  return columns.map(({ encoding: _encoding, lossy: _lossy, nonFinite: _nonFinite, ...column }) => {
    return column;
  });
}

/**
 * The target of a composed query's table: a SQL query's carries its
 * result's columns, which the server holds the reading to.
 */
export function queryTarget(
  query: Query,
  parameters: ParameterValues | undefined,
  result: ResultSet,
): WindowTarget {
  return {
    kind: "query",
    query,
    ...(parameters === undefined ? {} : { parameters }),
    ...(query.type === "native" ? { columns: queryColumns(result.columns) } : {}),
  };
}

/** Reads windows of `target` through its window route. */
export function tableReads(target: WindowTarget): TableReads {
  return {
    key: JSON.stringify(target),
    read: (ask, signal) => readWindow(target, ask, signal),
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
): Promise<ViewWindowAnswer> {
  const shape = {
    view: ask.view,
    window: ask.window,
    reading: ask.reading,
    ...(ask.fresh ? { fresh: true } : {}),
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
        ...(target.columns === undefined ? {} : { columns: target.columns as unknown as Json }),
        ...shape,
      };
      break;
  }
  // What the stream said, filled in by its events.
  const got: { result?: ResultSet; answer?: ViewWindowAnswer; failure?: NoviError } = {};
  await runStream(url, body, {
    signal,
    onEvent: (event) => {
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
