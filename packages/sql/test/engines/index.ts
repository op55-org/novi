import { ATHENA } from "./athena.ts";
import { BIGQUERY } from "./bigquery.ts";
import { CLICKHOUSE } from "./clickhouse.ts";
import { DATABRICKS } from "./databricks.ts";
import type { EngineDescriptor } from "./descriptor.ts";
import { DUCKDB } from "./duckdb.ts";
import { EXAMPLE } from "./example.ts";
import { INFLUXDB } from "./influxdb.ts";
import { MARIADB } from "./mariadb.ts";
import { MYSQL } from "./mysql.ts";
import { POSTGRES } from "./postgres.ts";
import { REDSHIFT } from "./redshift.ts";
import { SNOWFLAKE } from "./snowflake.ts";
import { SQLITE } from "./sqlite.ts";
import { SQLSERVER } from "./sqlserver.ts";
import { TRINO } from "./trino.ts";

/**
 * The engines the server registers, as the compiler's tests run on them:
 * one line each. An engine's descriptor is in its own file beside this
 * one; `registry.test.ts` holds this list to the server's engines.
 */
export const REGISTERED: readonly EngineDescriptor[] = [
  SQLITE,
  DUCKDB,
  POSTGRES,
  CLICKHOUSE,
  REDSHIFT,
  MARIADB,
  MYSQL,
  INFLUXDB,
  SQLSERVER,
  SNOWFLAKE,
  DATABRICKS,
  TRINO,
  ATHENA,
  BIGQUERY,
];

/** Engines written in the tests from the package's entry point alone (`test/example/`). */
export const EXAMPLES: readonly EngineDescriptor[] = [EXAMPLE];

/** Every engine the compiler's tests run on. */
export const DESCRIPTORS: readonly EngineDescriptor[] = [...REGISTERED, ...EXAMPLES];
