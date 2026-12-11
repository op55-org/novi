import type { ColumnInfo, Expr, QueryColumn, RelationInfo, StructuredQuery } from "@novi/core";
import { call, col, lit } from "@novi/core";
import type { SqlParam } from "../src/index.ts";
import type { Engine } from "./engines.ts";
import { DATASOURCE, schemaOf } from "./fixtures.ts";

/**
 * `stored`: doubles a data source stores that are infinite or not a number,
 * among finite ones, for the tests of how they are read
 * (`nonfinite.test.ts`) and of the engines' plans for them; and `dim` and
 * `facts`, joined on such doubles.
 */

/** The doubles of `stored`, a row each. */
export const STORED: (number | null)[] = [
  1,
  -2.5,
  0,
  Number.NaN,
  Number.POSITIVE_INFINITY,
  Number.NEGATIVE_INFINITY,
  null,
  1e308,
  3,
  -1e-310,
];

/** Each row's value as Novi reads it. */
export const READ = STORED.map((value) =>
  value !== null && Number.isFinite(value) ? value : null,
);

/** `stored` as its engine describes it. */
export function relation(engine: Engine): RelationInfo {
  const types = engine.descriptor.types;
  const column = (name: "id" | "x"): ColumnInfo => ({
    name,
    displayName: name,
    baseType: name === "id" ? "integer" : "float",
    databaseType: name === "id" ? types.integer : types.double,
    semanticType: null,
    temporalStorage: null,
    primaryKey: name === "id",
    foreignKey: null,
    visibility: "visible",
    display: null,
    fingerprint: null,
  });
  return {
    schema: schemaOf(engine.id),
    name: "stored",
    displayName: "Stored",
    columns: [column("id"), column("x")],
  };
}

/** The question's columns as a driver describes them. */
export const described = (engine: Engine): QueryColumn[] =>
  relation(engine).columns.map((column) => ({
    name: column.name,
    displayName: column.name,
    baseType: column.baseType,
    kind: "raw",
    role: "dimension",
    databaseType: column.databaseType ?? undefined,
  }));

/** Makes `stored` in an engine. */
export async function createStored(engine: Engine): Promise<void> {
  const types = engine.descriptor.types;
  await engine.create(
    "stored",
    [
      ["id", types.integer],
      ["x", types.double],
    ],
    STORED.map((value, index): SqlParam[] => [index + 1, value]),
  );
}

/** The stored double. */
export const x = col("x");
/** Filters, and which values each keeps by the rules (R5: a negation keeps the missing). */
export const FILTERS: [string, Expr, (value: number | null) => boolean][] = [
  ["above zero", call(">", [x, lit(0)]), (v) => v !== null && v > 0],
  ["below zero", call("<", [x, lit(0)]), (v) => v !== null && v < 0],
  ["at least one", call(">=", [x, lit(1)]), (v) => v !== null && v >= 1],
  ["at most one", call("<=", [x, lit(1)]), (v) => v !== null && v <= 1],
  ["one", call("=", [x, lit(1)]), (v) => v === 1],
  ["not one", call("!=", [x, lit(1)]), (v) => v !== 1],
  ["one of", call("in", [x, lit(1), lit(0)]), (v) => v === 1 || v === 0],
  ["not above zero", call("not", [call(">", [x, lit(0)])]), (v) => !(v !== null && v > 0)],
  ["missing", call("is-null", [x]), (v) => v === null],
];

/** Infinities of each sign and not a number, which `dim` and `facts` hold beside their keys. */
const SPECIAL = [Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, Number.NaN];

/** `dim`, 1,000 keys, and `facts`, 10,000 rows of them, each with the values that are not finite. */
export async function createJoined(engine: Engine): Promise<void> {
  const type = engine.descriptor.types.double;
  await engine.create(
    "dim",
    [["x", type]],
    [...Array.from({ length: 1000 }, (_, n) => [n]), ...SPECIAL.map((value) => [value])],
  );
  await engine.create(
    "facts",
    [["x", type]],
    [...Array.from({ length: 10_000 }, (_, n) => [n % 1000]), ...SPECIAL.map((value) => [value])],
  );
}

/** `dim` and `facts` as their engine describes them. */
export function joinedRelations(engine: Engine): RelationInfo[] {
  const only = relation(engine).columns.filter((column) => column.name === "x");
  return ["dim", "facts"].map((name) => ({ ...relation(engine), name, columns: only }));
}

/** The facts that match a key of `dim`, counted. */
export const joinQuery = (engine: Engine): StructuredQuery => {
  const schema = schemaOf(engine.id);
  return {
    type: "structured",
    version: 1,
    datasourceId: DATASOURCE,
    source: { type: "table", schema, table: "facts" },
    stages: [
      {
        joins: [
          {
            alias: "d",
            source: { type: "table", schema, table: "dim" },
            strategy: "inner",
            on: call("=", [x, { type: "column", name: "x", join: "d" }]),
          },
        ],
        aggregations: [{ name: "n", expr: call("count", []) }],
      },
    ],
  };
};
