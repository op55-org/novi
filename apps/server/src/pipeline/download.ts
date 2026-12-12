import { binaryText, type DriverValue } from "@novi/connectors";
import { type DownloadFormat, NoviError, type ParameterValues, type Query } from "@novi/core";
import type { ParameterWiring } from "@novi/query";
import { and, eq } from "drizzle-orm";
import { canSeeQuestion } from "../content/questions.ts";
import { dashboardCards } from "../db/schema.ts";
import { visibleDashboard } from "./operations.ts";
import {
  type DownloadColumn,
  type OpenDownload,
  openDownload,
  type RunEnvironment,
  type RunSpec,
} from "./run.ts";
import { QUEUE_BYTES, textPieces } from "./stream.ts";

/**
 * Downloads: every row of a saved question, a dashboard card, or a query
 * the client composed, as a file. Each is the same run as showing it (the
 * same authorization, row policies, and phases up to `compile`), but its
 * rows go from the driver to the response as they are read: nothing is
 * collected or cached.
 *
 * - **Limits of its own.** At most `downloadMaxRows` rows and about
 *   `downloadMaxBytes` read; the file ends at the row or byte limit. Its
 *   time limit, `downloadTimeoutMs`, runs from its start (less its waits
 *   for a turn) to the client's reading of its last byte. It holds a place
 *   at the data source until its last row is written. A question over
 *   several data sources is combined whole before the first byte and held
 *   as an input is kept (`openCombined`), counted against the server's
 *   result memory as the person's, so it holds no place to combine while
 *   it is written.
 * - **Exact values.** Values are written as the data source gave them:
 *   numbers sent as digits stay digits (never rounded through a double),
 *   text as it is, a time sent as text as written. A time sent as a number
 *   is written in ISO 8601 (an instant in UTC with `Z`, a local time
 *   without a zone, a date as a day). Binary is written as its length.
 * - **CSV** follows RFC 4180, UTF-8 with a byte order mark (so spreadsheets
 *   read it as UTF-8), headed by display names. A cell that a spreadsheet
 *   would read as a formula (it starts with `=`, `+`, `-`, `@`, a tab, or a
 *   carriage return) gets a leading `'`, unless it is a plain number.
 * - **JSON lines**: one object per row, keyed by the columns' names; a
 *   number sent as digits is written as a JSON number with those digits.
 * - **Failures.** A refusal before the first row answers as any route does.
 *   After that, a failure, the time limit, or a client that reads nothing
 *   for `stallMs` breaks the stream, so the file is not taken for whole,
 *   and gives back everything the download holds. Closing the connection
 *   cancels the statement.
 */

/** A file's name and type, and how its rows are written. */
interface FileFormat {
  extension: string;
  contentType: string;
  head(columns: readonly DownloadColumn[]): string;
  row(values: readonly DriverValue[], columns: readonly DownloadColumn[]): string;
}

/** The longest name a download's file is given, before its extension. */
const MAX_NAME = 120;
/** Epoch milliseconds a `Date` can hold. */
const EPOCH_LIMIT = 8.64e15;
/** A plain number as people write one: a spreadsheet reads it as a number, never a formula. */
const PLAIN_NUMBER = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i;
/** A number in JSON's own grammar, which can be written as it is. */
const JSON_NUMBER = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:e[+-]?\d+)?$/i;
/** What makes a spreadsheet read a cell as a formula. */
const FORMULA_START = /^[=+\-@\t\r]/;

/**
 * A value as text, exactly as the data source gave it. `bare` when JSON
 * may hold it unquoted: a number written as digits, or a boolean. Null
 * stays null.
 */
