import { BATCH_BYTES, type RunHandle, type RunRoom, stoppedError } from "@novi/connectors";
import {
  type MemoryHold,
  type MemoryPerson,
  type MemoryPlace,
  MemoryRefusal,
  type ResultMemory,
} from "./memory.ts";

/**
 * A run's room on this server: the `RunRoom` its driver and its reader take
 * rows into, over the run's hold of the server's result memory
 * (`ResultMemory`). The rules it keeps, with the drivers':
 *
 * - **Its first grant is taken with its connection, or neither** (`first`,
 *   called by the driver once it has its connection, and never waiting): a
 *   run waiting for a connection holds no memory, so no run holding memory
 *   waits for what only a run waiting for memory can give. Where the room
 *   is not there, the driver gives its connection back and the run waits
 *   for its turn holding nothing (`turn`), so no run waiting for memory
 *   keeps a connection from work that needs none. That wait is a wait for
 *   a turn, and has what the run's waits for a turn had left when its
 *   room was made, spent only while it waits there: the time its driver
 *   takes to bring a connection, before or between, is the run's own time
 *   and no wait for room. A run that runs again with its whole limit
 *   takes it the same way (`whole`), within the budget.
 * - **A row left at its engine waits for room** (`ask`): the hold grows,
 *   waiting as a hold waits, within the one budget of the result's waits
 *   (`WaitBudget`), with the run's time running. A room keeps a batch
 *   beyond what it was asked for, or what was taken, where the server has
 *   it now (`ahead`), so a driver stops reading only where the server has
 *   no room to give.
 * - **A row in hand is taken at once or not at all** (`take`): within the
 *   hold, or by growing it at once where the server has the room now
 *   (`MemoryHold.growNow`); otherwise the driver drops it.
 * - **A room that cannot have what its run needs keeps why** (`refusal`):
 *   a standstill chose it (the server's, or its person's at their share),
 *   or a row was dropped; then its run gives back what it holds and runs
 *   again with its whole limit reserved (`withRoom`). A wait that runs out
 *   is the run's refusal in the words of what it waited for; its time
 *   running out first is the statement's (`query-timeout`). Which it is,
 *   is known by what the wait was told (`MemoryRefusal.why`) and by which
 *   of the two bounded it, decided before it began.
 * - **What a statement met once it had started is its execution's to
 *   remember** (`RoomRefusal.started`): whichever way its run could not
 *   have its room, a wait that ran out included, the next to run the
 *   statement reserves its whole limit before it starts. So a statement
 *   runs at its source at most twice for want of room, whoever runs it.
 */

/** The one budget of a result's waits for room (`queueWaitMs`), spent as they wait. */
export class WaitBudget {
  #left: number;

  constructor(ms: number) {
    this.#left = ms;
  }

  /** Milliseconds left. */
  get left(): number {
    return this.#left;
  }

  /** Begin a wait. The returned function ends and accounts for it once. */
  start(): () => void {
    const from = performance.now();
    return () => {
      this.#left = Math.max(0, this.#left - (performance.now() - from));
    };
  }

  /** Waits for `wait`, spending the time it took. */
  async spend<T>(wait: () => Promise<T>): Promise<T> {
    const end = this.start();
    try {
      return await wait();
    } finally {
      end();
    }
  }
}

/** Why a run's room could not have what it needed, and whether its run may run again for it. */
export interface RoomRefusal {
  /** Whether running again with its whole limit reserved would give it its room. */
  again: boolean;
  /**
   * Whether the run's statement had started at its source when it was
   * refused: it had taken its first room, or its driver had started it
   * without one.
   */
  started: boolean;
  /** What the run is refused with where it does not run again. */
  error: MemoryRefusal;
}

/** What a run's room is made of. */
export interface ServerRoomOptions {
  memory: ResultMemory;
  person: MemoryPerson;
  /** The most it grows to: the result's limit (`resultRoomCap`). */
  cap: number;
  /** The execution's: aborting it ends every wait. */
  signal: AbortSignal;
  budget: WaitBudget;
  /** When the run's time is up, as `Date.now()` milliseconds. */
  deadline: () => number;
  /**
   * Its run's age in the order of asking (`ResultMemory.arrival`): what
   * it asks for is as old as its run. A room made without one is as old
   * as its first ask.
   */
  arrival?: number | undefined;
  /**
   * When its waits for its turn end, as `performance.now()`, were it to
   * wait from when the room is made: what is left until then is what its
   * waits for its first grant may take together.
   */
  turnBy: number;
  /** Shared with a run that can return its source place and wait for one again. */
  turns?: WaitBudget;
  /** Stops its waiters' time for a wait for a turn; the function returned starts it again. */
  pause: () => () => void;
  /**
   * Whether it holds its whole limit: taken once its run can read, in
   * place of a first grant, its waits within the budget; it then never
   * grows.
   */
  whole?: boolean | undefined;
  /**
   * Bytes it grows beyond what is asked, where the server has them now: a
   * batch (`BATCH_BYTES`) unless given.
   */
  ahead?: number | undefined;
  /** Progress changes when room is missing and when the statement can run. */
  onWait?: (() => void) | undefined;
  onRun?: (() => void) | undefined;
}

