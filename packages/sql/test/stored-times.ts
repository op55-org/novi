import type { ColumnInfo, Expr, RelationInfo, StructuredQuery, TemporalStorage } from "@novi/core";
import { col } from "@novi/core";
import type { ColumnTypes } from "./engines/descriptor.ts";
import { DATASOURCE } from "./fixtures.ts";

/** Tables of times stored in each way, for the tests of filters on stored times. */

/** The source's and the report's zone. */
export const NY = "America/New_York";
/** The moment relative periods are resolved at. */
export const NOW = Date.parse("2026-01-20T15:00:00Z");

/** Every way of storing a time, one column each, of the engine's type `kind`. */
export const STORAGES: {
  name: string;
  storage: TemporalStorage;
  type: ColumnInfo["baseType"];
  kind: keyof ColumnTypes;
}[] = [
  { name: "instant", storage: "instant", type: "datetime", kind: "instant" },
  { name: "local", storage: "local", type: "datetime", kind: "local" },
  { name: "day", storage: "date", type: "date", kind: "date" },
  { name: "seconds", storage: "epoch-seconds", type: "datetime", kind: "bigint" },
  { name: "millis", storage: "epoch-ms", type: "datetime", kind: "bigint" },
  { name: "text", storage: "iso-text", type: "datetime", kind: "text" },
];

/**
 * A column of a relation the tests describe, of the type its engine
 * reports; null only where a test means a type not known.
 */
export const column = (
  name: string,
  baseType: ColumnInfo["baseType"],
  storage: TemporalStorage | null,
  databaseType: string | null,
): ColumnInfo => ({
  name,
  displayName: name,
  baseType,
  databaseType,
  semanticType: null,
  temporalStorage: storage,
  primaryKey: false,
  foreignKey: null,
  visibility: "visible",
  display: null,
  fingerprint: null,
});

/** `times`: an id, and a column for each way of storing a time, of the engine's `types`. */
export const timesRelation = (schema: string | null, types: ColumnTypes): RelationInfo => ({
  schema,
  name: "times",
  displayName: "Times",
  columns: [
    column("id", "integer", null, types.integer),
    ...STORAGES.map((spec) => column(spec.name, spec.type, spec.storage, types[spec.kind])),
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
