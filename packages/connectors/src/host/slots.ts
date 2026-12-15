import { NoviError } from "@novi/core/engine";
import { type RunControl, stoppedError } from "../run-control.ts";
import type { ConnectContext, ReadReport } from "../types.ts";
import { type EngineHost, GRACE_MS } from "./process.ts";
import type { Source } from "./protocol.ts";

/** Opens a process for the slot. The member number is stable across idle restarts. */
export type Start = (slot: Slot, signal: AbortSignal) => Promise<EngineHost<Source>>;

/** A slot can outlive several processes. Never give an old operation a replacement process. */
export class Slot {
  readonly #start: Start;
  readonly #idleMs: number;
  #current?: Promise<EngineHost<Source>>;
  #closing?: Promise<void>;
  #idle?: NodeJS.Timeout;
  #users = 0;
  #opening?: AbortController;
  #closed = false;
  readonly member: number;
  readonly key: string | undefined;
  readonly runs = new Map<number, string>();
  readonly reports = new Map<number, ReadReport>();

  constructor(start: Start, idleMs: number, member = 0, key?: string, closing?: Promise<void>) {
    this.member = member;
    this.key = key;
    this.#closing = closing;
    this.#start = start;
    this.#idleMs = idleMs;
  }

  get busy(): boolean {
    return this.#users > 0;
  }

  reserve(): void {
    clearTimeout(this.#idle);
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
      this.#idle = setTimeout(() => void this.close(), this.#idleMs).unref();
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
    clearTimeout(this.#idle);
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
  idleMs: number;
  context: ConnectContext;
}

/** A stopped statement must not be diagnosed as a change to its columns. */
export class EngineInterrupted extends NoviError {
  constructor() {
    super("query-failed", "This query was stopped. Run the question again.");
  }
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
  readonly #waiting = new Set<() => void>();

  readonly #ordinary = new Set<() => void>();

  /** A key may outlive its ten minutes in a cursor still open in its own process. */
  owns(key: string): boolean {
    return [...this.#apart.values()].some(({ slot }) => slot.key === key);
  }

  /** Recheck a shared cursor even when its reader is between pulls. */
  watch(check: () => void): () => void {
    this.#ordinary.add(check);
    return () => this.#ordinary.delete(check);
  }

  #find(pool: SharedPool, key: string): Slot | undefined {
    let idle: number | undefined;
    for (const entry of this.#apart.values()) {
      if (entry.slot.key !== key) continue;
      if (entry.pool === pool) return entry.slot;
      if (entry.slot.busy) return;
      idle = entry.slot.member;
    }
    for (let member = 1; idle === undefined && member <= MAX_APART; member++) {
      const entry = this.#apart.get(member);
      if (!entry) {
        idle = member;
        break;
      }
      if (!entry.slot.busy) idle = member;
    }
    if (idle === undefined || pool.free === 0) return;
    const closing = this.#apart.get(idle)?.slot.close(true);
    const slot = new Slot(pool.start, pool.idleMs, idle, key, closing);
    this.#apart.set(idle, { pool, slot });
    return slot;
  }

  acquire(pool: SharedPool, control: RunControl, runId?: string): Promise<Slot> {
    return new Promise((resolve, reject) => {
      const { context } = pool;
      let blocked = false;
      const waiting = (apart: boolean) => {
        if (runId === undefined || blocked === apart) return;
        blocked = apart;
        context.waitingForEngine?.(runId, apart ? WAIT_MESSAGE : undefined);
      };
      const admit = () => {
        const key = runId === undefined ? undefined : context.engineKey?.(runId);
        const slot = key === undefined ? pool.ordinary : this.#find(pool, key);
        waiting(!slot);
        if (!slot || pool.free === 0) return;
        this.#waiting.delete(admit);
        off();
        pool.free--;
        slot.reserve();
        resolve(slot);
      };
      this.#waiting.add(admit);
      const off = control.onStop((reason) => {
        this.#waiting.delete(admit);
        if (blocked && reason === "timeout") control.timeoutMessage = WAIT_MESSAGE;
        waiting(false);
        reject(stoppedError(reason));
      });
      if (!control.reason) admit();
    });
  }

  release(pool: SharedPool): void {
    pool.free++;
    for (const admit of this.#waiting) admit();
  }

  /** Reconsider waiting turns when a place or the keys on leases change. */
  changed(): void {
    for (const check of this.#ordinary) check();
    for (const admit of this.#waiting) admit();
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
  }
}
