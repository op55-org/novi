import {
  clickhouse,
  type Dialect,
  duckdb,
  influxdb,
  mariadb,
  mysql,
  postgres,
  redshift,
  sqlite,
} from "../src/index.ts";

/**
 * Every dialect the statement-text suites hold to the rules (stored columns
 * compared as stored, values bound, names quoted). A new engine's dialect
 * joins with one entry here, and with one in `engines.ts` to run the suites
 * that execute SQL.
 */
export const DIALECTS: readonly Dialect[] = [
  postgres,
  sqlite,
  duckdb,
  mysql,
  mariadb,
  clickhouse,
  redshift,
  influxdb,
];

/** A dialect of the list, by id. */
export function dialect(id: string): Dialect {
  const found = DIALECTS.find((candidate) => candidate.id === id);
  if (found === undefined) throw new Error(`No dialect ${id} in the test list.`);
  return found;
}
