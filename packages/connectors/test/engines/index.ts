import type { ConformanceDescriptor } from "../support/conformance.ts";
import { CLICKHOUSE } from "./clickhouse.ts";
import { DUCKDB } from "./duckdb.ts";
import { INFLUXDB } from "./influxdb.ts";
import { MARIADB } from "./mariadb.ts";
import { MYSQL } from "./mysql.ts";
import { POSTGRES } from "./postgres.ts";
import { REDSHIFT } from "./redshift.ts";
import { SQLITE } from "./sqlite.ts";

/**
 * The live engines the conformance suite runs on: one line for each.
 * `registry.test.ts` holds them to the engines the server registers.
 */
export const CONFORMANCE: readonly ConformanceDescriptor[] = [
  SQLITE,
  DUCKDB,
  POSTGRES,
  CLICKHOUSE,
  MARIADB,
  MYSQL,
  REDSHIFT,
  INFLUXDB,
];
