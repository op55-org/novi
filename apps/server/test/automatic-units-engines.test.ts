import { PGlite } from "@electric-sql/pglite";
import {
  AUTOMATIC_UNIT,
  bucketEnd,
  call,
  col,
  lit,
  metadataFrom,
  parseTime,
  type QueryColumn,
  runRoutes,
  type StructuredQuery,
} from "@novi/core";
import { drills, outputColumns, resolve, resolveRelativeTimes, withUnitsTaken } from "@novi/query";
import { compile, postgres } from "@novi/sql";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildCombinedWorld, type CombinedWorld, rowsOf } from "./support/combined-world.ts";
import { runResult } from "./support/sample-world.ts";

/**
 * A grouping by time that leaves its unit to Novi, on each embedded engine:
 * SQLite and DuckDB through the whole pipeline, PGlite by the statement the
 * pipeline would compile. Each bucket of an answer, clicked, gives exactly
 * the rows it counts, on the night New York's clocks go back among them.
 */

const NEW_YORK = "America/New_York";
/** Five visits on Sunday November 3, 2024 in New York, two of them in its 01:00 hours, and one a week later. */
const VISITS = [
  "2024-11-03 04:30:00",
  "2024-11-03 05:15:00",
  "2024-11-03 06:45:00",
  "2024-11-03 07:10:00",
  "2024-11-03 20:00:00",
  "2024-11-10 12:00:00",
];
const values = (zone: string) =>
  VISITS.map((time, index) => `(${index + 1}, '${time}${zone}')`).join(", ");
const instant = (text: string) => Date.parse(`${text}:00Z`);

interface Answer {
  columns: QueryColumn[];
  rows: unknown[][];
}
interface Engine {
  source: StructuredQuery;
  run(query: StructuredQuery): Promise<Answer>;
}

let world: CombinedWorld;
let pglite: PGlite;
beforeAll(async () => {
  world = await buildCombinedWorld({
    shopSql: `CREATE TABLE visits (id INTEGER PRIMARY KEY, seen_at DATETIME NOT NULL); INSERT INTO visits VALUES ${values("")};`,
    ledgerSql: `CREATE TABLE visits (id BIGINT, seen_at TIMESTAMPTZ); INSERT INTO visits VALUES ${values("+00")};`,
  });
  pglite = await PGlite.create();
  await pglite.exec(
    `CREATE TABLE visits (id integer, seen_at timestamptz); INSERT INTO visits VALUES ${values("+00")};`,
  );
}, 120_000);
afterAll(async () => {
  await pglite?.close();
  await world?.stop();
});

/** The table as the query library knows it, for a question on `source`. */
const metadataOf = ({ source }: StructuredQuery) => {
  if (source.type !== "table") throw new Error("The visits are a table.");
  const column = (name: string, baseType: "integer" | "datetime", databaseType: string | null) => ({
    name,
    displayName: name === "id" ? "ID" : "Seen at",
    baseType,
    databaseType,
    semanticType: null,
    temporalStorage: baseType === "datetime" ? ("instant" as const) : null,
    primaryKey: name === "id",
    foreignKey: null,
    visibility: "visible" as const,
    display: null,
    fingerprint: null,
  });
  return metadataFrom([
    {
      schema: source.schema,
      name: source.table,
      displayName: "Visits",
      columns: [
        column("id", "integer", null),
        column("seen_at", "datetime", "timestamp with time zone"),
      ],
    },
  ]);
};

const throughPipeline = (name: "shop" | "ledger"): Engine => ({
  source: world.table(name, "visits"),
  run: async (query) => {
    const result = await runResult(world.clients.admin, runRoutes.adHoc, { body: { query } });
    return { columns: result.columns, rows: rowsOf(result) };
  },
});

