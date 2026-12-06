import type { Driver } from "../../types.ts";
import { type MysqlFamilyServer, mysqlFamilyDriver } from "../mysql-family/driver.ts";

/**
 * MySQL, through the family's driver. Experimental: it is written against
 * MySQL's documentation and the protocol MariaDB shares, and has not run
 * against a MySQL server.
 */
export const MYSQL_SERVER: MysqlFamilyServer = {
  id: "mysql",
  displayName: "MySQL (experimental)",
  product: "MySQL",
  otherProduct: (version) =>
    /mariadb/i.test(version)
      ? `This server runs MariaDB ${version}, which Novi reads as an engine of its own. Choose MariaDB as this data source's engine.`
      : null,
  minimum: {
    version: [8, 0, 28],
    because: "it converts times between zones up to the year 3000 from 8.0.28 on",
  },
  // max_execution_time counts milliseconds.
  timeLimit: (ms) => ["max_execution_time", Math.max(1, Math.floor(ms))],
  // ER_QUERY_TIMEOUT
  timeoutErrors: [3024],
  loadZones: "mysql_tzinfo_to_sql /usr/share/zoneinfo | mysql -u root -p mysql",
};

/** MySQL 8.0.28 or later. */
export function mysqlDriver(): Driver {
  return mysqlFamilyDriver(MYSQL_SERVER);
}
