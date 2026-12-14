import { NoviError } from "@novi/core";

/**
 * Bytes of results the whole server holds at once, and whose they are. A
 * reservation is a hold on part of them, given back once the result is
 * written; a combined download's answer, once its file is read or its time
 * is up.
 *
 * - **A result holds what it has grown to.** A run that will execute takes
 *   a first grant (`firstPlace`: `grant` bytes, room for the first
 *   batch its driver builds and a small result beside it) once it has a
 *   connection to read with, and grows as its driver and its reader take
 *   rows in (`MemoryHold.grow`, through the run's room, `room.ts`), up to
 *   its result limit. A run of a small result holds about its first grant
 *   until it is read, then the result's size. A result whose size is known
 *   before it is read (a kept result read back, another server's) is
 *   reserved whole (`reserve`).
 * - **A run takes its room with its connection, or neither.** A run has a
 *   place in the line (`MemoryPlace`), for its first grant or, where it
 *   runs again, its whole limit. It takes the room only at once, holding
 *   the connection it reads with (`take`); where the room is not there it
 *   gives the connection back and waits for its turn holding nothing
 *   (`turn`), in its place from where it first asked. So a run that waits
 *   for memory holds no connection, and a run that waits for a connection
 *   holds no memory. The line keeps the room it has reached a place with
 *   from the places and reservations behind it until that place takes it
 *   or leaves, never from a hold that grows.
 * - **The bound holds at every moment.** What holds count (`held`) never
 *   passes the limit. Beyond it, each executing run holds only what the
 *   driver contract lets a driver hold past its room: `READ_SLACK`, and
 *   one row its engine's library hands over whole, until it is measured.
 *   A row in hand is given room at once (`MemoryHold.growNow`) or dropped
 *   at once; a row left at its engine waits for room as a hold grows. Room
 *   beyond what a run's rows need now (`spare`) is given only while
 *   nothing waits to start, and never out of what the line keeps for a
 *   place.
 * - **Every byte held is its person's.** The person of the run that makes a
 *   reservation (`personOf`) holds it from the start, running results
 *   included; the system's own work is one more person. **One person holds
 *   at most half**: a reservation, or a hold's growing, is admitted when
 *   its person holds nothing else, or holds no more than half of the limit
 *   with it. Past that it waits, and is then refused in words that say it
 *   is their own open results and downloads that are in the way.
 * - **Who goes first.** Holds asking to grow go before reservations asking
 *   for their first grant or a known size: a server under load finishes
 *   what it started before it starts more. Among each, the oldest goes
 *   first, and what a run asks is as old as the run (`arrival`, taken
 *   when it first asks for room): its hold is, however late its driver
 *   brought the connection it took its grant with, and so is its place
 *   for its whole limit where it runs again. One
 *   waiting for its person's share is passed over, with the rest of that
 *   person's, and holds nobody else up; otherwise the first that does not
 *   fit stops the line, so a large ask is not passed by later small ones.
 *   Each wait ends by its own limit (`waitMs`, and its caller's
 *   `waitUntil`), so nothing waits behind another longer than its own wait.
 * - **No standstill.** When every byte held is held by holds waiting to
 *   grow, nothing would be given back: the youngest of them, the run that
 *   asked last, is refused at once (`standstill`), and gives back what it
 *   holds, so the others are
 *   admitted, oldest first, and refusals stop as soon as the rest fit. The
 *   same holds for one person at their share: when everything they hold
 *   waits to grow past it, their youngest is refused (`share`).
 * - **A refusal says why** (`MemoryRefusal.why`): its wait ran out, the
 *   server's standstill chose it, or its person's at their share did. The
 *   caller acts on that, never on when it was told.
 *
 * Bytes are those of results as sent (`valueBytes` in `@novi/connectors`),
 * or what a held answer costs held where that is more (`Kept.bytes`). The
 * bound is this server's: replicas each keep their own.
 */

