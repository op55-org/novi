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
 * use, reused, and closed when the source's connection settings change, it
 * is deleted, or the server stops.
 */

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
  /** The open connection of a saved data source, opening its pool if needed. */
  get(datasourceId: string): Promise<{ connection: Connection; driver: Driver }>;
  /**
   * A connection that is not kept, for trying settings before they are
   * saved. The caller closes it.
   */
  open(engine: string, config: FormValue, timeZone: string | null): Promise<Connection>;
  /** Closes a source's pool, if open. */
  invalidate(datasourceId: string): Promise<void>;
  /** Closes a deleted source's pool and removes its work folder. */
  forget(datasourceId: string): Promise<void>;
  /** Closes every pool. */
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
}): ConnectionManager {
  const pools = new Map<
    string,
    { version: number; driver: Driver; connection: Promise<Connection> }
  >();

  /** A source's work folder, made on first use; only saved sources have one. */
  const workOf = (id: string) => {
    const root = deps.workRoot;
    if (root === null || root === undefined) return undefined;
    return async () => {
      const path = join(root, id);
      await mkdir(path, { recursive: true, mode: 0o700 });
      return path;
    };
  };

  const contextFor = (
    engine: EngineDefinition,
    timeZone: string | null,
    datasourceId: string | null,
  ): ConnectContext => {
    const context = deps.connectContext({
      sourceTimeZone: timeZone ?? "UTC",
      session: sessionNeeds(engine),
    });
    const workDirectory = datasourceId === null ? undefined : workOf(datasourceId);
    return workDirectory === undefined ? context : { ...context, workDirectory };
  };

  const open: ConnectionManager["open"] = (id, config, timeZone) => {
    const engine = engineOf(deps.engines, id);
    return engine.driver.connect(config, contextFor(engine, timeZone, null));
  };

  const close = async (id: string) => {
    const pool = pools.get(id);
    if (!pool) return;
    pools.delete(id);
    try {
      await (await pool.connection).close();
    } catch (error) {
      deps.logger.warn("Closing a data source's connections failed.", { datasourceId: id, error });
    }
  };

  return {
    async get(id) {
      const [source] = await deps.db.select().from(dataSources).where(eq(dataSources.id, id));
      if (!source) throw new NoviError("not-found", "There is no such data source.");
      const existing = pools.get(id);
      if (existing && existing.version === source.settingsVersion) {
        return { connection: await existing.connection, driver: existing.driver };
      }
      if (existing) await close(id);
      const engine = engineOf(deps.engines, source.engine);
      const driver = engine.driver;
      const config: FormValue = { ...source.settings };
      for (const [key, sealed] of Object.entries(source.secrets)) {
        config[key] = deps.secrets.open(sealed, datasourceSecret(id, key));
      }
      const connection = driver.connect(config, contextFor(engine, source.timeZone, id));
      pools.set(id, { version: source.settingsVersion, driver, connection });
      try {
        return { connection: await connection, driver };
      } catch (error) {
        if (pools.get(id)?.connection === connection) pools.delete(id);
        throw error;
      }
    },
    open,
    invalidate: close,
    async forget(id) {
      await close(id);
      const root = deps.workRoot;
      if (root === null || root === undefined) return;
      await rm(join(root, id), { recursive: true, force: true }).catch((error: unknown) =>
        deps.logger.warn("Removing a deleted data source's work folder failed.", {
          datasourceId: id,
          error,
        }),
      );
    },
    async closeAll() {
      await Promise.all([...pools.keys()].map(close));
    },
  };
}
