import { randomBytes } from "node:crypto";
import { executionFailure, readExecutionFailure, stoppedError } from "@novi/connectors";
import { NoviError, type RunState } from "@novi/core";
import { and, eq, gt, inArray, ne, sql } from "drizzle-orm";
import { inTexts } from "../db/arrays.ts";
import type { Database, Executor } from "../db/database.ts";
import { executionWaiters, servers, sharedExecutions } from "../db/schema.ts";
import type { Signals } from "../db/signals.ts";
import type { Membership } from "../jobs/servers.ts";
import type { Logger } from "../platform/logger.ts";
import type { SecretBox } from "../platform/secret-box.ts";

/**
 * Statements claimed across servers, so that one statement runs once in the
 * whole installation however many servers are asked for it.
 *
 * - **The first claim runs it.** A server about to execute a statement
 *   claims its key (a keyed digest of the run's cache key) in
 *   `shared_executions`. The claim succeeds when there is no claim, or the
 *   one there has ended, or its server is gone, or its lease has lapsed.
 *   A server that does not get the claim waits for the outcome instead.
 * - **The lease.** The server holding a claim renews its lease on every
 *   heartbeat, never past the run's deadline (with a grace of one lease):
 *   a server that dies holds the key for at most one lease. The deadline
 *   moves with the run's (it grows by the run's wait for a place). Times
 *   are the database's: a deadline is sent as what is left of it.
 * - **Waiting.** A waiting server writes a row in `execution_waiters` while
 *   it has runs waiting, and looks at the claim when signalled (`LISTEN`)
 *   and at a bounded interval: `pollMs`, or `fastPollMs` while signals do
 *   not reach it. Its runs leave on their own deadlines, whose time does
 *   not run while the runner's clock is stopped (an infinite deadline).
 *   A claim says `waiting` in every queue, even where time runs, and
 *   signals each change. When the claim has lapsed or was given up, the
 *   waiter claims the key itself.
 * - **The outcome.** The runner stores its result where every server reads
 *   it and marks the claim done with that entry, in one transaction that
 *   happens only while its token still holds the claim (`ClaimedWrite`): a
 *   runner whose claim was taken over (its lease lapsed) stores nothing,
 *   and gives its result to its own waiters alone. Or it marks the claim
 *   failed with its error (sealed: it may hold the database's own words).
 *   Waiters serve either. A runner that is stopped before an outcome (its
 *   own runs all left and no server waits, or it is shutting down), or
 *   whose run was refused for a reason of its own, gives the claim up.
 * - **What its runs learned goes with the key** (`Claim.reserved`): that a
 *   run of the statement could not have its room once it had started is
 *   written to the claim when it is learned, and kept when the claim is
 *   given up or lapses, so the server that claims the statement next
 *   starts with its whole limit reserved, as a run taking the execution
 *   over on one server does. A claim that ends with an outcome, or whose
 *   statement finished with nobody else waiting for its result, ends what
 *   was learned with it.
 * - **Cancelling.** The runner cancels the statement only when no run waits
 *   on it anywhere: when its own last run leaves, it asks whether any other
 *   server has a waiter row, and again whenever told one left. When it
 *   cannot tell (the database does not answer), it finishes the statement.
 */

/** What another server's execution came to, for a run waiting on it. */
export type Outcome =
  | { type: "done"; entryId: string }
  | { type: "failed"; error: NoviError }
  /** No live claim: the waiter may claim the key itself. */
  | { type: "free" };

/**
 * A claim a stored result ends: the store writes the result only while
 * the claim holds, in one transaction with ending it.
 */
export interface ClaimedWrite {
  /** Locks the claim's row in `tx`; whether this claim still holds it, unended. */
  holds(tx: Executor): Promise<boolean>;
  /** Ends the claim with the entry, in `tx`. */
  done(tx: Executor, entryId: string): Promise<void>;
  /** Called once that transaction committed: the waiters are told. */
  committed(): Promise<void>;
  /** Called when the claim no longer held: this server stops holding it, and leaves its row be. */
  lost(): void;
}

/** Thrown by a store's write whose claim no longer holds: nothing was stored. */
export class ClaimLost extends Error {}

