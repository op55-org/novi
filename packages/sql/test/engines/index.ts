import { CLICKHOUSE } from "./clickhouse.ts";
import type { EngineDescriptor } from "./descriptor.ts";
import { DUCKDB } from "./duckdb.ts";
import { INFLUXDB } from "./influxdb.ts";
import { MARIADB } from "./mariadb.ts";
import { MYSQL } from "./mysql.ts";
import { POSTGRES } from "./postgres.ts";
import { REDSHIFT } from "./redshift.ts";
import { SQLITE } from "./sqlite.ts";

/**
 * The engines the compiler's tests run on: one line each. An engine's
 * descriptor is in its own file beside this one; `registry.test.ts` holds
 * this list to the engines the server registers.
 */
export const DESCRIPTORS: readonly EngineDescriptor[] = [
  SQLITE,
  DUCKDB,
  POSTGRES,
  CLICKHOUSE,
  REDSHIFT,
  MARIADB,
  MYSQL,
  INFLUXDB,
];
