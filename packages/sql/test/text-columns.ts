import type {
  ColumnInfo,
  NativeQuery,
  QueryColumn,
  RelationInfo,
  Stage,
  StructuredQuery,
} from "@novi/core";
import { col, metadataFrom } from "@novi/core";
import { resolve } from "@novi/query";
import { expect } from "vitest";
import { compile, type Dialect } from "../src/index.ts";
import { DATASOURCE } from "./fixtures.ts";

/** What the tests of columns offered as text build their questions with. */

/** A column of a relation the tests describe, of the engine's type `databaseType`. */
export const info = (
  name: string,
  baseType: ColumnInfo["baseType"],
  databaseType: string,
): ColumnInfo => ({
  name,
  displayName: name,
  baseType,
  databaseType,
  semanticType: null,
  temporalStorage: null,
  primaryKey: false,
  foreignKey: null,
  visibility: "visible",
  display: null,
  fingerprint: null,
});

/** The id of the native question `compileFor` is given, where it is. */
export const NATIVE = "texts";

/** A question's statement over `relations`, and over a native question where one is given. */
export function compileFor(
  dialect: Dialect,
  relations: RelationInfo[],
  query: StructuredQuery,
  native?: { columns: QueryColumn[]; query: NativeQuery },
) {
  const questions: Record<string, { name: string; columns: QueryColumn[] }> =
    native === undefined ? {} : { [NATIVE]: { name: "Texts", columns: native.columns } };
  const resolved = resolve(query, metadataFrom(relations, questions));
  expect(resolved.diagnostics).toEqual([]);
  return compile(resolved, dialect, {
    reportTimeZone: "UTC",
    weekStart: 1,
    ...(native === undefined
      ? {}
      : { questions: { [NATIVE]: { type: "native" as const, query: native.query, values: {} } } }),
  }).request;
}

/** A question of one step on a table. */
export const tableQuery = (
  schema: string | null,
  table: string,
  stage: Stage,
): StructuredQuery => ({
  type: "structured",
  version: 1,
  datasourceId: DATASOURCE,
  source: { type: "table", schema, table },
  stages: [stage],
});

/** A value as text, as a driver hands it over. */
export const text = (value: unknown): string | null =>
  value === null || value === undefined ? null : String(value);

/** In the order of the rows' ids. */
export const byId = { by: col("id"), direction: "asc" } as const;