/** A reservation: grown as its result grows, resized once its size is known, released once it is written. */
export interface MemoryHold {
  /** The bytes it holds now. */
  readonly bytes: number;
  /**
   * Holds `bytes` in all, waiting while there is no room or its person's
   * share is taken. Rejects with a `MemoryRefusal`: when a standstill
   * chooses it (`standstill`, or `share` for one person's), when its wait
   * runs out (`waited`), and at once when `bytes` passes the whole limit;
   * with `query-cancelled` when `signal` aborts. A hold refused here holds
   * what it held until it is released. One grow at a time.
   */
  grow(bytes: number, signal: AbortSignal, waitUntil?: number): Promise<void>;
  /**
   * Holds `bytes` in all at once, if the server has the room now within
   * its person's share and no older hold waits to grow; false otherwise,
   * holding what it held. With `spare`, the room is beyond what its rows
   * need now: given only while no reservation or place waits for room, and
   * not out of what the line keeps for a place it has reached.
   */
  growNow(bytes: number, spare?: boolean): boolean;
  /** Keeps `bytes` instead of what it held, at most what it holds. */
  shrink(bytes: number): void;
  /** Gives everything back; once only. */
  release(): void;
}

/**
 * A run's place in the line for the room it takes once it can read: its
 * first grant, or its whole limit.
 */
export interface MemoryPlace {
  /**
   * Takes its room now, where the line gives it: its hold, and the place
   * has left the line. Null where it does not; the place then waits in the
   * line, from where it first asked.
   */
  take(): MemoryHold | null;
  /**
   * Waits, holding nothing, until the line reaches the place with its
   * room there; `take` then gives it, unless a hold that grew took it
   * first. Rejects as a reservation's wait does (`MemoryRefusal`, or
   * `query-cancelled` when `signal` aborts), and the place has then left
   * the line. One wait at a time.
   */
  turn(signal: AbortSignal, waitUntil?: number): Promise<void>;
  /** Leaves the line, ending a wait with `query-cancelled`; a place that took its room has left already. */
  leave(): void;
}

/** Whose a reservation is: a person's id, or null for the system's own work. */
export type MemoryPerson = string | null;

/**
 * Why a reservation or a hold's growing was refused: its wait ran out
 * (`waited`), the server's standstill chose it (`standstill`), or its
 * person's standstill at their share did (`share`).
 */
export type RefusedFor = "waited" | "standstill" | "share";

/**
 * A refusal of room, in the words a person reads (`rate-limited`), and why
 * it came (`RefusedFor`); `ownShare` when the words are those of the
 * person's own share.
 */
export class MemoryRefusal extends NoviError {
  readonly why: RefusedFor;
  readonly ownShare: boolean;

  constructor(why: RefusedFor, ownShare: boolean, waitMs: number) {
    const words = ownShare ? ownShareWords : busyWords;
    super("rate-limited", words, {
      details: { retryAfterSeconds: Math.max(1, Math.ceil(waitMs / 1000)) },
    });
    this.why = why;
    this.ownShare = ownShare;
  }
}

/** A hold's state. */
interface Hold {
  person: MemoryPerson;
  bytes: number;
  /** When its run first asked for room, in order: the lower, the older. */
  order: number;
  /** Its ask to grow, while it waits. */
  waiting: Waiter | null;
  released: boolean;
}

interface Waiter {
  person: MemoryPerson;
  /** The bytes it asks for beyond what its hold has. */
  bytes: number;
  /** The hold it grows; null for a reservation not made yet. */
  hold: Hold | null;
  /** When its run first asked for room, in order: the lower, the older. */
  order: number;
  /**
   * For a run's place: whether the line reaches it with its room there
   * now, as the last look at the line found. Not set for a reservation or
   * a hold that grows.
   */
  offered?: boolean;
  /** Called once it is admitted, after its bytes are counted. */
  admitted(): void;
  reject(error: unknown): void;
  timer: NodeJS.Timeout | null;
  signal: AbortSignal;
  onAbort: (() => void) | null;
}

