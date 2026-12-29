import { NoviError } from "@novi/core/engine";
import { BATCH_BYTES, batchBytes } from "./batch-bytes.ts";
import { type RunRoom, unboundedRoom } from "./room.ts";
import type { DriverValue, RunEnd, RunOptions, StatementPlace, StopOutcome } from "./types.ts";

/** At least this much longer than Novi's own limit is the engine's, in milliseconds. */
const ENGINE_MARGIN_MS = 2000;

/** What the label of every run begins with. */
export const RUN_LABEL = "novi-run-";

/**
 * The label a run carries into an engine's own logs and process lists:
 * `RUN_LABEL` and Novi's id for it. The id must hold only letters, digits,
 * and dashes (Novi's ids do), so the label can be written into a
 * statement's text or a setting; anything else is a programming error.
 */
export function runLabel(runId: string): string {
  if (!/^[A-Za-z0-9-]{1,64}$/.test(runId)) {
    throw new NoviError("internal", "A run's id must hold only letters, digits, and dashes.");
  }
  return `${RUN_LABEL}${runId}`;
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
  #failure?: NoviError;
  #onDispose?: () => void;
  /** A more specific explanation when time runs out waiting for a resource. */
  timeoutMessage?: string;
  #timer: NodeJS.Timeout | undefined;
  /** When the run's time is up, as `Date.now()` milliseconds; moved later by its wait for its first room. */
  #deadline: number;
  #signal: AbortSignal;
  readonly #place: StatementPlace | undefined;
  #listeners: ((reason: StopReason) => void)[] = [];
  #onAbort = () => this.stop("cancelled");
  /**
   * The run's room (`RunOptions.room`), or one that never runs out. Its
   * time does not run while it waits for its first room (`RunRoom.turn`),
   * a wait for its turn.
   */
  readonly room: RunRoom;
  /** The batch built last, with the bytes it was counted in the room as; until it is handed over. */
  #counted: { batch: DriverValue[][]; bytes: number } | null = null;

  constructor(options: RunOptions, onDispose?: () => void) {
    this.#onDispose = onDispose;
    this.#signal = options.signal;
    this.#place = options.place;
    this.#deadline = Date.now() + options.timeoutMs;
    const room = options.room ?? unboundedRoom();
    this.room = {
      get held() {
        return room.held;
      },
      get taken() {
        return room.taken;
      },
      first: (start) => room.first(start),
      defer: () => room.defer?.(),
      turn: () => this.waitForTurn(room.turn()),
      ask: (bytes) => room.ask(bytes),
      take: (bytes) => room.take(bytes),
    };
    if (options.signal.aborted) {
      this.#reason = "cancelled";
      return;
    }
    options.signal.addEventListener("abort", this.#onAbort, { once: true });
    if (Number.isFinite(options.timeoutMs) && options.timeoutMs >= 0) this.#arm();
  }

  /** The run's time does not pass while it waits for a source place or its first room. */
  async waitForTurn(turn: Promise<void>): Promise<void> {
    const resume = this.pause();
    try {
      await turn;
    } finally {
      resume();
    }
  }

  /** Suspend the driver timer during a turn wait. Resume once before starting another. */
  pause(): () => void {
    clearTimeout(this.#timer);
    const from = Date.now();
    return () => {
      this.#deadline += Date.now() - from;
      if (this.#reason === null && this.#timer !== undefined) this.#arm();
    };
  }

  #arm(): void {
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => this.stop("timeout"), Math.max(0, this.#deadline - Date.now()));
    this.#timer.unref();
  }

  /**
   * What the run's statement runs on (a connection, a thread), with the
   * run's first room: had together, or neither. `acquire` takes one,
   * waiting as it must, while the run holds no memory; where the room is
   * not there at that moment, `giveBack` returns it, whole and unused,
   * and the run waits for its turn holding nothing, then takes one again.
   * Nothing may be sent to the engine before this resolves. Rejects as
   * `acquire` does, with the room's refusal, or because the run was
   * stopped while it waited for its turn; nothing is held then.
   */
  async leased<T>(
    acquire: () => Promise<T>,
    giveBack: (leased: T) => void | Promise<void>,
    start?: "dispatch",
  ): Promise<T> {
    for (;;) {
      const leased = await acquire();
      const place = this.#place;
      let stale: boolean;
      try {
        this.throwIfStopped();
        stale = place?.current?.() === false;
        if (!stale && this.room.first(start)) return leased;
      } catch (error) {
        await giveBack(leased);
        throw error;
      }
      // A source's limit changed before dispatch. Return the unused
      // connection and any offer of room before waiting for another turn.
      if (stale) this.room.defer?.();
      await giveBack(leased);
      this.throwIfStopped();
      if (stale && place) {
        const turn = place.take(this.#signal);
        if (turn) await this.waitForTurn(untilStopped(turn, this));
        continue;
      }
      await untilStopped(this.room.turn(), this);
    }
  }

  /**
   * The limit to set as the engine's own for a statement that starts now,
   * as `RunControl.engineLimit` gives it, from the time the run has left
   * after any wait for its first room.
   */
  engineLimit(): number {
    const left = Math.max(1, Math.floor(this.#deadline - Date.now()));
    return left + Math.max(ENGINE_MARGIN_MS, Math.ceil(left * 0.05));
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
  stop(reason: StopReason, failure?: NoviError): void {
    if (this.#reason !== null) return;
    this.#reason = reason;
    this.#failure = failure;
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
    if (this.#reason !== null) throw this.#failure ?? stoppedError(this.#reason);
  }

  /**
   * The error to end the run with: the stop error if the run was stopped
   * (whatever the engine reported as it stopped), else `error` itself.
   */
  settle(error: unknown): unknown {
    if (this.#failure) return this.#failure;
    if (this.#reason === "timeout" && this.timeoutMessage)
      return new NoviError("query-timeout", this.timeoutMessage);
    return this.#reason !== null ? stoppedError(this.#reason) : error;
  }

  /**
   * Says what `batch` was counted in the room as when it was built (its
   * meter's `batchBytes`), so it is not measured again as it is handed
   * over (`BatchStream`); returns it.
   */
  counted(batch: DriverValue[][], bytes: number): DriverValue[][] {
    this.#counted = { batch, bytes };
    return batch;
  }

  /** What `batch` was counted as (`counted`), measured where it was not said; said once. */
  countedBytes(batch: DriverValue[][]): number {
    const counted = this.#counted;
    this.#counted = null;
    return counted?.batch === batch ? counted.bytes : batchBytes(batch);
  }

  /** Stops watching. The run goes on to finish or fail by itself. */
  dispose(): void {
    this.#onDispose?.();
    this.#onDispose = undefined;
    this.#counted = null;
    clearTimeout(this.#timer);
    this.#timer = undefined;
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

/** A stop the engine confirmed. */
export const CONFIRMED: StopOutcome = Object.freeze({ confirmed: true });

/** A stop the driver could not confirm, and why. */
export const unconfirmed = (reason: string): StopOutcome => ({ confirmed: false, reason });

/** The longest wait a timer of Node's takes, in milliseconds: it makes a longer one 1 ms. */
export const LONGEST_WAIT_MS = 2_147_483_647;

/** Settles at `deadline` (epoch milliseconds), or after `LONGEST_WAIT_MS`, with `outcome`: a stop waited out to a bound. */
export function waitedOut(deadline: number, outcome: StopOutcome): Promise<StopOutcome> {
  const left = Math.min(deadline - Date.now(), LONGEST_WAIT_MS);
  if (left <= 0) return Promise.resolve(outcome);
  return new Promise((resolve) => setTimeout(() => resolve(outcome), left).unref());
}

/** Rows that ended because the engine said there are no more. */
export const COMPLETE: RunEnd = Object.freeze({ complete: true });

/** Rows cut by `cut`. */
export const cutBy = (cut: "rows" | "bytes"): RunEnd => ({ complete: false, cut });

/**
 * Where a run's rows come from, for `BatchStream`. A driver implements the
 * three members over its engine's cursor.
 */
export interface BatchSource {
  /**
   * The next batch of rows, or how the rows ended: `COMPLETE` only when the
   * engine said there are no more, else why they were cut (`cutBy`).
   */
  read(): Promise<DriverValue[][] | RunEnd>;
  /**
   * Gives back what the run holds (cursor, connection, worker). `complete` is
   * true when every row was read. It must not throw, and must leave nothing
   * of the run behind: a connection that cannot be reset is destroyed.
   */
  release(complete: boolean): Promise<void>;
  /** Maps an engine's error to a `NoviError`. */
  translate(error: unknown): unknown;
}

const STOPPED: RunEnd = Object.freeze({ complete: false, cut: "stopped" });

/** Whether a batch ends with a row in which a value was too large to hand over. */
function endsOversize(batch: readonly DriverValue[][]): boolean {
  const last = batch[batch.length - 1];
  return (
    last?.some((value) => typeof value === "object" && value !== null && "oversize" in value) ??
    false
  );
}

/**
 * The rows of a run as an async iterator that releases its source exactly
 * once: when the rows run out, when reading fails, when the run is stopped,
 * or when the caller calls `return()` (as `for await` does on `break`),
 * including before reading anything. It ends with the source's `RunEnd`,
 * and as cut by bytes after a row holding a value too large to hand over
 * (an `OversizeValue`): nothing after it is read. Before each read it waits
 * for room for a batch (`BATCH_BYTES`) beyond what the run's rows take
 * (`RunRoom.ask`), holding nothing it has not counted; a refusal there ends
 * the rows with that refusal, the source released.
 */
export class BatchStream implements AsyncIterator<DriverValue[][], RunEnd> {
  #source: BatchSource;
  #control: RunControl;
  #first: DriverValue[][] | null;
  /** What the first batch is counted as in the room, until it is handed over or let go. */
  #firstBytes: number;
  #reading: Promise<DriverValue[][] | RunEnd> | null = null;
  #released: Promise<void> | null = null;
  #ended = false;
  /** How the rows ended once they have; `STOPPED` when the caller stopped them. */
  #end: RunEnd | null = null;
  #queue: Promise<unknown> = Promise.resolve();
  /** The bytes the batch handed over last counts for (`batchBytes`), for a reader that counts it too. */
  lastBytes = 0;

  constructor(source: BatchSource, control: RunControl, first: DriverValue[][] | null) {
    this.#source = source;
    this.#control = control;
    this.#first = first;
    this.#firstBytes = first === null ? 0 : control.countedBytes(first);
    control.onStop(() => {
      // With a read in flight, the driver's stop makes it fail and that path
      // releases; otherwise nothing will come back to release, so do it now.
      if (this.#reading === null) void this.#release(false);
    });
  }

  [Symbol.asyncIterator](): this {
    return this;
  }

  next(): Promise<IteratorResult<DriverValue[][], RunEnd>> {
    const result = this.#queue.then(() => this.#next());
    // Settles with nothing: the stream outlives its reads, and must not keep their rows.
    this.#queue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  async return(): Promise<IteratorResult<DriverValue[][], RunEnd>> {
    this.#ended = true;
    this.#end ??= STOPPED;
    const released = this.#release(false);
    // A stopped run's clean-up (cancelling in the database) goes on without the caller.
    if (this.#control.reason === null) await released;
    return { done: true, value: this.#end };
  }

  async throw(error?: unknown): Promise<IteratorResult<DriverValue[][], RunEnd>> {
    this.#ended = true;
    this.#end ??= STOPPED;
    await this.#release(false);
    throw error;
  }

  /** Ends the rows with `end`, giving back what the run holds. */
  async #finish(end: RunEnd): Promise<IteratorResult<DriverValue[][], RunEnd>> {
    this.#ended = true;
    this.#end = end;
    await this.#release(end.complete);
    return { done: true, value: end };
  }

  async #next(): Promise<IteratorResult<DriverValue[][], RunEnd>> {
    if (this.#ended && this.#control.reason === null) {
      if (this.#released !== null) await this.#released;
      return { done: true, value: this.#end ?? STOPPED };
    }
    if (this.#control.reason !== null) {
      this.#ended = true;
      void this.#release(false);
      this.#control.throwIfStopped();
    }
    if (this.#first !== null) {
      const first = this.#first;
      this.#first = null;
      if (first.length > 0) return this.#deliver(first, this.#firstBytes);
    }
    let read: DriverValue[][] | RunEnd;
    try {
      // Room for the batch before it is read, with nothing in hand: the rows wait at the engine.
      this.#reading = untilStopped(this.#control.room.ask(BATCH_BYTES), this.#control).then(() =>
        this.#source.read(),
      );
      read = await this.#reading;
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
    if (!Array.isArray(read)) return this.#finish(read);
    return this.#deliver(read);
  }

  /**
   * Hands a batch over: what the driver counted for it leaves its account
   * for the reader's, which counts it as it keeps it. One that ends at a
   * value too large to hand over ends the rows after it.
   */
  #deliver(
    batch: DriverValue[][],
    bytes = this.#control.countedBytes(batch),
  ): IteratorResult<DriverValue[][], RunEnd> {
    this.lastBytes = bytes;
    this.#control.room.take(-this.lastBytes);
    if (endsOversize(batch)) {
      this.#ended = true;
      this.#end = cutBy("bytes");
      void this.#release(false);
    }
    return { done: false, value: batch };
  }

  #release(complete: boolean): Promise<void> {
    if (this.#released === null) {
      this.#control.dispose();
      if (this.#first !== null) {
        this.#first = null;
        this.#control.room.take(-this.#firstBytes);
      }
      this.#released = this.#source.release(complete).catch(() => undefined);
    }
    return this.#released;
  }
}
