import type { ColumnInfo, Expr, RelationInfo, Stage, TemporalStorage } from "@novi/core";
import { call, col, lit, metadataFrom, RESULT_READERS } from "@novi/core";
import { resolve } from "@novi/query";
import { expect } from "vitest";
import { compile, type SqlParam } from "../src/index.ts";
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

/** Milliseconds since 1970 that every engine's times hold: the years 1900 to 2261. */
const HELD_BY_ALL = [Date.UTC(1900, 0, 1), Date.UTC(2262, 0, 1) - 1] as const;

const YEAR_9999 = Date.parse("9999-12-31T23:59:59.999Z");

/** The first and last second of years 1 to 9999 and of a result's calendar, each with the one past it. */
const EDGES = [
  -62_135_596_800, -62_135_596_801, 253_402_300_799, 253_402_300_800, 8_640_000_000_000,
  8_640_000_000_001, -8_640_000_000_000, -8_640_000_000_001,
];

forEachEngine(({ engines, descriptor, it }) => {
  it("shows a number of seconds or milliseconds past the calendar as missing, never as another time", async () => {
    const wide = descriptor.numberTypes.find(
      ({ max }) => BigInt(max.split(".")[0] ?? 0) > 2n ** 60n,
    );
    for (const engine of engines) {
      // Every number type at both of its ends, and a wide one at the calendars' ends.
      const kinds = (["epoch-seconds", "epoch-ms"] as const).map((storage) => {
        const perSecond = storage === "epoch-seconds" ? 1 : 1000;
        const columns = [
          ...descriptor.numberTypes.map(({ sql, min, max }) => ({ type: sql, values: [min, max] })),
          ...(wide === undefined
            ? []
            : EDGES.map((edge) => ({ type: wide.sql, values: [String(edge * perSecond), "0"] }))),
        ].map((each, index) => ({ ...each, name: `n${index}` }));
        return { storage, perSecond, columns };
      });
      for (const { storage, perSecond, columns } of kinds) {
        const name = `counted_ends_${perSecond}`;
        await engine.create(
          name,
          [
            ["id", descriptor.types.integer],
            ...columns.map(({ name, type }): [string, string] => [name, type]),
          ],
          [0, 1].map((row) => [
            row,
            ...columns.map(
              ({ type, values }): SqlParam =>
                // A double's own number, as its driver binds it.
                /float|real|double/i.test(type) ? Number(values[row]) : (values[row] as string),
            ),
          ]),
        );
        const table = relation(
          engine,
          name,
          columns.map(({ name, type }) => describedColumn(name, "datetime", type, storage)),
        );
        const rows = await ask(engine, table, {
          fields: columns.map(({ name }) => col(name)),
          ...byId,
        });
        // What is shown as missing is what "is missing" finds.
        const missing = await ask(engine, table, {
          custom: columns.map(({ name }) => ({
            name: `m_${name}`,
            expr: call("case", [call("is-null", [col(name)]), lit(1), lit(0)]),
          })),
          fields: columns.map(({ name }) => ({ type: "custom", name: `m_${name}` })),
          ...byId,
        });
        const wrong = columns.flatMap(({ name, type, values }, index) =>
          values.flatMap((value, row) => {
            const at = Math.floor((Number(value) * 1000) / perSecond);
            const got = rows[row]?.[index] ?? null;
            const held = at >= HELD_BY_ALL[0] && at <= HELD_BY_ALL[1];
            // The parser PostgreSQL's test driver brings reads no year of five digits or before 1.
            const unparsed = Number.isNaN(got) && (at < Date.parse("0001-01-01") || at > YEAR_9999);
            const right =
              got === null
                ? !held
                : unparsed || (got === at && Math.abs(at) <= RESULT_READERS.EPOCH_LIMIT);
            const blank = missing[row]?.[index] === 1;
            return right && blank === (got === null)
              ? []
              : [{ name, type, storage, value, got, blank }];
          }),
        );
        expect({ engine: engine.name, wrong }).toEqual({ engine: engine.name, wrong: [] });
      }
    }
  });

  /**
   * Seconds with a fraction: inside a millisecond, at its start, a step
   * before the next, and half a microsecond off one; after 1970 and before.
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
  ];
  const COLUMNS: { name: string; storage: TemporalStorage; decimal: boolean }[] = [
    { name: "seconds_decimal", storage: "epoch-seconds", decimal: true },
    { name: "seconds_double", storage: "epoch-seconds", decimal: false },
    { name: "ms_decimal", storage: "epoch-ms", decimal: true },
    { name: "ms_double", storage: "epoch-ms", decimal: false },
  ];
  const OPERATORS: [string, (shown: number, at: number) => boolean][] = [
    ["=", (shown, at) => shown === at],
    ["!=", (shown, at) => shown !== at],
    ["<", (shown, at) => shown < at],
    ["<=", (shown, at) => shown <= at],
    [">", (shown, at) => shown > at],
    [">=", (shown, at) => shown >= at],
    ["in", (shown, at) => shown === at],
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
          const table = relation(engine, "counted_fractions", [
            describedColumn(name, "datetime", type, storage),
          ]);
          const shown = (await ask(engine, table, { fields: [col(name)], ...byId })).map(
            ([at]) => at as number,
          );
          // The millisecond each falls in, or the next where less than a microsecond is left of it.
          expect(shown.slice(0, 3)).toEqual([1700000000123, 1700000000123, 1700000000122]);
          const times = [...new Set(shown)];
          const conditions = OPERATORS.flatMap(([operator, holds]) =>
            times.map((at) => ({
              label: `${operator} ${at}`,
              expr: call(operator, [col(name), lit(new Date(at).toISOString(), "datetime")]),
              ids: shown.flatMap((each, id) => (holds(each, at) ? [id] : [])),
            })),
          );
          // On the table's column, and on the column of a step before.
          for (const before of [[], [{ fields: [col("id"), col(name)], limit: 1000 }]]) {
            const custom = (expr: Expr) => call("case", [expr, lit(1), lit(0)]);
            const rows = await ask(engine, table, ...before, {
              custom: conditions.map(({ expr }, index) => ({
                name: `c${index}`,
                expr: custom(expr),
              })),
              fields: conditions.map((_, index) => ({ type: "custom", name: `c${index}` })),
              ...byId,
            });
            const wrong = conditions.flatMap(({ label, ids }, index) => {
              const found = rows.flatMap((row, id) => (row[index] === 1 ? [id] : []));
              return found.join() === ids.join() ? [] : [{ label, found, ids }];
            });
            const of = { engine: engine.name, name, known, nested: before.length > 0 };
            expect({ ...of, wrong }).toEqual({ ...of, wrong: [] });
          }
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
