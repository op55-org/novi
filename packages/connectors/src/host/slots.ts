import { once } from "node:events";
import { NoviError } from "@novi/core/engine";
import { type RunControl, stoppedError } from "../run-control.ts";
import type { ConnectContext, ReadReport, StatementPlace } from "../types.ts";
import { type EngineHost, GRACE_MS } from "./process.ts";
import type { Source } from "./protocol.ts";

/** Opens a process for the slot. The member number is stable across idle restarts. */
export type Start = (slot: Slot, signal: AbortSignal) => Promise<EngineHost<Source>>;

/** Has an idle process closed in time (`IdleHosts.rest`); what it returns keeps the process. */
export type Rest = (close: () => Promise<void>) => () => void;

/** Starts one process after another: on one processor, two at once are both as late as the second. */
export function inTurn(start: Start): Start {
  let last: Promise<unknown> = Promise.resolve();
  return (slot, signal) => {
    const before = last;
    const started = Promise.race([before, once(signal, "abort")]).then(() => {
      signal.throwIfAborted();
      return start(slot, signal);
    });
    // One given up while it waits lets the next past itself, not past those before it.
    last = Promise.allSettled([started]).then(() => before);
    return started;
  };
}

/** A slot can outlive several processes. Never give an old operation a replacement process. */
export class Slot {
  readonly #start: Start;
  readonly #rest: Rest;
  #current?: Promise<EngineHost<Source>>;
  #closing?: Promise<void>;
  /** Set while its process is idle. */
  #wake?: (() => void) | undefined;
  #users = 0;
  /** Stops sent to this member that its process has yet to acknowledge. */
  stops = 0;
  #opening?: AbortController;
  #closed = false;
  readonly member: number;
  readonly key: string | undefined;
  readonly runs = new Map<number, string>();
  readonly reports = new Map<number, ReadReport>();

  constructor(start: Start, rest: Rest, member = 0, key?: string, closing?: Promise<void>) {
    this.member = member;
    this.key = key;
    this.#closing = closing;
    this.#start = start;
    this.#rest = rest;
  }

  get busy(): boolean {
    return this.#users > 0;
  }

  reserve(): void {
    this.#wake?.();
    this.#users++;
  }

