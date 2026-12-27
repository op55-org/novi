import type { ColumnInfo, Expr, RelationInfo, Stage, TemporalStorage } from "@novi/core";
import { call, col, lit, metadataFrom } from "@novi/core";
import { resolve } from "@novi/query";
import { expect } from "vitest";
import { compile, type SqlParam } from "../src/index.ts";
import { FLOAT32 } from "./engines/descriptor.ts";
import { type Engine, forEachEngine, run, type Value } from "./engines.ts";
import { decimalType, describedColumn, schemaOf, tableQuery } from "./fixtures.ts";

/**
 * Times kept as numbers of seconds or milliseconds since 1970: a number no
 * calendar reaches is missing rather than fail the question, and a number
 * with a fraction is found by every comparison with the time it is shown as.
 */

const UTC = { reportTimeZone: "UTC", sourceTimeZone: "UTC" } as const;

const relation = (engine: Engine, name: string, columns: ColumnInfo[]): RelationInfo => ({
  schema: schemaOf(engine.id),
  name,
  displayName: name,
  columns: [describedColumn("id", "integer", engine.descriptor.types.integer), ...columns],
});

async function ask(engine: Engine, table: RelationInfo, ...stages: Stage[]): Promise<Value[][]> {
  const resolved = resolve(tableQuery(engine.id, table.name, ...stages), metadataFrom([table]));
  expect(resolved.diagnostics.filter(({ severity }) => severity === "error")).toEqual([]);
  const { request, decoding } = compile(resolved, engine.dialect, { ...UTC, weekStart: 1 });
  return run(engine, request, decoding, UTC);
}

const byId = { orderBy: [{ by: col("id"), direction: "asc" as const }] };

/** A year a constant names has four digits. */
const NAMED = [Date.parse("0001-01-01T00:00:00Z"), Date.parse("9999-12-31T23:59:59.999Z")] as const;
const constant = (at: number) => lit(new Date(at).toISOString(), "datetime");

const OPERATORS: [string, (shown: number, at: number) => boolean][] = [
  ["=", (shown, at) => shown === at],
  ["!=", (shown, at) => shown !== at],
  ["<", (shown, at) => shown < at],
  ["<=", (shown, at) => shown <= at],
  [">", (shown, at) => shown > at],
  [">=", (shown, at) => shown >= at],
  ["in", (shown, at) => shown === at],
];

/** The ids a filter keeps, smallest first. */
const idsWhere = async (engine: Engine, table: RelationInfo, filter: Expr): Promise<string> =>
  (await ask(engine, table, { filters: [filter], fields: [col("id")], ...byId })).flat().join();

const BASES = { int: "integer", decimal: "decimal", float: "float" } as const;

