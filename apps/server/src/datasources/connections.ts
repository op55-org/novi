import type { ConnectContext, Connection, Driver, DriverRegistry } from "@novi/connectors";
import { type FormValue, NoviError } from "@novi/core";
import { eq } from "drizzle-orm";
import type { Database } from "../db/database.ts";
import { dataSources } from "../db/schema.ts";
import type { Logger } from "../platform/logger.ts";
import type { SecretBox } from "../platform/secret-box.ts";

/**
 * Open connections to data sources: one pool per source, opened on first
 * use, reused, and closed when the source's connection settings change, it
 * is deleted, or the server stops.
 */

/**
 * Builds what a driver may reach for one data source: the operator's host
 * and file rules from configuration, and the source's time zone. The
 * connectors package provides the implementation; the server injects it.
 */
export type ConnectContextFactory = (options: { sourceTimeZone: string }) => ConnectContext;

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
  /** Closes every pool. */
  closeAll(): Promise<void>;
}

/** The key secrets of data sources are sealed under: `{ entity: "datasource", id, field }`. */
export const datasourceSecret = (id: string, field: string) => ({
  entity: "datasource",
  id,
  field,
});

export function driverOf(drivers: DriverRegistry, engine: string): Driver {
  const driver = drivers.get(engine);
  if (!driver) {
    throw new NoviError(
      "unsupported",
      `This server has no driver for the engine "${engine}". It may have been removed from this build.`,
    );
  }
  return driver;
}

export function createConnectionManager(deps: {
  db: Database;
  secrets: SecretBox;
  drivers: DriverRegistry;
  connectContext: ConnectContextFactory;
  logger: Logger;
}): ConnectionManager {
  const pools = new Map<
    string,
    { version: number; driver: Driver; connection: Promise<Connection> }
  >();

  const open: ConnectionManager["open"] = (engine, config, timeZone) => {
    const driver = driverOf(deps.drivers, engine);
    return driver.connect(config, deps.connectContext({ sourceTimeZone: timeZone ?? "UTC" }));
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
      const driver = driverOf(deps.drivers, source.engine);
      const config: FormValue = { ...source.settings };
      for (const [key, sealed] of Object.entries(source.secrets)) {
        config[key] = deps.secrets.open(sealed, datasourceSecret(id, key));
      }
      const connection = driver.connect(
        config,
        deps.connectContext({ sourceTimeZone: source.timeZone ?? "UTC" }),
      );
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
    async closeAll() {
      await Promise.all([...pools.keys()].map(close));
    },
  };
}
