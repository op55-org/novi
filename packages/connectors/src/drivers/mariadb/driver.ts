import type { Driver } from "../../types.ts";
import { type MysqlFamilyServer, mysqlFamilyDriver } from "../mysql-family/driver.ts";

/** MariaDB, through the family's driver; its tests run against a MariaDB server. */
export const MARIADB_SERVER: MysqlFamilyServer = {
  id: "mariadb",
  displayName: "MariaDB",
  experimental: false,
  product: "MariaDB",
  minimum: { version: [10, 6, 0], because: "the oldest release Novi is tested on" },
  // max_statement_time counts seconds, to the microsecond.
  timeLimit: (ms) => ["max_statement_time", Math.max(1, Math.floor(ms)) / 1000],
  // ER_STATEMENT_TIMEOUT
  timeoutErrors: [1969],
  unsignedFlags: true,
  loadZones: "mariadb-tzinfo-to-sql /usr/share/zoneinfo | mariadb -u root -p mysql",
};

/** MariaDB 10.6 or later. */
export function mariadbDriver(): Driver {
  return mysqlFamilyDriver(MARIADB_SERVER);
}
