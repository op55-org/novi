import { randomBytes } from "node:crypto";
import { hostname } from "node:os";
import { and, eq, gt, lt, sql } from "drizzle-orm";
import { type Database, RELEASE } from "../db/database.ts";
import { isUnreachable } from "../db/errors.ts";
import { servers } from "../db/schema.ts";
import type { Logger } from "../platform/logger.ts";

/**
 * The servers that are up, in PostgreSQL mode: each keeps a row in
 * `servers` that its heartbeat renews, and everything a server holds in the
 * database for others to see (its part of each data source's limit, the
 * statements it claimed, the runs it has waiting) counts only while that
 * row is current.
 *
 * | Event | Its row |
 * | --- | --- |
 * | It starts | Written, current for `leaseMs` |
 * | Each heartbeat (`heartbeatMs`) | Current for `leaseMs` more |
 * | It stops | Deleted: it is forgotten at once |
 * | It dies, or loses the database | Lapses within `leaseMs`, and the next round of any server deletes it |
 *
 * **The heartbeat** is one statement on a connection of its own (the
 * handle's `heartbeat`), on a timer of its own, and waits for nothing else:
 * a pool busy with requests, or a statement waiting for a lock, never delays
 * it. What follows a heartbeat (renewing leases, dividing places again,
 * deleting the rows of servers that died) runs on its own, on the pool.
 *
 * **Current.** Times in the database are its own (`now()`), so servers whose
 * clocks differ agree on whose row is current. A server counts itself
 * current from the moment its last good heartbeat was *sent*, for
 * `fencedAfterMs`: past that, others may soon count it gone, so it starts
 * nothing that relies on what it holds until a heartbeat succeeds. It
 * measures that time on two clocks, the monotonic one and the wall clock,
 * and is current only while both agree: a process that was suspended (a
 * paused virtual machine, a laptop asleep) may find its monotonic clock did
 * not advance while the database's did, and the wall clock, which follows
 * the system's time, catches that. What reads the database's clock in the
 * same statement (a rebalance) and finds the row lapsed says so
 * (`lapsed`), and the server is not current until a heartbeat succeeds.
 *
 * **Rejoining.** A heartbeat that finds its row gone writes it again; its
 * `onRejoin` listeners give up what the server held before (its rows went
 * with the old one) before it counts as current again.
 *
 * **Its pool, not only its heartbeat.** What a server holds is its own only
 * while it can do the work that keeps it, on its pool. After each heartbeat
 * one statement on the pool deletes the rows of servers that died. When the
 * database has answered none of them for a lease (the pool's connections are
 * all held, or cannot be had; an error from the database is an answer), the
 * heartbeat deletes the server's own row instead of renewing it, on its own
 * connection: the server gives up everything it holds, as a server that died
 * would, and is not current. Once that statement is answered again, the
 * next heartbeat finds the row gone and the server rejoins.
 */

/** How the servers keep time with each other, in milliseconds. */
export interface ClusterTiming {
  /** How often a server renews its row, and the leases of what it holds. */
  heartbeatMs: number;
  /** How long a row lasts unless renewed: a server that died is forgotten within this. */
  leaseMs: number;
  /** How often a server waiting on others looks again, while signals reach it. */
  pollMs: number;
  /** How often it looks while signals do not reach it (PGlite, or a lost connection). */
  fastPollMs: number;
}

export const DEFAULT_CLUSTER_TIMING: ClusterTiming = {
  heartbeatMs: 2_000,
  leaseMs: 10_000,
  pollMs: 1_000,
  fastPollMs: 200,
};

export interface Membership {
  /** This server's id: its host, its process, and a random part. */
  readonly id: string;
  readonly timing: ClusterTiming;
  /**
   * Whether this server's row is surely current: from when its last good
   * heartbeat was sent until `fencedAfterMs` later, by both clocks, unless
   * the database said the row lapsed since.
   */
  readonly current: boolean;
  /**
   * Resolves true once this server is `current`, or false after `waitMs`
   * (a heartbeat delayed by a busy database is waited for, briefly).
   */
  whenCurrent(waitMs: number): Promise<boolean>;
  /** Writes its row and starts the heartbeat. */
  start(): Promise<void>;
  /**
   * Adds work done after each heartbeat that succeeded (renewing leases,
   * looking again). It runs on its own: the next heartbeat does not wait for it.
   */
  onBeat(task: () => Promise<void>): void;
  /**
   * Adds what a server does when a heartbeat found its row gone and wrote
   * it again: called before the server counts as current, so it must give
   * up at once what it held (it may start work that writes again later).
   */
  onRejoin(task: () => void): void;
  /**
   * Says the database found this server's row lapsed: the server is not
   * current until a heartbeat succeeds.
   */
  lapsed(): void;
  /** How many servers are up now, by their rows. */
  live(): Promise<number>;
  /** Stops the heartbeat and deletes its row. */
  stop(): Promise<void>;
}

