import { createDialectRegistry, type DialectRegistry } from "../dialect.ts";
import { duckdb } from "./duckdb.ts";
import { mysql } from "./mysql.ts";
import { postgres } from "./postgres.ts";
import { sqlite } from "./sqlite.ts";

export { SQLITE_ZONE_FUNCTIONS } from "./sqlite.ts";
export { duckdb, mysql, postgres, sqlite };

/** A registry of the dialects Novi ships: PostgreSQL, SQLite, DuckDB, and MySQL. */
export const builtinDialects = (): DialectRegistry =>
  createDialectRegistry([postgres, sqlite, duckdb, mysql]);
