import { csvCell, csvRow, type DriverValue, jsonRow, valueBytes } from "@novi/connectors";
import {
  DOWNLOAD_ID_HEADER,
  type DownloadCut,
  type DownloadFormat,
  EXCEL_LIMITS,
  NoviError,
  type ParameterValues,
  type Query,
  REPORT_LIMITS,
  type ViewSort,
} from "@novi/core";
import { fileColumnNames } from "@novi/query";
import { savedCard } from "./card.ts";
import { requireQuestionAt } from "./operations.ts";
import { type DownloadOrder, readerOf } from "./readings.ts";
import {
  inTurn,
  jsonKeys,
  type OpenDownload,
  openDownload,
  type RunEnvironment,
  type RunSpec,
  startingRun,
} from "./run.ts";
import { requireSheet, sheet } from "./spreadsheet.ts";
import { bytePieces, PIECE_BYTES, QUEUE_BYTES } from "./stream.ts";

/**
 * Downloads: every row of a saved question, a dashboard card, or a query
 * the client composed, as a file. Each is the same run as showing it (the
 * same authorization, row policies, and phases up to `compile`). No download
 * uses the cache. Rows stream from the driver unless a combined answer or
 * a final SQL column check must finish first. In the latter case batches
 * wait in an encrypted temporary file (`checkedDownload`).
 *
 * - **Limits of its own.** At most `downloadMaxRows` rows and about
 *   `downloadMaxBytes` read. A checked file must also fit that many bytes
 *   sealed, or it is refused. A stream ends at the row or byte limit, and
 *   before a row of more than `downloadMaxRowBytes`, which is never taken
 *   in (a value longer than the runtime's longest string cannot be). Its
 *   time limit, `downloadTimeoutMs`, runs from its start (less its waits
 *   for a turn) to the client's reading of its last byte. It holds a place
 *   at the data source until its last row is written. A question over
 *   several data sources is combined whole before the first byte and held
 *   as an input is kept (`openCombined`), counted against the server's
 *   result memory as the person's, so it holds no place to combine while
 *   it is written.
 * - **An outcome.** A file that ends at a limit is a valid file of the
 *   first rows, and nothing in it says so: it holds rows only. Its
 *   response names the download (`DOWNLOAD_ID_HEADER`), and how it ended
 *   is recorded with its run before the file ends or breaks, on whichever
 *   server wrote it. Whoever has read to that point can then ask any
 *   server whether it is all of the answer, or why it broke
 *   (`access/downloads.ts`). A report has nobody to ask, so its file is
 *   refused instead.
 * - **Exact values.** Values are written as the data source gave them:
 *   numbers sent as digits stay digits (never rounded through a double),
 *   text as it is, a time sent as text as written. A time sent as a number
 *   is written in ISO 8601 (an instant in UTC with `Z`, a local time
 *   without a zone, a date as a day). Binary is written as its length.
 * - **In the order on screen.** A table that reads on and that a person
 *   sorted downloads in that sort, every row listed as its windows list
 *   them (`compileOrdered`); otherwise in the question's own order.
 * - **Excel** (`spreadsheet.ts`): a workbook of one sheet, named after the
 *   question or the card, in which a number, a day, a time, and text are
 *   what they are. It holds only what Excel does (`EXCEL_LIMITS`): it ends
 *   at Excel's last row, and before a row with a text no cell holds, cut by
 *   `format`, for a CSV goes on past there. More columns than a sheet has
 *   are refused before it starts.
 * - **CSV** follows RFC 4180, UTF-8 with a byte order mark (so spreadsheets
 *   read it as UTF-8), headed by display names. A cell that a spreadsheet
 *   would read as a formula (it starts with `=`, `+`, `-`, `@`, a tab, or a
 *   carriage return) gets a leading `'`, unless it is a plain number.
 * - **JSON lines**: one object per row, keyed by unique display labels; a
 *   number sent as digits is written as a JSON number with those digits.
 * - **Failures.** A refusal before the first row answers as any route does.
 *   After that, a failure, the time limit, or a client that reads nothing
 *   for `stallMs` breaks the stream, so the file is not taken for whole,
 *   and gives back everything the download holds. Closing the connection
 *   cancels the statement.
 */

