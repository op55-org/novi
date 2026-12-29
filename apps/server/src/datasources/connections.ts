import { mkdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import {
  type ConnectContext,
  createServiceFetch,
  type Driver,
  engineText,
  type LoopbackPlace,
  parseDeclaration,
  type SyncedContext,
  type SyncedSourceContext,
} from "@novi/connectors";
import { type FormValue, type NativeSyntax, NoviError, type SessionNeeds } from "@novi/core";
import { eq } from "drizzle-orm";
import type { Database } from "../db/database.ts";
import { dataSources, syncedCopies } from "../db/schema.ts";
import {
  type EngineDefinition,
  type EngineRegistry,
  languageSyntax,
  sessionNeeds,
} from "../engines.ts";
import { type Clock, systemClock } from "../platform/clock.ts";
import type { Logger } from "../platform/logger.ts";
import type { SecretBox } from "../platform/secret-box.ts";
import type { StopStep } from "../platform/stopping.ts";
import { connectDriver, type SourceConnection } from "./driver-words.ts";
import { type EngineRun, engineAdvice, SourceHosts } from "./engine-hosts.ts";
import { copyNotFound } from "./sync-folder.ts";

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
 * - **A synced source's pool reads one copy.** Its pool belongs to the
 *   generation of the copy it opened as well (`synced_copies.generation`):
 *   a lease that finds a newer copy published opens a pool on it and
 *   retires the old, whose runs finish on the copy they began on. A lease
 *   says when its copy was taken (`asOf`). A copy that is not on this
 *   server's disk is refused, saying the servers must share the folder.
 */

/** A pool in use: given back with `release`. */
export interface PoolLease {
  connection: SourceConnection;
  driver: Driver;
  /**
   * For a synced source: when the copy this pool reads was taken from its
   * service. Null for a database, and before a synced source's first copy.
   */
  asOf: Date | null;
  /** For a synced source: the file of the copy this pool reads; null as for `asOf`. */
  copy: string | null;
  /** Gives the pool back. Safe to call more than once. */
  release(): void;
}

/**
 * Builds what a driver may reach for one data source: the operator's host
 * and file rules from configuration, the source's time zone, what the
 * engine's dialect needs of its sessions, and how its languages are written. The connectors package provides
 * the implementation; the server injects it.
 */
export type ConnectContextFactory = (options: {
  sourceTimeZone: string;
  session: SessionNeeds;
  /** Each language's syntax, by its id (`languageSyntax`). */
  languages: Readonly<Record<string, NativeSyntax>>;
}) => ConnectContext;

export interface ConnectionManager {
  /**
   * Leases a saved data source's pool, opening it if needed. The caller
   * releases it when its use (a run, a sync, a test) has ended.
   */
  lease(datasourceId: string, run?: EngineRun): Promise<PoolLease>;
  /** The same network and session rules for a driver listing names as for testing it. */
  formContext(engine: EngineDefinition, timeZone: string | null): ConnectContext;
  /**
   * A connection that is not kept, for trying settings before they are
   * saved. The caller closes it.
   */
  open(engine: string, config: FormValue, timeZone: string | null): Promise<SourceConnection>;
  /**
   * Retires a source's pool if its settings have changed since it was
   * opened: it closes once the runs on it end. Call it after a change to
   * the connection is committed, so the old pool does not wait for the
   * next use to be replaced.
   */
  invalidate(datasourceId: string): Promise<void>;
  /** Closes a deleted source's pools at once and removes its work folder and copies. */
  forget(datasourceId: string): Promise<void>;
  /**
   * How a synced source's kind reaches its service for a sync: the
   * operator's host rules, https only (or loopback http where allowed).
   * `onRequest` is told of each request sent.
   */
  service(options?: { onRequest?: () => void }): SyncedContext;
  /** Closes every pool at once. */
  closeAll(step?: StopStep): Promise<void>;
}

/** The key secrets of data sources are sealed under: `{ entity: "datasource", id, field }`. */
export const datasourceSecret = (id: string, field: string) => ({
  entity: "datasource",
  id,
  field,
});

/**
 * Text a data source had a part in (why a table could not be read, and the
 * names it gives its tables), as a sync's state holds and tells it: without
 * the source's saved secrets, which a service may echo in any of it, and
 * bounded, as a driver's own errors are (`engineText`).
 */
export function wordsOf(
  secrets: Pick<SecretBox, "open">,
  source: { id: string; secrets: Readonly<Record<string, string>> },
): (text: string) => string {
  const saved = Object.entries(source.secrets).map(([key, sealed]) =>
    secrets.open(sealed, datasourceSecret(source.id, key)),
  );
  return (text) => engineText(text, saved);
}

/** The folder a synced source keeps its copies in, under the sync folder. */
export const copyFolder = (syncFolder: string, datasourceId: string) =>
  join(syncFolder, datasourceId);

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

/** A signal's name, as the system has it: the one text a log line has of an engine's end. */
const SIGNAL = /^SIG[A-Z0-9]{2,10}$/;

/** One pool: a connection opened for one generation of a source's settings (and copy). */
interface Pool {
  datasourceId: string;
  generation: number;
  /** For a synced source, the generation of the copy it reads; 0 otherwise. */
  copyGeneration: number;
  asOf: Date | null;
  copy: string | null;
  driver: Driver;
  connection: Promise<SourceConnection>;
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
  clock?: Clock;
  /**
   * The folder under which each saved data source gets a work folder of its
   * own (`ConnectContext.workDirectory`), removed when the source is
   * deleted; none are given when absent.
   */
  workRoot?: string | null | undefined;
  /** How long a retired pool may wait for its runs to end before it is closed. */
  retireAfterMs: number;
  /**
   * Where synced sources keep their copies (a folder per source, removed
   * with the source), the loopback places their services may be at, over
   * plain `http` too (`NOVI_SYNC_LOOPBACK_HTTP`), and whether a source may
   * sign in as the server itself (`NOVI_SYNC_SERVER_CREDENTIALS`). Without
   * it, no synced source opens.
   */
  synced?:
    | { folder: string; loopbackHttp: readonly LoopbackPlace[]; serverCredentials?: boolean }
    | null
    | undefined;
}): ConnectionManager {
  /** Each source's current pool. */
  const current = new Map<string, Pool>();
  const hosts = new Map<string, SourceHosts>();
  /** Pools that are no longer current and still open, by source. */
  const retiring = new Map<string, Set<Pool>>();
  /** Sources deleted while this server ran (ids are never reused): no pool opens for them again. */
  const forgotten = new Set<string>();

  const workRoot = deps.workRoot ?? null;
  const workFolder = (pool: Pick<Pool, "datasourceId" | "generation" | "copyGeneration">) =>
    workRoot === null
      ? null
      : join(
          workRoot,
          pool.datasourceId,
          pool.copyGeneration === 0
            ? String(pool.generation)
            : `${pool.generation}-${pool.copyGeneration}`,
        );

  const contextFor = (
    engine: EngineDefinition,
    timeZone: string | null,
    folder: string | null,
    datasourceId: string | null,
  ): ConnectContext => {
    let source: SourceHosts | undefined;
    if (datasourceId !== null) {
      source = hosts.get(datasourceId) ?? new SourceHosts(deps.clock ?? systemClock);
      hosts.set(datasourceId, source);
    }
    const context: ConnectContext = {
      ...deps.connectContext({
        sourceTimeZone: timeZone ?? "UTC",
        session: sessionNeeds(engine),
        languages: languageSyntax(engine),
      }),
      hosts: source?.hosts,
      engineOwner: (runId) => source?.owner(runId),
      engineKey: (runId) => source?.key(runId),
      waitingForEngine: (runId, message) => source?.runs.get(runId)?.waiting(message),
      // Who ran what then is in the record of runs; a statement is never written here.
      engineEnded: (end) => {
        const people = source?.ended(end) ?? 0;
        deps.logger.warn(
          `A data source's engine process ended; what was running in it failed. It starts again when the data source is next asked.${engineAdvice(end)}`,
          {
            datasourceId,
            engine: engine.driver.id,
            cause: end.cause,
            code: end.code,
            signal: end.signal === null || SIGNAL.test(end.signal) ? end.signal : "unknown",
            waiting: end.waiting,
            people,
            apart: end.apart,
          },
        );
      },
    };
    if (folder === null) return context;
    return {
      ...context,
      workDirectory: async (member) => {
        const work = member === undefined ? folder : join(folder, String(member));
        await mkdir(work, { recursive: true, mode: 0o700 });
        return work;
      },
    };
  };

  /** What a synced source's driver needs: its published copy, if any, and its service. */
  const syncedContext = async (
    context: ConnectContext,
    datasourceId: string | null,
    copy: { file: string | null; folder: string | null } | null,
  ): Promise<SyncedSourceContext> => {
    const synced = deps.synced;
    if (!synced) {
      throw new NoviError("unsupported", "This server keeps no copies of synced data sources.");
    }
    const service = {
      fetch: createServiceFetch(context, { loopbackHttp: synced.loopbackHttp }),
      serverCredentials: synced.serverCredentials === true,
    };
    if (datasourceId === null || copy?.file == null) return { copy: null, service };
    const file = join(copyFolder(synced.folder, datasourceId), copy.file);
    let declaration: string;
    try {
      declaration = await readFile(`${file}.json`, "utf8");
    } catch {
      throw await copyNotFound(synced.folder, copy.folder);
    }
    return { copy: { file, declaration: parseDeclaration(declaration) }, service };
  };

  const open: ConnectionManager["open"] = async (id, config, timeZone) => {
    const engine = engineOf(deps.engines, id);
    const context = contextFor(engine, timeZone, null, null);
    if (engine.synced === undefined) return connectDriver(engine, config, context);
    return connectDriver(engine, config, {
      ...context,
      synced: await syncedContext(context, null, null),
    });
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
    async lease(id, run) {
      const [source] = await deps.db.select().from(dataSources).where(eq(dataSources.id, id));
      if (!source) throw new NoviError("not-found", "There is no such data source.");
      const engine = engineOf(deps.engines, source.engine);
      const [copy] =
        engine.synced === undefined
          ? []
          : await deps.db
              .select({
                generation: syncedCopies.generation,
                file: syncedCopies.file,
                folder: syncedCopies.folder,
                asOf: syncedCopies.asOf,
              })
              .from(syncedCopies)
              .where(eq(syncedCopies.datasourceId, id));
      const copyGeneration = copy?.generation ?? 0;
      // Deleted while it was being read: no pool opens for a source that is gone.
      if (forgotten.has(id)) throw new NoviError("not-found", "There is no such data source.");
      // From here to the lease being counted there is no await: deciding the current pool is one step.
      let pool = current.get(id);
      if (
        pool === undefined ||
        pool.generation < source.settingsVersion ||
        pool.copyGeneration < copyGeneration
      ) {
        if (pool) retire(pool);
        const secrets = Object.entries(source.secrets).map(
          ([key, sealed]) => [key, deps.secrets.open(sealed, datasourceSecret(id, key))] as const,
        );
        const config: FormValue = { ...source.settings, ...Object.fromEntries(secrets) };
        const connect = (given: ConnectContext) =>
          connectDriver(
            engine,
            config,
            given,
            secrets.map(([, secret]) => secret),
          );
        const generation = source.settingsVersion;
        const context = contextFor(
          engine,
          source.timeZone,
          workFolder({ datasourceId: id, generation, copyGeneration }),
          id,
        );
        const opened: Pool = {
          datasourceId: id,
          generation,
          copyGeneration,
          asOf: copy?.asOf ?? null,
          copy: copy?.file ?? null,
          driver: engine.driver,
          connection:
            engine.synced === undefined
              ? connect(context)
              : syncedContext(context, id, copy ?? null).then((synced) =>
                  connect({ ...context, synced }),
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
      const sourceHosts = hosts.get(id);
      const unregister = run && sourceHosts?.register(run);
      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        unregister?.();
        leased.leases--;
        if (leased.retired && leased.leases === 0) void close(leased);
      };
      try {
        return {
          connection: await leased.connection,
          driver: leased.driver,
          asOf: leased.asOf,
          copy: leased.copy,
          release,
        };
      } catch (error) {
        release();
        throw error;
      }
    },
    open,
    formContext: (engine, timeZone) => contextFor(engine, timeZone, null, null),
    async invalidate(id) {
      const [source] = await deps.db
        .select({ settingsVersion: dataSources.settingsVersion })
        .from(dataSources)
        .where(eq(dataSources.id, id));
      const [copy] = await deps.db
        .select({ generation: syncedCopies.generation })
        .from(syncedCopies)
        .where(eq(syncedCopies.datasourceId, id));
      // A use may have leased since the change was committed and opened the pool for the
      // settings as they now are: that one stays, or two pools of one generation would
      // share a work folder.
      const pool = current.get(id);
      if (
        pool &&
        (source === undefined ||
          pool.generation < source.settingsVersion ||
          pool.copyGeneration < (copy?.generation ?? 0))
      ) {
        retire(pool);
      }
    },
    async forget(id) {
      forgotten.add(id);
      await Promise.all(poolsOf(id).map((pool) => close(pool)));
      hosts.get(id)?.close();
      hosts.delete(id);
      const folders = [
        ...(workRoot === null ? [] : [join(workRoot, id)]),
        // A synced source's copies are as private as its connection: they go with it.
        ...(deps.synced ? [copyFolder(deps.synced.folder, id)] : []),
      ];
      for (const folder of folders) {
        await rm(folder, { recursive: true, force: true }).catch((error: unknown) =>
          deps.logger.warn("Removing a deleted data source's folder failed.", {
            datasourceId: id,
            error,
          }),
        );
      }
    },
    service(options = {}) {
      return {
        fetch: createServiceFetch(
          deps.connectContext({ sourceTimeZone: "UTC", session: {}, languages: {} }),
          {
            loopbackHttp: deps.synced?.loopbackHttp ?? [],
            ...(options.onRequest ? { onRequest: options.onRequest } : {}),
          },
        ),
        serverCredentials: deps.synced?.serverCredentials === true,
      };
    },
    async closeAll(step) {
      const ids = new Set([...current.keys(), ...retiring.keys()]);
      const pending = new Set([...ids].flatMap((id) => poolsOf(id)));
      step?.(() =>
        Array.from(
          pending,
          (pool) =>
            `data source ${pool.datasourceId} pool ${pool.generation} copy ${pool.copyGeneration}`,
        ),
      );
      await Promise.all(
        Array.from(pending, (pool) => close(pool).finally(() => pending.delete(pool))),
      );
      for (const source of hosts.values()) source.close();
      hosts.clear();
    },
  };
}