/** A claim this server holds. */
export interface Claim {
  /**
   * Its time runs, up at `deadline` (`Date.now()` milliseconds). A driver
   * waiting for a connection or for more room can still be on the clock.
   * Each change is written in the order it was said.
   */
  running(deadline: number, state?: RunState): Promise<void>;
  /**
   * Says its run waits for a turn again with its time stopped (for its
   * result's room): waiters' time stops too, and its lease is not held to
   * the deadline it last said.
   */
  waiting(): Promise<void>;
  /** Stores a result and ends the claim with it, in one transaction, while the claim holds. */
  readonly write: ClaimedWrite;
  /** Ends the claim with the error every waiter gets. */
  failed(error: NoviError): Promise<void>;
  /**
   * Gives the claim up without an outcome: a waiter claims the key again,
   * and reads what this claim's runs learned.
   */
  abandon(): Promise<void>;
  /**
   * Ends the claim of a statement that finished with its result kept
   * nowhere, this server's runs having it and nobody else waiting: nothing
   * of the claim stays, what its runs learned included.
   */
  forget(): Promise<void>;
  /**
   * Whether a run of the statement could not have its room once it had
   * started, under this claim or the ones given up before it: its run
   * reserves its whole limit before it starts.
   */
  readonly reserved: boolean;
  /**
   * Records that, for whoever claims the statement after this claim. Its
   * run waits for the write before it asks its source again: a server
   * lost before the write is one whose statement the next server starts
   * as new.
   */
  learn(): Promise<void>;
  /** Whether runs on other servers wait on it; null when that cannot be told. */
  othersWaiting(): Promise<boolean | null>;
  /** Resolves on the next sign that other servers' waiters may have changed, or after a poll interval. */
  changed(): Promise<void>;
}

/** A run of this server waiting on another server's execution. */
export interface RemoteWaiter {
  signal: AbortSignal;
  /**
   * As `Date.now()` milliseconds: past it the wait ends with
   * `query-timeout`. It moves later by the time the runner is seen waiting
   * for its turn.
   */
  deadline: number;
  onState?: ((state: RunState, paused: boolean) => void) | undefined;
}

interface Watched {
  resolve(outcome: Outcome): void;
  onState?: ((state: RunState, paused: boolean) => void) | undefined;
  state: RunState | null;
  paused: boolean;
}

/** A claim this server holds: its token, and what its runs learned (`Claim.reserved`). */
interface Held {
  readonly token: string;
  reserved: boolean;
}

/** What a claim given up becomes where its runs learned something: free to claim, and read by who does. */
const GIVEN_UP = { status: "abandoned", reserved: true } as const;

const binding = (key: string, token: string) => ({
  entity: "shared-execution",
  id: key,
  field: token,
});

export class Claims {
  readonly #db: Database;
  readonly #membership: Membership;
  readonly #signals: Signals;
  readonly #secrets: SecretBox;
  readonly #logger: Logger;
  /** Keys this server waits on, by stored key. */
  readonly #watched = new Map<string, Watched>();
  /** How many runs of this server wait on each key, each from before that is recorded until it leaves. */
  readonly #waits = new Map<string, number>();
  /** Claims this server holds, by stored key. */
  readonly #held = new Map<string, Held>();
  /** Runners waiting to hear that waiters elsewhere changed, by stored key. */
  readonly #listeners = new Map<string, Set<() => void>>();
  #poll: NodeJS.Timeout | null = null;
  #stopped = false;
  readonly #unsubscribe: () => void;

  constructor(deps: {
    db: Database;
    membership: Membership;
    signals: Signals;
    secrets: SecretBox;
    logger: Logger;
  }) {
    this.#db = deps.db;
    this.#membership = deps.membership;
    this.#signals = deps.signals;
    this.#secrets = deps.secrets;
    this.#logger = deps.logger;
    this.#unsubscribe = deps.signals.subscribe("novi_executions", (stored) => {
      if (this.#watched.has(stored)) void this.#check([stored]);
      for (const listener of this.#listeners.get(stored) ?? []) listener();
    });
    deps.membership.onBeat(() => this.#renew());
  }

  /** The key as stored: a keyed digest, the same on every server. */
  #stored(key: string): string {
    return this.#secrets.digest("execution", key);
  }