export class ResultMemory {
  readonly #limit: number;
  readonly #share: number;
  readonly #waitMs: number;
  readonly #grant: number;
  #held = 0;
  readonly #heldBy = new Map<MemoryPerson, number>();
  /** Holds that hold bytes, or wait to grow. */
  readonly #holds = new Set<Hold>();
  #made = 0;
  /** Holds asking to grow, oldest hold first. */
  #growing: Waiter[] = [];
  /** Reservations and places asking for room, oldest first. */
  #starting: Waiter[] = [];

  /**
   * `limit`: bytes held at once; `waitMs`: how long a reservation may wait
   * for room; `grant`: a growing result's first grant.
   */
  constructor(limit: number, waitMs: number, grant = limit) {
    this.#limit = limit;
    this.#share = Math.floor(limit / 2);
    this.#waitMs = waitMs;
    this.#grant = Math.max(1, Math.min(grant, limit));
  }

  /** How long a reservation may wait for room, in milliseconds. */
  get waitMs(): number {
    return this.#waitMs;
  }

  /** The bytes held now. */
  get held(): number {
    return this.#held;
  }

  /** The bytes `person` holds now, their running results included. */
  heldBy(person: MemoryPerson): number {
    return this.#heldBy.get(person) ?? 0;
  }

  /** How many reservations, places, and holds are in the line. */
  get waiting(): number {
    return this.#growing.length + this.#starting.length;
  }

