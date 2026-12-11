import type { ColumnInfo, Expr, RelationInfo, StructuredQuery, TemporalStorage } from "@novi/core";
import { col } from "@novi/core";
import { DATASOURCE } from "./fixtures.ts";

/** Tables of times stored in each way, for the tests of filters on stored times. */

/** The source's and the report's zone. */
export const NY = "America/New_York";
/** The moment relative periods are resolved at. */
export const NOW = Date.parse("2026-01-20T15:00:00Z");

/** Every way of storing a time, one column each. */
export const STORAGES: { name: string; storage: TemporalStorage; type: ColumnInfo["baseType"] }[] =
  [
    { name: "instant", storage: "instant", type: "datetime" },
    { name: "local", storage: "local", type: "datetime" },
    { name: "day", storage: "date", type: "date" },
    { name: "seconds", storage: "epoch-seconds", type: "datetime" },
    { name: "millis", storage: "epoch-ms", type: "datetime" },
    { name: "text", storage: "iso-text", type: "datetime" },
  ];

/** A column of a relation the tests describe. */
export const column = (
  name: string,
  baseType: ColumnInfo["baseType"],
  storage: TemporalStorage | null,
): ColumnInfo => ({
  name,
  displayName: name,
  baseType,
  databaseType: null,
  semanticType: null,
  temporalStorage: storage,
  primaryKey: false,
  foreignKey: null,
  visibility: "visible",
  display: null,
  fingerprint: null,
});

/** `times`: an id, and a column for each way of storing a time. */
export const timesRelation = (schema: string | null): RelationInfo => ({
  schema,
  name: "times",
  displayName: "Times",
  columns: [
    column("id", "integer", null),
    ...STORAGES.map((spec) => column(spec.name, spec.type, spec.storage)),
  ],
});

/** The ids of `times` a filter keeps. */
export const timesQuery = (schema: string | null, filter: Expr): StructuredQuery => ({
  type: "structured",
  version: 1,
  datasourceId: DATASOURCE,
  source: { type: "table", schema, table: "times" },
  stages: [{ filters: [filter], fields: [col("id")] }],
});
