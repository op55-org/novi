import type { NativeQuery, QueryColumn, RelationInfo, Stage } from "@novi/core";
import { call, col, lit } from "@novi/core";
import { beforeAll, describe, expect } from "vitest";
import { isLacking, type TextType } from "./engines/descriptor.ts";
import { DESCRIPTORS } from "./engines/index.ts";
import { type Engine, forEachEngine } from "./engines.ts";
import { DATASOURCE, nativeTable, schemaOf } from "./fixtures.ts";
import { byId, compileFor, info, NATIVE, tableQuery, text } from "./text-columns.ts";

/**
 * Columns offered as text whose stored type is not text (an enum, a UUID,
 * an address, padded text) mean what text means in every operation:
 * sorting, smallest and largest, comparison, and text functions, with
 * every expected answer worked out here from the values' text. A filter
 * for one value still compares the stored column where the dialect can
 * write it so, and gives no rows, not an error, for text the type cannot
 * hold.
 */

const TABLE = "texts";
/** The engine's text types (`EngineDescriptor.textTypes`); none where it has none. */
const typesOf = (engine: Engine): readonly TextType[] => {
  const types = engine.descriptor.textTypes;
  return isLacking(types) ? [] : types;
};

/** The test table: an id, and a column of each of the engine's text types. */
function relation(engine: Engine): RelationInfo {
  return {
    schema: schemaOf(engine.id),
    name: TABLE,
    displayName: TABLE,
    columns: [
      info("id", "integer", engine.descriptor.types.integer),
      ...typesOf(engine).map((column) => info(column.name, "string", column.type)),
    ],
  };
}

/**
 * How a question reads the test table: as a table, or as a native question
 * (`SELECT *`) whose columns carry the types its driver reports.
 */
type Through = "table" | "native question";

/** The test table as a native question, its columns with the driver's type names. */
function nativeOf(engine: Engine): { columns: QueryColumn[]; query: NativeQuery } {
  const native = (name: string) => typesOf(engine).find((column) => column.name === name)?.native;
  return {
    columns: relation(engine).columns.map((column) => ({
      name: column.name,
      displayName: column.displayName,
      baseType: column.baseType,
      kind: "raw",
      role: "dimension",
      databaseType: native(column.name)?.type ?? column.databaseType ?? undefined,
    })),
    query: {
      type: "native",
      version: 1,
      language: "sql",
      datasourceId: DATASOURCE,
      text: `select * from ${nativeTable(engine, TABLE)}`,
      tags: [],
    },
  };
}

const compiled = (engine: Engine, stage: Stage, through: Through = "table") =>
  through === "table"
    ? compileFor(engine.dialect, [relation(engine)], tableQuery(schemaOf(engine.id), TABLE, stage))
    : compileFor(
        engine.dialect,
        [relation(engine)],
        {
          type: "structured",
          version: 1,
          datasourceId: DATASOURCE,
          source: { type: "question", questionId: NATIVE },
          stages: [stage],
        },
        nativeOf(engine),
      );

/** The statement's rows, as text. */
async function rows(
  engine: Engine,
  stage: Stage,
  through: Through = "table",
): Promise<(string | null)[][]> {
  const request = compiled(engine, stage, through);
  const result = await engine.raw(request.text, request.params, request.kinds);
  return result.map((row) => row.map(text));
}

/** The statement's last column, as text. */
const last = async (engine: Engine, stage: Stage, through: Through = "table") =>
  (await rows(engine, stage, through)).map((row) => row[row.length - 1] ?? null);

/** Text in code-point order (ASCII here, so every collation agrees). */
const textOrder = (values: readonly (string | null)[]) =>
  values
    .filter((value): value is string => value !== null)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

