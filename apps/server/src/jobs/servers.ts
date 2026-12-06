import { randomBytes } from "node:crypto";
import { hostname } from "node:os";
import { and, eq, gt, lt, sql } from "drizzle-orm";
import { type Database, RELEASE } from "../db/database.ts";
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
 * | It dies, or loses the database | Lapses within `leaseMs`, and the next heartbeat of any server deletes it |
 *
 * Times are the database's own (`now()`), so servers whose clocks differ
 * agree on whose row is current. A server whose heartbeat has not been
 * written for longer than is safe (`fencedAfterMs`) knows others may count
 * it gone: it is no longer `current`, and starts nothing that relies on
 * what it holds until a heartbeat succeeds. A heartbeat that finds its row
 * gone writes it again, and says so to `onRejoin` listeners, which publish
 * again what the server holds.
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
   * Whether this server's row is surely current: false from `fencedAfterMs`
   * after its last heartbeat that succeeded, until one succeeds again.
   */
  readonly current: boolean;
  /**
   * Resolves true once this server is `current`, or false after `waitMs`
   * (a heartbeat delayed by a busy database is waited for, briefly).
   */
  whenCurrent(waitMs: number): Promise<boolean>;
  /** Writes its row and starts the heartbeat. */
  start(): Promise<void>;
  /** Adds work done after each heartbeat that succeeded (renewing leases, looking again). */
  onBeat(task: () => Promise<void>): void;
  /** Adds work done when a heartbeat found this server's row gone and wrote it again. */
  onRejoin(task: () => Promise<void>): void;
  /** How many servers are up now, by their rows. */
  live(): Promise<number>;
  /** Stops the heartbeat and deletes its row. */
  stop(): Promise<void>;
}

/** How long after its last good heartbeat a server stops relying on its row. */
export function fencedAfterMs(timing: ClusterTiming): number {
  return Math.max(timing.heartbeatMs, timing.leaseMs - 2 * timing.heartbeatMs);
}

export function createMembership(deps: {
  db: Database;
  logger: Logger;
  timing?: Partial<ClusterTiming>;
}): Membership {
  const { db, logger } = deps;
  const timing: ClusterTiming = { ...DEFAULT_CLUSTER_TIMING, ...deps.timing };
  const id = `${hostname()}:${process.pid}:${randomBytes(6).toString("hex")}`;
  const lease = sql`now() + make_interval(secs => ${timing.leaseMs / 1000})`;
  const beats: (() => Promise<void>)[] = [];
  const rejoins: (() => Promise<void>)[] = [];
  let lastBeat = Number.NEGATIVE_INFINITY;
  let started = false;
  let stopped = false;
  let timer: NodeJS.Timeout | null = null;
  let beating: Promise<void> = Promise.resolve();

  /** Renews the row, or writes it when it is gone; returns whether it was gone. */
  async function renew(): Promise<boolean> {
    const renewed = await db
      .update(servers)
      .set({ seenAt: sql`now()`, expiresAt: lease })
      .where(and(eq(servers.id, id), gt(servers.expiresAt, sql`now()`)))
      .returning({ id: servers.id });
    if (renewed.length > 0) return false;
    // Lapsed or deleted: what it held was forgotten with it, so it joins again from nothing.
    await db.delete(servers).where(eq(servers.id, id));
    await db.insert(servers).values({
      id,
      release: RELEASE,
      startedAt: sql`now()`,
      seenAt: sql`now()`,
      expiresAt: lease,
    });
    return true;
  }

  async function beat(): Promise<void> {
    let rejoined: boolean;
    try {
      rejoined = await renew();
      lastBeat = performance.now();
      // Rows of servers that died; what they held goes with them.
      await db.delete(servers).where(lt(servers.expiresAt, sql`now()`));
    } catch (error) {
      logger.warn("A server heartbeat failed; it will try again.", { serverId: id, error });
      return;
    }
    if (rejoined && started) {
      logger.warn("This server's heartbeat had lapsed; it joined the others again.", {
        serverId: id,
      });
      for (const task of rejoins) await run(task);
    }
    for (const task of beats) await run(task);
  }

  async function run(task: () => Promise<void>): Promise<void> {
    try {
      await task();
    } catch (error) {
      logger.warn("Work after a server heartbeat failed.", { serverId: id, error });
    }
  }

  const tick = () => {
    if (stopped) return;
    beating = beat().finally(() => {
      if (stopped) return;
      timer = setTimeout(tick, timing.heartbeatMs);
      timer.unref();
    });
  };

  const isCurrent = () => performance.now() - lastBeat < fencedAfterMs(timing);
  return {
    id,
    timing,
    get current() {
      return isCurrent();
    },
    async whenCurrent(waitMs) {
      const until = performance.now() + waitMs;
      while (!isCurrent()) {
        if (stopped || performance.now() >= until) return false;
        await new Promise((resolve) => setTimeout(resolve, Math.min(50, timing.heartbeatMs)));
      }
      return true;
    },
    async start() {
      if (started) return;
      await renew();
      lastBeat = performance.now();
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
      lastBeat = Number.NEGATIVE_INFINITY;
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
