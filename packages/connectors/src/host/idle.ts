import { freeMemory } from "./memory.ts";

/**
 * The idle engine processes of a server, whichever data source they are
 * of, and those starting. An idle one ends when its time is up, or
 * earlier where the machine has too little memory left for one that
 * starts: the longest idle first, and none where there is room. One with
 * work is never here, so none is ended with a statement, an open cursor,
 * or a stop to confirm.
 */
export class IdleHosts {
  readonly #free: () => number;
  /** What ends each, in the order they became idle. */
  readonly #idle = new Set<() => Promise<void>>();
  /** Those told to end, which hold their memory until they are gone. */
  readonly #ending = new Set<Promise<void>>();
  /** Bytes that processes now starting may need, which the system does not count as theirs yet. */
  #starting = 0;

  /** `free` says how many bytes of memory are left, read again after each end. */
  constructor(free: () => number = freeMemory) {
    this.#free = free;
  }

  /**
   * Has `close` called in `ms`, or before that for another's room. Call
   * what it returns in the same step as the process is given work, or closed.
   */
  rest(close: () => Promise<void>, ms: number): () => void {
    const wake = () => {
      clearTimeout(timer);
      this.#idle.delete(end);
    };
    const end = () => {
      wake();
      const gone = close().finally(() => this.#ending.delete(gone));
      this.#ending.add(gone);
      return gone;
    };
    const timer = setTimeout(() => void end(), ms).unref();
    this.#idle.add(end);
    return wake;
  }

  /**
   * Counts a process about to start, until what it returns is called (it has
   * begun to hold memory, or ended) or `signal` says it is wanted no more.
   */
  starting(bytes: number, signal?: AbortSignal): () => void {
    this.#starting += bytes;
    const done = () => {
      this.#starting -= bytes;
      bytes = 0;
      signal?.removeEventListener("abort", done);
    };
    signal?.addEventListener("abort", done, { once: true });
    return done;
  }

  /** Whether something idle should end, or be gone, before those starting do. */
  get short(): boolean {
    return this.#idle.size + this.#ending.size > 0 && this.#free() < this.#starting;
  }

  /**
   * Ends idle processes, each gone before the next is chosen by whichever
   * start needs it, until there is room, none is idle, or `signal` says
   * that the room is wanted no more.
   */
  async makeRoom(signal?: AbortSignal): Promise<void> {
    let stop = () => {};
    const unwanted = new Promise<void>((resolve) => {
      stop = resolve;
      signal?.addEventListener("abort", stop, { once: true });
    });
    try {
      while (this.short && !signal?.aborted) {
        const [ending] = this.#ending;
        const [longest] = this.#idle;
        await Promise.race([ending ?? longest?.(), unwanted]);
      }
    } finally {
      signal?.removeEventListener("abort", stop);
    }
  }
}

/** The server's: its processes share one machine's memory, whatever started them. */
export const idleHosts = new IdleHosts();
