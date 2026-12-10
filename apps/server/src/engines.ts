import {
  azureDevOpsBoards,
  clickhouseDriver,
  type Driver,
  duckdbDriver,
  mariadbDriver,
  mysqlDriver,
  postgresDriver,
  redshiftDriver,
  type SyncedKind,
  sqliteDriver,
  syncedDriver,
} from "@novi/connectors";
import type { SessionNeeds } from "@novi/core";
import {
  clickhouse,
  type Dialect,
  duckdb,
  mariadb,
  mysql,
  postgres,
  redshift,
  sqlite,
} from "@novi/sql";

/**
 * Engines: what the server can connect to. An engine is a driver (from
 * `@novi/connectors`) and, when it speaks SQL, the dialect its SQL is
 * written in (from `@novi/sql`); what the dialect needs of the engine's
 * sessions (`Dialect.session`) is handed to the driver whenever a data
 * source is opened. Built-in engines and engines from outside this
 * repository are registered by the same call, and the server reads
 * everything it needs of one from here: nothing else names an engine.
 */
export interface EngineDefinition {
  driver: Driver;
  /**
   * The dialect its SQL is written in. Absent for an engine that takes no
   * SQL: it can then run only native queries in its own language.
   */
  dialect?: Dialect | undefined;
  /**
   * For a synced source (a service Novi copies into a store of its own):
   * its kind, which the sync reads the service with. Its driver reads the
   * copy (`syncedEngine`).
   */
  synced?: SyncedKind | undefined;
}

/**
 * A kind of synced source as an engine: questions run on its copy through
 * the DuckDB driver, in DuckDB's dialect, and its sync reads the service
 * through the kind.
 */
export function syncedEngine(kind: SyncedKind): EngineDefinition {
  return { driver: syncedDriver(kind), dialect: duckdb, synced: kind };
}

/** The engines a server offers. An instance, so tests and builds can make their own. */
export interface EngineRegistry {
  /**
   * Adds an engine under its driver's id. Throws when the id is taken, or
   * when the driver runs structured queries and no dialect writes them:
   * both are programming errors.
   */
  register(engine: EngineDefinition): void;
  /** The engine of a data source, by the id stored on it. */
  get(id: string): EngineDefinition | undefined;
  list(): EngineDefinition[];
}

export function createEngineRegistry(engines: readonly EngineDefinition[] = []): EngineRegistry {
  const byId = new Map<string, EngineDefinition>();
  const registry: EngineRegistry = {
    register(engine) {
      const id = engine.driver.id;
      if (byId.has(id)) throw new Error(`An engine with the id "${id}" is already registered.`);
      if (engine.driver.capabilities.structured && engine.dialect === undefined) {
        throw new Error(
          `The engine "${id}" runs questions built without SQL, so it needs the dialect that writes them.`,
        );
      }
      byId.set(id, engine);
    },
    get: (id) => byId.get(id),
    list: () => [...byId.values()],
  };
  for (const engine of engines) registry.register(engine);
  return registry;
}

/** What an engine's dialect needs of the sessions its driver opens; nothing when it takes no SQL. */
export function sessionNeeds(engine: EngineDefinition): SessionNeeds {
  return engine.dialect?.session ?? {};
}

/**
 * The kinds of synced source Novi ships, in the order the admin screen
 * lists them, after the databases. This is the one list a kind joins:
 * adding one is its folder and a line here.
 */
export function builtinSyncedKinds(): SyncedKind[] {
  return [azureDevOpsBoards()];
}

/**
 * The engines Novi ships, in the order the admin screen lists them, synced
 * sources last. This is the one list an engine joins: adding one is its
 * driver folder, its dialect file, and a line here.
 */
export function builtinEngines(): EngineDefinition[] {
  return [
    { driver: postgresDriver(), dialect: postgres },
    { driver: mysqlDriver(), dialect: mysql },
    { driver: mariadbDriver(), dialect: mariadb },
    { driver: sqliteDriver(), dialect: sqlite },
    { driver: duckdbDriver(), dialect: duckdb },
    { driver: clickhouseDriver(), dialect: clickhouse },
    { driver: redshiftDriver(), dialect: redshift },
    ...builtinSyncedKinds().map(syncedEngine),
  ];
}