/** How a file is written: the bytes it begins with, then its rows' text, a part at a time. */
interface FileWriter {
  head(): Uint8Array;
  /** A row's text, or null where the format cannot hold one of its values: the file ends before it. */
  row(values: readonly DriverValue[]): string | null;
  /** The bytes of `text`, a piece at a time; after the `last` of it, the file's end. */
  pieces(text: string, last: boolean): Iterator<Uint8Array> | AsyncIterator<Uint8Array>;
  /** Lets go of what it holds, where the file is not written to its end. */
  close?(): void;
}

/** A file's name and type, and how it is written. */
interface FileFormat {
  extension: string;
  contentType: string;
  /** The most rows of an answer it holds, where that is its own to say. */
  maxRows?: number;
  /** Begins a file of the download named `name`, or refuses what it cannot hold. */
  open(download: OpenDownload, name: string): FileWriter;
}

const NO_BYTES = new Uint8Array();

/** The longest name a download's file is given, before its extension. */
const MAX_NAME = 120;
const CSV: FileFormat = {
  extension: "csv",
  contentType: "text/csv; charset=utf-8",
  open: ({ columns }) => ({
    head: () =>
      new TextEncoder().encode(`\ufeff${fileColumnNames(columns, csvCell).join(",")}\r\n`),
    row: (values) => csvRow(values, columns),
    pieces: bytePieces,
  }),
};

const JSON_LINES: FileFormat = {
  extension: "jsonl",
  contentType: "application/jsonl; charset=utf-8",
  open: ({ columns }) => {
    const keys = jsonKeys(columns);
    return {
      head: () => NO_BYTES,
      row: (values) => jsonRow(values, columns, keys),
      pieces: bytePieces,
    };
  },
};

const EXCEL: FileFormat = {
  extension: "xlsx",
  contentType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  maxRows: EXCEL_LIMITS.rows,
  open: ({ columns, timeZone, sourceTimeZone }, name) => {
    requireSheet(columns);
    return sheet({ columns, name, timeZone, sourceTimeZone });
  },
};

const FORMATS: Record<DownloadFormat, FileFormat> = { xlsx: EXCEL, csv: CSV, jsonl: JSON_LINES };