export class ServerRoom implements RunRoom {
  readonly #options: ServerRoomOptions;
  #hold: MemoryHold | null;
  /** Its place in the line for its first grant or its whole limit, from its first ask. */
  #place: MemoryPlace | null = null;
  #arrival?: number;
  #taken = 0;
  #growing: Promise<void> | null = null;
  #refusal: RoomRefusal | null = null;
  #released = false;
  /** What its waits for its first grant may still take, spent as it waits for its turn. */
  readonly #turns: WaitBudget;

  constructor(options: ServerRoomOptions) {
    this.#options = options;
    this.#hold = null;
    this.#turns = options.turns ?? new WaitBudget(Math.max(0, options.turnBy - performance.now()));
  }

  get held(): number {
    return this.#hold?.bytes ?? 0;
  }

  get taken(): number {
    return this.#taken;
  }

  /** Why it could not have what its run needed; null while it has. */
  get refusal(): RoomRefusal | null {
    return this.#refusal;
  }

  /** The hold, once there is one: kept with the result. */
  get hold(): MemoryHold | null {
    return this.#hold;
  }

  first(): boolean {
    if (this.#hold !== null || this.#released) return true;
    this.#hold = this.#placed().take();
    if (this.#hold) this.#options.onRun?.();
    return this.#hold !== null;
  }

  /** Its place in the line, made at its first ask: for its whole limit, or its first grant. */
  #placed(): MemoryPlace {
    const { memory, person, cap, whole } = this.#options;
    this.#arrival ??= this.#options.arrival ?? memory.arrival();
    this.#place ??= whole
      ? memory.place(person, cap, this.#arrival)
      : memory.firstPlace(person, cap, this.#arrival);
    return this.#place;
  }

  /** An offer or unused grant cannot keep room from others while this run waits for a host. */
  defer(): void {
    if (this.#taken !== 0 || this.#growing !== null) return;
    this.#hold?.release();
    this.#hold = null;
    this.#place?.leave();
    this.#place = null;
  }

  async turn(): Promise<void> {
    if (this.#hold !== null || this.#released) return;
    const { signal, pause, whole, budget } = this.#options;
    const turns = this.#turns;
    const place = this.#placed();
    this.#options.onWait?.();
    const resume = pause();
    try {
      if (whole) await budget.spend(() => place.turn(signal, performance.now() + budget.left));
      else await turns.spend(() => place.turn(signal, performance.now() + turns.left));
    } catch (error) {
      if (error instanceof MemoryRefusal) {
        this.#refusal = { again: false, started: false, error };
      }
      throw error;
    } finally {
      resume();
    }
  }

  /**
   * Its first grant, waited for where it is not there: for a run whose
   * driver started its statement without taking it (`readied`), which
   * holds its connection meanwhile.
   */
  async ready(): Promise<void> {
    while (!this.first()) {
      try {
        await this.turn();
      } catch (error) {
        // Its statement started without its first room: what it met there is its execution's.
        if (this.#refusal !== null) this.#refusal = { ...this.#refusal, started: true };
        throw error;
      }
    }
  }

  async ask(bytes: number): Promise<void> {
    for (;;) {
      if (this.#hold === null) await this.ready();
      const hold = this.#hold;
      if (hold === null) return;
      const want = Math.min(this.#options.cap, this.#taken + bytes);
      if (want <= hold.bytes) return;
      if (this.#refusal !== null) throw this.#refusal.error;
      // One grow at a time: a second ask waits for the first, then looks again.
      const growing = this.#growing;
      if (growing !== null) {
        await growing.catch(() => undefined);
        continue;
      }
      // A batch ahead where the server has it now; else what was asked, waited for.
      const ahead = this.#options.ahead ?? BATCH_BYTES;
      if (ahead > 0 && hold.growNow(Math.min(this.#options.cap, want + ahead), true)) return;
      const grow = this.#grow(hold, want);
      this.#growing = grow;
      try {
        await grow;
      } finally {
        this.#growing = null;
      }
    }
  }

  async #grow(hold: MemoryHold, want: number): Promise<void> {
    const { budget, deadline, signal } = this.#options;
    // Bounded by what is left of the waits' budget, or by the run's time, whichever is sooner:
    // decided before the wait, so a refusal is known by what the wait was told.
    const untilDeadline = deadline() - Date.now();
    const byDeadline = untilDeadline < budget.left;
    const limit = Math.max(0, Math.min(budget.left, untilDeadline));
    try {
      await budget.spend(() => {
        const growth = hold.grow(want, signal, performance.now() + limit);
        // A growth can be granted in the call itself. Report a wait only if it queued.
        if (hold.bytes < want) this.#options.onWait?.();
        return growth;
      });
      this.#options.onRun?.();
    } catch (error) {
      if (!(error instanceof MemoryRefusal)) throw error;
      if (error.why === "waited" && byDeadline) throw stoppedError("timeout");
      this.#refusal = { again: error.why !== "waited", started: true, error };
      throw error;
    }
  }

  take(bytes: number): boolean {
    const want = this.#taken + bytes;
    const hold = this.#hold;
    if (bytes <= 0 || want <= this.held) {
      this.#taken = want;
      if (bytes > 0) this.#keepAhead();
      return true;
    }
    // Past the result's limit, what is taken is the drivers' slack past what the result keeps
    // (their meters end the rows at the limit): counted, never refused.
    if (want > this.#options.cap) {
      this.#taken = want;
      return true;
    }
    if (this.#refusal === null && hold !== null && hold.growNow(want)) {
      this.#taken = want;
      this.#keepAhead();
      return true;
    }
    // Dropped where it was measured: the run runs again with its whole limit reserved.
    this.#refusal ??= {
      again: !this.#options.whole,
      started: true,
      error: new MemoryRefusal("waited", false, this.#options.memory.waitMs),
    };
    return false;
  }

  /**
   * Keeps a batch (`ahead`) beyond what is taken where the server has it
   * to spare now (nothing waits to start), once less than half of one is
   * left, never waiting: a driver that checks its room before it takes in
   * a row then finds it short, and stops reading for it, only where the
   * server has no room to give.
   */
  #keepAhead(): void {
    const hold = this.#hold;
    const ahead = this.#options.ahead ?? BATCH_BYTES;
    if (hold === null || ahead <= 0 || this.#refusal !== null || this.#growing !== null) return;
    if (hold.bytes - this.#taken >= ahead / 2) return;
    hold.growNow(Math.min(this.#options.cap, this.#taken + ahead), true);
  }

  /** Gives its hold back, and leaves the line; once. */
  release(): void {
    this.#released = true;
    this.#place?.leave();
    this.#hold?.release();
  }
}

/** A run's read of its rows through its room, and whether its rows were cut where the room refused. */
export interface Attempt<T> {
  value: T;
  /**
   * Whether the rows ended short of what the statement gives, where they
   * could have been cut for want of room (a dropped row reads as a value
   * too large): with a refusal kept, the run runs again.
   */
  cut: boolean;
}

/** What `withRoom` needs: a room's makings but whether it is whole, and what the execution learned. */
export interface WithRoomOptions extends Omit<ServerRoomOptions, "whole"> {
  /**
   * What the execution learned, shared by whoever runs it: once a run of
   * it could not have its room, every run after reserves its whole limit.
   */
  learned: { reserved: boolean };
  /**
   * Told when the execution learns it, once: for where another server reads
   * it. Waited for before the run runs again or is refused, so what was
   * learned is written down before anything more is asked of the source.
   */
  onLearned?: (() => Promise<void> | void) | undefined;
}

/**
 * Runs `attempt` with a room that grows, and once more with its whole
 * limit reserved where the first could not have its room: a standstill
 * chose it (the server's, or its person's at their share), or a row was
 * dropped. A run whose wait for room ran out once its statement had
 * started is refused, and its execution has learned as much: whoever
 * runs the statement next starts with its whole limit. Between the two
 * the run gives back everything it held (the
 * attempt releases its connection and rows as it fails or returns); it
 * then takes its turn for a connection again holding nothing, and takes
 * its whole limit with one (`ServerRoom.first`), its waits within what
 * is left of the budget. A run that learned it needs its whole limit
 * starts there. Both runs ask as one (`ResultMemory.arrival`, taken here
 * unless given): a run sent back is as old as when it first ran, so it
 * takes its whole limit before runs that began after it. Returns the
 * attempt's value and the room, whose hold the result keeps.
 */
export async function withRoom<T>(
  options: WithRoomOptions,
  attempt: (room: ServerRoom) => Promise<Attempt<T>>,
): Promise<{ value: T; room: ServerRoom }> {
  const { signal, learned } = options;
  const arrival = options.arrival ?? options.memory.arrival();
  /** Whether a run refused so runs again; what its statement met once started is learned either way. */
  const sentBack = async (refused: RoomRefusal): Promise<boolean> => {
    const again = refused.again && !learned.reserved && !signal.aborted;
    if (refused.started && !learned.reserved) {
      learned.reserved = true;
      await options.onLearned?.();
    }
    return again;
  };
  for (;;) {
    const room = new ServerRoom({ ...options, arrival, whole: learned.reserved });
    let outcome: Attempt<T>;
    try {
      outcome = await attempt(room);
    } catch (error) {
      room.release();
      const refused = room.refusal;
      if (refused === null) throw error;
      if (await sentBack(refused)) continue;
      throw refused.error;
    }
    const refused = room.refusal;
    if (refused !== null && outcome.cut) {
      room.release();
      if (await sentBack(refused)) continue;
      throw refused.error;
    }
    return { value: outcome.value, room };
  }
}

/**
 * `handle`, its room's first grant taken: a driver takes it with its
 * connection, and one that did not has it taken here, once its statement
 * started. Where it is refused, the run's rows are let go.
 */
export async function readied(handle: RunHandle, room: ServerRoom): Promise<RunHandle> {
  try {
    await room.ready();
  } catch (error) {
    await handle.batches[Symbol.asyncIterator]()
      .return?.()
      .catch(() => undefined);
    throw error;
  }
  return handle;
}
