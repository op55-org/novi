import { setImmediate as nextTurn } from "node:timers/promises";
import { valueBytes } from "@novi/connectors";
import {
  type ColumnData,
  NoviError,
  type ResultSet,
  type RunEvent,
  type RunState,
  runEventSchema,
} from "@novi/core";
import { momentaryFailure } from "../db/errors.ts";
import type { Logger } from "../platform/logger.ts";
import { together, WAITING } from "./progress.ts";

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
 * from the value itself (`eventLine`), and queued a piece of bytes at a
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
  result(result: ResultSet, key?: string, revision?: number): Promise<void>;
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
        timer.unref?.();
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

  const emit = (event: RunEvent): Promise<void> => {
    if (options.validate) runEventSchema.parse(event);
    if (event.type === "started") states.set(event.key ?? "", WAITING);
    if (event.type === "error") states.delete(event.key ?? "");
    const next = writing.then(() => write(eventLine(event)));
    writing = next.catch(() => undefined);
    return next;
  };

  const stream: RunStream = {
    emit,
    async result(result, key, revision) {
      states.delete(key ?? "");
      for (const piece of pieces(result, key, revision)) {
        if (!open) return;
        await emit(piece);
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
        heartbeat.unref?.();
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

/** A text longer than a piece: written a piece at a time. */
const isLong = (value: unknown): value is string =>
  typeof value === "string" && value.length > PIECE_BYTES;

/**
 * `event`'s JSON line, as `JSON.stringify` writes it and a newline, in
 * parts made as they are written. A text longer than a piece in one of
 * its lists (a large value of a result) is written a piece at a time from
 * the value itself: the line is never made whole, so writing a value holds
 * no copy of it beyond the piece being written.
 */
export function* eventLine(event: RunEvent): Generator<string> {
  const long = Object.entries(event).find(
    (entry): entry is [string, unknown[]] => Array.isArray(entry[1]) && entry[1].some(isLong),
  );
  if (long === undefined) {
    yield `${JSON.stringify(event)}\n`;
    return;
  }
  const [name, values] = long;
  // The event without that list, its closing brace left for after the list.
  const rest = JSON.stringify({ ...event, [name]: undefined });
  yield `${rest.slice(0, -1)}${rest === "{}" ? "" : ","}${JSON.stringify(name)}:`;
  let next = "[";
  let start = 0;
  for (let at = 0; at <= values.length; at++) {
    const value = values[at];
    if (at < values.length && !isLong(value)) continue;
    if (at > start) {
      yield `${next}${JSON.stringify(values.slice(start, at)).slice(1, -1)}`;
      next = ",";
    }
    if (isLong(value)) {
      yield `${next}"`;
      // Parts never split a pair of code units, so each escapes as the whole would.
      for (let from = 0; from < value.length; ) {
        const end = partEnd(value, from, PIECE_BYTES);
        yield JSON.stringify(value.slice(from, end)).slice(1, -1);
        from = end;
      }
      yield '"';
      next = ",";
      start = at + 1;
    }
  }
  yield "]}\n";
}

/**
 * The events a result is written as: one `result` when small; else its
 * columns' values in slices of about `PIECE_BYTES`, then the `result` with
 * no values. Made one at a time, as they are written. The `result` carries
 * `revision` when given.
 */
export function* pieces(result: ResultSet, key?: string, revision?: number): Generator<RunEvent> {
  const keyed = key === undefined ? {} : { key };
  const revised = revision === undefined ? {} : { revision };
  let total = 0;
  for (const data of result.data) {
    total += dataBytes(data, PIECE_BYTES - total);
    if (total >= PIECE_BYTES) break;
  }
  if (total < PIECE_BYTES) {
    yield { type: "result", ...keyed, result, ...revised };
    return;
  }
  for (const [column, data] of result.data.entries()) {
    if (Array.isArray(data)) {
      for (const [start, values] of slices(data)) {
        // A slice of one column holds values of its one encoding.
        yield { type: "result-values", ...keyed, column, start, values: values as string[] };
      }
    } else {
      for (const [start, dictionary] of slices(data.dictionary)) {
        yield {
          type: "result-values",
          ...keyed,
          column,
          start,
          dictionary: dictionary as string[],
        };
      }
      for (const [start, codes] of slices(data.codes)) {
        yield { type: "result-values", ...keyed, column, start, codes: codes as number[] };
      }
    }
  }
  yield { type: "result", ...keyed, result: { ...result, data: [] }, ...revised };
}

/** About how many bytes a column's values take, counting no further than `limit`. */
function dataBytes(data: ColumnData, limit: number): number {
  const values: readonly (string | number | boolean | null)[] = Array.isArray(data)
    ? data
    : data.dictionary;
  let bytes = Array.isArray(data) ? 0 : 8 * data.codes.length;
  for (const value of values) {
    if (bytes >= limit) return bytes;
    bytes += valueBytes(value);
  }
  return bytes;
}

/** Consecutive slices of `values` of about `PIECE_BYTES` each, with where each starts. */
function* slices(
  values: readonly (string | number | boolean | null)[],
): Generator<[number, (string | number | boolean | null)[]]> {
  let start = 0;
  while (start < values.length) {
    let end = start;
    let bytes = 0;
    while (end < values.length && (end === start || bytes < PIECE_BYTES)) {
      bytes += valueBytes(values[end] ?? null);
      end++;
    }
    yield [start, values.slice(start, end)];
    start = end;
  }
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
