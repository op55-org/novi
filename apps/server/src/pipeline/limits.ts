import { BATCH_BYTES, type StatementPlace } from "@novi/connectors";
import { COMBINED_VALUES_DEFAULT, NoviError } from "@novi/core";
import { WaitBudget } from "./room.ts";
import {
  type ByClass,
  classCaps,
  LocalPlaces,
  noneByClass,
  type Places,
  type SourceDemand,
  total,
  type WorkClass,
} from "./shares.ts";
import { cancelled, watchWait } from "./waits.ts";

/** The limits every run is held to. */
export interface RunLimits {
  /** Rows a run returns when its last step does not summarize and sets no limit of its own. */
  defaultRows: number;
  /**
   * The most rows any run returns: the most a step that does not summarize
   * may ask for, the most groups a summarized one returns, and the most rows
   * of a native query.
   */
  maxRows: number;
  /**
   * Bytes a result may hold, as sent: each value's JSON text in UTF-8,
   * counted in full (`valueBytes` in `@novi/connectors`). More is cut and the
   * result marked truncated; drivers never hand over a value past it. The
   * server holds at most about twice this in memory for one result.
   */
  maxResultBytes: number;
  /** How long one run may take at its data source, in milliseconds. */
  timeoutMs: number;
  /**
   * Runs one person may have at data sources at once, on this server, and
   * runs of theirs that may prepare at once (`PrepareTurns`).
   */
  perUser: number;
  /**
   * Maintenance statements (profiling) one data source runs at once, all
   * servers together; within what is not kept for people's questions.
   */
  maintenancePerSource: number;
  /** How long a run waits for a free place before it is refused with `rate-limited`, in milliseconds. */
  queueWaitMs: number;
  /** Refuse fresh arrivals at this queue length. A source may admit its limit plus twice this many runs. */
  queueLength: number;
  /** How many of one person's runs may wait for their own place; more are refused at once. */
  userQueueLength: number;
  /**
   * How many of one person's runs may wait for their turn to prepare
   * (`PrepareTurns`); more are refused at once. A turn lasts as long as a
   * run's preparing, so the line moves quickly: it is bounded against a
   * flood of requests, and each wait by `queueWaitMs`.
   */
  userTurnQueueLength: number;
  /** Milliseconds between heartbeats on a run's stream. */
  heartbeatMs: number;
  /**
   * Bytes of results this server keeps in memory for data sources that
   * cache; 0 turns caching off for every data source.
   */
  cacheBytes: number;
  /**
   * Bytes of results kept in the application database for every server, in
   * PostgreSQL mode (as stored: compressed and sealed).
   */
  sharedCacheBytes: number;
  /**
   * Bytes of results the whole server holds at once, across sources and
   * requests (measured as `maxResultBytes` is); four results at the limit
   * by default, or fewer where the heap is small (`resolveRunLimits`). A
   * run's result holds what it has grown to (`memory.ts`).
   */
  heldResultBytes: number;
  /**
   * The room a run's result is given before its statement starts, in
   * bytes: room for the first batch its driver builds (`BATCH_BYTES`) and
   * a small result beside it (`SMALL_RESULT_BYTES`), at most
   * `maxResultBytes`, unless set. Its result asks for more as it grows; a
   * small one never does.
   */
  resultGrantBytes: number;
  /** How long a stream's client may go without reading before its runs are cancelled, in milliseconds. */
  stallMs: number;
  /** How many runs may wait on one execution of a statement they share. */
  maxWaiters: number;
  /** How long listing a filter's values may take, in milliseconds; past it the list is incomplete. */
  valuesTimeoutMs: number;
  /** The most values one list gives. */
  valuesMaxRows: number;
  /** The most rows a download writes. */
  downloadMaxRows: number;
  /** How long a download may take, from when it starts, in milliseconds. */
  downloadTimeoutMs: number;
  /** Approximate bytes read (`valueBytes`), and a hard limit on bytes held sealed for a column check. */
  downloadMaxBytes: number;
  /**
   * The most bytes one row of a download may hold (as `valueBytes` counts
   * them); the file ends before a row past it, as at its byte limit. A
   * row's text is at most about twice this (a quote doubled in CSV), which
   * must stay under the longest string the runtime makes (2^29 characters).
   */
  downloadMaxRowBytes: number;
  /**
   * The most rows one window of a table's reading jumps past its place,
   * and the most rows alike before it a place counts (`readings.ts`): a
   * window's statement skips at most twice this. A window that would jump
   * further is refused in words; a list whose rows are alike past it
   * stops there, in words.
   */
  maxSkipRows: number;
  /**
   * The values (rows times columns) all inputs of one question over several
   * data sources may hand, together, to the step that combines them; past
   * it the run is refused (`combinedTooLargeMessage` in core).
   */
  combineValues: number;
  /** Combining steps this server runs at once; a run waits for one within its wait for a turn. */
  combineAtOnce: number;
  /**
   * The memory one combining step's database may use, in bytes: bounded
   * beside the server's held results, `combineAtOnce` times this at most.
   */
  combineMemoryBytes: number;
  /** The threads one combining step may use. */
  combineThreads: number;
}

