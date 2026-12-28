import type { ColumnInfo, Expr, RelationInfo, StructuredQuery, TemporalStorage } from "@novi/core";
import { call, col, lit, metadataFrom, parseTime } from "@novi/core";
import { outputColumns, resolve } from "@novi/query";
import { beforeAll, expect, it } from "vitest";
import { compile } from "../src/index.ts";
import { type FineTime, isLacking, type Lacking } from "./engines/descriptor.ts";
import { type Engine, forEachEngine, run } from "./engines.ts";
import { DATASOURCE, describedColumn, schemaOf } from "./fixtures.ts";

/**
 * A time stored finer than the millisecond is carried cut to the
 * millisecond (`parseTime`), so a person is shown, and filters on, the
 * millisecond it falls in. A filter comparing the column with a shown time
 * compares that millisecond: `=` selects every row shown at it, and `<=`,
 * `<`, `>`, `>=` divide the rows where the shown times do; for instants and
 * for wall-clock readings alike. The column is `time`, the one name
 * InfluxDB gives its nanoseconds.
 */

const SHOWN = "2026-01-20T15:00:00.123Z";
/** Each row's instant, to the microsecond: in the shown millisecond, at its start, after, and before. */
const ROWS: [number, string][] = [
  [1, "2026-01-20T15:00:00.123756Z"],
  [2, "2026-01-20T15:00:00.123000Z"],
  [3, "2026-01-20T15:00:00.124000Z"],
  [4, "2026-01-20T15:00:00.122999Z"],
];

/** The rows each comparison with the shown time keeps. */
const EXPECTED: [string, number[]][] = [
  ["=", [1, 2]],
  ["<=", [1, 2, 4]],
  ["<", [4]],
  [">", [3]],
  [">=", [1, 2, 3]],
];

const info = (
  name: string,
  baseType: ColumnInfo["baseType"],
  type: string,
  storage: TemporalStorage | null = null,
): ColumnInfo => describedColumn(name, baseType, type, storage, false);

/**
 * Whether the metadata names the time's type as the driver reports it, or
 * holds no type for it; or the filter is on a question built on the table's.
 */
type Named = "named" | "unknown" | "nested";

function relation(engine: Engine, table: string, fine: FineTime, named: Named): RelationInfo {
  return {
    schema: schemaOf(engine.id),
    name: table,
    displayName: table,
    columns: [
      info("id", "integer", engine.descriptor.types.integer),
      {
        ...info("time", "datetime", fine.type, fine.storage),
        ...(named === "unknown" ? { databaseType: null } : {}),
      },
    ],
  };
}

/** The ids `filter` keeps, smallest first; on UTC's clock, so a reading names the instant it does there. */
async function idsWhere(
  engine: Engine,
  table: string,
  fine: FineTime,
  named: Named,
  filter: Expr,
): Promise<number[]> {
  const schema = schemaOf(engine.id);
  const stage = {
    filters: [filter],
    fields: [col("id")],
    orderBy: [{ by: col("id"), direction: "asc" as const }],
  };
  const tables = [relation(engine, table, fine, named)];
  const inner = resolve(
    {
      type: "structured",
      version: 1,
      datasourceId: DATASOURCE,
      source: { type: "table", schema, table },
      stages: [{}],
    },
    metadataFrom(tables),
  );
  const nested = named === "nested";
  const query: StructuredQuery = {
    type: "structured",
    version: 1,
    datasourceId: DATASOURCE,
    source: nested ? { type: "question", questionId: "q" } : { type: "table", schema, table },
    stages: [stage],
  };
  const resolved = resolve(
    query,
    metadataFrom(tables, { q: { name: "Times", columns: outputColumns(inner) } }),
  );
  expect(resolved.diagnostics).toEqual([]);
  const compiled = compile(resolved, engine.dialect, {
    reportTimeZone: "UTC",
    sourceTimeZone: "UTC",
    weekStart: 1,
    ...(nested ? { questions: { q: { type: "structured" as const, resolved: inner } } } : {}),
  });
  const rows = await run(engine, compiled.request, compiled.decoding, {
    reportTimeZone: "UTC",
    sourceTimeZone: "UTC",
  });
  return rows.map((row) => Number(row[0]));
}

it("cuts a time finer than the millisecond to it", () => {
  expect(parseTime(ROWS[0]?.[1] ?? "", "UTC")).toBe(Date.parse(SHOWN));
});

forEachEngine(({ engines, descriptor, it }) => {
  const kinds: [string, string, FineTime | Lacking][] = [
    ["an instant", "fine_instants", descriptor.fineInstant],
    ["a wall-clock reading", "fine_readings", descriptor.fineLocal],
  ];

  beforeAll(async () => {
    for (const engine of engines) {
      for (const [, table, fine] of kinds) {
        if (isLacking(fine)) continue;
        await engine.create(
          table,
          [
            ["id", engine.descriptor.types.integer],
            ["time", fine.type],
          ],
          ROWS.map(([id, at]) => [id, fine.value(at)]),
        );
      }
    }
  });

  for (const [kind, table, fine] of kinds) {
    // "Never" in many tables; no constant names the millisecond or the day after it.
    it(`compares ${kind} finer than the millisecond with the last time of year 9999`, async (context) => {
      if (isLacking(fine)) {
        context.skip(fine.lacking);
        return;
      }
      for (const engine of engines) {
        for (const last of [
          lit("9999-12-31T23:59:59.999Z", "datetime"),
          lit("9999-12-31", "date"),
        ]) {
          const kept: Record<string, number[]> = {};
          for (const operator of ["=", "<=", ">"]) {
            const filter = call(operator, [col("time"), last]);
            kept[operator] = await idsWhere(engine, table, fine, "named", filter);
          }
          expect(kept, engine.name).toEqual({ "=": [], "<=": [1, 2, 3, 4], ">": [] });
        }
      }
    });

    for (const [operator, ids] of EXPECTED) {
      it(`compares ${kind} finer than the millisecond with a shown time by its millisecond: ${operator}`, async (context) => {
        if (isLacking(fine)) {
          context.skip(fine.lacking);
          return;
        }
        for (const engine of engines) {
          const filter = call(operator, [col("time"), lit(SHOWN, "datetime")]);
          expect(await idsWhere(engine, table, fine, "named", filter), engine.name).toEqual(ids);
        }
      });

      // The other operators are these two moved by a millisecond, however the column's type is known.
      if (operator !== "=" && operator !== "<") continue;

      // Where the dialect tells times finer than milliseconds by their type, a type it was not told may be one.
      it(`compares ${kind} of a type not known by its millisecond: ${operator}`, async (context) => {
        if (isLacking(fine)) {
          context.skip(fine.lacking);
          return;
        }
        for (const engine of engines) {
          if (engine.dialect.time.finerThanMilliseconds === null) {
            context.skip(`${engine.name} has no time finer than the millisecond to tell`);
            return;
          }
          const filter = call(operator, [col("time"), lit(SHOWN, "datetime")]);
          expect(await idsWhere(engine, table, fine, "unknown", filter), engine.name).toEqual(ids);
        }
      });

      it(`compares ${kind} of a question built on a question by its millisecond: ${operator}`, async (context) => {
        if (isLacking(fine)) {
          context.skip(fine.lacking);
          return;
        }
        for (const engine of engines) {
          const filter = call(operator, [col("time"), lit(SHOWN, "datetime")]);
          expect(await idsWhere(engine, table, fine, "nested", filter), engine.name).toEqual(ids);
        }
      });
    }
  }
});