  /** The run's deadline by the database's clock: what is left of it from now. */
  #deadlineAt(deadline: number) {
    return sql`now() + make_interval(secs => ${Math.max(0, deadline - Date.now()) / 1000})`;
  }

  #leaseUntil(deadline: number) {
    const { leaseMs } = this.#membership.timing;
    return sql`least(now() + make_interval(secs => ${leaseMs / 1000}), now() + make_interval(secs => ${(Math.max(0, deadline - Date.now()) + leaseMs) / 1000}))`;
  }

  /**
   * Claims `key` for this server, for a run whose time is up at `deadline`
   * (`Date.now()` milliseconds). Null when another server's claim holds it.
   * While this server's own row may have lapsed (its heartbeat is late), it
   * waits for the heartbeat, up to one lease (and no later than `waitUntil`,
   * as `performance.now()`), then refuses with `rate-limited`.
   */
  async claim(
    key: string,
    datasourceId: string,
    deadline: number,
    waitUntil = Number.POSITIVE_INFINITY,
  ): Promise<Claim | null> {
    const current =
      !this.#stopped &&
      (await this.#membership.whenCurrent(
        Math.max(
          0,
          Math.min(
            this.#membership.timing.leaseMs,
            deadline - Date.now(),
            waitUntil - performance.now(),
          ),
        ),
      ));
    if (!current) {
      throw new NoviError(
        "rate-limited",
        "This server cannot reach the application database at the moment, so it cannot run queries. Try again in a moment.",
        { details: { retryAfterSeconds: 5 } },
      );
    }
    const stored = this.#stored(key);
    const token = randomBytes(16).toString("hex");
    const values = {
      datasourceId,
      serverId: this.#membership.id,
      claimToken: token,
      status: "waiting" as const,
      leaseExpiresAt: this.#leaseUntil(deadline),
      // Until a turn is granted its time is stopped. A finite deadline
      // distinguishes waiting on the clock from waiting with time stopped.
      deadlineAt: sql`'infinity'::timestamptz`,
      entryId: null,
      error: null,
      finishedAt: null,
    };
    const rows = await this.#db
      .insert(sharedExecutions)
      .values({ key: stored, ...values, reserved: false })
      .onConflictDoUpdate({
        target: sharedExecutions.key,
        set: {
          ...values,
          // What was learned under a claim that came to no outcome is this claim's to start from.
          reserved: sql`case when ${sharedExecutions.status} in ('done', 'failed') then false else ${sharedExecutions.reserved} end`,
        },
        setWhere: sql`${sharedExecutions.status} in ('done', 'failed', 'abandoned')
          or ${sharedExecutions.leaseExpiresAt} < now()
          or not exists (select 1 from ${servers} where ${servers.id} = ${sharedExecutions.serverId} and ${servers.expiresAt} > now())`,
      })
      .returning({ token: sharedExecutions.claimToken, reserved: sharedExecutions.reserved });
    const row = rows[0];
    if (row?.token !== token) return null;
    const held: Held = { token, reserved: row.reserved };
    this.#held.set(stored, held);
    return this.#claimOf(stored, held);
  }

  #claimOf(stored: string, held: Held): Claim {
    const { token } = held;
    const mine = and(eq(sharedExecutions.key, stored), eq(sharedExecutions.claimToken, token));
    let ended = false;
    // Only while it is this claim's: the server may have claimed the statement again since.
    const letGo = () => {
      if (this.#held.get(stored) === held) this.#held.delete(stored);
    };
    const end = async (values: Partial<typeof sharedExecutions.$inferInsert> | null) => {
      if (ended) return;
      ended = true;
      letGo();
      try {
        if (values === null) await this.#db.delete(sharedExecutions).where(mine);
        else
          await this.#db
            .update(sharedExecutions)
            .set({ ...values, finishedAt: sql`now()` })
            .where(mine);
      } catch (error) {
        // Its lease lapses on its own; waiters then claim the key again.
        this.#logger.warn("Ending a claimed statement failed.", { error });
      }
      await this.#signals.publish("novi_executions", stored);
    };
    const open = and(mine, inArray(sharedExecutions.status, ["waiting", "running"]));
    // What the claim last said of its run, and the writes that say it, one after another: a
    // run that waits and goes on again within one write is never left saying the earlier.
    let said: { status: RunState; deadline?: number } = {
      status: "waiting",
    };
    let saying: Promise<void> = Promise.resolve();
    const say = (next: typeof said, write: () => Promise<unknown>) => {
      said = next;
      saying = saying.then(async () => {
        if (ended) return;
        try {
          await write();
          // Waiters elsewhere stop and start their time when they see it.
          await this.#signals.publish("novi_executions", stored);
        } catch (error) {
          // Its waiters go by what it said last: their own time ends them, or its outcome.
          this.#logger.warn(`Marking a claimed statement as ${next.status} failed.`, { error });
        }
      });
      return saying;
    };
    return {
      running: (deadline, state = "running") => {
        if (said.status === state && said.deadline === deadline) return saying;
        return say({ status: state, deadline }, () =>
          this.#db
            .update(sharedExecutions)
            .set({
              status: state,
              // What is left of its time when this is written, not when it was said.
              deadlineAt: this.#deadlineAt(deadline),
              leaseExpiresAt: this.#leaseUntil(deadline),
            })
            .where(open),
        );
      },
      waiting: () => {
        if (said.deadline === undefined) return saying;
        const { leaseMs } = this.#membership.timing;
        return say({ status: "waiting" }, () =>
          this.#db
            .update(sharedExecutions)
            .set({
              status: "waiting",
              deadlineAt: sql`'infinity'::timestamptz`,
              leaseExpiresAt: sql`now() + make_interval(secs => ${leaseMs / 1000})`,
            })
            .where(open),
        );
      },
      write: {
        holds: async (tx) => {
          const rows = await tx
            .select({ key: sharedExecutions.key })
            .from(sharedExecutions)
            .where(open)
            .for("update");
          return rows.length > 0;
        },
        done: async (tx, entryId) => {
          await tx
            .update(sharedExecutions)
            .set({ status: "done", entryId, finishedAt: sql`now()` })
            .where(mine);
        },
        committed: async () => {
          if (ended) return;
          ended = true;
          letGo();
          await this.#signals.publish("novi_executions", stored);
        },
        lost: () => {
          ended = true;
          letGo();
        },
      },
      failed: (error) =>
        end({
          status: "failed",
          error: this.#secrets.seal(
            JSON.stringify(executionFailure(error)),
            binding(stored, token),
          ),
        }),
      abandon: () => end(held.reserved ? GIVEN_UP : null),
      forget: () => end(null),
      get reserved() {
        return held.reserved;
      },
      learn: async () => {
        if (held.reserved) return;
        // Known here at once: the claim given up before this is written still keeps it.
        held.reserved = true;
        try {
          await this.#db.update(sharedExecutions).set({ reserved: true }).where(open);
        } catch (error) {
          // Kept when the claim is given up; lost only with a server that dies before then.
          this.#logger.warn("Recording what a claimed statement's run learned failed.", { error });
        }
      },
      othersWaiting: async () => {
        try {
          const rows = await this.#db
            .select({ server: executionWaiters.serverId })
            .from(executionWaiters)
            .innerJoin(
              servers,
              and(eq(servers.id, executionWaiters.serverId), gt(servers.expiresAt, sql`now()`)),
            )
            .where(
              and(
                eq(executionWaiters.key, stored),
                ne(executionWaiters.serverId, this.#membership.id),
              ),
            )
            .limit(1);
          return rows.length > 0;
        } catch {
          return null;
        }
      },
      changed: () =>
        new Promise<void>((resolve) => {
          let set = this.#listeners.get(stored);
          if (!set) {
            set = new Set();
            this.#listeners.set(stored, set);
          }
          const listeners = set;
          const done = () => {
            clearTimeout(timer);
            listeners.delete(done);
            if (listeners.size === 0) this.#listeners.delete(stored);
            resolve();
          };
          const timer = setTimeout(done, this.#interval());
          timer.unref();
          listeners.add(done);
        }),
    };
  }

  /**
   * Waits for the outcome of the execution of `key` another server claimed.
   * Rejects with `query-cancelled` or `query-timeout` when the waiter leaves.
   */
  async wait(key: string, waiter: RemoteWaiter): Promise<Outcome> {
    const stored = this.#stored(key);
    if (waiter.signal.aborted) throw stoppedError("cancelled");
    this.#waits.set(stored, (this.#waits.get(stored) ?? 0) + 1);
    try {
      await this.#record(stored);
    } catch (error) {
      // Unseen by the runner, which may then stop: the claim is then given up, and taken here.
      this.#logger.warn("Recording runs waiting on another server failed.", { error });
    }
    try {
      // It may have left meanwhile, and a newer run of this server be waiting in its place.
      if (waiter.signal.aborted) throw stoppedError("cancelled");
      return await new Promise<Outcome>((resolve, reject) => {
        let deadline = waiter.deadline;
        let timer: NodeJS.Timeout | undefined;
        // When the runner was seen waiting for its turn; null while it runs, or before it is seen.
        let stoppedAt: number | null = null;
        const limit = () => {
          clearTimeout(timer);
          timer = setTimeout(
            () => {
              finish();
              reject(stoppedError("timeout"));
            },
            Math.max(0, deadline - Date.now()),
          );
          timer.unref();
        };
        const finish = () => {
          clearTimeout(timer);
          waiter.signal.removeEventListener("abort", onAbort);
          if (this.#watched.get(stored) === watched) this.#watched.delete(stored);
        };
        const watched: Watched = {
          resolve: (outcome) => {
            finish();
            resolve(outcome);
          },
          onState: (state, paused) => {
            if (paused && stoppedAt === null) {
              stoppedAt = Date.now();
              clearTimeout(timer);
            } else if (!paused && stoppedAt !== null) {
              deadline += Date.now() - stoppedAt;
              stoppedAt = null;
              limit();
            }
            waiter.onState?.(state, paused);
          },
          state: null,
          paused: false,
        };
        const onAbort = () => {
          finish();
          reject(stoppedError("cancelled"));
        };
        limit();
        waiter.signal.addEventListener("abort", onAbort, { once: true });
        this.#watched.set(stored, watched);
        void this.#check([stored]);
        this.#schedulePoll();
      });
    } finally {
      const others = (this.#waits.get(stored) ?? 1) - 1;
      if (others > 0) this.#waits.set(stored, others);
      else {
        this.#waits.delete(stored);
        try {
          // Until the row says what is so: a run that begins to wait as it is removed finds it
          // there still, and one it was written again for can have left.
          for (let there = true; there !== this.#waits.has(stored); there = !there) {
            await (there ? this.#unrecord(stored) : this.#record(stored));
          }
        } catch (error) {
          this.#logger.warn("Removing runs waiting on another server failed.", { error });
        }
      }
      // The runner may be waiting to hear that no one waits any more.
      await this.#signals.publish("novi_executions", stored);
    }
  }

  /** Tells the runner of a key that runs of this server wait on it. */
  async #record(stored: string): Promise<void> {
    await this.#db
      .insert(executionWaiters)
      .values({ key: stored, serverId: this.#membership.id, since: sql`now()` })
      .onConflictDoNothing();
  }

  async #unrecord(stored: string): Promise<void> {
    await this.#db
      .delete(executionWaiters)
      .where(
        and(eq(executionWaiters.key, stored), eq(executionWaiters.serverId, this.#membership.id)),
      );
  }

  /** Looks at the claims of watched keys and settles those with an outcome. */
  async #check(keys: string[]): Promise<void> {
    if (keys.length === 0) return;
    // Those waiting now: what is read can be from before a run that begins to wait meanwhile.
    const watching = keys.map((key) => [key, this.#watched.get(key)] as const);
    let rows: {
      key: string;
      status: string;
      entryId: string | null;
      error: string | null;
      token: string;
      live: boolean;
      paused: boolean;
    }[];
    try {
      rows = await this.#db
        .select({
          key: sharedExecutions.key,
          status: sharedExecutions.status,
          paused: sql<boolean>`not isfinite(${sharedExecutions.deadlineAt})`,
          entryId: sharedExecutions.entryId,
          error: sharedExecutions.error,
          token: sharedExecutions.claimToken,
          live: sql<boolean>`(${sharedExecutions.leaseExpiresAt} > now() and exists (select 1 from ${servers} where ${servers.id} = ${sharedExecutions.serverId} and ${servers.expiresAt} > now()))`,
        })
        .from(sharedExecutions)
        .where(inTexts(sharedExecutions.key, keys));
    } catch (error) {
      this.#logger.warn("Looking at statements other servers run failed; looking again soon.", {
        error,
      });
      return;
    }
    const found = new Map(rows.map((row) => [row.key, row]));
    for (const [key, watched] of watching) {
      if (!watched || this.#watched.get(key) !== watched) continue;
      const row = found.get(key);
      if (!row) {
        watched.resolve({ type: "free" });
      } else if (row.status === "done") {
        watched.resolve(row.entryId ? { type: "done", entryId: row.entryId } : { type: "free" });
      } else if (row.status === "failed") {
        watched.resolve({ type: "failed", error: this.#errorOf(key, row.token, row.error) });
      } else if (row.status === "abandoned" || !row.live) {
        watched.resolve({ type: "free" });
      } else {
        const state: RunState = row.status === "running" ? "running" : "waiting";
        if (state !== watched.state || row.paused !== watched.paused) {
          watched.state = state;
          watched.paused = row.paused;
          watched.onState?.(state, row.paused);
        }
      }
    }
  }

  #errorOf(stored: string, token: string, sealed: string | null): NoviError {
    try {
      if (sealed === null) throw new Error("No error was recorded.");
      return readExecutionFailure(JSON.parse(this.#secrets.open(sealed, binding(stored, token))));
    } catch {
      return new NoviError("internal", "The query failed on another server, which logged why.");
    }
  }

  #interval(): number {
    const timing = this.#membership.timing;
    return this.#signals.listening ? timing.pollMs : timing.fastPollMs;
  }

  #schedulePoll(): void {
    if (this.#poll || this.#stopped || this.#watched.size === 0) return;
    this.#poll = setTimeout(() => {
      this.#poll = null;
      void this.#check([...this.#watched.keys()]).finally(() => this.#schedulePoll());
    }, this.#interval());
    this.#poll.unref();
  }

  /**
   * On each heartbeat: renews the leases of the claims this server holds,
   * up to the run's deadline and a lease more. A run still waiting for its
   * place is not held to the deadline it claimed with: its deadline grows
   * by that wait, which its own time for a turn bounds.
   */
  async #renew(): Promise<void> {
    if (this.#held.size === 0) return;
    const { leaseMs } = this.#membership.timing;
    const lease = sql`make_interval(secs => ${leaseMs / 1000})`;
    await this.#db
      .update(sharedExecutions)
      .set({
        leaseExpiresAt: sql`least(now() + ${lease}, ${sharedExecutions.deadlineAt} + ${lease})`,
      })
      .where(
        and(
          eq(sharedExecutions.serverId, this.#membership.id),
          inArray(sharedExecutions.status, ["waiting", "running"]),
        ),
      );
  }

  /** Gives up the claims this server holds and stops watching. */
  async stop(): Promise<void> {
    this.#stopped = true;
    this.#unsubscribe();
    if (this.#poll) clearTimeout(this.#poll);
    const held = [...this.#held];
    this.#held.clear();
    for (const [stored, { token, reserved }] of held) {
      const mine = and(eq(sharedExecutions.key, stored), eq(sharedExecutions.claimToken, token));
      try {
        if (reserved) {
          await this.#db
            .update(sharedExecutions)
            .set({ ...GIVEN_UP, finishedAt: sql`now()` })
            .where(mine);
        } else await this.#db.delete(sharedExecutions).where(mine);
        await this.#signals.publish("novi_executions", stored);
      } catch {
        // Its lease lapses on its own.
      }
    }
  }
}
