/**
 * Staging what several servers on one database do in between each other's
 * statements, on PGlite, where every statement of every server runs one at
 * a time and a transaction excludes all the others.
 *
 * - **Holding a statement.** `Stage.hold` keeps the next statement of one
 *   server that a test names from being sent until the test lets it go, as
 *   a slow round trip or a wait for a lock would. The start of a
 *   transaction is a statement too, `begin`, with the stack of the code
 *   that began it.
 * - **Interleaved transactions.** On PGlite a transaction excludes every
 *   other statement, so two servers' transactions can never overlap as on
 *   PostgreSQL. In interleaved mode a server's transaction instead sends its
 *   statements one by one, each seeing what others committed, so they
 *   overlap with other servers' statements as under read committed.
 *   Transaction-scoped advisory locks (`pg_advisory_xact_lock`) are kept
 *   here, per key, until the transaction ends, and honour
 *   `set_config('lock_timeout', …, true)` by failing as PostgreSQL does
 *   (SQLSTATE 55P03). Nothing is rolled back, and a transaction's writes
 *   are seen before it ends: a test in this mode must not depend on either.
 */

/** A statement held before it is sent. */
export interface Held {
  /** Resolves once a statement was held. */
  reached: Promise<void>;
  /** Lets it go; once only. */
  release(): void;
}

/** What may hold one server's statements. */
export interface Stage {
  /**
   * Holds the next statement whose text `match` accepts (a transaction's
   * start is `begin`, with the stack that began it as `where`).
   */
  hold(match: (text: string, where: string) => boolean): Held;
}

interface Pending {
  match: (text: string, where: string) => boolean;
  reached: () => void;
  released: Promise<void>;
}

/** One server's stage: `before` is awaited before each of its statements is sent. */
export class ServerStage implements Stage {
  readonly #pending: Pending[] = [];

  hold(match: (text: string, where: string) => boolean): Held {
    let reached = () => {};
    let release = () => {};
    const reachedPromise = new Promise<void>((resolve) => {
      reached = resolve;
    });
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.#pending.push({ match, reached, released });
    return { reached: reachedPromise, release };
  }

  async before(text: string, where: () => string): Promise<void> {
    if (this.#pending.length === 0) return;
    const stack = where();
    const index = this.#pending.findIndex((pending) => pending.match(text, stack));
    if (index < 0) return;
    const [pending] = this.#pending.splice(index, 1);
    if (!pending) return;
    pending.reached();
    await pending.released;
  }
}

/** PostgreSQL's error for a lock not had within `lock_timeout`. */
function lockTimeout(): Error {
  return Object.assign(new Error("canceling statement due to lock timeout"), { code: "55P03" });
}

/** Advisory locks kept in the process, by key, for interleaved transactions. */
export class AdvisoryLocks {
  readonly #held = new Set<string>();
  readonly #waiting = new Map<string, (() => void)[]>();

  /**
   * Takes the lock on `key`, waiting while another holds it, for at most
   * `timeoutMs` (0: as long as it takes). Returns what gives it back.
   */
  acquire(key: string, timeoutMs: number): Promise<() => void> {
    if (!this.#held.has(key)) {
      this.#held.add(key);
      return Promise.resolve(this.#releaser(key));
    }
    return new Promise((resolve, reject) => {
      const queue = this.#waiting.get(key) ?? [];
      this.#waiting.set(key, queue);
      let timer: NodeJS.Timeout | undefined;
      const granted = () => {
        clearTimeout(timer);
        resolve(this.#releaser(key));
      };
      queue.push(granted);
      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          const at = queue.indexOf(granted);
          if (at >= 0) queue.splice(at, 1);
          reject(lockTimeout());
        }, timeoutMs);
      }
    });
  }

  /** Whether some transaction or test holds the lock on `key`. */
  isHeld(key: string): boolean {
    return this.#held.has(key);
  }

  #releaser(key: string): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = this.#waiting.get(key)?.shift();
      if (next) next();
      else this.#held.delete(key);
    };
  }
}