/**
 * A result this small, in bytes, never asks for room beyond its first
 * grant: it asks for a batch's room before each read, the one that finds
 * its rows' end included, and a run of an aggregate's few rows would
 * otherwise wait in line behind large results to learn it has ended.
 */
const SMALL_RESULT_BYTES = 256 * 1024;

export const DEFAULT_RUN_LIMITS: RunLimits = {
  defaultRows: 2_000,
  maxRows: 10_000,
  maxResultBytes: 64 * 1024 * 1024,
  timeoutMs: 5 * 60_000,
  perUser: 4,
  maintenancePerSource: 1,
  queueWaitMs: 15_000,
  queueLength: 50,
  userQueueLength: 20,
  userTurnQueueLength: 100,
  heartbeatMs: 10_000,
  cacheBytes: 128 * 1024 * 1024,
  sharedCacheBytes: 1024 * 1024 * 1024,
  heldResultBytes: 4 * 64 * 1024 * 1024,
  resultGrantBytes: BATCH_BYTES + SMALL_RESULT_BYTES,
  stallMs: 30_000,
  maxWaiters: 1_000,
  valuesTimeoutMs: 10_000,
  valuesMaxRows: 1_000,
  downloadMaxRows: 1_000_000,
  downloadTimeoutMs: 30 * 60_000,
  downloadMaxBytes: 2 ** 30,
  downloadMaxRowBytes: 64 * 1024 * 1024,
  maxSkipRows: 100_000,
  combineValues: COMBINED_VALUES_DEFAULT,
  combineAtOnce: 2,
  combineMemoryBytes: 256 * 1024 * 1024,
  combineThreads: 2,
};

const MB = 1024 * 1024;

/** The heap a server keeps for its own work, in bytes: what it holds of results shares the rest. */
const OWN_HEAP_BYTES = 120 * MB;

/**
 * The limits with `overrides` applied. Unless they are given, the bytes held
 * at once and a result's first grant follow the result limit: four results
 * at it, and a batch and a small result within it.
 *
 * A heap of `heapBytes` too small for the defaults makes them less, in whole
 * megabytes: what the cache keeps is a third of what the heap has beyond the
 * server's own work, and what is held is two thirds of it, or one result at
 * the limit where that is more. A result is cut at half the heap at most, so
 * one at the limit can always be held. With either of the two given, both
 * are as in any other server.
 */
export function resolveRunLimits(
  overrides: Partial<RunLimits>,
  heapBytes = Number.POSITIVE_INFINITY,
): RunLimits {
  const limits: RunLimits = { ...DEFAULT_RUN_LIMITS, ...overrides };
  // Never none, which would turn caching off.
  const third = MB * Math.max(1, Math.floor((heapBytes - OWN_HEAP_BYTES) / 3 / MB));
  if (overrides.cacheBytes === undefined) limits.cacheBytes = Math.min(limits.cacheBytes, third);
  if (overrides.heldResultBytes === undefined) {
    limits.heldResultBytes = 4 * limits.maxResultBytes;
    if (overrides.maxResultBytes === undefined) {
      const half = MB * Math.floor(heapBytes / 2 / MB);
      limits.maxResultBytes = Math.min(limits.maxResultBytes, Math.max(2 * BATCH_BYTES, half));
      limits.heldResultBytes = Math.min(
        limits.heldResultBytes,
        Math.max(limits.maxResultBytes, 2 * third),
      );
    }
  }
  if (overrides.resultGrantBytes === undefined) {
    limits.resultGrantBytes = Math.min(BATCH_BYTES + SMALL_RESULT_BYTES, limits.maxResultBytes);
  }
  return limits;
}

