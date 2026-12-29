import { setImmediate as nextTurn } from "node:timers/promises";
import {
  type HeldData,
  type HeldPart,
  type HeldValues,
  partValues,
  plainData,
  valueBytes,
} from "@novi/connectors";
import {
  NoviError,
  type ResultSet,
  type RunEvent,
  type RunState,
  runEventSchema,
} from "@novi/core";
import { momentaryFailure } from "../db/errors.ts";
import type { Logger } from "../platform/logger.ts";
import { together, WAITING } from "./progress.ts";

/** A result as the server holds it: its long columns of text packed (`HeldData`). */
export type HeldResultSet = Omit<ResultSet, "data"> & { data: HeldData[] };

/** A held result with its values as a result carries them, for whoever reads them. */
export function plainResult(result: HeldResultSet): ResultSet {
  return { ...result, data: result.data.map(plainData) };
}

/**
 * Runs answer with a stream of `RunEvent`s as JSON lines
 * (`application/x-ndjson`), written as each is ready, with a heartbeat at
 * a fixed interval so proxies keep the connection while a data source
 * works. The client closing the connection (cancelling the body, or the
 * request's own signal) aborts the signal the work runs under, which
 * cancels its statements.
 *
 * Writing waits for the client: at most `QUEUE_BYTES` wait to be read, and
 * a write waits until the client has read enough. A client that reads
 * nothing for `stallMs` has its runs cancelled. A large result is written
 * in pieces of about `PIECE_BYTES` (`result-values` events, then its
 * `result` without values), each its own line, with the event loop free
 * between them: no line, and no step of the server, holds the whole result.
 * A line longer than a piece (one large value) is made as it is written,
 * from the value itself (`valuesJson`), and queued a piece of bytes at a
 * time, each once the client has read enough: what waits to be read is
 * `QUEUE_BYTES` and a piece at most, whatever a value's size, and no copy
 * of a value is made whole. A result is written once the client has
 * taken all of it (`result` resolves then): the response's writer takes
 * the next bytes only once the socket has taken the last, so its memory
 * is given back once its bytes have left the process, but for the last
 * piece.
 */

/** Bytes written and not yet read by the client before a write waits. */
export const QUEUE_BYTES = 256 * 1024;
/** About how many bytes one piece of a large result holds. */
export const PIECE_BYTES = 64 * 1024;

export interface StreamOptions {
  /** The request's signal: aborted when the client goes away. */
  requestSignal: AbortSignal;
  /** Milliseconds between heartbeats. */
  heartbeatMs: number;
  /** Milliseconds a write may wait for the client to read before the runs are cancelled. */
  stallMs: number;
  /** Check each event against its schema before writing it (tests). */
  validate: boolean;
  /** Where errors that are not Novi's are written. */
  logger: Logger;
}

/** What the work of a stream writes with. Every write is a no-op once the client has gone. */
export interface RunStream {
  /** Writes one event; resolves once it is queued within the stream's bound. */
  emit(event: RunEvent): Promise<void>;
  /**
   * Writes a result under `key`: whole when small, in pieces when large.
   * `revision` is that of the saved question that ran, if one did.
   */
  result(result: HeldResultSet, key?: string, revision?: number): Promise<void>;
  /** Says what the run of `key` is doing, for heartbeats until its result or error. */
  state(key: string, state: RunState): void;
}

/**
 * A streaming response whose events `work` writes. Whatever `work` throws
 * becomes an `error` event; the stream then ends.
 */
