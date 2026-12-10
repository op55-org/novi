import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import type { ConnectContext, Connection, Driver } from "@novi/connectors";
import { type FormValue, NoviError, type SessionNeeds } from "@novi/core";
import { eq } from "drizzle-orm";
import type { Database } from "../db/database.ts";
import { dataSources } from "../db/schema.ts";
import { type EngineDefinition, type EngineRegistry, sessionNeeds } from "../engines.ts";
import type { Logger } from "../platform/logger.ts";
import type { SecretBox } from "../platform/secret-box.ts";

/**
 * Open connections to data sources: one pool per source, opened on first
 * use and reused while the source's connection settings stay the same.
 *
 * - **Every use is a lease.** `lease` gives the source's current pool and
 *   counts the use until its `release`; sync, connection tests, and runs
 *   all lease.
 * - **A pool belongs to one generation of the settings** (the source's
 *   `settingsVersion`, which only rises). A lease that finds an older pool
 *   opens one for the newer settings and retires the old; one that read
 *   an older version than the current pool's uses the current pool. Which
 *   pool is current is decided between awaits, so for each source opening,
 *   replacing, and retiring happen one at a time, in order, and no pool is
 *   ever replaced without being retired.
 * - **Runs in flight finish on the pool they started on.** A retired pool
 *   closes when its last lease is released, and at the latest
 *   `retireAfterMs` after it was retired (the longest a run may take),
 *   which ends whatever still runs on it.
 * - **Deleting a source or stopping the server** closes its pools at once:
 *   their runs end. A lease that read the source before its delete and
 *   comes back after `forget` is refused, so no pool opens for a source
 *   that is gone.
 * - Each pool has a work folder of its own under the source's
 *   (`<workRoot>/<source>/<generation>`), so a new pool emptying its folder
 *   never touches one an old pool's runs still use; it is removed when the
 *   pool closes.
 */

/** A pool in use: given back with `release`. */
export interface PoolLease {
  connection: Connection;
  driver: Driver;
  /** Gives the pool back. Safe to call more than once. */
  release(): void;
}

/**
 * Builds what a driver may reach for one data source: the operator's host
 * and file rules from configuration, the source's time zone, and what the
 * engine's dialect needs of its sessions. The connectors package provides
 * the implementation; the server injects it.
 */
export type ConnectContextFactory = (options: {
  sourceTimeZone: string;
  session: SessionNeeds;
}) => ConnectContext;

export interface ConnectionManager {
  /**
   * Leases a saved data source's pool, opening it if needed. The caller
   * releases it when its use (a run, a sync, a test) has ended.
   */
  lease(datasourceId: string): Promise<PoolLease>;
  /**
   * A connection that is not kept, for trying settings before they are
   * saved. The caller closes it.
   */
  open(engine: string, config: FormValue, timeZone: string | null): Promise<Connection>;
  /**
   * Retires a source's pool if its settings have changed since it was
   * opened: it closes once the runs on it end. Call it after a change to
   * the connection is committed, so the old pool does not wait for the
   * next use to be replaced.
   */
  invalidate(datasourceId: string): Promise<void>;
  /** Closes a deleted source's pools at once and removes its work folder. */
  forget(datasourceId: string): Promise<void>;
  /** Closes every pool at once. */
  closeAll(): Promise<void>;
}

/** The key secrets of data sources are sealed under: `{ entity: "datasource", id, field }`. */
export const datasourceSecret = (id: string, field: string) => ({
  entity: "datasource",
  id,
  field,
});

/** The engine a data source names; refused when this build has none by that id. */
export function engineOf(engines: EngineRegistry, id: string): EngineDefinition {
  const engine = engines.get(id);
  if (!engine) {
    throw new NoviError(
      "unsupported",
      `This server has no driver for the engine "${id}". It may have been removed from this build.`,
    );
  }
  return engine;
}

/** One pool: a connection opened for one generation of a source's settings. */
interface Pool {
  datasourceId: string;
  generation: number;
  driver: Driver;
  connection: Promise<Connection>;
  leases: number;
  retired: boolean;
  /** Set once closing has begun. */
  closing: Promise<void> | null;
  deadline: NodeJS.Timeout | null;
}