forEachEngine(({ engines, descriptor, it }) => {
  it("shows a number past the engine's times as missing, never as another time or a failure", async () => {
    const [first, last] = descriptor.countedTimes;
    for (const engine of engines) {
      for (const storage of ["epoch-seconds", "epoch-ms"] as const) {
        const perSecond = storage === "epoch-seconds" ? 1 : 1000;
        // Every number type at both of its ends, and at the first and last time there is with the
        // first past each. A second past, where the type may round a millisecond away.
        const columns = descriptor.numberTypes.map(({ sql, kind, min, max, wide }, index) => {
          const past = kind === "int" && perSecond === 1000 ? 1 : perSecond;
          const [low, high] = [
            Math.ceil((first / 1000) * perSecond),
            Math.floor((last / 1000) * perSecond),
          ];
          const ends = [low, low - past, high, high + past, 0].filter(
            (end) => end >= Number(min) && end <= Number(max),
          );
          return {
            name: `n${index}`,
            type: sql,
            kind,
            max,
            wide,
            values: [min, max, ...ends.map(String)],
          };
        });
        const name = `counted_ends_${perSecond}`;
        const table = relation(
          engine,
          name,
          columns.map(({ name, type, kind }) => describedColumn(name, BASES[kind], type, storage)),
        );
        await engine.create(
          name,
          [
            ["id", descriptor.types.integer],
            ...columns.map(({ name, type }): [string, string] => [name, type]),
          ],
          Array.from({ length: 7 }, (_, row) => [
            row,
            ...columns.map(({ kind, values }): SqlParam => {
              const value = values[row] ?? null;
              // A double's own number, as its driver binds it.
              return value !== null && kind === "float" ? Number(value) : value;
            }),
          ]),
        );
        const fields = columns.map(({ name }) => col(name));
        const rows = await ask(engine, table, { fields, ...byId });
        const wrong: unknown[] = [];
        for (const [index, { name, type, max, wide, values }] of columns.entries()) {
          const of = { type, storage };
          const shown = rows.map((row) => (row[index] ?? null) as number | null);
          values.forEach((value, row) => {
            const count = max === FLOAT32 ? Math.fround(Number(value)) : Number(value);
            const at = Math.floor((count * 1000) / perSecond);
            const right = at >= first && at <= last ? at : null;
            if (shown[row] !== right) wrong.push({ ...of, value, right, got: shown[row] });
          });
          // A dialect may refuse to compute with a wider number, and an engine to compare it.
          if (wide) continue;
          // What is shown is what a filter on the column finds, and what an order puts last.
          const named = shown.filter(
            (at): at is number => at !== null && at >= NAMED[0] && at <= NAMED[1],
          );
          const filters: [string, Expr, (at: number | null) => boolean][] = [
            ["is-null", call("is-null", [col(name)]), (at) => at === null],
            ["not-null", call("not-null", [col(name)]), (at) => at !== null],
            ...[Math.min(...named), Math.max(...named)].flatMap((edge) =>
              OPERATORS.filter(([operator]) => operator !== "!=").map(
                ([operator, holds]): (typeof filters)[number] => [
                  `${operator} ${edge}`,
                  call(operator, [col(name), constant(edge)]),
                  (at) => at !== null && holds(at, edge),
                ],
              ),
            ),
          ];
          for (const [label, filter, holds] of filters) {
            const ids = shown.flatMap((at, id) => (holds(at) ? [id] : [])).join();
            const found = await idsWhere(engine, table, filter).catch(String);
            if (found !== ids) wrong.push({ ...of, label, ids, found });
          }
          const order = { orderBy: [{ by: col(name), direction: "asc" as const }] };
          const sorted = (await ask(engine, table, { fields: [col(name)], ...order })).flat();
          const inOrder = [...shown].sort(
            (a, b) => (a ?? Number.MAX_VALUE) - (b ?? Number.MAX_VALUE),
          );
          if (sorted.join() !== inOrder.join()) wrong.push({ ...of, sorted, inOrder });
        }
        expect({ engine: engine.name, wrong }).toEqual({ engine: engine.name, wrong: [] });
      }
    }
  });

  /**
   * Seconds with a fraction: inside a millisecond, at its start, a step
   * before the next, and half a microsecond off one; after 1970 and before;
   * and the last millisecond of year 9999, which many tables have for "never".
   */
  const SECONDS = [
    "1700000000.123456",
    "1700000000.123",
    "1700000000.122999",
    "1700000000.1239999",
    "0.0009999",
    "0.0009999996",
    "0.0000005",
    "0",
    "-0.0000004",
    "-0.0000005",
    "-0.0005",
    "-0.001",
    "-1.0004",
    "253402300799.999",
    "253402300799.9999",
  ];
  const COLUMNS: { name: string; storage: TemporalStorage; decimal: boolean }[] = [
    { name: "seconds_decimal", storage: "epoch-seconds", decimal: true },
    { name: "seconds_double", storage: "epoch-seconds", decimal: false },
    { name: "ms_decimal", storage: "epoch-ms", decimal: true },
    { name: "ms_double", storage: "epoch-ms", decimal: false },
  ];

  it("finds a number with a fraction by the time it is shown as, whatever compares them", async () => {
    for (const engine of engines) {
      const typeOf = (decimal: boolean) =>
        decimal ? decimalType(descriptor, 28, 12) : descriptor.types.double;
      await engine.create(
        "counted_fractions",
        [
          ["id", descriptor.types.integer],
          ...COLUMNS.map(({ name, decimal }): [string, string] => [name, typeOf(decimal)]),
        ],
        SECONDS.map((seconds, id) => [
          id,
          ...COLUMNS.map(({ storage, decimal }): SqlParam => {
            const count = storage === "epoch-ms" ? thousandfold(seconds) : seconds;
            return decimal && typeOf(true) !== descriptor.types.double ? count : Number(count);
          }),
        ]),
      );
      for (const { name, storage, decimal } of COLUMNS) {
        for (const known of [true, false]) {
          const type = known ? typeOf(decimal) : null;
          const base = typeOf(decimal) === descriptor.types.double ? "float" : "decimal";
          const table = relation(engine, "counted_fractions", [
            describedColumn(name, base, type, storage),
          ]);
          const shown = (await ask(engine, table, { fields: [col(name)], ...byId })).map(
            ([at]) => at as number,
          );
          // The millisecond each falls in, or the next where less than a microsecond is left of it.
          expect(shown.slice(0, 3)).toEqual([1700000000123, 1700000000123, 1700000000122]);
          // The double nearest this one lies before it.
          if (base === "decimal") expect(shown.slice(-2)).toEqual([NAMED[1], NAMED[1]]);
          const conditions = OPERATORS.flatMap(([operator, holds]) =>
            [...new Set(shown)].map((at) => ({
              label: `${operator} ${at}`,
              expr: call(operator, [col(name), constant(at)]),
              ids: shown.flatMap((each, id) => (holds(each, at) ? [id] : [])).join(),
            })),
          );
          const of = { engine: engine.name, name, known };
          const wrong: unknown[] = [];
          for (const { label, expr, ids } of conditions) {
            const found = await idsWhere(engine, table, expr).catch(String);
            if (found !== ids) wrong.push({ label, found, ids });
          }
          expect({ ...of, wrong }).toEqual({ ...of, wrong: [] });
          // On the column of a step before, asked as one question.
          const rows = await ask(
            engine,
            table,
            { fields: [col("id"), col(name)], limit: 1000 },
            {
              custom: conditions.map(({ expr }, index) => ({
                name: `c${index}`,
                expr: call("case", [expr, lit(1), lit(0)]),
              })),
              fields: conditions.map((_, index) => ({ type: "custom", name: `c${index}` })),
              ...byId,
            },
          );
          const passed = conditions.flatMap(({ label, ids }, index) => {
            const found = rows.flatMap((row, id) => (row[index] === 1 ? [id] : [])).join();
            return found === ids ? [] : [{ label, found, ids }];
          });
          expect({ ...of, passed }).toEqual({ ...of, passed: [] });
        }
      }
    }
  });
});

/** A decimal written a thousand times as large, digit for digit. */
function thousandfold(text: string): string {
  const [whole = "", places = ""] = text.replace("-", "").split(".");
  const moved = `${whole}${places.slice(0, 3).padEnd(3, "0")}`.replace(/^0+(?=\d)/, "");
  return `${text.startsWith("-") ? "-" : ""}${moved}${places.length > 3 ? `.${places.slice(3)}` : ""}`;
}
