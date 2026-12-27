import { raw, sql } from "../sql.ts";
import { quoted } from "./common.ts";
import { mysqlFamily } from "./mysql-family.ts";

/**
 * MySQL 8.0.28 and later, on a 64-bit server: the shared SQL of
 * `mysql-family.ts` with MySQL's own regular expressions (ICU's, through
 * `REGEXP_LIKE` with the `c` flag for case) and limits.
 *
 * Written from MySQL's documentation and source; no MySQL server has run
 * it here. MariaDB, which shares most of it, runs every suite.
 */
export const mysql = mysqlFamily({
  id: "mysql",
  displayName: "MySQL",
  // Keep both operands in one representation. For UTF-8 the conversion
  // in keyText is the identity. Do not rely on padding rules alone.
  keyTypes: [
    {
      baseType: "integer",
      keepsKeyOnTransfer: true,
      pattern: "(?:tiny|small|medium|big)?int(?:\\(\\d+\\))?",
      group: "signed",
    },
    {
      baseType: "integer",
      keepsKeyOnTransfer: true,
      pattern: "(?:tiny|small|medium|big)?int(?:\\(\\d+\\))? unsigned",
      group: "unsigned",
    },
    {
      baseType: "decimal",
      pattern: "decimal\\(\\d+,\\s*\\d+\\)(?: unsigned)?",
      group: "same",
      identical: true,
    },
    {
      baseType: "string",
      keepsKeyOnTransfer: true,
      pattern: "(?:varchar\\(\\d+\\)|(?:tiny|medium|long)?text) character set utf8mb4 collate \\w+",
      group: "text",
      text: true,
    },
  ],
  matches: (text, pattern) => sql`REGEXP_LIKE(${text}, ${quoted(pattern)}, 'c')`,
  firstMatch: (text, pattern) => sql`REGEXP_SUBSTR(${text}, ${quoted(pattern)}, 1, 1, 'c')`,
  // DECIMAL holds 65 digits, at most 30 of them after the point.
  decimalScale: 30,
  // CONVERT_TZ converts from 1970-01-01 00:00:01 to 3001-01-18 23:59:59.999999
  // UTC (64-bit servers, 8.0.28 and later). UNIX_TIMESTAMP takes the same
  // instants, and gives 0 for any other.
  convertible: (instant) => sql`FROM_UNIXTIME(NULLIF(UNIX_TIMESTAMP(${instant}), 0))`,
  lastConvertible: raw("CAST('3001-01-18 23:59:59' AS DATETIME(6))"),
  // NO PAD, by code point; its LOWER and UPPER map by Unicode 9.0's case tables.
  binaryCollation: "utf8mb4_0900_bin",
  caseCollation: "utf8mb4_0900_bin",
  // Letters of two bytes whose other case has three: LOWER('ȺB') is 'ⱥ', with nothing after it.
  growing: {
    lower: { from: "ȺȾ", to: "ⱥⱦ" },
    upper: { from: "ȿɀɐɑɒɜɡɥɦɪɫɬɱɽʇʝʞ", to: "ⱾⱿⱯⱭⱰꞫꞬꞍꞪꞮⱢꞭⱮⱤꞱꞲꞰ" },
  },
  anyValue: (value) => sql`ANY_VALUE(${value})`,
  // ER_QUERY_TIMEOUT (max_execution_time), ER_QUERY_INTERRUPTED (KILL QUERY).
  errors: { timeout: [3024], cancelled: [1317] },
});