export function eventStream(
  options: StreamOptions,
  work: (stream: RunStream, signal: AbortSignal) => Promise<void>,
): Response {
  const abort = new AbortController();
  const states = new Map<string, RunState>();
  let open = true;
  let heartbeat: NodeJS.Timeout | undefined;
  let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
  /** What waits for the client to read: each is told when it reads, or when the stream stops. */
  const waiting = new Set<() => void>();
  const read = () => {
    for (const wake of [...waiting]) wake();
  };
  /** Writes in order, one at a time. */
  let writing: Promise<void> = Promise.resolve();
  const onRequestAbort = () => stop();

  const stop = () => {
    if (!open) return;
    open = false;
    clearInterval(heartbeat);
    options.requestSignal.removeEventListener("abort", onRequestAbort);
    abort.abort();
    read();
  };

  const full = () => (controller?.desiredSize ?? 0) <= 0;
  /** Whether the client has taken everything queued. */
  const taken = () => (controller?.desiredSize ?? QUEUE_BYTES) >= QUEUE_BYTES;

  /**
   * Waits until `ready()`, checking each time the client reads, or until
   * the client has read nothing for `stallMs`: then its runs are cancelled.
   */
  const waitFor = async (ready: () => boolean): Promise<void> => {
    while (open && controller !== undefined && !ready()) {
      const waited = await new Promise<boolean>((resolve) => {
        const wake = () => {
          clearTimeout(timer);
          waiting.delete(wake);
          resolve(true);
        };
        const timer = setTimeout(() => {
          waiting.delete(wake);
          resolve(false);
        }, options.stallMs);
        timer.unref();
        waiting.add(wake);
      });
      if (!waited && open) {
        options.logger.info("A run's client stopped reading; its runs were cancelled.", {});
        stop();
        try {
          controller.error(new Error("The client stopped reading."));
        } catch {
          // Already closed.
        }
      }
    }
  };

  /** Queues one line a piece of bytes at a time, each once the client has read enough for it. */
  const write = async (line: Iterable<string>): Promise<void> => {
    for (const text of line) {
      for (const piece of bytePieces(text)) {
        if (!open || controller === undefined) return;
        try {
          controller.enqueue(piece);
        } catch {
          // The stream was closed under us: the client went away.
          stop();
          return;
        }
        await waitFor(() => !full());
      }
    }
  };

  const queue = (line: Iterable<string>): Promise<void> => {
    if (options.validate) {
      line = [...line];
      runEventSchema.parse(JSON.parse([...line].join("")));
    }
    const next = writing.then(() => write(line));
    writing = next.catch(() => undefined);
    return next;
  };

  const emit = (event: RunEvent): Promise<void> => {
    if (event.type === "started") states.set(event.key ?? "", WAITING);
    if (event.type === "error") states.delete(event.key ?? "");
    return queue([`${JSON.stringify(event)}\n`]);
  };

  const stream: RunStream = {
    emit,
    async result(result, key, revision) {
      states.delete(key ?? "");
      for (const line of resultLines(result, key, revision)) {
        if (!open) return;
        await queue(line);
        // The event loop turns between pieces, whatever the client's pace.
        await nextTurn();
      }
      // Written once the client has taken it all: its memory is given back after.
      await writing;
      await waitFor(taken);
    },
    state(key, state) {
      states.set(key, state);
    },
  };

  const beat = () => {
    // A client that has not read the last lines needs no more; nor does the queue.
    if (!open || full()) return;
    const waiting = [...states].filter(([, state]) => state === "waiting").map(([key]) => key);
    const event: RunEvent = { type: "heartbeat", state: together(states.values()) };
    if (waiting.some((key) => key !== "")) event.waiting = waiting.filter((key) => key !== "");
    void emit(event);
  };

  const body = new ReadableStream<Uint8Array>(
    {
      start(own) {
        controller = own;
        if (options.requestSignal.aborted) stop();
        else options.requestSignal.addEventListener("abort", onRequestAbort, { once: true });
        heartbeat = setInterval(beat, options.heartbeatMs);
        heartbeat.unref();
        void (async () => {
          try {
            await work(stream, abort.signal);
          } catch (error) {
            if (!(error instanceof NoviError)) {
              options.logger.error("A run's stream failed unexpectedly.", { error });
            }
            await emit(errorEvent(error));
          } finally {
            await writing;
            const wasOpen = open;
            open = false;
            clearInterval(heartbeat);
            options.requestSignal.removeEventListener("abort", onRequestAbort);
            if (wasOpen) {
              try {
                own.close();
              } catch {
                // Already closed by the client.
              }
            }
          }
        })();
      },
      pull() {
        read();
      },
      cancel() {
        stop();
      },
    },
    { highWaterMark: QUEUE_BYTES, size: (chunk) => chunk.byteLength },
  );

  return new Response(body, {
    status: 200,
    headers: {
      "content-type": "application/x-ndjson; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    },
  });
}

const ENCODER = new TextEncoder();

/** Whether `unit` is the first of a character written as two code units. */
const isHigh = (unit: number): boolean => unit >= 0xd800 && unit <= 0xdbff;

/** Where to end a part of `text` from `start` of at most `size` code units, keeping a pair together. */
function partEnd(text: string, start: number, size: number): number {
  const end = Math.min(text.length, start + size);
  return end < text.length && end - start > 1 && isHigh(text.charCodeAt(end - 1)) ? end - 1 : end;
}

/**
 * `text` in UTF-8, in pieces of at most `PIECE_BYTES`, none splitting a
 * character: encoded a piece at a time, so the text is never encoded whole.
 */
export function* bytePieces(text: string): Generator<Uint8Array> {
  let start = 0;
  while (start < text.length) {
    // A character takes at most three bytes for each of its code units.
    const piece = new Uint8Array(Math.min(PIECE_BYTES, 3 * (text.length - start)));
    const { read, written } = ENCODER.encodeInto(
      text.slice(start, partEnd(text, start, piece.length)),
      piece,
    );
    start += read;
    // What is queued is counted by its length: it holds no more than that.
    yield written === piece.length ? piece : piece.slice(0, written);
  }
}

/** A text longer than a piece, so one that fills a slice. */
const isLong = (value: unknown): value is string =>
  typeof value === "string" && value.length > PIECE_BYTES;

/**
 * `values`, a slice of a column, as they stand in a JSON list, without its
 * brackets. A text longer than a piece, which only the last of a slice is,
 * is written a piece at a time from the value itself: it is never made
 * whole, so writing it holds no copy of it beyond the piece being written.
 */
function* valuesJson(values: readonly Value[]): Generator<string> {
  const long = values.at(-1);
  if (!isLong(long)) {
    yield JSON.stringify(values).slice(1, -1);
    return;
  }
  if (values.length > 1) yield `${JSON.stringify(values.slice(0, -1)).slice(1, -1)},`;
  yield '"';
  // Parts never split a pair of code units, so each escapes as the whole would.
  for (let from = 0; from < long.length; ) {
    const end = partEnd(long, from, PIECE_BYTES);
    yield JSON.stringify(long.slice(from, end)).slice(1, -1);
    from = end;
  }
  yield '"';
}

type Value = string | number | boolean | null;
/** Consecutive values of a column: packed, or as they are. */
type Part = HeldPart<string | number | null> | readonly Value[];

/**
 * The lines a result is written as: one `result` event when small; else its
 * columns' values in slices of about `PIECE_BYTES` (`result-values` events),
 * then the `result` with no values. Made one at a time, each as it is
 * written. The `result` carries `revision` when given.
 */
export function* resultLines(
  result: HeldResultSet,
  key?: string,
  revision?: number,
): Generator<Iterable<string>> {
  const keyed = key === undefined ? {} : { key };
  const last = (whole: ResultSet) => {
    const revised = revision === undefined ? {} : { revision };
    const event: RunEvent = { type: "result", ...keyed, result: whole, ...revised };
    return [`${JSON.stringify(event)}\n`];
  };
  let total = 0;
  for (const data of result.data) {
    total += dataBytes(data, PIECE_BYTES - total);
    if (total >= PIECE_BYTES) break;
  }
  if (total < PIECE_BYTES) {
    yield last(plainResult(result));
    return;
  }
  for (const [column, data] of result.data.entries()) {
    const lists = {
      values: "dictionary" in data ? [] : partsOf(data),
      dictionary: "dictionary" in data ? [data.dictionary] : [],
      codes: "dictionary" in data ? partsOf(data.codes) : [],
    };
    for (const [name, parts] of Object.entries(lists)) {
      for (const [start, slice] of slices(parts)) {
        yield valuesLine({ type: "result-values", ...keyed, column, start }, name, slice);
      }
    }
  }
  yield last({ ...result, data: [] });
}

const partsOf = (
  held: HeldValues<string | null> | HeldValues<number> | readonly Value[],
): readonly Part[] => ("parts" in held ? held.parts : [held]);

/** The line of `event` with the values of `parts` as its list `name`, in few texts. */
function* valuesLine(event: object, name: string, parts: readonly Part[]): Generator<string> {
  let text = "";
  for (const more of valuesTexts(event, name, parts)) {
    text += more;
    if (text.length < PIECE_BYTES) continue;
    yield text;
    text = "";
  }
  yield text;
}

function* valuesTexts(event: object, name: string, parts: readonly Part[]): Generator<string> {
  yield `${JSON.stringify(event).slice(0, -1)},"${name}":[`;
  for (const [index, part] of parts.entries()) {
    if (index > 0) yield ",";
    if (!("json" in part)) yield* valuesJson(part);
    else if (typeof part.json === "string") yield part.json.slice(1, -1);
    else yield* valuesJson(part.json);
  }
  yield "]}\n";
}

/** About how many bytes a column's values take, counting no further than `limit`. */
function dataBytes(data: HeldData, limit: number): number {
  let bytes = 0;
  if ("dictionary" in data) {
    const { codes } = data;
    bytes = 8 * ("parts" in codes ? codes.rows : codes.length);
  }
  if ("parts" in data) return data.bytes;
  for (const value of "dictionary" in data ? data.dictionary : data) {
    if (bytes >= limit) return bytes;
    bytes += valueBytes(value);
  }
  return bytes;
}

/**
 * Consecutive slices of a column's values of about `PIECE_BYTES` each, with
 * where each starts: each ends with the value that fills it. Of packed parts
 * (`HeldPart.bytes`), only one a slice ends in is read by value.
 */
function* slices(parts: readonly Part[]): Generator<[number, Part[]]> {
  let slice: Part[] = [];
  let start = 0;
  let row = 0;
  let bytes = 0;
  for (const part of parts) {
    const packed = "json" in part ? part : null;
    const whole = packed !== null && (packed.rows === 1 || bytes + packed.bytes < PIECE_BYTES);
    const values = whole ? [] : "json" in part ? partValues(part) : part;
    const rows = packed?.rows ?? values.length;
    for (let from = 0; from < rows; ) {
      let end = from;
      if (whole) {
        slice.push(packed);
        bytes += packed.bytes;
        end = rows;
      } else {
        while (end < rows && bytes < PIECE_BYTES) bytes += valueBytes(values[end++] ?? null);
        slice.push(values.slice(from, end));
      }
      from = end;
      if (bytes < PIECE_BYTES) continue;
      yield [start, slice];
      start = row + end;
      slice = [];
      bytes = 0;
    }
    row += rows;
  }
  if (slice.length > 0) yield [start, slice];
}

/** An `error` event for anything thrown; only `NoviError`s keep their words. */
export function errorEvent(error: unknown, key?: string): RunEvent {
  const failure =
    error instanceof NoviError
      ? error
      : (momentaryFailure(error) ??
        new NoviError("internal", "Something went wrong on the server while running this."));
  const body: Extract<RunEvent, { type: "error" }>["error"] = {
    code: failure.code,
    message: failure.message,
  };
  if (failure.details !== undefined) body.details = failure.details;
  return key === undefined ? { type: "error", error: body } : { type: "error", key, error: body };
}
