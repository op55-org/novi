import { NoviError } from "@novi/core";
import type { DriverValue, RunOptions } from "./types.ts";

/** At least this much longer than Novi's own limit is the engine's, in milliseconds. */
const ENGINE_MARGIN_MS = 2000;

/**
 * The label a run carries into an engine's own logs and process lists:
 * `novi-run-` and Novi's id for it. The id must hold only letters, digits,
 * and dashes (Novi's ids do), so the label can be written into a
 * statement's text or a setting; anything else is a programming error.
 */
export function runLabel(runId: string): string {
  if (!/^[A-Za-z0-9-]{1,64}$/.test(runId)) {
    throw new NoviError("internal", "A run's id must hold only letters, digits, and dashes.");
  }
  return `novi-run-${runId}`;
}

/** Why a run was stopped before it finished. */
export type StopReason = "cancelled" | "timeout";

/** The error a run stopped for `reason` ends with. */
export function stoppedError(reason: StopReason): NoviError {
  return reason === "cancelled"
    ? new NoviError("query-cancelled", "The query was cancelled.")
    : new NoviError(
        "query-timeout",
        "The query took longer than allowed and was stopped. Narrow it with filters, or ask an administrator to raise the time limit.",
      );
}

/**
 * Watches one run's abort signal and time limit. The first of the two to
 * fire calls `onStop` once; drivers stop the work in the database there
 * (cancel, interrupt, or destroy the connection).
 */
export class RunControl {
  #reason: StopReason | null = null;
  #timer: NodeJS.Timeout | undefined;
  #signal: AbortSignal;
  #listeners: ((reason: StopReason) => void)[] = [];
  #onAbort = () => this.stop("cancelled");