const onPglite = (): Engine => {
  const source: StructuredQuery = {
    ...world.table("shop", "visits"),
    source: { type: "table", schema: null, table: "visits" },
  };
  const metadata = metadataOf(source);
  return {
    source,
    run: async (query) => {
      const calendar = { timeZone: NEW_YORK, weekStart: 1 } as const;
      const taken = withUnitsTaken(resolve(query, metadata, calendar));
      const prepared = resolveRelativeTimes(taken, Date.now(), NEW_YORK, 1);
      const resolved = resolve(prepared, metadata, calendar);
      expect(resolved.diagnostics).toEqual([]);
      const compiled = compile(resolved, postgres, {
        reportTimeZone: NEW_YORK,
        weekStart: 1,
        maxRows: 1000,
      });
      const { rows } = await pglite.query<unknown[]>(
        compiled.request.text,
        compiled.request.params as unknown[],
        { rowMode: "array" },
      );
      // As the pipeline reads them back: a bucket is what the report's clock reads at its start.
      const plain = (value: unknown, index: number) => {
        if (compiled.columns[index]?.baseType !== "datetime") return Number(value);
        const time = value instanceof Date ? value : new Date(String(value));
        return compiled.decoding[index]?.time === "report-local"
          ? parseTime(time.toISOString().slice(0, -1), NEW_YORK)
          : time.getTime();
      };
      return { columns: outputColumns(resolved), rows: rows.map((row) => row.map(plain)) };
    },
  };
};

describe.each([
  ["SQLite", () => throughPipeline("shop")],
  ["DuckDB", () => throughPipeline("ledger")],
  ["PGlite", onPglite],
])("an automatic grouping on %s", (_, engineOf) => {
  const over = (engine: Engine, from: string, to: string): StructuredQuery => ({
    ...engine.source,
    options: { timeZone: NEW_YORK },
    stages: [
      {
        filters: [call("time-range", [col("seen_at"), lit(from, "date"), lit(to, "date")])],
        breakouts: [
          { name: "when", expr: call("time-bucket", [col("seen_at")], { unit: "auto" }) },
        ],
        aggregations: [{ name: "count", expr: call("count", []) }],
      },
    ],
  });

  /** For each bucket of the answer, how many rows its click shows. */
  async function clicked(engine: Engine, query: StructuredQuery, answer: Answer) {
    const unit = answer.columns[0]?.unit;
    if (unit === undefined) throw new Error("The answer says no unit.");
    const found: [number, number][] = [];
    for (const [start] of answer.rows) {
      const from = Number(start);
      const [underlying] = drills(
        query,
        [{ column: "when", from, to: bucketEnd(from, unit, NEW_YORK) }],
        metadataOf(query),
        { timeZone: NEW_YORK, answer: answer.columns },
      ).filter((drill) => drill.kind === "underlying");
      if (!underlying?.query) throw new Error("The bucket offers no rows.");
      found.push([from, (await engine.run(underlying.query)).rows.length]);
    }
    return found;
  }

  it("cuts one day into its hours, the hour the clock shows twice as one, each click its rows", async () => {
    const engine = engineOf();
    const query = over(engine, "2024-11-03", "2024-11-04");
    const answer = await engine.run(query);
    expect(answer.columns[0]).toMatchObject({ unit: "hour", displayName: "Seen at: Hour" });
    const hours = [
      [instant("2024-11-03T04:00"), 1],
      [instant("2024-11-03T05:00"), 2],
      [instant("2024-11-03T07:00"), 1],
      [instant("2024-11-03T20:00"), 1],
    ];
    expect(answer.rows).toEqual(hours);
    expect(await clicked(engine, query, answer)).toEqual(hours);
  });

  it("cuts eight days into days, and a day zoomed into takes hours by itself", async () => {
    const engine = engineOf();
    const query = over(engine, "2024-11-03", "2024-11-11");
    const answer = await engine.run(query);
    expect(answer.columns[0]).toMatchObject({ unit: "day", displayName: "Seen at: Day" });
    const days = [
      [instant("2024-11-03T04:00"), 5],
      [instant("2024-11-10T05:00"), 1],
    ];
    expect(answer.rows).toEqual(days);
    expect(await clicked(engine, query, answer)).toEqual(days);

    const from = instant("2024-11-03T04:00");
    const zoom = drills(
      query,
      [{ column: "when", from, to: bucketEnd(from, "day", NEW_YORK) }],
      metadataOf(query),
      { timeZone: NEW_YORK, answer: answer.columns },
    ).find((drill) => drill.kind === "zoom");
    expect(zoom?.label).toBe("See this day by hour");
    expect(zoom?.query?.stages[0]?.breakouts?.[0]?.expr).toEqual(
      call("time-bucket", [col("seen_at")], { unit: AUTOMATIC_UNIT }),
    );
    const zoomed = await engine.run(zoom?.query as StructuredQuery);
    expect(zoomed.columns[0]?.unit).toBe("hour");
    expect(zoomed.rows.reduce((sum, row) => sum + Number(row[1]), 0)).toBe(5);
  });
});
