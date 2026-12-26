import type { Compiled } from "../dialect.ts";
import { type Sql, sql } from "../sql.ts";
import { trinoFamily } from "./trino-family.ts";

/** A nested type, by Hive's name for it (as Glue lists a column) or Trino's. */
const NESTED = /^(?:array|map|struct|row)\b/i;

/** What a nested type may hold that Trino does not cast to JSON: these, and a map whose keys are no text or number. */
const NOT_JSON =
  /\b(?:binary|varbinary|char|time|timestamptz|with time zone|uuid|ipaddress)\b|\bmap[<(]\s*(?:date|timestamp|array|map|struct|row)\b/i;

/**
 * A nested value as JSON. Athena's results write one as text that is not
 * JSON (`{a=1, b=[x, y]}`), where a name or a text holding a comma cannot be
 * told apart from two.
 */
const nestedAsJson = (value: Compiled): Sql | undefined => {
  const type = value.databaseType ?? "";
  return value.type === "json" && NESTED.test(type) && !NOT_JSON.test(type)
    ? sql`CAST(${value.sql} AS json)`
    : undefined;
};

/**
 * Amazon Athena with engine version 3, whose functions are Trino's: the
 * shared SQL of `trino-family.ts`, over the tables of any data catalog
 * Athena reads (AWS Glue's, Iceberg tables, S3 Tables, federated ones).
 *
 * Written from Athena's documentation; Athena has not run it. Its statements
 * are the Trino dialect's but for nested values.
 */
export const athena = trinoFamily({
  id: "athena",
  displayName: "Amazon Athena",
  // "Query string length" of Athena's Service Quotas, in bytes of UTF-8.
  maxStatementBytes: 262_144,
  dollarQuotes: false,
  output: nestedAsJson,
});
