import type { Driver } from "../../types.ts";
import { type MysqlFamilyServer, mysqlFamilyDriver } from "../mysql-family/driver.ts";

/**
 * MySQL, through the family's driver. Experimental: it is written against
 * MySQL's documentation and the protocol MariaDB shares, and has not run
 * against a MySQL server.
 */
export const MYSQL_SERVER: MysqlFamilyServer = {
  id: "mysql",
  displayName: "MySQL",
  experimental: true,
  product: "MySQL",
  // 8.0.28 on a 64-bit server, which converts times between zones past
  // 2038: its probe asks the server for that (`PROBES`), whatever its
  // version says.
  minimum: null,
  // max_execution_time counts milliseconds.
  timeLimit: (ms) => ["max_execution_time", Math.max(1, Math.floor(ms))],
  // ER_QUERY_TIMEOUT
  timeoutErrors: [3024],
  unsignedFlags: false,
  loadZones: "mysql_tzinfo_to_sql /usr/share/zoneinfo | mysql -u root -p mysql",
};

/** MySQL 8.0.28 or later. */
export function mysqlDriver(): Driver {
  return mysqlFamilyDriver(MYSQL_SERVER);
}