forEachEngine(
  ({ engines, descriptor, it }) => {
    const types = descriptor.textTypes;
    if (isLacking(types)) throw new Error(`${descriptor.id} has no such types.`);

    beforeAll(async () => {
      for (const engine of engines) {
        for (const column of types) if (column.before) await engine.raw(column.before, []);
        await engine.create(
          TABLE,
          [
            ["id", engine.descriptor.types.integer],
            ...types.map((column): [string, string] => [column.name, column.type]),
          ],
          [0, 1, 2, 3].map((row) => [
            row + 1,
            ...types.map((column) => column.values[row] ?? null),
          ]),
        );
      }
    });

    for (const column of types) {
      for (const through of ["table", "native question"] as const) {
        describe(`${column.type}, read as a ${through}`, () => {
          const engine = () => engines[0];
          const name = column.name;
          const sorted = textOrder(column.values);
          const present = (keep: (value: string) => boolean) =>
            column.values.filter((value): value is string => value !== null && keep(value));
          const filtered = (on: Engine, filter: ReturnType<typeof call>) =>
            last(
              on,
              { filters: [filter], fields: [col("id"), col(name)], orderBy: [byId] },
              through,
            );

          it("sorts as text, missing last", async () => {
            const on = engine();
            if (on === undefined) return;
            const order = (direction: "asc" | "desc") =>
              last(on, { fields: [col(name)], orderBy: [{ by: col(name), direction }] }, through);
            expect(await order("asc")).toEqual([...sorted, null]);
            expect(await order("desc")).toEqual([...[...sorted].reverse(), null]);
          });

          it("takes its smallest and largest as text", async () => {
            const on = engine();
            if (on === undefined) return;
            const extreme = (fn: string) =>
              last(on, { aggregations: [{ name: "v", expr: call(fn, [col(name)]) }] }, through);
            expect(await extreme("min")).toEqual([sorted[0]]);
            expect(await extreme("max")).toEqual([sorted[sorted.length - 1]]);
          });

          it("compares by order as text", async () => {
            const on = engine();
            if (on === undefined) return;
            const pivot = sorted[1] as string;
            expect(await filtered(on, call("<", [col(name), lit(pivot)]))).toEqual(
              present((value) => value < pivot),
            );
            expect(await filtered(on, call(">=", [col(name), lit(pivot)]))).toEqual(
              present((value) => value >= pivot),
            );
          });

          it("finds one value, and none for text the type cannot hold", async () => {
            const on = engine();
            if (on === undefined) return;
            const one = column.values[1] as string;
            expect(await filtered(on, call("=", [col(name), lit(one)]))).toEqual([one]);
            // A missing value is not the value.
            expect(await filtered(on, call("!=", [col(name), lit(one)]))).toEqual(
              column.values.filter((value) => value !== one),
            );
            for (const foreign of column.foreign) {
              expect(await filtered(on, call("=", [col(name), lit(foreign)]))).toEqual([]);
            }
            const list = [lit(one), ...column.foreign.map((value) => lit(value))];
            expect(await filtered(on, call("in", [col(name), ...list]))).toEqual([one]);
            // Two columns stored alike, compared as stored where the dialect can.
            expect(await filtered(on, call("=", [col(name), col(name)]))).toEqual(
              present(() => true),
            );
          });

          it("finds one value beside custom columns built on each other", async () => {
            const on = engine();
            if (on === undefined) return;
            const one = column.values[1] as string;
            // The filter reads the deepest custom column, so it is applied after the
            // selects that compute them, which pass the column on.
            const found = await last(
              on,
              {
                custom: [
                  { name: "upper", expr: call("upper", [col(name)]) },
                  { name: "again", expr: call("lower", [{ type: "custom", name: "upper" }]) },
                ],
                filters: [
                  call("and", [
                    call("=", [col(name), lit(one)]),
                    call("not-null", [{ type: "custom", name: "again" }]),
                  ]),
                ],
                fields: [col("id"), col(name)],
                orderBy: [byId],
              },
              through,
            );
            expect(found).toEqual([one]);
          });

          it("compares the stored column for one value, or a list of them, where it can", () => {
            const on = engine();
            if (on === undefined) return;
            const whereOf = (filter: ReturnType<typeof call>) => {
              const request = compiled(on, { filters: [filter], fields: [col(name)] }, through);
              return (request.text.split("WHERE")[1] ?? "").trimStart();
            };
            // A table's column by its name; a native question's by its position.
            const position = types.indexOf(column) + 1;
            const quoted =
              through === "native question"
                ? `t\\d+\\.c${position}`
                : `t0\\.${on.dialect.quoteIdentifier(name).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`;
            const stored =
              through === "native question"
                ? (column.native?.stored ?? column.stored)
                : column.stored;
            const one = whereOf(call("=", [col(name), lit("x")]));
            expect({ one, stored: new RegExp(`^\\(${quoted} = `).test(one) }).toEqual({
              one,
              stored,
            });
            const list = whereOf(call("in", [col(name), lit("x"), lit("y"), lit(null)]));
            expect({ list, stored: new RegExp(`^\\(\\(${quoted} = `).test(list) }).toEqual({
              list,
              stored,
            });
          });

          it("is text to text functions", async () => {
            const on = engine();
            if (on === undefined) return;
            const scalar = (fn: string) =>
              last(
                on,
                {
                  custom: [{ name: "f", expr: call(fn, [col(name)]) }],
                  fields: [col("id"), { type: "custom", name: "f" }],
                  orderBy: [byId],
                },
                through,
              );
            expect(await scalar("upper")).toEqual(
              column.values.map((value) => value?.toUpperCase() ?? null),
            );
            expect(await scalar("length")).toEqual(
              column.values.map((value) => (value === null ? null : String([...value].length))),
            );
            const needle = (sorted[0] as string).slice(0, 2).toUpperCase();
            expect(await filtered(on, call("contains", [col(name), lit(needle)]))).toEqual(
              present((value) => value.toUpperCase().includes(needle)),
            );
          });

          it("groups by its text", async () => {
            const on = engine();
            if (on === undefined) return;
            const groups = await rows(
              on,
              {
                breakouts: [{ name: "g", expr: col(name) }],
                aggregations: [{ name: "n", expr: call("count", []) }],
              },
              through,
            );
            expect(groups.map((row) => row[0] ?? null)).toEqual([...sorted, null]);
          });
        });
      }
    }
  },
  { of: DESCRIPTORS.filter(({ textTypes }) => !isLacking(textTypes)) },
);