  /** How many reservations and places wait for room the line has not reached them with. */
  get starting(): number {
    let count = 0;
    for (const waiter of this.#starting) if (waiter.offered !== true) count++;
    return count;
  }

  /** How many holds wait to grow. */
  get growing(): number {
    return this.#growing.length;
  }

  /**
   * Reserves `bytes` (at most the whole limit), a result's known size, as
   * `person`'s, waiting while there is no room or their share is taken.
   * Aborting `signal` while waiting gives up with `query-cancelled`;
   * waiting too long, with `rate-limited`, in words of their share where
   * that is what stood in the way. `waitUntil` (as `performance.now()`)
   * ends the wait sooner, for a run that already waited for its turn.
   */
  reserve(
    person: MemoryPerson,
    bytes: number,
    signal: AbortSignal,
    waitUntil?: number,
  ): Promise<MemoryHold> {
    const wanted = Math.max(0, Math.min(bytes, this.#limit));
    return this.#reserve(person, wanted, signal, waitUntil);
  }

  /**
   * A moment in the order of asking, for a run to keep through all it
   * asks: its places (`firstPlace`, `place`) and the holds they give are
   * as old as it.
   */
  arrival(): number {
    return this.#made++;
  }

  /**
   * A place in the line for a first grant, as `person`'s: for a result
   * whose size is not known yet, of at most `cap` bytes (its result
   * limit), which grows as its rows arrive (`MemoryHold.grow`). As old as
   * `arrival`, or as this call.
   */
  firstPlace(person: MemoryPerson, cap: number, arrival?: number): MemoryPlace {
    return this.place(person, Math.min(this.#grant, cap), arrival);
  }

  /**
   * A place in the line for `bytes` (at most the whole limit), as
   * `person`'s. As old as `arrival`, or as this call: it stands in the
   * line before those that asked after, whenever it joins, and its hold
   * is as old.
   */
  place(person: MemoryPerson, bytes: number, arrival = this.arrival()): MemoryPlace {
    const wanted = Math.max(0, Math.min(bytes, this.#limit));
    const waiter = this.#waiter(person, wanted, null, ignore, NEVER, arrival);
    waiter.offered = false;
    let left = false;
    const join = () => {
      if (!this.#starting.includes(waiter)) this.#line(waiter);
    };
    return {
      take: () => {
        if (left) return null;
        join();
        this.#admit();
        if (waiter.offered !== true) return null;
        left = true;
        this.#remove(waiter);
        this.#settle(waiter);
        return this.#hold(person, wanted, arrival);
      },
      turn: (signal, waitUntil) =>
        new Promise<void>((resolve, reject) => {
          if (left) {
            reject(cancelled());
            return;
          }
          join();
          waiter.signal = signal;
          waiter.admitted = resolve;
          waiter.reject = (error) => {
            // Its wait ended without its room: it is out of the line.
            left = true;
            reject(error);
          };
          // What the line said before does not count: it is looked at again.
          waiter.offered = false;
          this.#wait(waiter, waitUntil);
        }),
      leave: () => {
        if (left) return;
        left = true;
        if (this.#starting.includes(waiter)) this.#leave(waiter, cancelled());
      },
    };
  }

  #reserve(
    person: MemoryPerson,
    bytes: number,
    signal: AbortSignal,
    waitUntil: number | undefined,
  ): Promise<MemoryHold> {
    return new Promise<MemoryHold>((resolve, reject) => {
      const waiter = this.#waiter(person, bytes, null, reject, signal, this.arrival());
      waiter.admitted = () => resolve(this.#hold(person, bytes, waiter.order));
      this.#line(waiter);
      this.#wait(waiter, waitUntil);
    });
  }

  /** A waiter that admitting resolves (set by its caller), and that leaving rejects. */
  #waiter(
    person: MemoryPerson,
    bytes: number,
    hold: Hold | null,
    reject: (error: unknown) => void,
    signal: AbortSignal,
    order: number,
  ): Waiter {
    return {
      person,
      bytes,
      hold,
      order,
      admitted: () => {},
      reject,
      timer: null,
      signal,
      onAbort: null,
    };
  }

  /** Puts `waiter` among those asking to start, before those that asked after it. */
  #line(waiter: Waiter): void {
    const at = this.#starting.findIndex((other) => other.order > waiter.order);
    if (at < 0) this.#starting.push(waiter);
    else this.#starting.splice(at, 0, waiter);
  }

  /**
   * Admits what the line lets in now, `waiter` among them; if it still
   * waits, arms its limit and its signal, or refuses it at once when it may
   * not wait at all.
   */
  #wait(waiter: Waiter, waitUntil: number | undefined): void {
    if (waiter.signal.aborted) {
      this.#remove(waiter);
      waiter.reject(cancelled());
      return;
    }
    this.#admit();
    if (!this.#isWaiting(waiter) || waiter.offered === true) return;
    const waitMs = Math.min(
      this.#waitMs,
      (waitUntil ?? Number.POSITIVE_INFINITY) - performance.now(),
    );
    if (waitMs <= 0) {
      this.#leave(waiter, this.#refusal(waiter));
      return;
    }
    waiter.timer = setTimeout(() => this.#leave(waiter, this.#refusal(waiter)), waitMs);
    waiter.timer.unref?.();
    waiter.onAbort = () => this.#leave(waiter, cancelled());
    waiter.signal.addEventListener("abort", waiter.onAbort, { once: true });
  }

  #isWaiting(waiter: Waiter): boolean {
    return this.#growing.includes(waiter) || this.#starting.includes(waiter);
  }

  /** Makes a hold of `bytes`, counted at once as the person's, as old as `order`. */
  #hold(person: MemoryPerson, bytes: number, order: number): MemoryHold {
    const state: Hold = {
      person,
      bytes,
      order,
      waiting: null,
      released: false,
    };
    this.#holds.add(state);
    this.#count(person, bytes);
    this.#held += bytes;
    return {
      get bytes() {
        return state.bytes;
      },
      grow: (target, signal, waitUntil) => this.#grow(state, target, signal, waitUntil),
      growNow: (target, spare) => this.#growNow(state, target, spare === true),
      shrink: (next) => {
        if (state.released || state.waiting !== null) return;
        const kept = Math.max(0, Math.min(state.bytes, next));
        this.#take(state, kept - state.bytes);
        this.#admit();
      },
      release: () => {
        if (state.released) return;
        state.released = true;
        if (state.waiting !== null) this.#leave(state.waiting, cancelled(), false);
        this.#take(state, -state.bytes);
        this.#holds.delete(state);
        this.#admit();
      },
    };
  }

  #grow(
    hold: Hold,
    target: number,
    signal: AbortSignal,
    waitUntil: number | undefined,
  ): Promise<void> {
    if (hold.released || hold.waiting !== null) {
      return Promise.reject(new Error("A hold grows once at a time, and only while it is held."));
    }
    if (target <= hold.bytes) return Promise.resolve();
    // More than the server ever holds: no wait would give it room.
    if (target > this.#limit) {
      return Promise.reject(new MemoryRefusal("waited", false, this.#waitMs));
    }
    return new Promise<void>((resolve, reject) => {
      const waiter = this.#waiter(
        hold.person,
        target - hold.bytes,
        hold,
        reject,
        signal,
        hold.order,
      );
      waiter.admitted = resolve;
      hold.waiting = waiter;
      // In the order of the holds' age.
      const at = this.#growing.findIndex((other) => other.order > hold.order);
      if (at < 0) this.#growing.push(waiter);
      else this.#growing.splice(at, 0, waiter);
      this.#wait(waiter, waitUntil);
    });
  }

  #growNow(hold: Hold, target: number, spare: boolean): boolean {
    if (hold.released) return false;
    if (target <= hold.bytes) return true;
    const bytes = target - hold.bytes;
    if (this.#held + bytes > this.#limit) return false;
    if (spare) {
      // Not while anything waits to start, and not what the line keeps for a place.
      let kept = 0;
      for (const waiter of this.#starting) {
        if (waiter.offered !== true) return false;
        kept += waiter.bytes;
      }
      if (this.#held + kept + bytes > this.#limit) return false;
    }
    const others = this.heldBy(hold.person) - hold.bytes;
    if (others > 0 && this.heldBy(hold.person) + bytes > this.#share) return false;
    // Not before an older hold that waits to grow.
    if (this.#growing.some((other) => other.hold !== hold && other.order < hold.order)) {
      return false;
    }
    this.#take(hold, bytes);
    return true;
  }

  /** Adds `bytes` (or takes them, when negative) to what `hold` and its person hold. */
  #take(hold: Hold, bytes: number): void {
    hold.bytes += bytes;
    this.#held += bytes;
    this.#count(hold.person, bytes);
  }

  #count(person: MemoryPerson, bytes: number): void {
    const kept = this.heldBy(person) + bytes;
    if (kept <= 0) this.#heldBy.delete(person);
    else this.#heldBy.set(person, kept);
  }

  /**
   * Whether `waiter` is within its person's share: they hold nothing but
   * the hold it grows, or hold half the limit at most with what it asks.
   */
  #withinShare(waiter: Waiter): boolean {
    const kept = this.heldBy(waiter.person);
    const others = kept - (waiter.hold?.bytes ?? 0);
    return others <= 0 || kept + waiter.bytes <= this.#share;
  }

  /** The refusal of a waiter that waited too long, in the words of what stood in its way. */
  #refusal(waiter: Waiter): MemoryRefusal {
    return new MemoryRefusal("waited", !this.#withinShare(waiter), this.#waitMs);
  }

  /**
   * Admits waiters in order (holds asking to grow, oldest first, then
   * reservations and places as they came): one past its person's share is
   * passed over, with the rest of that person's; the first that waits for
   * room alone stops the line until it fits. A place the line reaches with
   * its room there is told so and stays in the line, its room kept from
   * those behind it until it takes it (`MemoryPlace.take`) or the line
   * no longer reaches it. Then ends a standstill, if there is one, by
   * refusing its youngest hold, and goes again.
   */
  #admit(): void {
    for (;;) {
      const blocked = new Set<MemoryPerson>();
      let stopped = false;
      // Bytes the line keeps for the places it has reached so far.
      let kept = 0;
      for (const waiter of [...this.#growing, ...this.#starting]) {
        const place = waiter.offered !== undefined;
        if (stopped) {
          // Behind the one the line stopped at: no place there is reached.
          if (place) waiter.offered = false;
          continue;
        }
        if (blocked.has(waiter.person) || !this.#withinShare(waiter)) {
          blocked.add(waiter.person);
          if (place) waiter.offered = false;
          continue;
        }
        if (this.#held + kept + waiter.bytes > this.#limit) {
          stopped = true;
          if (place) waiter.offered = false;
          continue;
        }
        if (place) {
          kept += waiter.bytes;
          if (waiter.offered !== true) {
            waiter.offered = true;
            this.#settle(waiter);
            const told = waiter.admitted;
            waiter.admitted = ignore;
            waiter.reject = ignore;
            told();
          }
          continue;
        }
        this.#remove(waiter);
        this.#settle(waiter);
        if (waiter.hold === null) {
          waiter.admitted();
        } else {
          waiter.hold.waiting = null;
          this.#take(waiter.hold, waiter.bytes);
          waiter.admitted();
        }
      }
      const youngest = this.#standstill(stopped, blocked);
      if (youngest === null) return;
      this.#leave(youngest.waiter, youngest.refusal, false);
    }
  }

  /**
   * The hold to refuse to end a standstill, and in which words; null when
   * there is none. One person's comes first: their line is held at their
   * share (`blocked`) and everything they hold waits to grow. Then the
   * server's: the line stopped for room, and every byte held waits to grow.
   */
  #standstill(
    stopped: boolean,
    blocked: ReadonlySet<MemoryPerson>,
  ): { waiter: Waiter; refusal: MemoryRefusal } | null {
    if (this.#growing.length === 0) return null;
    const waitingBytes = new Map<MemoryPerson, number>();
    let waitingAll = 0;
    for (const waiter of this.#growing) {
      const bytes = waiter.hold?.bytes ?? 0;
      waitingBytes.set(waiter.person, (waitingBytes.get(waiter.person) ?? 0) + bytes);
      waitingAll += bytes;
    }
    const youngestOf = (person?: MemoryPerson) => {
      for (let at = this.#growing.length - 1; at >= 0; at--) {
        const waiter = this.#growing[at] as Waiter;
        if (person === undefined || waiter.person === person) return waiter;
      }
      return null;
    };
    for (const person of blocked) {
      if (!waitingBytes.has(person)) continue;
      if ((waitingBytes.get(person) ?? 0) < this.heldBy(person)) continue;
      const waiter = youngestOf(person);
      if (waiter !== null) {
        return { waiter, refusal: new MemoryRefusal("share", true, this.#waitMs) };
      }
    }
    if (!stopped || waitingAll < this.#held) return null;
    const waiter = youngestOf();
    return waiter === null
      ? null
      : { waiter, refusal: new MemoryRefusal("standstill", false, this.#waitMs) };
  }

  #remove(waiter: Waiter): void {
    const growing = this.#growing.indexOf(waiter);
    if (growing >= 0) this.#growing.splice(growing, 1);
    const starting = this.#starting.indexOf(waiter);
    if (starting >= 0) this.#starting.splice(starting, 1);
  }

  #settle(waiter: Waiter): void {
    if (waiter.timer !== null) clearTimeout(waiter.timer);
    if (waiter.onAbort !== null) waiter.signal.removeEventListener("abort", waiter.onAbort);
    waiter.timer = null;
    waiter.onAbort = null;
  }

  /** Ends `waiter`'s wait with `error`; then admits what that lets in, unless the line is being admitted already. */
  #leave(waiter: Waiter, error: NoviError, admit = true): void {
    if (!this.#isWaiting(waiter)) return;
    this.#remove(waiter);
    this.#settle(waiter);
    if (waiter.hold !== null) waiter.hold.waiting = null;
    waiter.reject(error);
    if (admit) this.#admit();
  }
}

const cancelled = () => new NoviError("query-cancelled", "The query was cancelled.");

const ignore = (): void => undefined;

/** The signal of a place that is not waiting: it never aborts. */
const NEVER = new AbortController().signal;

/** The words of a refusal of room the server does not have. */
const busyWords =
  "The server is busy holding other large results. Try again in a moment, or narrow the question so its result is smaller.";

/** The words of a reservation refused at its person's share. */
const ownShareWords =
  "Your open results and downloads already hold as much of this server's memory as one person may. Let a download finish or cancel it, or close a dashboard or tab you no longer need, then try again.";
