import type { Driver, DriverRegistry } from "@novi/connectors";

/**
 * A driver registry: drivers by id. The connectors package will export the
 * registry with the drivers it ships; until it does, the server makes its
 * own with this and registers what it has.
 */
export function createDriverRegistry(drivers: readonly Driver[] = []): DriverRegistry {
  const byId = new Map<string, Driver>();
  const registry: DriverRegistry = {
    register(driver) {
      if (byId.has(driver.id)) throw new Error(`A driver "${driver.id}" is already registered.`);
      byId.set(driver.id, driver);
    },
    get: (id) => byId.get(id),
    list: () => [...byId.values()].sort((a, b) => a.displayName.localeCompare(b.displayName)),
  };
  for (const driver of drivers) registry.register(driver);
  return registry;
}
