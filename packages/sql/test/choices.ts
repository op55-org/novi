import type { ColumnInfo, Expr, RelationInfo, StructuredQuery } from "@novi/core";
import { col, lit, metadataFrom } from "@novi/core";
import { resolve } from "@novi/query";
import { expect } from "vitest";
import { type CompiledQuery, compile } from "../src/index.ts";
import type { Engine } from "./engines.ts";
import { DATASOURCE, schemaOf } from "./fixtures.ts";

/** What the tests of lists of choices build their questions with. */

/** A column of a relation the tests describe. */
export const column = (
  name: string,
  baseType: ColumnInfo["baseType"],
  databaseType: string,
  temporalStorage: ColumnInfo["temporalStorage"] = null,
): ColumnInfo => ({
  name,
  displayName: name,
  baseType,
  databaseType,
  semanticType: null,
  temporalStorage,
  primaryKey: name === "id",
  foreignKey: null,
  visibility: "visible",
  display: null,
  fingerprint: null,
});

/** A question on one table keeping the rows a filter keeps, by id. */
export function filtered(engine: Engine, table: string, filter: Expr): StructuredQuery {
  return {
    type: "structured",
    version: 1,
    datasourceId: DATASOURCE,
    source: { type: "table", schema: schemaOf(engine.id), table },
    stages: [
      { filters: [filter], fields: [col("id")], orderBy: [{ by: col("id"), direction: "asc" }] },
    ],
  } as unknown as StructuredQuery;
}

/** The ids of the rows a filter keeps, on `engine`, and the statement that found them. */
export async function kept(
  engine: Engine,
  relations: RelationInfo[],
  query: StructuredQuery,
): Promise<{ ids: number[]; compiled: CompiledQuery }> {
  const resolved = resolve(query, metadataFrom(relations));
  expect(resolved.diagnostics).toEqual([]);
  const compiled = compile(resolved, engine.dialect, { reportTimeZone: "UTC", weekStart: 1 });
  const { text, params, kinds } = compiled.request;
  const rows = await engine.raw(text, params, kinds);
  return { ids: rows.map((row) => Number(row[0])), compiled };
}

/** An exact number, as its digits. */
export const exact = (text: string) => lit(text, "number");