  async take(control: RunControl): Promise<EngineHost<Source>> {
    if (this.#closing) await this.#closing;
    control.throwIfStopped();
    if (this.#closed) throw new NoviError("datasource-unavailable", "This data source was closed.");
    if (!this.#current) {
      this.#opening = new AbortController();
      const current = this.#start(this, this.#opening.signal);
      this.#current = current;
      const forget = () => {
        if (this.#current === current) {
          this.#current = undefined;
          this.#opening = undefined;
        }
      };
      current.then((host) => {
        if (this.#current === current) this.#opening = undefined;
        host.onExit(forget);
      }, forget);
    }
    return this.#current;
  }

  give(): void {
    if (--this.#users === 0 && this.#current) {
      this.#wake = this.#rest(() => this.close());
    }
  }

  /** A cancelled opener owns no statement. Only a sole waiter may cancel the start. */
  cancelOpening(): boolean {
    if (this.#users > 1) return false;
    // Retire the start synchronously. The next caller waits for its exit,
    // never for its answer, before using this member's folder.
    if (this.#opening) void this.close();
    return true;
  }

  async close(permanent = false): Promise<void> {
    if (permanent) this.#closed = true;
    this.#opening?.abort();
    this.#opening = undefined;
    this.#wake?.();
    const current = this.#current;
    if (!current) return this.#closing;
    this.#current = undefined;
    this.#closing = current.then(
      async (host) => {
        await host.within(GRACE_MS, host.pipe.call("close")).catch(() => undefined);
        await host.kill();
      },
      () => undefined,
    );
    await this.#closing;
  }
}

/** A generation's turns still bound all its statements, whichever host they use. */
export interface SharedPool {
  hosts: HostGroup;
  ordinary: Slot;
  free: number;
  start: Start;
  rest: Rest;
  context: ConnectContext;
}

// Each extra process has the engine's full memory allowance.
const MAX_APART = 2;
const WAIT_MESSAGE =
  "The query ran out of time waiting for this data source’s engine to become available. Try again in a moment.";

/**
 * One source on one server. A turn and a place in the right process are
 * taken together, before the run asks for room. A blocked key need not
 * delay work that fits. An idle process may be displaced, but counts
 * against the bound until it exits, even across a pool change.
 */
export class HostGroup {
  readonly #apart = new Map<number, { pool: SharedPool; slot: Slot }>();
  readonly #waiting = new Map<() => void, number>();
  // Pin from reservation (before opening) through the last cursor or outstanding stop.
  readonly #active = new Map<symbol, { slot: Slot; users: number }>();

  /** A key may outlive its ten minutes in a cursor still open in its own process. */
  owns(key: string): boolean {
    return [...this.#apart.values()].some(({ slot }) => slot.key === key);
  }

  // Only select a member here. Replacing an idle process has to wait
  // until both the pool and the source can give the run a place.
  #member(pool: SharedPool, key: string): number | undefined {
    for (const { slot, pool: owner } of this.#apart.values()) {
      if (slot.key === key) return owner === pool || !slot.busy ? slot.member : undefined;
    }
    let idle: number | undefined;
    for (let member = 1; member <= MAX_APART; member++) {
      const entry = this.#apart.get(member);
      if (!entry) return member;
      if (!entry.slot.busy) idle ??= member;
    }
    return idle;
  }

  #slot(pool: SharedPool, member: number, key: string | undefined): Slot {
    if (key === undefined) return pool.ordinary;
    const entry = this.#apart.get(member);
    if (entry?.pool === pool && entry.slot.key === key) return entry.slot;
    const slot = new Slot(pool.start, pool.rest, member, key, entry?.slot.close(true));
    this.#apart.set(member, { pool, slot });
    return slot;
  }

  acquire(
    pool: SharedPool,
    control: RunControl,
    runId?: string,
    place?: StatementPlace,
    owner?: symbol,
  ): Promise<Slot> {
    return new Promise((resolve, reject) => {
      const { context } = pool;
      let blocked = false;
      let asking: AbortController | undefined;
      let resume: (() => void) | undefined;
      const resumed = () => {
        resume?.();
        resume = undefined;
      };
      const waiting = (apart: boolean) => {
        if (runId === undefined || blocked === apart) return;
        blocked = apart;
        context.waitingForEngine?.(runId, apart ? WAIT_MESSAGE : undefined);
      };
      const leave = () => {
        this.#waiting.delete(admit);
        resumed();
        asking?.abort();
        waiting(false);
      };
      const admit = () => {
        const key = runId === undefined ? undefined : context.engineKey?.(runId);
        const member = key === undefined ? 0 : this.#member(pool, key);
        const active = owner && this.#active.get(owner);
        const changing =
          active &&
          (active.slot.key !== key || (key === undefined && active.slot !== pool.ordinary));
        const target =
          key === undefined
            ? pool.ordinary
            : member === undefined
              ? undefined
              : this.#apart.get(member)?.slot;
        const stopping = !!target?.stops;
        if (!stopping) resumed();
        if (member === undefined || pool.free === 0 || changing || stopping) {
          // Stay in this queue, in order. An offer in either other queue
          // must not block a run that can use it now.
          asking?.abort();
          place?.giveBack();
          control.room.defer?.();
          waiting(member === undefined || !!changing);
          // The source wait we aborted has to finish accounting for its time first.
          if (stopping && !asking && !resume) {
            const restart = control.pause();
            const end = place?.waitForStop?.((error) => {
              leave();
              off();
              reject(error);
            });
            resume = () => {
              end?.();
              restart();
            };
          }
          return;
        }
        waiting(false);
        if (asking) return;
        if (place) {
          const attempt = new AbortController();
          const turn = place.take(attempt.signal);
          if (turn) {
            control.room.defer?.();
            asking = attempt;
            const retry = () => {
              asking = undefined;
              if (!control.reason) admit();
            };
            control.waitForTurn(turn).then(retry, (error) => {
              if (attempt.signal.aborted) return retry();
              leave();
              off();
              reject(error);
            });
            return;
          }
        }
        this.#waiting.delete(admit);
        off();
        const slot = this.#slot(pool, member, key);
        pool.free--;
        slot.reserve();
        if (owner) {
          if (active) active.users++;
          else this.#active.set(owner, { slot, users: 1 });
        }
        // A run already asking the source for a place may have lost its
        // member or the pool's last turn to this run.
        if (this.#waiting.size) queueMicrotask(() => this.#reconsider());
        resolve(slot);
      };
      this.#waiting.set(admit, place?.order ?? Infinity);
      const off = control.onStop((reason) => {
        if (blocked && reason === "timeout") control.timeoutMessage = WAIT_MESSAGE;
        leave();
        reject(stoppedError(reason));
      });
      if (!control.reason) admit();
    });
  }

  release(pool: SharedPool, owner?: symbol): void {
    const active = owner && this.#active.get(owner);
    if (owner && active && --active.users === 0) this.#active.delete(owner);
    pool.free++;
    this.#reconsider();
  }

  #reconsider(): void {
    for (const [admit] of [...this.#waiting].sort((a, b) => a[1] - b[1])) {
      if (this.#waiting.has(admit)) admit();
    }
  }

  /** Reconsider waiting turns when a place or the keys on leases change. */
  changed(): void {
    this.#reconsider();
  }

  async close(pool: SharedPool): Promise<void> {
    const closing = [pool.ordinary.close(true)];
    for (const [member, entry] of this.#apart) {
      if (entry.pool !== pool) continue;
      closing.push(
        entry.slot.close(true).then(() => {
          if (this.#apart.get(member) === entry) this.#apart.delete(member);
        }),
      );
    }
    await Promise.all(closing);
    this.#reconsider();
  }
}