/** What a run asks of the gate. */
export interface Admission {
  /** Its person; null for a run of the system, which takes no person's place. */
  userId: string | null;
  /**
   * Its data source, how many statements the source runs at once, and
   * whether that limit holds on each server rather than all of them
   * together (a source whose data is on each server's own disk: its
   * engine's `Driver.statementLimitPerServer`).
   */
  source: { id: string; limit: number; revision?: number; perServer?: boolean | undefined };
  workClass: WorkClass;
}

/** What a run asks of the gate besides what it is. */
export interface EnterOptions {
  /** Aborted while waiting: give up with `query-cancelled`. */
  signal: AbortSignal;
  /** Called when the run queues, including when it returns a place. */
  onWait?: (() => void) | undefined;
  onRun?: (() => void) | undefined;
  /**
   * When the run's wait for its turn ends, as `performance.now()`, if
   * sooner than `queueWaitMs` from now: a run that already waited (on
   * another run's execution) waits only what is left of its own time.
   */
  waitUntil?: number | undefined;
  /** Pause the execution's clock if a returned source place has to be waited for again. */
  pause?: () => () => void;
}

/** Release both places at the end, or return just the source's during a host or room wait. */
export interface GateLease extends StatementPlace {
  (): void;
  readonly turns: WaitBudget;
}

interface Arrival {
  /** The monotonic clock orders servers via their database timestamps. The count breaks local ties. */
  since: number;
  order: number;
  /** Generation at the last grant. A later decrease invalidates a grant until dispatch. */
  grant: number;
}

interface Waiter {
  user: string | null;
  source: SourceState;
  workClass: WorkClass;
  /** Whether it holds its person's place (it then waits, if at all, for the source's). */
  holdsUser: boolean;
  arrival: Arrival;
  resolve(): void;
  reject(error: unknown): void;
  /** Ends the watching of its time and signal (`watchWait`). */
  unwatch: () => void;
}

interface SourceState {
  id: string;
  limit: number;
  generation: number;
  /** Its limit holds on this server alone (`Admission.source.perServer`). */
  perServer: boolean;
  /** From the first admission through the last release, including runs away for room or a host. */
  admitted: number;
  running: ByClass;
  /** Runs waiting for the source's place, in order of arrival, every class together. */
  queue: Waiter[];
}

/**
 * Places for runs at data sources. A run first takes its person's place
 * (at most `perUser` on this server), then a place at its source for its
 * class of work, and waits only on the one that is full, in order of
 * arrival:
 *
 * | Waiting for | Queue | Bounded by |
 * | --- | --- | --- |
 * | Its person's place | That person's | `userQueueLength` |
 * | The source's place | That source's | `queueLength` for fresh arrivals, every admitted run on return |
 *
 * A source admits its statement limit plus two queues' worth on this
 * server. This leaves room for a full line of returns alongside a full
 * line of fresh arrivals. No other source spends this allowance.
 *
 * A run in a source's queue already holds its person's place, so one person
 * has at most `perUser` runs there: someone who fills their own queue costs
 * nobody else a place. How many runs of each class may run at a source is
 * this server's part of the source's statement limit (`shares.ts`), which
 * `places` gives; a run whose class has no room waits, while runs of other
 * classes behind it go ahead when theirs has room. A run waits
 * `queueWaitMs` in all, then is refused with `rate-limited` and a message
 * saying which limit it met. Runs of the system take no person's place.
 */
export class RunGate {
  #next = 0;
  readonly #limits: GateLimits;
  readonly #places: Places;
  /** The places of sources whose limit holds on each server: divided with no other server. */
  readonly #ownPlaces: Places;
  readonly #users = new Map<string, number>();
  readonly #userQueues = new Map<string, Waiter[]>();
  readonly #sources = new Map<string, SourceState>();
  #rejoining = false;
  readonly #current: () => boolean;
  readonly #paused = new Map<string, number>();
  // An older run may still be preparing after the last lease has gone.
  readonly #saved = new Map<string, { revision: number; limit: number }>();

