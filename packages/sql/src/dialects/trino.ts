import { trinoFamily } from "./trino-family.ts";

/**
 * Trino 418 and later, and the distributions that speak its protocol
 * (Starburst): the shared SQL of `trino-family.ts`.
 *
 * Written from Trino's documentation and source; the tests run it on DuckDB
 * with stand-ins for Trino's functions, and on a Trino server only where one
 * is named (`NOVI_TEST_TRINO_URL`).
 */
export const trino = trinoFamily({
  id: "trino",
  displayName: "Trino",
  // A coordinator takes 1,000,000 characters unless told otherwise (`query.max-length`); the
  // rest is left for the constants and what the driver writes around the statement.
  maxStatementBytes: 800_000,
  dollarQuotes: true,
});
