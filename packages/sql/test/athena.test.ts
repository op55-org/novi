import type { ColumnInfo, RelationInfo, Stage } from "@novi/core";
import { call, col, lit, metadataFrom } from "@novi/core";
import { builtinFunctions, resolve } from "@novi/query";
import { describe, expect, it } from "vitest";
import {
  athena,
  compile,
  type Dialect,
  supportedFunctions,
  trino,
  tryCompile,
} from "../src/index.ts";
import { DATASOURCE, relations, tableQuery } from "./fixtures.ts";

/**
 * Athena's statements are Trino's, whose meaning the shared suites hold in
 * the block named `trino`: here, that they are the same text, and what is
 * Athena's own (a nested value sent as JSON, the length of a statement).
 */

const SETTINGS = {
  reportTimeZone: "America/New_York",
  sourceTimeZone: "UTC",
  weekStart: 1,
} as const;

const written = (dialect: Dialect, table: string, stage: Stage) =>
  compile(resolve(tableQuery("trino", table, stage), metadataFrom(relations("trino"))), dialect, {
    ...SETTINGS,
    maxRows: 100,
    offset: 20,
  }).request;

const column = (name: string, baseType: ColumnInfo["baseType"], type: string): ColumnInfo => ({
  name,
  displayName: name,
  baseType,
  databaseType: type,
  semanticType: null,
  temporalStorage: baseType === "datetime" ? "local" : null,
  primaryKey: false,
  foreignKey: null,
  visibility: "visible",
  display: null,
  fingerprint: null,
});

/** A table as AWS Glue lists one: Hive's names for types. */
const EVENTS: RelationInfo = {
  schema: "lake",
  name: "events",
  displayName: "Events",
  columns: [
    column("id", "integer", "int"),
    column("name", "string", "string"),
    column("score", "float", "float"),
    column("at", "datetime", "timestamp"),
    column("seen", "datetime", "timestamptz"),
    column("tags", "json", "array<string>"),
    column("place", "json", "struct<city:string,at:timestamp>"),
    column("files", "json", "map<string,binary>"),
  ],
};

const events = (stage: Stage) => {
  const resolved = resolve(
    {
      type: "structured",
      version: 1,
      datasourceId: DATASOURCE,
      source: { type: "table", schema: "lake", table: "events" },
      stages: [stage],
    },
    metadataFrom([EVENTS]),
  );
  expect(resolved.diagnostics).toEqual([]);
  return tryCompile(resolved, athena, SETTINGS);
};

describe("Athena statements", { meta: { engine: "athena" } }, () => {
  it("offer the functions Trino's do, and so no quantile, variance, or standard deviation", () => {
    const functions = builtinFunctions();
    const offered = supportedFunctions(athena, functions);
    expect(offered).toEqual(supportedFunctions(trino, functions));
    for (const lacking of ["median", "percentile", "variance", "stddev"]) {
      expect(offered.has(lacking), lacking).toBe(false);
    }
  });

  it("are Trino's, their parameters too", () => {
    const stages: [string, Stage][] = [
      [
        "orders",
        {
          filters: [
            call("contains", [col("status"), lit("AID")]),
            call(">=", [col("created_at"), lit("2026-01-15T10:00:00Z", "datetime")]),
          ],
          fields: [col("id"), col("created_at"), col("total")],
        },
      ],
      [
        "orders",
        {
          breakouts: [
            { name: "week", expr: call("time-bucket", [col("created_at")], { unit: "week" }) },
          ],
          aggregations: [
            { name: "average", expr: call("avg", [col("total")]) },
            { name: "people", expr: call("count-distinct", [col("user_id")]) },
          ],
        },
      ],
      [
        "events",
        {
          custom: [
            { name: "next", expr: call("time-add", [col("at_local"), lit(1)], { unit: "month" }) },
          ],
        },
      ],
    ];
    for (const [table, stage] of stages) {
      expect(written(athena, table, stage)).toEqual(written(trino, table, stage));
    }
  });

  it("send a nested value as JSON, but one Athena has no JSON of", () => {
    const compiled = events({ fields: [col("id"), col("tags"), col("place"), col("files")] });
    if (!compiled.ok) throw new Error("The question was refused.");
    expect(compiled.request.text).toContain('CAST(t0."tags" AS json) AS c1');
    expect(compiled.request.text).toContain('CAST(t0."place" AS json) AS c2');
    expect(compiled.request.text).toContain('t0."files" AS c3');
  });

  it("read Hive's names for types as Trino's", () => {
    const compiled = events({
      filters: [
        call(">", [col("score"), lit(1.5)]),
        call("time-range", [col("at"), lit("2026-01-01", "date"), lit("2026-02-01", "date")]),
        call(">=", [col("at"), lit("2026-01-01T00:00:00Z", "datetime")]),
      ],
      fields: [col("name")],
    });
    if (!compiled.ok) throw new Error("The question was refused.");
    expect(compiled.request.text).toContain('CAST(t0."score" AS double)');
    expect(compiled.request.text).toContain('t0."at" >= CAST(? AS timestamp(3))');
  });

  it("are refused past the length Athena takes, before they are sent", () => {
    const compiled = events({
      filters: [
        call("in", [
          col("id"),
          ...Array.from({ length: 9_990 }, (_, index) => call("+", [lit(index), lit(1)])),
        ]),
      ],
      fields: [col("name")],
    });
    expect(compiled.ok).toBe(false);
    if (!compiled.ok) expect(JSON.stringify(compiled.diagnostics)).toContain("Amazon Athena");
  });
});