/** How long after its last good heartbeat was sent a server stops relying on its row. */
export function fencedAfterMs(timing: ClusterTiming): number {
  return Math.max(timing.heartbeatMs, timing.leaseMs - 2 * timing.heartbeatMs);
}

/** A moment on both clocks. */
interface Moment {
  /** `performance.now()`: never goes back, may stand still while the process is suspended. */
  monotonic: number;
  /** `Date.now()`: the system's time. */
  wall: number;
}

const NEVER: Moment = { monotonic: Number.NEGATIVE_INFINITY, wall: Number.NEGATIVE_INFINITY };
const momentNow = (): Moment => ({ monotonic: performance.now(), wall: Date.now() });

export function createMembership(deps: {
  /** The pool: what follows a heartbeat, and deleting the row on stopping. */
  db: Database;
  /** The heartbeat's own connection (`DatabaseHandle.heartbeat`); the pool when absent. */
  heartbeat?: Database;
  logger: Logger;
  timing?: Partial<ClusterTiming>;
}): Membership {
  const { db, logger } = deps;
  const heartbeatDb = deps.heartbeat ?? db;
  const timing: ClusterTiming = { ...DEFAULT_CLUSTER_TIMING, ...deps.timing };
  const id = `${hostname()}:${process.pid}:${randomBytes(6).toString("hex")}`;
  const lease = sql`now() + make_interval(secs => ${timing.leaseMs / 1000})`;
  const beats: (() => Promise<void>)[] = [];
  const rejoins: (() => void)[] = [];
  let lastBeat: Moment = NEVER;
  let started = false;
  let stopped = false;
  let timer: NodeJS.Timeout | null = null;
  let beating: Promise<void> = Promise.resolve();
  /** The work after a heartbeat under way, if any: a heartbeat never waits for it, and never starts a second. */
  let following: Promise<void> | null = null;
  /** The statement on the pool after a heartbeat under way, if any; likewise. */
  let probing: Promise<void> | null = null;
  /** When a statement on the pool after a heartbeat last succeeded, on the monotonic clock. */
  let workedAt = Number.NEGATIVE_INFINITY;
  /** Why the server gave up what it holds, until it joins the others again; null while it has not. */
  let gaveUp: "paused" | "pool" | null = null;
  /** When the last heartbeat began: a much longer gap than `heartbeatMs` means the server did not run. */
  let previousBeat: Moment = NEVER;

  /** Renews the row, or writes it when it is gone; returns whether it was gone. */
  async function renew(): Promise<boolean> {
    const renewed = await heartbeatDb
      .update(servers)
      .set({ seenAt: sql`now()`, expiresAt: lease })
      .where(and(eq(servers.id, id), gt(servers.expiresAt, sql`now()`)))
      .returning({ id: servers.id });
    if (renewed.length > 0) return false;
    // Lapsed or deleted: what it held was forgotten with it, so it joins again from nothing.
    await heartbeatDb.delete(servers).where(eq(servers.id, id));
    await heartbeatDb.insert(servers).values({
      id,
      release: RELEASE,
      startedAt: sql`now()`,
      seenAt: sql`now()`,
      expiresAt: lease,
    });
    return true;
  }

  async function beat(): Promise<void> {
    // Current from when the statement was sent: the row's new lease began no earlier.
    const sent = momentNow();
    // How long the server went without running a timer, by either clock: a process or a
    // machine that was paused, asleep, or starved of the processor.
    const pausedMs = Math.max(
      sent.monotonic - previousBeat.monotonic,
      sent.wall - previousBeat.wall,
    );
    previousBeat = sent;
    if (sent.monotonic - workedAt > timing.leaseMs) {
      await giveUp(
        pausedMs > timing.leaseMs ? "paused" : "pool",
        Math.max(pausedMs, sent.monotonic - workedAt),
      );
      return;
    }
    let rejoined: boolean;
    try {
      rejoined = await renew();
    } catch (error) {
      logger.warn("A server heartbeat failed; it will try again.", { serverId: id, error });
      return;
    }
    if (stopped) return;
    if (rejoined && started) {
      logger.warn(
        gaveUp === "paused"
          ? "This server runs again after a pause, and joined the other servers again."
          : gaveUp === "pool"
            ? "This server's connections to the application database answer again; it joined the other servers again."
            : pausedMs > timing.leaseMs
              ? `This server did not run for ${seconds(pausedMs)} (its process or machine was paused or starved of the processor), so its row lapsed and the other servers took its places and statements; it joined them again. If this happens often, look for what pauses it: a processor limit, a machine going to sleep, a debugger.`
              : "This server's heartbeat did not reach the application database for a lease, so its row lapsed and the other servers took its places and statements; it joined them again. If this happens often, check the network and the database's load.",
        { serverId: id },
      );
      gaveUp = null;
      // What it held went with its old row: given up before it counts as current again.
      for (const task of rejoins) {
        try {
          task();
        } catch (error) {
          logger.warn("Work after a server rejoined failed.", { serverId: id, error });
        }
      }
    }
    lastBeat = sent;
    follow();
  }

  /**
   * The work after its heartbeats has not succeeded for a lease: the server
   * is not current, and its row, with everything it holds, is deleted on the
   * heartbeat's own connection, so other servers may take its places and
   * claims at once.
   */
  async function giveUp(why: "paused" | "pool", forMs: number): Promise<void> {
    lastBeat = NEVER;
    if (gaveUp === null) {
      gaveUp = why;
      logger.warn(
        why === "paused"
          ? `This server did not run for ${seconds(forMs)} (its process or machine was paused or starved of the processor), longer than its lease: the other servers take its places and statements, and it joins them again. If this happens often, look for what pauses it: a processor limit, a machine going to sleep, a debugger.`
          : `This server's connections to the application database answered nothing for ${seconds(forMs)}: every one was in use, or the database could not be reached. It gives its places and statements to the other servers until they answer. If this happens often, look for long statements holding its connections (application name "novi" in pg_stat_activity).`,
        { serverId: id, seconds: Math.round(forMs / 1000) },
      );
    }
    try {
      await heartbeatDb.delete(servers).where(eq(servers.id, id));
    } catch (error) {
      // Its row lapses on its own.
      logger.warn("A server could not give up its row; it lapses on its own.", {
        serverId: id,
        error,
      });
    }
    follow();
  }

  /**
   * Starts what follows a heartbeat: the statement on the pool, and the work
   * of the server's parts, each unless its last is still under way. While
   * the server has given up what it holds, only the statement runs: the rest
   * waits for the row the next heartbeat writes again.
   */
  function follow(): void {
    if (stopped) return;
    probing ??= (async () => {
      try {
        // Rows of servers that died; what they held goes with them.
        await db.delete(servers).where(lt(servers.expiresAt, sql`now()`));
        workedAt = performance.now();
      } catch (error) {
        // An answer from the database, even a refusal, shows the pool can serve.
        if (!isUnreachable(error)) workedAt = performance.now();
        logger.warn("Deleting the rows of servers that stopped failed.", { serverId: id, error });
      }
    })().finally(() => {
      probing = null;
    });
    if (following !== null || gaveUp !== null) return;
    following = (async () => {
      for (const task of beats) {
        try {
          await task();
        } catch (error) {
          logger.warn("Work after a server heartbeat failed.", { serverId: id, error });
        }
      }
    })().finally(() => {
      following = null;
    });
  }

  /** A duration in whole seconds, for an operator to read. */
  const seconds = (ms: number) => `${Math.round(ms / 1000)} seconds`;

  const tick = () => {
    if (stopped) return;
    beating = beat().finally(() => {
      if (stopped) return;
      timer = setTimeout(tick, timing.heartbeatMs);
      timer.unref();
    });
  };

  const isCurrent = () => {
    const fence = fencedAfterMs(timing);
    const now = momentNow();
    // A wall clock set back is no evidence of time passing; the monotonic clock decides then.
    return now.monotonic - lastBeat.monotonic < fence && now.wall - lastBeat.wall < fence;
  };
  return {
    id,
    timing,
    get current() {
      return !stopped && isCurrent();
    },
    async whenCurrent(waitMs) {
      const until = performance.now() + waitMs;
      while (!isCurrent()) {
        if (stopped || performance.now() >= until) return false;
        await new Promise((resolve) => setTimeout(resolve, Math.min(50, timing.heartbeatMs)));
      }
      return !stopped;
    },
    async start() {
      if (started) return;
      const sent = momentNow();
      await renew();
      lastBeat = sent;
      previousBeat = sent;
      workedAt = sent.monotonic;
      started = true;
      timer = setTimeout(tick, timing.heartbeatMs);
      timer.unref();
    },
    onBeat(task) {
      beats.push(task);
    },
    onRejoin(task) {
      rejoins.push(task);
    },
    lapsed() {
      if (lastBeat !== NEVER) {
        logger.warn(
          "The application database says this server's row has lapsed; it starts nothing new until its heartbeat succeeds.",
          { serverId: id },
        );
      }
      lastBeat = NEVER;
    },
    async live() {
      const [row] = await db
        .select({ count: sql<number>`count(*)::int` })
        .from(servers)
        .where(gt(servers.expiresAt, sql`now()`));
      return row?.count ?? 0;
    },
    async stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      await beating;
      await following;
      await probing;
      lastBeat = NEVER;
      try {
        await db.delete(servers).where(eq(servers.id, id));
      } catch (error) {
        logger.warn("A stopping server could not delete its row; it lapses on its own.", {
          serverId: id,
          error,
        });
      }
    },
  };
}
