import { inject } from "vitest";
import { mariadb } from "../../src/index.ts";
import { INDEX_READ, OWN_SCHEMA } from "./common.ts";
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
  MARIADB_CASE,
  openFamily,
} from "./mysql-family.ts";

declare module "vitest" {
  export interface ProvidedContext {
    /** The MariaDB server of the run (`scripts/mariadb-test-server.mjs`), or why there is none. */
    mariadb: {
      server: {
        host: string;
        port: number;
        user: string;
        password: string;
        ca: string | null;
      } | null;
      reason: string | null;
    };
  }
}

/** MariaDB, on the server started for the run (`scripts/mariadb-test-server.mjs`). */
async function open(): Promise<Engine | Lacking> {
  const started = inject("mariadb");
  if (started.server === null) return { lacking: started.reason ?? "No MariaDB server." };
  const { ca: _, ...server } = started.server;
  return openFamily(MARIADB, mariadb, server);
}

export const MARIADB: EngineDescriptor = {
  id: "mariadb",
  dialect: mariadb,
  languages: [mariadb],
  schema: OWN_SCHEMA,
  instances: [{ name: "mariadb", open }],
  types: FAMILY_TYPES,
  keys: FAMILY_KEYS,
  asDouble: (v) => `CAST(${v} AS DOUBLE)`,
  nullable: (type) => type,
  asText: (c) => `CAST(${c} AS CHAR)`,
  decimals: { type: (p, s) => `decimal(${p},${s})`, most: 65, places: 38 },
  numberTypes: FAMILY_NUMBERS,
  nonFinite: { lacking: `MariaDB's ${FINITE_DOUBLES}` },
  // The sequence engine's tables: `seq_1_to_5` holds 1 to 5.
  sequence: (from, to) => ({ from: `\`${OWN_SCHEMA}\`.seq_${from}_to_${to}`, n: "seq" }),
  textTypes: FAMILY_TEXT_TYPES,
  flagTypes: FAMILY_FLAG_TYPES,
  fineInstant: FAMILY_FINE_INSTANT,
  fineLocal: FAMILY_FINE_LOCAL,
  times: FAMILY_TIMES,
  rangeIndex: familyIndex,
  orderedTable: familyOrderedTable,
  plan: familyPlan,
  differences: {
    costs: {
      "an hour a clock change repeats": { untimed: INDEX_READ, why: INDEX_READ },
      "a wall-clock time moved a day": { aim: 45, text: 130, why: FAMILY_ZONES },
      "a wall-clock time moved 5 times": { aim: 110, text: 300, why: FAMILY_ZONES },
    },
    zoneRange: {
      range: [Date.parse("1970-01-01T00:00:01Z"), Date.parse("2038-01-19T03:14:07.999Z")],
      why: "MariaDB's CONVERT_TZ converts its TIMESTAMP's range alone, 1970 to 2038",
    },
    refusedNumbers: FAMILY_REFUSED_NUMBERS,
    caseDiffers: MARIADB_CASE,
    lacks: {
      median: "MariaDB's medians and percentiles are window functions only",
      percentile: "MariaDB's medians and percentiles are window functions only",
      "approx-distinct": "MariaDB has no approximate count of distinct values",
    },
  },
};