function exact(value: DriverValue, column: DownloadColumn): { text: string; bare: boolean } | null {
  if (value === null) return null;
  if (typeof value === "string") {
    const numeric =
      column.baseType === "integer" || column.baseType === "decimal" || column.baseType === "float";
    return { text: value, bare: numeric && JSON_NUMBER.test(value) };
  }
  if (typeof value === "bigint") return { text: value.toString(), bare: true };
  if (typeof value === "boolean") return { text: String(value), bare: true };
  if (typeof value === "number") {
    if (column.time !== null && Number.isFinite(value) && Math.abs(value) <= EPOCH_LIMIT) {
      const iso = new Date(value).toISOString();
      if (column.time === "date") return { text: iso.slice(0, 10), bare: false };
      if (column.time === "instant" || column.time === "auto") return { text: iso, bare: false };
      // A local time: the wall clock the number stands for, without a zone.
      return { text: iso.slice(0, -1), bare: false };
    }
    return { text: String(value), bare: Number.isFinite(value) };
  }
  if ("byteLength" in value) return { text: binaryText(value.byteLength), bare: false };
  return { text: "", bare: false };
}

/** One CSV cell: escaped against formulas, quoted when it must be. */
function csvCell(text: string | null): string {
  if (text === null) return "";
  const safe = FORMULA_START.test(text) && !PLAIN_NUMBER.test(text) ? `'${text}` : text;
  return /[",\r\n]/.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe;
}

const CSV: FileFormat = {
  extension: "csv",
  contentType: "text/csv; charset=utf-8",
  head: (columns) => `﻿${columns.map((column) => csvCell(column.displayName)).join(",")}\r\n`,
  row: (values, columns) =>
    `${columns.map((column, index) => csvCell(exact(values[index] ?? null, column)?.text ?? null)).join(",")}\r\n`,
};

/** Column names made unique, so each is one key of a row's object. */
function uniqueNames(columns: readonly DownloadColumn[]): string[] {
  const seen = new Map<string, number>();
  return columns.map((column) => {
    const count = (seen.get(column.name) ?? 0) + 1;
    seen.set(column.name, count);
    return count === 1 ? column.name : `${column.name}_${count}`;
  });
}

function jsonLines(): FileFormat {
  let keys: string[] = [];
  return {
    extension: "jsonl",
    contentType: "application/jsonl; charset=utf-8",
    head: (columns) => {
      keys = uniqueNames(columns).map((name) => JSON.stringify(name));
      return "";
    },
    row: (values, columns) => {
      const parts = columns.map((column, index) => {
        const value = exact(values[index] ?? null, column);
        const json = value === null ? "null" : value.bare ? value.text : JSON.stringify(value.text);
        return `${keys[index]}:${json}`;
      });
      return `{${parts.join(",")}}\n`;
    },
  };
}

/** `Content-Disposition` for a file named after `name`, readable by every browser. */
export function attachment(name: string, extension: string): string {
  const cleaned =
    name
      .replace(/[\p{Cc}\\/:*?"<>|]+/gu, " ")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, MAX_NAME) || "Download";
  const full = `${cleaned}.${extension}`;
  const ascii = full.replace(/[^\x20-\x7e]/g, "_").replaceAll("%", "_");
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(full)}`;
}

/** What a download stops on when its client reads nothing. */
const stalled = () =>
  new NoviError(
    "query-cancelled",
    "The download was stopped because nothing read it for too long.",
  );

/** What a download stops on at its time limit, its file not yet read whole. */
const outOfTime = () =>
  new NoviError(
    "query-timeout",
    "The download took longer than allowed and was stopped before its file was whole. Download fewer rows, or ask an administrator to raise the time limit for downloads.",
  );

/**
 * The response for a download whose statement is running: the file,
 * written as the client reads it, a piece of at most `PIECE_BYTES` at a
 * time (at most `QUEUE_BYTES` and a piece wait to be read, whatever a
 * row's size). It ends at its time limit (`OpenDownload.deadline`) unless
 * its client has read its last byte by then: the file is closed only once
 * nothing of it waits to be read, and until then the limit breaks it as a
 * stall does.
 */
function fileResponse(
  env: RunEnvironment,
  download: OpenDownload,
  format: FileFormat,
  name: string,
): Response {
  const encoder = new TextEncoder();
  const { columns, batches, maxRows } = download;
  const { logger, pipeline } = env.services;
  let rows = 0;
  let stall: NodeJS.Timeout | undefined;
  let limit: NodeJS.Timeout | undefined;
  /** Every row the file holds is read from the data source: its place is given back. */
  let written = false;
  /** The rest of the last batch's text, queued a piece at a time as the client reads. */
  let rest: Generator<string> | null = null;
  let released = false;
  let ended = false;
  /**
   * Gives back what the download holds (its place, its pool, a held
   * answer), once: the statement is stopped unless its rows ran out
   * (`complete`).
   */
  const release = (complete: boolean) => {
    if (released) return;
    released = true;
    if (!complete) download.stop();
    void batches.return?.().catch(() => undefined);
    download.release();
  };
  /** Ends the download once, with `error` unless its client read it whole: the run is recorded. */
  const end = (error?: unknown) => {
    if (ended) return;
    ended = true;
    clearTimeout(stall);
    clearTimeout(limit);
    release(false);
    download.finish(rows, error).catch((failure: unknown) => {
      logger.warn("Ending a download failed.", { error: failure });
    });
  };
  let fail: (error: NoviError) => void = (error) => end(error);
  const body = new ReadableStream<Uint8Array>(
    {
      start(controller) {
        // Broken, as a stalled one is, so the file is never taken for whole.
        fail = (error) => {
          if (ended) return;
          try {
            controller.error(error);
          } catch {
            // Already closed.
          }
          end(error);
        };
        limit = setTimeout(() => fail(outOfTime()), Math.max(0, download.deadline - Date.now()));
        limit.unref?.();
        const head = format.head(columns);
        if (head !== "") controller.enqueue(encoder.encode(head));
      },
      async pull(controller) {
        clearTimeout(stall);
        if (ended) return;
        try {
          for (;;) {
            if (rest !== null) {
              const piece = rest.next();
              if (!piece.done) {
                controller.enqueue(encoder.encode(piece.value));
                break;
              }
              rest = null;
            }
            if (written) {
              // Closed once the client has read what waited: its last byte is taken.
              if ((controller.desiredSize ?? 0) >= QUEUE_BYTES) {
                controller.close();
                end();
              }
              return;
            }
            const next = await batches.next();
            if (ended) return;
            let text = "";
            let full = next.done === true;
            if (next.done) {
              // Rows the driver says were cut end the file at a limit, as Novi's own do.
              release(next.value.complete);
            } else {
              for (const row of next.value) {
                const oversize = row.some(
                  (value) => typeof value === "object" && value !== null && "oversize" in value,
                );
                if (rows >= maxRows || oversize) {
                  full = true;
                  break;
                }
                text += format.row(row, columns);
                rows++;
              }
            }
            if (full) {
              written = true;
              release(false);
            }
            if (text !== "") rest = textPieces(text);
          }
          // The queue is full and the client reads nothing: stop rather than hold what it holds.
          if ((controller.desiredSize ?? 1) <= 0) {
            stall = setTimeout(() => fail(stalled()), pipeline.limits.stallMs);
          }
        } catch (error) {
          try {
            controller.error(error);
          } catch {
            // Already closed.
          }
          end(error);
        }
      },
      cancel() {
        end(new NoviError("query-cancelled", "The download was cancelled."));
      },
    },
    { highWaterMark: QUEUE_BYTES, size: (chunk) => chunk.byteLength },
  );
  return new Response(body, {
    status: 200,
    headers: {
      "content-type": format.contentType,
      "content-disposition": attachment(name, format.extension),
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    },
  });
}

/** Opens a download as `spec` says and answers with its file named `name`. */
async function download(
  env: RunEnvironment,
  spec: Omit<RunSpec, "kind">,
  format: DownloadFormat,
  name: string,
): Promise<Response> {
  const open = await openDownload(env, { ...spec, kind: "download" });
  const named =
    open.asOf === null ? name : `${name} (as of ${wallClock(open.asOf, open.timeZone)})`;
  return fileResponse(env, open, format === "csv" ? CSV : jsonLines(), named);
}

/**
 * An instant as the report zone's clock shows it, for a file's name:
 * `2026-12-10 14.05` (no colon, which some systems refuse in names).
 */
export function wallClock(instant: Date, timeZone: string): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(instant);
  const part = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find((each) => each.type === type)?.value ?? "";
  return `${part("year")}-${part("month")}-${part("day")} ${part("hour")}.${part("minute")}`;
}

/** A saved question's name, for its file; the run itself decides whether it may be read. */
async function questionName(env: RunEnvironment, questionId: string): Promise<string> {
  const question = await env.scope.question(questionId);
  return question && (await env.scope.canViewQuestion(question)) ? question.name : "Question";
}

/**
 * Refuses a download for a revision of a question that is not its current
 * one, to someone who may see it: its collection and its data
 * (`canSeeQuestion`). Anyone else is refused by the run, as for a question
 * that does not exist or whose data they may not see, whatever revision
 * they sent, so a revision tells them nothing. The run reads the question
 * through the same scope, so it reads the revision checked here.
 */
async function requireQuestionAt(
  env: RunEnvironment,
  questionId: string,
  revision: number,
  message: string,
): Promise<void> {
  const question = await env.scope.question(questionId);
  if (!question) return;
  if (!(await canSeeQuestion(env.services, env.scope.checker, question))) return;
  if (question.revision !== revision) throw new NoviError("conflict", message);
}

/** Downloads a saved question as saved, at `revision`, with values for its own tags. */
export async function downloadQuestion(
  env: RunEnvironment,
  questionId: string,
  revision: number,
  values: ParameterValues,
  format: DownloadFormat,
): Promise<Response> {
  await requireQuestionAt(
    env,
    questionId,
    revision,
    "This question changed since you opened it. Reload it to download what it is now.",
  );
  return download(
    env,
    { origin: "saved", source: { type: "question", questionId }, values },
    format,
    await questionName(env, questionId),
  );
}

/** Downloads a query the client composed. */
export async function downloadAdHoc(
  env: RunEnvironment,
  query: Query,
  values: ParameterValues,
  format: DownloadFormat,
): Promise<Response> {
  return download(
    env,
    { origin: "composed", source: { type: "query", query }, values },
    format,
    "Query",
  );
}

/**
 * Downloads a dashboard card's question with the dashboard's filters
 * through its wiring, for the dashboard at `revisions.dashboard` and the
 * card's question at `revisions.question`.
 */
export async function downloadCard(
  env: RunEnvironment,
  dashboardId: string,
  cardId: string,
  revisions: { dashboard: number; question: number },
  values: ParameterValues,
  format: DownloadFormat,
): Promise<Response> {
  const dashboard = await visibleDashboard(env, dashboardId);
  if (dashboard.revision !== revisions.dashboard) {
    throw new NoviError(
      "conflict",
      "This dashboard changed since you opened it. Reload it to download what it shows now.",
    );
  }
  const parameters = new Map(dashboard.parameters.map((parameter) => [parameter.id, parameter]));
  const unknown = Object.keys(values).find((id) => !parameters.has(id));
  if (unknown !== undefined) {
    throw new NoviError("invalid-request", `This dashboard has no filter "${unknown}".`);
  }
  const [card] = await env.services.db
    .select()
    .from(dashboardCards)
    .where(and(eq(dashboardCards.dashboardId, dashboardId), eq(dashboardCards.id, cardId)));
  if (card?.kind !== "question" || card.questionId === null) {
    throw new NoviError("not-found", "There is no such question card on this dashboard.");
  }
  await requireQuestionAt(
    env,
    card.questionId,
    revisions.question,
    "This card's question changed since you opened the dashboard. Reload it to download what it shows now.",
  );
  const wiring: ParameterWiring[] = card.wiring.flatMap((wire) => {
    const parameter = parameters.get(wire.parameterId);
    return parameter ? [{ parameter, target: wire.target }] : [];
  });
  const title = card.overrides.title;
  return download(
    env,
    {
      origin: "saved",
      source: { type: "question", questionId: card.questionId },
      dashboardId,
      wiring,
      values,
    },
    format,
    typeof title === "string" && title.trim() !== ""
      ? title
      : await questionName(env, card.questionId),
  );
}
