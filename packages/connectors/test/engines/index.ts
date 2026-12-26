import type { ConformanceDescriptor } from "../support/conformance.ts";
import { ATHENA } from "./athena.ts";
import { BIGQUERY } from "./bigquery.ts";
import { CLICKHOUSE } from "./clickhouse.ts";
import { DATABRICKS } from "./databricks.ts";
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
 * The live engines the server registers, as the conformance suite runs on
 * them: one line for each. `registry.test.ts` holds them to the server's.
 */
export const REGISTERED: readonly ConformanceDescriptor[] = [
  SQLITE,
  DUCKDB,
  POSTGRES,
  CLICKHOUSE,
  MARIADB,
  MYSQL,
  REDSHIFT,
  INFLUXDB,
  SQLSERVER,
  SNOWFLAKE,
  DATABRICKS,
  TRINO,
  ATHENA,
  BIGQUERY,
];

/** Engines written in the tests from the package's entry point alone (`test/example/`). */
export const EXAMPLES: readonly ConformanceDescriptor[] = [EXAMPLE];

/** Every engine the conformance suite runs on. */
const CONFORMANCE: readonly ConformanceDescriptor[] = [...REGISTERED, ...EXAMPLES];

/** The files the conformance suite runs in (`conformance*.test.ts`), so test workers share it. */
const PARTS = 6;

/**
 * The instances of a part, each with its engine: every `PARTS`-th from the `part`th, so an engine's
 * own fall in parts apart, and one added falls in a part with no list to edit.
 */
export const conformancePart = (part: number) =>
  CONFORMANCE.flatMap((engine) =>
    engine.instances.map((instance) => ({ engine, instance })),
  ).filter((_, index) => index % PARTS === part);
