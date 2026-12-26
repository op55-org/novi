import { DuckDBInstance } from "@duckdb/node-api";
import type { SqlParam } from "../../src/index.ts";

/**
 * Stand-ins that let some of the BigQuery dialect's expressions run on
 * DuckDB, so a test can check what they come to: percentiles, text of JSON,
 * numbers read as times, a spread of exact numbers. They check that logic,
 * not BigQuery: each stand-in does what BigQuery's reference
 * (docs.cloud.google.com/bigquery/docs/reference/standard-sql) says the
 * function does, for the arguments the dialect gives it, and nothing more.
 * Run the suites against an account (`NOVI_TEST_BIGQUERY_KEY`) to check
 * BigQuery itself.
 *
 * | Stand-in | BigQuery's |
 * | --- | --- |
 * | `SAFE_ADD`, `SAFE_SUBTRACT`, `SAFE_MULTIPLY` | mathematical_functions: missing where the result is past the range |
 * | `TO_JSON_STRING` | json_functions, "JSON encodings": a missing value is the text `null` |
 * | `SAFE.TIMESTAMP_MICROS` | timestamp_functions, and "SAFE. prefix": missing for an error |
 * | `DATETIME(timestamp, zone)`, `TIMESTAMP(datetime, zone)` | datetime_functions, timestamp_functions, in UTC alone |
 * | `ARRAY_AGG(x IGNORE NULLS ORDER BY x)`, `[SAFE_OFFSET(n)]` | aggregate_functions; arrays, "Access array elements": from 0, missing outside |
 * | `SAFE_CAST`, `FLOAT64`, `STRING`, `INT64` | DuckDB's own of other names |
 * | `BIGNUMERIC` | 19 digits on either side of the point, not 38 |
 */

const MOST = "1.7976931348623157e308";

const MACROS = [
  `CREATE MACRO safe_add(a, b) AS CASE WHEN ABS(a / 2 + b / 2) <= ${MOST} / 2 THEN a + b END`,
  `CREATE MACRO safe_subtract(a, b) AS CASE WHEN ABS(a / 2 - b / 2) <= ${MOST} / 2 THEN a - b END`,
  `CREATE MACRO safe_multiply(a, b) AS CASE WHEN ABS(a) <= ${MOST} / GREATEST(ABS(b), 1) THEN a * b END`,
  "CREATE MACRO to_json_string(a) AS COALESCE(CAST(a AS VARCHAR), 'null')",
  "CREATE MACRO safe_timestamp_micros(a) AS make_timestamp(a)",
  "CREATE MACRO utc_local(a, zone) AS CASE WHEN zone = 'UTC' THEN a ELSE error('The stand-in knows UTC alone.') END",
  "CREATE MACRO datetime_trunc(a, unit) AS date_trunc(unit, a)",
];

/** GoogleSQL as DuckDB reads it: names in double quotes, types and calls by DuckDB's names. */
const onDuckdb = (text: string): string =>
  text
    .replace(/`([^`]*)`/g, '"$1"')
    .replace(/@p(\d+)/g, "$$$1")
    .replace(
      /ARRAY_AGG\((.*?) IGNORE NULLS ORDER BY \1\)/gs,
      "(LIST($1 ORDER BY $1) FILTER (WHERE $1 IS NOT NULL))",
    )
    .replaceAll("[SAFE_OFFSET(", "[1 + (")
    .replace(/(DATETIME_TRUNC\(.*?), (MINUTE)\)/gs, "$1, '$2')")
    .replace(/\b(?:DATETIME|TIMESTAMP)\(/g, "utc_local(")
    .replaceAll("SAFE.TIMESTAMP_MICROS(", "safe_timestamp_micros(")
    .replaceAll("SAFE_CAST(", "TRY_CAST(")
    .replaceAll("AS FLOAT64)", "AS DOUBLE)")
    .replaceAll("AS STRING)", "AS VARCHAR)")
    .replaceAll("AS BIGNUMERIC)", "AS DECIMAL(38, 19))")
    .replaceAll("AS INT64)", "AS BIGINT)");

export interface StandIn {
  /** Runs a statement of DuckDB's own: a table made, rows put in it. */
  run(text: string): Promise<void>;
  /** The rows of a statement the dialect wrote. */
  ask(request: { text: string; params: readonly SqlParam[] }): Promise<unknown[][]>;
  close(): void;
}

export async function openStandIn(): Promise<StandIn> {
  const instance = await DuckDBInstance.create(":memory:", { TimeZone: "UTC" });
  const connection = await instance.connect();
  for (const macro of MACROS) await connection.run(macro);
  return {
    async run(text) {
      await connection.run(text);
    },
    async ask({ text, params }) {
      const prepared = await connection.prepare(onDuckdb(text));
      try {
        params.forEach((value, index) => {
          prepared.bindValue(index + 1, value);
        });
        return (await prepared.runAndReadAll()).getRowsJS();
      } finally {
        prepared.destroySync();
      }
    },
    close() {
      connection.closeSync();
      instance.closeSync();
    },
  };
}