/** `Content-Disposition` for a file named after `name`, readable by every browser. */
export function attachment(name: string, extension: string): string {
  const cleaned =
    name
      .replace(/[\p{Cc}\\/:*?"<>|]+/gu, " ")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, MAX_NAME)
      // Half a character, such as an emoji the length cut in two, has no address.
      .replace(/\p{Surrogate}/gu, "") || "Download";
  const full = `${cleaned}.${extension}`;
  const ascii = full.replace(/[^\x20-\x7e]/g, "_").replaceAll("%", "_");
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(full)}`;
}

/**
 * The longest a file waits, ended or broken, for how it ended to be
 * recorded, in milliseconds. Past it the file ends all the same, and
 * whoever asks is told that there is no such download, never that it is whole.
 */
export const RECORD_WAIT_MS = 10_000;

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

/** Whether a driver kept a value of `row` out for its size: the rows end before it. */
const keptOut = (row: readonly DriverValue[]): boolean =>
  row.some((value) => typeof value === "object" && value !== null && "oversize" in value);

/**
 * What cut a file before `row`, of which the driver kept a value out: the
 * row is past what one may hold, or else what the download may still read
 * ran out in it.
 */
function cutBefore(row: readonly DriverValue[], maxRowBytes: number): DownloadCut {
  const bytes = row.reduce<number>((sum, value) => sum + valueBytes(value), 0);
  return bytes > maxRowBytes ? "value" : "bytes";
}

/**
 * The response for a download whose statement is running: the file
 * `writer` writes, as the client reads it, a piece of about `PIECE_BYTES` at a
 * time (at most `QUEUE_BYTES` and a piece wait to be read, whatever a
 * row's size). It ends at its time limit (`OpenDownload.deadline`) unless
 * its client has read its last byte by then: the file is closed only once
 * nothing of it waits to be read, and until then the limit breaks it as a
 * stall does. How it ended is recorded before it is closed or broken, so
 * its reader can ask at once.
 */
function fileResponse(
  env: RunEnvironment,
  download: OpenDownload,
  format: FileFormat,
  writer: FileWriter,
  disposition: string,
): Response {
  const { batches } = download;
  const formatRows = format.maxRows ?? Number.POSITIVE_INFINITY;
  const { logger, pipeline } = env.services;
  const signal = AbortSignal.any([env.signal, pipeline.lifetime]);
  let rows = 0;
  /** The limit that ended the file before its answer's last row. */
  let cut: DownloadCut | null = null;
  let stall: NodeJS.Timeout | undefined;
  let limit: NodeJS.Timeout | undefined;
  /** Every row the file holds is read from the data source: its place is given back. */
  let written = false;
  /** The rows read from the data source and not yet written, from `next` on. */
  let batch: readonly DriverValue[][] = [];
  let next = 0;
  /** The rest of the last text's bytes, queued a piece at a time as the client reads. */
  let rest: ReturnType<FileWriter["pieces"]> | null = null;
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
  /**
   * Ends the download once, with `error` unless its client read it whole.
   * Settles, and never rejects, once the run is recorded, could not be, or
   * was not within `RECORD_WAIT_MS`.
   */
  const end = async (error?: unknown): Promise<void> => {
    if (ended) return;
    ended = true;
    signal.removeEventListener("abort", cancelled);
    clearTimeout(stall);
    clearTimeout(limit);
    release(false);
    batch = [];
    writer.close?.();
    const recorded = download
      .finish(rows, error, error === undefined ? cut : null)
      .catch((failure: unknown) => {
        logger.warn("Ending a download failed.", { error: failure });
      });
    let waiting: NodeJS.Timeout | undefined;
    const late = new Promise<void>((resolve) => {
      waiting = setTimeout(() => {
        logger.warn("A download's end was not recorded in time; its file ends without it.", {
          runId: download.id,
        });
        resolve();
      }, RECORD_WAIT_MS);
      waiting.unref?.();
    });
    await Promise.race([recorded, late]);
    clearTimeout(waiting);
  };
  /** Ends the download with `error`, and only then breaks its file, so it is never taken for whole. */
  const breakOff = async (
    controller: ReadableStreamDefaultController<Uint8Array>,
    error: unknown,
  ): Promise<void> => {
    if (ended) return;
    await end(error);
    try {
      controller.error(error);
    } catch {
      // Its reader has left meanwhile.
    }
  };
  let fail: (error: NoviError) => void = (error) => void end(error);
  const cancelled = () => fail(new NoviError("query-cancelled", "The download was cancelled."));
  const body = new ReadableStream<Uint8Array>(
    {
      start(controller) {
        fail = (error) => void breakOff(controller, error);
        // A paused reader may never pull again after the server stops.
        if (signal.aborted) return cancelled();
        signal.addEventListener("abort", cancelled, { once: true });
        limit = setTimeout(() => fail(outOfTime()), Math.max(0, download.deadline - Date.now()));
        limit.unref();
        const head = writer.head();
        if (head.byteLength > 0) controller.enqueue(head);
      },
      async pull(controller) {
        clearTimeout(stall);
        if (ended) return;
        try {
          for (;;) {
            if (rest !== null) {
              const piece = await rest.next();
              if (ended) return;
              if (!piece.done) {
                controller.enqueue(piece.value);
                break;
              }
              rest = null;
            }
            if (written) {
              // Closed once the client has read what waited: its last byte is taken.
              if ((controller.desiredSize ?? 0) >= QUEUE_BYTES) {
                await end();
                controller.close();
              }
              return;
            }
            let text = "";
            if (next === batch.length) {
              const read = await batches.next();
              if (ended) return;
              next = 0;
              batch = read.done ? [] : read.value;
              if (read.done) {
                // Rows the driver says were cut end the file at a limit, as Novi's own do.
                release(read.value.complete);
                if (!read.value.complete) cut = read.value.cut === "rows" ? "rows" : "bytes";
                written = true;
              } else if (read.value.fileText !== undefined) {
                // Written by the engine's process, no further than `maxRows`: they come before its rows, if any.
                text = read.value.fileText.text;
                rows += read.value.fileText.rows;
              }
            }
            // A part of the batch at a time, so its text is never held whole.
            while (cut === null && next < batch.length && text.length < PIECE_BYTES) {
              const row = batch[next] as DriverValue[];
              // The server's own limits first: past one, another format holds no more either.
              if (rows >= download.maxRows) cut = "rows";
              else if (keptOut(row)) cut = cutBefore(row, pipeline.limits.downloadMaxRowBytes);
              else if (rows >= formatRows) cut = "format";
              else {
                const line = writer.row(row);
                if (line === null) cut = "format";
                else {
                  text += line;
                  rows++;
                  next++;
                }
              }
            }
            if (cut !== null) {
              if (env.scope.checker.report)
                throw new NoviError(
                  "query-too-large",
                  "The whole CSV exceeds a download limit. Choose fewer rows.",
                );
              written = true;
              release(false);
              batch = [];
            }
            if (text !== "" || written) rest = writer.pieces(text, written);
          }
          // The queue is full and the client reads nothing: stop rather than hold what it holds.
          if ((controller.desiredSize ?? 1) <= 0) {
            stall = setTimeout(() => fail(stalled()), pipeline.limits.stallMs);
          }
        } catch (error) {
          await breakOff(controller, error);
        }
      },
      cancel() {
        void end(new NoviError("query-cancelled", "The download was cancelled."));
      },
    },
    { highWaterMark: QUEUE_BYTES, size: (chunk) => chunk.byteLength },
  );
  return new Response(body, {
    status: 200,
    headers: {
      "content-type": format.contentType,
      "content-disposition": disposition,
      [DOWNLOAD_ID_HEADER]: download.id,
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    },
  });
}

/**
 * Answers with `download` as a file of `format`, named `file`, the thing
 * downloaded being named `name`. What the format cannot hold is refused,
 * and the download ended, before the file begins.
 */
async function respond(
  env: RunEnvironment,
  download: OpenDownload,
  format: FileFormat,
  name: string,
  file = name,
): Promise<Response> {
  let disposition: string;
  let writer: FileWriter;
  try {
    disposition = attachment(file, format.extension);
    writer = format.open(download, name);
  } catch (error) {
    download.stop();
    void download.batches.return?.().catch(() => undefined);
    await download.finish(0, error);
    throw error;
  }
  return fileResponse(env, download, format, writer, disposition);
}

/**
 * What a download of a table that reads on sends to be in the order on
 * screen (the download routes' `sort` and `columns`): none, or the sort a
 * person gave the table, and for SQL its answer's sealed columns.
 */
export interface DownloadSort {
  sort?: readonly ViewSort[] | undefined;
  columns?: string | undefined;
}

/** The order a download is in, as the run takes it: the question's own where none was sent. */
function orderOf(env: RunEnvironment, sent: DownloadSort): DownloadOrder | undefined {
  if (sent.sort === undefined) return undefined;
  // Columns are sealed for a person signed in: anyone else's are the saved question's.
  const subject = env.subject;
  if (subject.type !== "user") return { sort: sent.sort, columns: null, reader: "" };
  return { sort: sent.sort, columns: sent.columns ?? null, reader: readerOf(subject.userId) };
}

/**
 * Opens a download as `spec` says, in the order `sorted` gives, and answers
 * with its file named `name`.
 */
async function download(
  env: RunEnvironment,
  spec: Omit<RunSpec, "kind">,
  sorted: DownloadSort,
  format: DownloadFormat,
  name: string,
): Promise<Response> {
  const open = await openDownload(env, {
    ...spec,
    kind: "download",
    // Nor the inputs of a combined one: the file says no time, so it is read as it is written.
    fresh: true,
    format,
    order: orderOf(env, sorted),
  });
  const named =
    open.asOf === null ? name : `${name} (as of ${wallClock(open.asOf, open.timeZone)})`;
  return respond(env, open, FORMATS[format], name, named);
}

/**
 * An instant as the report zone's clock shows it, for a file's name:
 * `2026-12-10 14.05` (no colon, which some systems refuse in names).
 */
function wallClock(instant: Date, timeZone: string): string {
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
 * Downloads a saved question as saved, at `revision`, with values for its
 * own tags, in the order `sorted` gives.
 */
export async function downloadQuestion(
  env: RunEnvironment,
  questionId: string,
  revision: number,
  values: ParameterValues,
  format: DownloadFormat,
  sorted: DownloadSort = {},
): Promise<Response> {
  env = startingRun(env);
  const name = await inTurn(env, async () => {
    await requireQuestionAt(
      env,
      questionId,
      revision,
      "This question changed since you opened it. Reload it to download what it is now.",
    );
    return questionName(env, questionId);
  });
  return download(
    env,
    { origin: "saved", source: { type: "question", questionId }, values },
    sorted,
    format,
    name,
  );
}

/** Complete CSVs may be reused within one job. Together they hold at most one attachment budget. */
export async function subscriptionCsv(
  env: RunEnvironment,
  questionId: string,
  values: ParameterValues,
  files: Map<string, Buffer>,
) {
  const open = await openDownload(
    env,
    {
      kind: "subscription-csv",
      format: "csv",
      origin: "saved",
      source: { type: "question", questionId },
      values,
    },
    files,
  );
  if (Buffer.isBuffer(open)) return open;
  const response = await respond(env, open, CSV, "answer");
  const reader = response.body?.getReader();
  if (!reader) return null;
  const chunks: Buffer[] = [];
  let size = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) {
      const content = Buffer.concat(chunks);
      const held = Array.from(files.values()).reduce((sum, f) => sum + f.length, 0);
      if (open.attachmentKey && held + size <= REPORT_LIMITS.csvBytes)
        files.set(open.attachmentKey, content);
      return content;
    }
    size += value.length;
    if (size > REPORT_LIMITS.csvBytes) {
      await reader.cancel();
      return null;
    }
    chunks.push(Buffer.from(value));
  }
}

/** Downloads a query the client composed, in the order `sorted` gives. */
export async function downloadAdHoc(
  env: RunEnvironment,
  query: Query,
  values: ParameterValues,
  format: DownloadFormat,
  sorted: DownloadSort = {},
): Promise<Response> {
  return download(
    env,
    { origin: "composed", source: { type: "query", query }, values },
    sorted,
    format,
    "Query",
  );
}

/**
 * Downloads a dashboard card's question with the dashboard's filters
 * through its wiring, for the dashboard at `revisions.dashboard` and the
 * card's question at `revisions.question`, in the order `sorted` gives.
 */
export async function downloadCard(
  env: RunEnvironment,
  dashboardId: string,
  cardId: string,
  revisions: { dashboard: number; question: number },
  values: ParameterValues,
  format: DownloadFormat,
  sorted: DownloadSort = {},
): Promise<Response> {
  env = startingRun(env);
  const { run, name } = await inTurn(env, async () => {
    const { questionId, title, run } = await savedCard(
      env,
      dashboardId,
      cardId,
      revisions,
      values,
      {
        dashboard: new NoviError(
          "conflict",
          "This dashboard changed since you opened it. Reload it to download what it shows now.",
        ),
        question: new NoviError(
          "conflict",
          "This card's question changed since you opened the dashboard. Reload it to download what it shows now.",
        ),
      },
    );
    return {
      run,
      name:
        typeof title === "string" && title.trim() !== ""
          ? title
          : await questionName(env, questionId),
    };
  });
  return download(env, { ...run, values }, sorted, format, name);
}