export function createConnectionManager(deps: {
  db: Database;
  secrets: SecretBox;
  engines: EngineRegistry;
  connectContext: ConnectContextFactory;
  logger: Logger;
  /**
   * The folder under which each saved data source gets a work folder of its
   * own (`ConnectContext.workDirectory`), removed when the source is
   * deleted; none are given when absent.
   */
  workRoot?: string | null | undefined;
  /** How long a retired pool may wait for its runs to end before it is closed. */
  retireAfterMs: number;
}): ConnectionManager {
  /** Each source's current pool. */
  const current = new Map<string, Pool>();
  /** Pools that are no longer current and still open, by source. */
  const retiring = new Map<string, Set<Pool>>();
  /** Sources deleted while this server ran (ids are never reused): no pool opens for them again. */
  const forgotten = new Set<string>();

  const workRoot = deps.workRoot ?? null;
  const workFolder = (pool: Pick<Pool, "datasourceId" | "generation">) =>
    workRoot === null ? null : join(workRoot, pool.datasourceId, String(pool.generation));

  const contextFor = (
    engine: EngineDefinition,
    timeZone: string | null,
    folder: string | null,
  ): ConnectContext => {
    const context = deps.connectContext({
      sourceTimeZone: timeZone ?? "UTC",
      session: sessionNeeds(engine),
    });
    if (folder === null) return context;
    return {
      ...context,
      workDirectory: async () => {
        await mkdir(folder, { recursive: true, mode: 0o700 });
        return folder;
      },
    };
  };

  const open: ConnectionManager["open"] = (id, config, timeZone) => {
    const engine = engineOf(deps.engines, id);
    return engine.driver.connect(config, contextFor(engine, timeZone, null));
  };

  /** Closes a pool once; resolves when it is closed and its work folder removed. */
  const close = (pool: Pool): Promise<void> => {
    if (pool.closing) return pool.closing;
    if (pool.deadline) clearTimeout(pool.deadline);
    retiring.get(pool.datasourceId)?.delete(pool);
    if (current.get(pool.datasourceId) === pool) current.delete(pool.datasourceId);
    const folder = workFolder(pool);
    pool.closing = (async () => {
      // A pool that never opened has nothing to close.
      const connection = await pool.connection.catch(() => null);
      try {
        await connection?.close();
      } catch (error) {
        deps.logger.warn("Closing a data source's connections failed.", {
          datasourceId: pool.datasourceId,
          error,
        });
      }
      if (folder !== null) await rm(folder, { recursive: true, force: true }).catch(() => {});
    })();
    return pool.closing;
  };

  /** Takes a pool out of use: it closes once its leases are released, or at the bound. */
  const retire = (pool: Pool): void => {
    if (pool.retired) return;
    pool.retired = true;
    if (current.get(pool.datasourceId) === pool) current.delete(pool.datasourceId);
    if (pool.leases === 0) {
      void close(pool);
      return;
    }
    const set = retiring.get(pool.datasourceId) ?? new Set<Pool>();
    set.add(pool);
    retiring.set(pool.datasourceId, set);
    pool.deadline = setTimeout(() => {
      deps.logger.warn("Closing a replaced data source pool whose runs did not end in time.", {
        datasourceId: pool.datasourceId,
        leases: pool.leases,
      });
      void close(pool);
    }, deps.retireAfterMs);
    pool.deadline.unref();
  };

  const poolsOf = (id: string): Pool[] => {
    const pools = [...(retiring.get(id) ?? [])];
    const live = current.get(id);
    if (live) pools.push(live);
    return pools;
  };

  return {
    async lease(id) {
      const [source] = await deps.db.select().from(dataSources).where(eq(dataSources.id, id));
      if (!source || forgotten.has(id)) {
        throw new NoviError("not-found", "There is no such data source.");
      }
      // From here to the lease being counted there is no await: deciding the current pool is one step.
      let pool = current.get(id);
      if (pool === undefined || pool.generation < source.settingsVersion) {
        if (pool) retire(pool);
        const engine = engineOf(deps.engines, source.engine);
        const config: FormValue = { ...source.settings };
        for (const [key, sealed] of Object.entries(source.secrets)) {
          config[key] = deps.secrets.open(sealed, datasourceSecret(id, key));
        }
        const generation = source.settingsVersion;
        const opened: Pool = {
          datasourceId: id,
          generation,
          driver: engine.driver,
          connection: engine.driver.connect(
            config,
            contextFor(engine, source.timeZone, workFolder({ datasourceId: id, generation })),
          ),
          leases: 0,
          retired: false,
          closing: null,
          deadline: null,
        };
        // A pool that fails to open is not kept: the next lease tries again.
        opened.connection.catch(() => {
          if (current.get(id) === opened) current.delete(id);
        });
        current.set(id, opened);
        pool = opened;
      }
      const leased = pool;
      leased.leases++;
      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        leased.leases--;
        if (leased.retired && leased.leases === 0) void close(leased);
      };
      try {
        return { connection: await leased.connection, driver: leased.driver, release };
      } catch (error) {
        release();
        throw error;
      }
    },
    open,
    async invalidate(id) {
      const [source] = await deps.db
        .select({ settingsVersion: dataSources.settingsVersion })
        .from(dataSources)
        .where(eq(dataSources.id, id));
      // A use may have leased since the change was committed and opened the pool for the
      // settings as they now are: that one stays, or two pools of one generation would
      // share a work folder.
      const pool = current.get(id);
      if (pool && (source === undefined || pool.generation < source.settingsVersion)) retire(pool);
    },
    async forget(id) {
      forgotten.add(id);
      await Promise.all(poolsOf(id).map((pool) => close(pool)));
      if (workRoot === null) return;
      await rm(join(workRoot, id), { recursive: true, force: true }).catch((error: unknown) =>
        deps.logger.warn("Removing a deleted data source's work folder failed.", {
          datasourceId: id,
          error,
        }),
      );
    },
    async closeAll() {
      const ids = new Set([...current.keys(), ...retiring.keys()]);
      await Promise.all([...ids].flatMap((id) => poolsOf(id).map((pool) => close(pool))));
    },
  };
}
