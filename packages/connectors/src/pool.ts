import { NoviError } from "@novi/core/engine";
import type { RunControl } from "./run-control.ts";

/** How a pool makes, judges, and discards what it holds. */
export interface PoolHooks<T> {
  /** Makes a new item (opens a thread, a connection). */
  create(): Promise<T>;
  /**
   * Discards an item that is not in use; must not throw. When the item goes
   * on working after this (a thread finishing the step it is in), it
   * returns a promise that settles once it has really stopped, and the pool
   * counts the item until then.
   */
  destroy(item: T): void | Promise<void>;
  /**
   * Stops the work on an item that is in use, when the pool closes; the item
   * is destroyed once it comes back. Must not throw.
   */
  stop?(item: T): void;
  /** Whether an idle item can still be used; true when absent. */
  usable?(item: T): boolean;
}

const closedError = () => new NoviError("datasource-unavailable", "This data source was closed.");

/**
 * A bounded set of items for one data source: at most `size` exist at once,
 * counting those discarded that have not yet stopped, and callers wait in
 * order for one to come back. Engines with their own pool (PostgreSQL,
 * MySQL) do not use it.
 */
export class ResourcePool<T> {
  readonly #size: number;
  readonly #hooks: PoolHooks<T>;
  #idle: T[] = [];
  #all = new Set<T>();
  #creating = 0;
  /** Items discarded that are still stopping; they count against the size. */
  #stopping = 0;
  #waiting: { resolve: (item: T) => void; reject: (error: unknown) => void }[] = [];
  #closed = false;
  #drained: (() => void)[] = [];

  constructor(size: number, hooks: PoolHooks<T>) {
    this.#size = size;
    this.#hooks = hooks;
  }

  /** An item for one use; waits while all are taken. Stopping `control` ends the wait. */
  async acquire(control?: RunControl): Promise<T> {
    if (this.#closed) throw closedError();
    control?.throwIfStopped();
    while (this.#idle.length > 0) {
      const item = this.#idle.pop() as T;
      if (this.#hooks.usable?.(item) ?? true) return item;
      this.#discard(item);
    }
    if (this.#count() < this.#size) return this.#create();
    return new Promise<T>((resolve, reject) => {
      const waiter = { resolve, reject };
      this.#waiting.push(waiter);
      control?.onStop(() => {
        const index = this.#waiting.indexOf(waiter);
        if (index < 0) return;
        this.#waiting.splice(index, 1);
        try {
          control.throwIfStopped();
        } catch (error) {
          reject(error);
        }
      });
    });
  }

  async #create(): Promise<T> {
    this.#creating++;
    let item: T;
    try {
      item = await this.#hooks.create();
    } catch (error) {
      this.#creating--;
      this.#serveWaiting();
      throw error;
    }
    this.#creating--;
    if (this.#closed) {
      this.#hooks.destroy(item);
      this.#settleDrained();
      throw closedError();
    }
    this.#all.add(item);
    return item;
  }

  /** Gives an item back. One that `healthy` says is not fit is discarded and replaced on demand. */
  release(item: T, healthy: boolean): void {
    if (!this.#all.has(item)) return;
    if (!healthy || this.#closed || !(this.#hooks.usable?.(item) ?? true)) {
      this.#discard(item);
      this.#serveWaiting();
      return;
    }
    const waiter = this.#waiting.shift();
    if (waiter !== undefined) waiter.resolve(item);
    else this.#idle.push(item);
  }

  /** Items that exist: in use, idle, being made, or still stopping. */
  #count(): number {
    return this.#all.size + this.#creating + this.#stopping;
  }

  /** How many discarded items have not yet stopped. */
  get stopping(): number {
    return this.#stopping;
  }

  #discard(item: T): void {
    this.#all.delete(item);
    const stopped = this.#hooks.destroy(item);
    if (stopped !== undefined) {
      this.#stopping++;
      const gone = () => {
        this.#stopping--;
        this.#settleDrained();
        this.#serveWaiting();
      };
      stopped.then(gone, gone);
    }
    this.#settleDrained();
  }

  #settleDrained(): void {
    if (this.#count() === 0) {
      for (const resolve of this.#drained.splice(0)) resolve();
    }
  }

  #serveWaiting(): void {
    if (this.#closed || this.#waiting.length === 0) return;
    if (this.#count() >= this.#size) return;
    const waiter = this.#waiting.shift();
    if (waiter !== undefined) this.#create().then(waiter.resolve, waiter.reject);
  }

  /**
   * Refuses what is waiting, discards idle items, and stops the work on taken
   * ones, which are discarded as they come back.
   */
  close(): void {
    this.#closed = true;
    for (const waiter of this.#waiting.splice(0)) waiter.reject(closedError());
    const idle = new Set(this.#idle);
    this.#idle = [];
    for (const item of idle) this.#discard(item);
    for (const item of this.#all) {
      if (this.#hooks.stop === undefined) this.#discard(item);
      else this.#hooks.stop(item);
    }
  }

  /** Resolves once every item is discarded, or after `ms` milliseconds; true if all were. */
  drained(ms: number): Promise<boolean> {
    if (this.#count() === 0) return Promise.resolve(true);
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve(false), ms);
      timer.unref();
      this.#drained.push(() => {
        clearTimeout(timer);
        resolve(true);
      });
    });
  }
}

/**
 * The requests a source's statements may have at once over HTTP, one for
 * each of its agent's `size` connections. A run takes one with its first
 * room (`RunControl.leased`) before it sends anything, so it never waits
 * inside the agent for a connection while it holds memory.
 */
export function requestPool(size: number): ResourcePool<symbol> {
  return new ResourcePool(size, {
    create: async () => Symbol("request"),
    destroy: () => undefined,
  });
}