  constructor(limits: GateLimits, places: Places, current: () => boolean = () => true) {
    this.#current = current;
    this.#limits = limits;
    this.#places = places;
    this.#ownPlaces = new LocalPlaces(limits.maintenancePerSource);
    places.onChange((id) => this.#pumpSource(id));
    places.onLost?.((id, limit, revision) => {
      this.#saved.delete(id);
      this.saved(id, limit, revision);
    });
  }

  /**
   * How many runs hold a place: for a person (`user:<id>`), at a source on
   * this server (`source:<id>`), or of one class there (`source:<id>:<class>`).
   */
  running(key: string): number {
    if (key.startsWith("user:")) return this.#users.get(key) ?? 0;
    const [, id, workClass] = key.split(":");
    const source = this.#sources.get(id ?? "");
    if (!source) return 0;
    if (workClass === undefined) return total(source.running);
    return source.running[workClass as WorkClass] ?? 0;
  }

  /** How many runs wait for this person's place (`user:<id>`) or this source's (`source:<id>`). */
  waiting(key: string): number {
    if (key.startsWith("user:")) return (this.#userQueues.get(key) ?? []).length;
    return this.#sources.get(key.slice("source:".length))?.queue.length ?? 0;
  }

  /**
   * Waits for a place for a run, and returns the function that gives it
   * back. Aborting the signal while waiting gives up with `query-cancelled`.
   */
  async enter(admission: Admission, options: EnterOptions): Promise<GateLease> {
    const { signal } = options;
    // A caller with no earlier wait starts its budget here, before either queue.
    const now = performance.now();
    const arrival = { since: now, order: ++this.#next, grant: 0 };
    const waitUntil = Math.min(options.waitUntil ?? Infinity, now + this.#limits.queueWaitMs);
    options = { ...options, waitUntil };
    if (signal.aborted) throw cancelled();
    const { workClass, source: snapshot } = admission;
    if (snapshot.revision !== undefined) this.saved(snapshot.id, snapshot.limit, snapshot.revision);
    const limit = this.#saved.get(snapshot.id)?.limit ?? snapshot.limit;
    if (
      workClass === "maintenance" &&
      classCaps(limit, this.#limits.maintenancePerSource).maintenance === 0
    ) {
      throw new NoviError(
        "unsupported",
        "This data source runs one statement at a time, which is kept for people's questions, so Novi does no upkeep on it (such as profiling its fields). An administrator can let it run more at once.",
      );
    }
    const user = admission.userId === null ? null : `user:${admission.userId}`;
    const source = this.#source(snapshot.id, limit, snapshot.perServer === true);
    if (source.admitted >= source.limit + 2 * this.#limits.queueLength) {
      throw this.#refusal("source");
    }
    source.admitted++;
    let holdsUser = false;
    try {
      if (user !== null) {
        if (this.#userFree(user)) {
          this.#users.set(user, (this.#users.get(user) ?? 0) + 1);
          holdsUser = true;
        } else if (queueOf(this.#userQueues, user).length >= this.#limits.userQueueLength) {
          throw this.#refusal("user");
        }
      }
      if (holdsUser || user === null) {
        if (this.#sourceFree(source, workClass, arrival)) {
          this.#take(source, workClass, arrival);
        } else {
          if (source.queue.length >= this.#limits.queueLength) throw this.#refusal("source");
          const waiting = this.#wait(source, workClass, arrival, options, user, holdsUser);
          // The waiter now returns its own personal place on failure.
          holdsUser = false;
          await waiting;
        }
      } else {
        await this.#wait(source, workClass, arrival, options, user, false);
      }
      return this.#releaser(user, source, workClass, options, arrival);
    } catch (error) {
      this.#end(source);
      if (holdsUser && user !== null) this.#giveUser(user);
      throw error;
    }
  }

  #end(source: SourceState): void {
    if (--source.admitted === 0) this.#sources.delete(source.id);
  }

  #wait(
    source: SourceState,
    workClass: WorkClass,
    arrival: Arrival,
    options: EnterOptions,
    user: string | null,
    holdsUser: boolean,
  ): Promise<void> {
    const { signal, waitUntil } = options;
    const waitMs = (waitUntil ?? Infinity) - performance.now();
    if (waitMs <= 0) throw this.#refusal(holdsUser || user === null ? "source" : "user");
    options.onWait?.();
    if (signal.aborted) throw cancelled();
    return new Promise<void>((resolve, reject) => {
      const waiter: Waiter = {
        user,
        source,
        workClass,
        holdsUser,
        arrival,
        resolve,
        reject,
        unwatch: watchWait(
          waitMs,
          [signal],
          // For the limit it waits on when the time is up.
          () => this.#refusal(waiter.holdsUser || user === null ? "source" : "user"),
          (error) => this.#leave(waiter, error),
        ),
      };
      if (holdsUser || user === null) {
        this.#enqueue(source, waiter);
        // Asks for places now that one more run wants them.
        this.#held(source);
      } else queueOf(this.#userQueues, user as string).push(waiter);
    });
  }

  #enqueue(source: SourceState, waiter: Waiter): void {
    const later = source.queue.findIndex((other) => other.arrival.order > waiter.arrival.order);
    if (later < 0) source.queue.push(waiter);
    else source.queue.splice(later, 0, waiter);
  }

  /** Blocks grants, including those taken but not sent, until a save is decided. */
  pause(id: string): () => void {
    this.#paused.set(id, (this.#paused.get(id) ?? 0) + 1);
    const source = this.#sources.get(id);
    if (source) source.generation++;
    return () => {
      const left = (this.#paused.get(id) ?? 1) - 1;
      if (left > 0) this.#paused.set(id, left);
      else {
        this.#paused.delete(id);
        this.#pumpSource(id);
      }
    };
  }

  /** A lapsed server can have missed a whole edit while its shares were gone. */
  rejoining(pending: boolean): void {
    this.#rejoining = pending;
    for (const source of this.#sources.values()) {
      if (pending) source.generation++;
      else this.#pumpSource(source.id);
    }
  }

  /** Per-server copies have no shared division to wake their queue after a missed heartbeat. */
  renewed(): void {
    for (const source of this.#sources.values()) {
      if (source.perServer && source.queue.length) this.#pumpSource(source.id);
    }
  }

  /** A committed setting, from the save or a run's source read. Older preparations cannot undo it. */
  saved(id: string, limit: number, revision: number): void {
    const prior = this.#saved.get(id);
    if (prior && prior.revision >= revision) return;
    // A division can have seen an intervening raise, even if the
    // latest limit is the same as the one the gate last saw.
    this.#places.revised?.(id, revision);
    this.#saved.set(id, { limit, revision });
    const source = this.#sources.get(id);
    if (!source || source.limit === limit) return;
    if (limit < source.limit) source.generation++;
    source.limit = limit;
    this.#pumpSource(id);
  }

  /** Deleted source ids are never reused. */
  forget(id: string): void {
    this.#saved.delete(id);
  }

  #source(id: string, limit: number, perServer: boolean): SourceState {
    let source = this.#sources.get(id);
    if (!source) {
      source = {
        id,
        limit,
        perServer,
        generation: 0,
        admitted: 0,
        running: noneByClass(),
        queue: [],
      };
      this.#sources.set(id, source);
    }
    return source;
  }

  /** The places a source's runs are counted in: this server's own, or those shared with others. */
  #placesOf(source: SourceState): Places {
    return source.perServer ? this.#ownPlaces : this.#places;
  }

  /** What this server's runs at a source run and wait for, for the places it holds there. */
  #demand(source: SourceState): SourceDemand {
    const waiting = noneByClass();
    const waitingSince: SourceDemand["waitingSince"] = {
      question: null,
      download: null,
      maintenance: null,
    };
    for (const waiter of source.queue) {
      waiting[waiter.workClass]++;
      waitingSince[waiter.workClass] ??= waiter.arrival.since;
    }
    return {
      id: source.id,
      limit: source.limit,
      revision: this.#saved.get(source.id)?.revision,
      running: { ...source.running },
      waiting,
      waitingSince,
    };
  }

  #held(source: SourceState): ByClass {
    return this.#placesOf(source).held(this.#demand(source));
  }

  /** Whether a person's place is free to a newcomer: under the limit, and nobody of theirs waiting. */
  #userFree(user: string): boolean {
    return (
      (this.#users.get(user) ?? 0) < this.#limits.perUser &&
      queueOf(this.#userQueues, user).length === 0
    );
  }

  /** Whether this run is first in its class and a place is free. */
  #sourceFree(source: SourceState, workClass: WorkClass, arrival: Arrival): boolean {
    if (!this.#current() || this.#rejoining || this.#paused.has(source.id)) return false;
    if (
      source.queue.some(
        (waiter) => waiter.workClass === workClass && waiter.arrival.order < arrival.order,
      )
    )
      return false;
    // Counted as waiting while it asks, so the places follow it.
    const demand = this.#demand(source);
    demand.waiting[workClass]++;
    demand.waitingSince[workClass] = arrival.since;
    return source.running[workClass] < this.#placesOf(source).held(demand)[workClass];
  }

  /** Counts a run as running at its source, and tells the places. */
  #take(source: SourceState, workClass: WorkClass, arrival: Arrival): void {
    arrival.grant = source.generation;
    source.running[workClass]++;
    this.#held(source);
  }

  #giveUser(user: string): void {
    const count = (this.#users.get(user) ?? 0) - 1;
    if (count > 0) this.#users.set(user, count);
    else this.#users.delete(user);
    this.#pumpUser(user);
  }

  #releaser(
    user: string | null,
    source: SourceState,
    workClass: WorkClass,
    options: EnterOptions,
    arrival: Arrival,
  ): GateLease {
    const turns = new WaitBudget(
      Math.max(
        0,
        Math.min(this.#limits.queueWaitMs, (options.waitUntil ?? Infinity) - performance.now()),
      ),
    );
    let released = false;
    let held = true;
    let pending: AbortController | undefined;
    const giveBack = () => {
      if (!held) return;
      held = false;
      if (!released) options.onWait?.();
      source.running[workClass]--;
      this.#pumpSource(source.id);
    };
    const release = () => {
      if (released) return;
      released = true;
      giveBack();
      if (pending) pending.abort();
      else this.#end(source);
      if (user !== null) this.#giveUser(user);
    };
    const current = () => held && arrival.grant === source.generation && this.#current();
    // Return in the original order with the same personal place and
    // admission. A later arrival cannot fill the queue against a return.
    const take = (signal: AbortSignal) => {
      if (released || signal.aborted) return Promise.reject(cancelled());
      if (current()) return;
      // Recheck an unused grant in place. Giving it to the queue first
      // would let a later arrival pass this reader at every edit.
      const recheck = held;
      if (recheck) {
        held = false;
        source.running[workClass]--;
      }
      if (this.#sourceFree(source, workClass, arrival)) {
        this.#take(source, workClass, arrival);
        held = true;
        return;
      }
      if (recheck) options.onWait?.();
      const resume = options.pause?.();
      const waiting = turns.spend(async () => {
        pending = new AbortController();
        try {
          await this.#wait(
            source,
            workClass,
            arrival,
            {
              signal: AbortSignal.any([signal, pending.signal]),
              waitUntil: performance.now() + turns.left,
            },
            null,
            false,
          );
          held = true;
          if (released || signal.aborted) giveBack();
        } finally {
          pending = undefined;
          if (released) this.#end(source);
        }
      });
      if (recheck) this.#pumpSource(source.id);
      return waiting.finally(resume);
    };
    const waitForStop = (expired: (error: unknown) => void) => {
      const resume = options.pause?.();
      const end = turns.start();
      const timer = setTimeout(() => expired(this.#refusal("source")), turns.left);
      timer.unref();
      return () => {
        clearTimeout(timer);
        end();
        resume?.();
      };
    };
    return Object.assign(release, {
      giveBack,
      order: arrival.order,
      current,
      take,
      turns,
      waitForStop,
      started: () => options.onRun?.(),
    });
  }

  /** Moves a person's waiting runs, oldest first, to their source while the person has places. */
  #pumpUser(user: string): void {
    const queue = queueOf(this.#userQueues, user);
    while (queue.length > 0 && (this.#users.get(user) ?? 0) < this.#limits.perUser) {
      const waiter = queue.shift() as Waiter;
      this.#users.set(user, (this.#users.get(user) ?? 0) + 1);
      waiter.holdsUser = true;
      const source = waiter.source;
      if (this.#sourceFree(source, waiter.workClass, waiter.arrival)) {
        this.#take(source, waiter.workClass, waiter.arrival);
        this.#admit(waiter);
      } else if (source.queue.length >= this.#limits.queueLength) {
        waiter.unwatch();
        this.#giveUser(user);
        waiter.reject(this.#refusal("source"));
      } else {
        this.#enqueue(source, waiter);
        this.#held(source);
      }
    }
    if (queue.length === 0) this.#userQueues.delete(user);
  }

  /** Admits a source's waiting runs, oldest first, each when its class has room. */
  #pumpSource(id: string): void {
    const source = this.#sources.get(id);
    if (!source) return;
    let held = this.#held(source);
    if (!this.#current() || this.#rejoining || this.#paused.has(id)) return;
    for (let index = 0; index < source.queue.length; ) {
      const waiter = source.queue[index] as Waiter;
      if (source.running[waiter.workClass] >= held[waiter.workClass]) {
        index++;
        continue;
      }
      source.queue.splice(index, 1);
      waiter.arrival.grant = source.generation;
      source.running[waiter.workClass]++;
      this.#admit(waiter);
      held = this.#held(source);
    }
  }

  #admit(waiter: Waiter): void {
    waiter.unwatch();
    waiter.resolve();
  }

  #leave(waiter: Waiter, error: NoviError): void {
    const atSource = waiter.holdsUser || waiter.user === null;
    if (atSource) {
      const source = waiter.source;
      const index = source.queue.indexOf(waiter);
      if (index < 0) return;
      source.queue.splice(index, 1);
      waiter.unwatch();
      waiter.reject(error);
      // Runs behind it of another class may now go, and the places follow what is wanted.
      this.#pumpSource(source.id);
    } else {
      const queue = queueOf(this.#userQueues, waiter.user as string);
      const index = queue.indexOf(waiter);
      if (index < 0) return;
      queue.splice(index, 1);
      if (queue.length === 0) this.#userQueues.delete(waiter.user as string);
      waiter.unwatch();
      waiter.reject(error);
    }
    // The person's place it held, if any, goes to their next run.
    if (waiter.holdsUser && waiter.user !== null) this.#giveUser(waiter.user);
  }

  /** The refusal for a run that found no place: its person's limit, or its source's. */
  #refusal(limit: "user" | "source"): NoviError {
    if (limit === "user") return personBusy(this.#limits);
    return new NoviError(
      "rate-limited",
      "This data source is busy with other queries. Try again in a moment; if it keeps happening, ask an administrator to raise its limit.",
      { details: retryAfter(this.#limits) },
    );
  }
}

/**
 * The refusal for a run of a person who has as many runs as they may have
 * on this server, preparing (`PrepareTurns`) or at data sources
 * (`RunGate`), and as many waiting.
 */
export function personBusy(limits: Pick<RunLimits, "perUser" | "queueWaitMs">): NoviError {
  return new NoviError(
    "rate-limited",
    `You already have ${limits.perUser} queries running. Wait for one to finish, or close a dashboard or tab you no longer need, then try again.`,
    { details: retryAfter(limits) },
  );
}

function retryAfter(limits: Pick<RunLimits, "queueWaitMs">) {
  return { retryAfterSeconds: Math.max(1, Math.ceil(limits.queueWaitMs / 1000)) };
}

type GateLimits = Pick<
  RunLimits,
  "perUser" | "maintenancePerSource" | "queueWaitMs" | "queueLength" | "userQueueLength"
>;

function queueOf(queues: Map<string, Waiter[]>, key: string): Waiter[] {
  let queue = queues.get(key);
  if (!queue) {
    queue = [];
    queues.set(key, queue);
  }
  return queue;
}