  constructor(options: RunOptions) {
    this.#signal = options.signal;
    if (options.signal.aborted) {
      this.#reason = "cancelled";
      return;
    }
    options.signal.addEventListener("abort", this.#onAbort, { once: true });
    if (Number.isFinite(options.timeoutMs) && options.timeoutMs >= 0) {
      this.#timer = setTimeout(() => this.stop("timeout"), options.timeoutMs);
      this.#timer.unref?.();
    }
  }

  /** Why the run was stopped, or null while it may go on. */
  get reason(): StopReason | null {
    return this.#reason;
  }

  /** The time limit in milliseconds left, at least 1. */
  static remaining(options: RunOptions, startedAt: number): number {
    return Math.max(1, Math.floor(options.timeoutMs - (Date.now() - startedAt)));
  }

  /**
   * The limit to set as the engine's own for a statement (PostgreSQL's
   * `statement_timeout`, MySQL's `max_execution_time`), in milliseconds: a
   * little above the time left, so Novi's own limit stops the run first and
   * says why, and the engine's stops a statement Novi lost track of.
   */
  static engineLimit(options: RunOptions, startedAt: number): number {
    const left = RunControl.remaining(options, startedAt);
    return left + Math.max(ENGINE_MARGIN_MS, Math.ceil(left * 0.05));
  }

  /**
   * Calls `listener` when the run is stopped; at once if it already was.
   * Returns a function that stops listening.
   */
  onStop(listener: (reason: StopReason) => void): () => void {
    if (this.#reason !== null) {
      listener(this.#reason);
      return () => undefined;
    }
    this.#listeners.push(listener);
    return () => {
      const index = this.#listeners.indexOf(listener);
      if (index >= 0) this.#listeners.splice(index, 1);
    };
  }

  /** Stops the run for `reason`, unless it was already stopped. */
  stop(reason: StopReason): void {
    if (this.#reason !== null) return;
    this.#reason = reason;
    this.dispose();
    for (const listener of this.#listeners.splice(0)) {
      try {
        listener(reason);
      } catch {
        // A driver's stop hook must not break the others; it reports through the run.
      }
    }
  }

  /** Throws the stop error if the run was stopped. */
  throwIfStopped(): void {
    if (this.#reason !== null) throw stoppedError(this.#reason);
  }

  /**
   * The error to end the run with: the stop error if the run was stopped
   * (whatever the engine reported as it stopped), else `error` itself.
   */
  settle(error: unknown): unknown {
    return this.#reason !== null ? stoppedError(this.#reason) : error;
  }

  /** Stops watching. The run goes on to finish or fail by itself. */
  dispose(): void {
    clearTimeout(this.#timer);
    this.#signal.removeEventListener("abort", this.#onAbort);
  }
}

/**
 * `work`, unless the run is stopped first: then the stop error at once. The
 * work goes on and settles by itself (the driver's stop ends it); its outcome
 * is then ignored.
 */
export function untilStopped<T>(work: Promise<T>, control: RunControl): Promise<T> {
  work.catch(() => undefined);
  return new Promise<T>((resolve, reject) => {
    const off = control.onStop((reason) => reject(stoppedError(reason)));
    work.then(
      (value) => {
        off();
        resolve(value);
      },
      (error) => {
        off();
        reject(error);
      },
    );
  });
}

/**
 * Where a run's rows come from, for `BatchStream`. A driver implements the
 * three members over its engine's cursor.
 */
export interface BatchSource {
  /** The next batch of rows; null when there are no more. */
  read(): Promise<DriverValue[][] | null>;
  /**
   * Gives back what the run holds (cursor, connection, worker). `complete` is
   * true when every row was read. It must not throw, and must leave nothing
   * of the run behind: a connection that cannot be reset is destroyed.
   */
  release(complete: boolean): Promise<void>;
  /** Maps an engine's error to a `NoviError`. */
  translate(error: unknown): unknown;
}

/**
 * The rows of a run as an async iterator that releases its source exactly
 * once: when the rows run out, when reading fails, when the run is stopped,
 * or when the caller calls `return()` (as `for await` does on `break`),
 * including before reading anything.
 */
export class BatchStream implements AsyncIterableIterator<DriverValue[][]> {
  #source: BatchSource;
  #control: RunControl;
  #first: DriverValue[][] | null;
  #reading: Promise<DriverValue[][] | null> | null = null;
  #released: Promise<void> | null = null;
  #ended = false;
  #queue: Promise<unknown> = Promise.resolve();

  constructor(source: BatchSource, control: RunControl, first: DriverValue[][] | null) {
    this.#source = source;
    this.#control = control;
    this.#first = first;
    control.onStop(() => {
      // With a read in flight, the driver's stop makes it fail and that path
      // releases; otherwise nothing will come back to release, so do it now.
      if (this.#reading === null) void this.#release(false);
    });
  }

  [Symbol.asyncIterator](): this {
    return this;
  }

  next(): Promise<IteratorResult<DriverValue[][]>> {
    const result = this.#queue.then(() => this.#next());
    this.#queue = result.catch(() => undefined);
    return result;
  }

  async return(): Promise<IteratorResult<DriverValue[][]>> {
    this.#ended = true;
    const released = this.#release(false);
    // A stopped run's clean-up (cancelling in the database) goes on without the caller.
    if (this.#control.reason === null) await released;
    return { done: true, value: undefined };
  }

  async throw(error?: unknown): Promise<IteratorResult<DriverValue[][]>> {
    this.#ended = true;
    await this.#release(false);
    throw error;
  }

  async #next(): Promise<IteratorResult<DriverValue[][]>> {
    if (this.#ended && this.#control.reason === null) return { done: true, value: undefined };
    if (this.#control.reason !== null) {
      this.#ended = true;
      void this.#release(false);
      this.#control.throwIfStopped();
    }
    if (this.#first !== null) {
      const first = this.#first;
      this.#first = null;
      if (first.length > 0) return { done: false, value: first };
    }
    let rows: DriverValue[][] | null;
    try {
      this.#reading = this.#source.read();
      rows = await this.#reading;
    } catch (error) {
      this.#ended = true;
      const stopped = this.#control.reason !== null;
      const settled = this.#control.settle(this.#source.translate(error));
      const released = this.#release(false);
      if (!stopped) await released;
      throw settled;
    } finally {
      this.#reading = null;
    }
    if (this.#control.reason !== null) {
      this.#ended = true;
      void this.#release(false);
      this.#control.throwIfStopped();
    }
    if (rows === null) {
      this.#ended = true;
      await this.#release(true);
      return { done: true, value: undefined };
    }
    return { done: false, value: rows };
  }

  #release(complete: boolean): Promise<void> {
    if (this.#released === null) {
      this.#control.dispose();
      this.#released = this.#source.release(complete).catch(() => undefined);
    }
    return this.#released;
  }
}
