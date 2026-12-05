import { duckdbDriver } from "./drivers/duckdb/driver.ts";
import { mysqlDriver } from "./drivers/mysql/driver.ts";
import { postgresDriver } from "./drivers/postgres/driver.ts";
import { sqliteDriver } from "./drivers/sqlite/driver.ts";
import type { Driver, DriverRegistry } from "./types.ts";

/**
 * A registry of drivers. Each server (and each test) makes its own, so that
 * a plugin or a test can register drivers without touching anyone else's.
 */
export function createDriverRegistry(drivers: readonly Driver[] = []): DriverRegistry {
  const byId = new Map<string, Driver>();
  const registry: DriverRegistry = {
    register(driver) {
      if (byId.has(driver.id)) {
        throw new Error(`A driver with the id "${driver.id}" is already registered.`);
      }
      byId.set(driver.id, driver);
    },
    get: (id) => byId.get(id),
    list: () => [...byId.values()],
  };
  for (const driver of drivers) registry.register(driver);
  return registry;
}

/** New instances of the drivers Novi ships: PostgreSQL, MySQL, SQLite, and DuckDB. */
export function builtinDrivers(): Driver[] {
  return [postgresDriver(), mysqlDriver(), sqliteDriver(), duckdbDriver()];
}
