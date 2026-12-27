import { mysql } from "../../src/index.ts";
import { OWN_SCHEMA, YEARS_1_TO_9999 } from "./common.ts";
import type { Engine, EngineDescriptor, Lacking } from "./descriptor.ts";
import {
  FAMILY_FINE_INSTANT,
  FAMILY_FINE_LOCAL,
  FAMILY_FLAG_TYPES,
  FAMILY_KEYS,
  FAMILY_NUMBERS,
  FAMILY_REFUSED_NUMBERS,
  FAMILY_TEXT_TYPES,
  FAMILY_TIMES,
  FAMILY_TYPES,
  FAMILY_ZONES,
  FINITE_DOUBLES,
  familyIndex,
  familyOrderedTable,
  familyPlan,
  MYSQL_CASE,
  openFamily,
} from "./mysql-family.ts";

/** MySQL, on the server `NOVI_TEST_MYSQL_URL` names. */
async function open(): Promise<Engine | Lacking> {
  const url = process.env.NOVI_TEST_MYSQL_URL;
  if (url === undefined || url === "") {
    return {
      lacking:
        "No MySQL server: set NOVI_TEST_MYSQL_URL to an administrator's address on MySQL 8.0.28 or later.",
    };
  }
  // A sequence of many rows is a recursive common table expression, which
  // stops at a thousand levels unless the session allows more.
  return openFamily(MYSQL, mysql, { uri: url }, { cte_max_recursion_depth: 100_000_000 });
}

export const MYSQL: EngineDescriptor = {
  id: "mysql",
  dialect: mysql,
  languages: [mysql],
  schema: OWN_SCHEMA,
  instances: [{ name: "mysql", open }],
  types: {
    ...FAMILY_TYPES,
    shortText: "varchar(20) character set utf8mb4 collate utf8mb4_unicode_ci",
  },
  keys: {
    ...FAMILY_KEYS,
    numbers: "signed",
    strings: [],
    refused: ["date", "datetime", "time"],
    spellings: [
      ["integer", null, "year", "bit(2)"],
      ["string", null, "char", "enum", "set", "text", "varchar", "varchar(20)"],
      ["binary", null, "varbinary", "blob", "binary"],
      [
        "string",
        "text",
        "varchar(20) character set utf8mb4 collate utf8mb4_0900_ai_ci",
        "varchar(20) character set utf8mb4 collate utf8mb4_0900_bin",
      ],
      // As 8.0 names utf8mb3 in its catalog, up to 8.0.29.
      ["string", null, "varchar(20) character set utf8 collate utf8_general_ci"],
      ["datetime", null, "timestamp", "datetime"],
      ["time", null, "time(6)"],
    ],
  },
  asDouble: (v) => `CAST(${v} AS DOUBLE)`,
  nullable: (type) => type,
  asText: (c) => `CAST(${c} AS CHAR)`,
  decimals: { type: (p, s) => `decimal(${p},${s})`, most: 65, places: 30 },
  numberTypes: FAMILY_NUMBERS,
  nonFinite: { lacking: `MySQL's ${FINITE_DOUBLES}` },
  sequence: (from, to) => ({
    with: `WITH RECURSIVE seq(n) AS (SELECT ${from} UNION ALL SELECT n + 1 FROM seq WHERE n < ${to})`,
    from: "seq",
    n: "n",
  }),
  textTypes: FAMILY_TEXT_TYPES,
  flagTypes: FAMILY_FLAG_TYPES,
  fineInstant: FAMILY_FINE_INSTANT,
  countedTimes: YEARS_1_TO_9999,
  fineLocal: FAMILY_FINE_LOCAL,
  times: FAMILY_TIMES,
  rangeIndex: familyIndex,
  orderedTable: familyOrderedTable,
  plan: familyPlan,
  differences: {
    costs: {
      "a wall-clock time moved a day": { aim: 50, text: 130, why: FAMILY_ZONES },
      "a wall-clock time moved 5 times": { aim: 110, text: 300, why: FAMILY_ZONES },
    },
    zoneRange: {
      range: [Date.parse("1970-01-01T00:00:01Z"), Date.parse("3001-01-18T23:59:59.999Z")],
      why: "MySQL's CONVERT_TZ converts from 1970 to 3001 (8.0.28 and later, on a 64-bit server)",
    },
    varianceFails:
      "MySQL 8.4 checks a variance it computed and fails one past the range (error 1690); 8.0.28 gives missing",
    refusedNumbers: FAMILY_REFUSED_NUMBERS,
    caseDiffers: MYSQL_CASE,
    lacks: {
      median: "MySQL has no aggregate for a median or a percentile",
      percentile: "MySQL has no aggregate for a median or a percentile",
      "approx-distinct": "MySQL has no approximate count of distinct values",
    },
  },
};
