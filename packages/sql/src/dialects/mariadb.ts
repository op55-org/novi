import { raw, sql } from "../sql.ts";
import { quoted } from "./common.ts";
import { mysqlFamily } from "./mysql-family.ts";

/**
 * MariaDB 10.6 and later: the shared SQL of `mysql-family.ts` with
 * MariaDB's own regular expressions (PCRE's, through `REGEXP` with `(?-i)`
 * for case, and `REGEXP_SUBSTR` of two arguments) and limits.
 *
 * The suites run it on a MariaDB server (`scripts/mariadb-test-server.mjs`).
 */
export const mariadb = mysqlFamily({
  id: "mariadb",
  displayName: "MariaDB",
  keyTypes: [
    {
      baseType: "integer",
      keepsKeyOnTransfer: true,
      pattern: "(?:tiny|small|medium|big)?int(?:\\(\\d+\\))?(?: unsigned)?",
      group: "number",
    },
    { baseType: "decimal", pattern: "decimal\\(\\d+,\\s*\\d+\\)(?: unsigned)?", group: "number" },
    {
      baseType: "string",
      keepsKeyOnTransfer: true,
      pattern:
        "(?:varchar\\(\\d+\\)|(?:tiny|medium|long)?text)(?: character set \\w+ collate \\w+)?",
      group: "text",
      text: true,
    },
    { baseType: "date", keepsKeyOnTransfer: true, pattern: "date", group: "day" },
    {
      baseType: "datetime",
      pattern: "(?:timestamp|datetime)(?:\\(\\d\\))?",
      group: "same",
      identical: true,
    },
    { baseType: "time", pattern: "time(?:\\(\\d\\))?", group: "time" },
  ],
  matches: (text, pattern) => sql`(${text} REGEXP ${quoted(`(?-i)${pattern}`)})`,
  firstMatch: (text, pattern) => sql`REGEXP_SUBSTR(${text}, ${quoted(`(?-i)${pattern}`)})`,
  // DECIMAL holds 65 digits, at most 38 of them after the point.
  decimalScale: 38,
  // CONVERT_TZ converts within the TIMESTAMP range (1970-01-01 00:00:01 to
  // 2038-01-19 03:14:07.999999 UTC; to 2106 from 11.5 on 64-bit servers), as
  // UNIX_TIMESTAMP does, which gives missing outside it: shifted by a second,
  // so the first second of 1970 is outside too.
  convertible: (instant) =>
    sql`FROM_UNIXTIME(UNIX_TIMESTAMP(FROM_UNIXTIME(UNIX_TIMESTAMP(${instant} - INTERVAL 1 SECOND)) + INTERVAL 1 SECOND))`,
  // FROM_UNIXTIME gives missing past the range's end: 2^32 - 1 seconds where
  // the server takes them (11.5 and later, 64-bit), else 2^31 - 1.
  lastConvertible: raw("COALESCE(FROM_UNIXTIME(4294967295), FROM_UNIXTIME(2147483647))"),
  // NO PAD, by code point.
  binaryCollation: "utf8mb4_nopad_bin",
  // Unicode 5.2's case tables: the newest every supported version has.
  caseCollation: "utf8mb4_unicode_520_ci",
  growing: null,
  anyValue: null,
  // ER_STATEMENT_TIMEOUT (max_statement_time), ER_QUERY_INTERRUPTED (KILL QUERY).
  errors: { timeout: [1969], cancelled: [1317] },
});
