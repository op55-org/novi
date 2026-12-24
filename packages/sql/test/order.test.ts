import type { ColumnInfo, RelationInfo, StructuredQuery } from "@novi/core";
import { call, col, lit, metadataFrom } from "@novi/core";
import { resolve } from "@novi/query";
import { beforeAll, describe, expect } from "vitest";
import { compile } from "../src/index.ts";
import { type EngineDescriptor, storedNonFinite } from "./engines/descriptor.ts";
import { type Engine, expectAgreed, forEachEngine, run, tidy, type Value } from "./engines.ts";
import { DATASOURCE, schemaOf } from "./fixtures.ts";
import { limitsWhole, limitText } from "./row-limit.ts";

/**
 * Which rows a limit takes. Where a stage is sorted, the order is complete
 * where the stage can tell its rows apart: rows that tie on what the
 * person sorted by are told apart by the groupings, the table's key, or
 * the groupings of the summary the stage reads, missing values last; each
 * such question runs twice on every engine and gives the same rows. A
 * stage with no order takes some rows (`ResolvedStage.someRows`): in the
 * order its engine reads the table in for nothing (`Dialect.freeOrder`),
 * where it has one, else in none. Rows are written in the reverse of the
 * key's order, so an engine that returns them as it found them, or as it
 * hashed them, picks other rows.
 */

const column = (
  name: string,
  baseType: ColumnInfo["baseType"],
  primaryKey = false,
): ColumnInfo => ({
  name,
  displayName: name,
  baseType,
  databaseType: null,
  semanticType: null,
  temporalStorage: baseType === "date" ? "date" : null,
  primaryKey,
  foreignKey: null,
  visibility: "visible",
  display: null,
  fingerprint: null,
});

/**
 * `keyed`: rows told apart by `id`. `loose`: no key, and rows that differ
 * only in `w`. `doubles`: kept in the order of the double `x`, its key
 * and sort key. `dated`: no key, two rows a day in each of eighteen months.
 */
const relationsFor = ({ id: engine, differences }: EngineDescriptor): RelationInfo[] => [
  {
    schema: schemaOf(engine),
    name: "keyed",
    displayName: "Keyed",
    columns: [column("id", "integer", true), column("status", "string"), column("v", "integer")],
  },
  {
    schema: schemaOf(engine),
    name: "loose",
    displayName: "Loose",
    columns: [column("v", "integer"), column("w", "string")],
  },
  {
    schema: schemaOf(engine),
    name: "doubles",
    displayName: "Doubles",
    // Where the engine's tables have no key (`Differences.keyless`), the sort key alone.
    columns: [column("x", "float", differences.keyless === undefined), column("v", "integer")],
    sortKey: ["x"],
  },
  {
    schema: schemaOf(engine),
    name: "dated",
    displayName: "Dated",
    columns: [column("d", "date"), column("v", "integer")],
  },
];

/** The finite doubles of `doubles`, then one missing; each engine adds the infinities it stores. */
const DOUBLES: [number | null, number][] = [3.5, -1, 2, 10, 0, -0.5, null].map((x, v) => [x, v]);

/** The values that are not finite an engine stores in a double, as its SQL writes them. */
const unbounded = (engine: Engine): string[] => storedNonFinite(engine.descriptor);

// Statuses z, m, and a once each, b five times: the least frequent tie three ways.
const KEYED: [number, string, number][] = [
  [10, "z", 1],
  [9, "m", 1],
  [8, "b", 1],
  [7, "b", 1],
  [6, "a", 1],
  [5, "b", 1],
  [4, "b", 1],
  [3, "b", 2],
  [2, "b", 1],
  [1, "b", 1],
].map(([id, status, v]) => [id as number, status as string, v as number]);
const LOOSE: [number, string | null][] = [
  [1, null],
  [1, "c"],
  [1, "b"],
  [2, "a"],
  [1, "a"],
];

/** Two rows in each month from January 2024 to June 2025, the latest first. */
const DATED: [string, number][] = Array.from({ length: 18 }, (_, month) => {
  const day = new Date(Date.UTC(2024, month, 15)).toISOString().slice(0, 10);
  return [
    [day, month],
    [day, month + 100],
  ] as [string, number][];
})
  .flat()
  .reverse();

forEachEngine(({ engines, it }) => {
  beforeAll(async () => {
    for (const engine of engines) {
      const types = engine.descriptor.types;
      await engine.create(
        "keyed",
        [
          ["id", types.integer],
          ["status", types.text],
          ["v", types.integer],
        ],
        KEYED,
      );
      await engine.create(
        "loose",
        [
          ["v", types.integer],
          ["w", types.text],
        ],
        LOOSE,
      );
      await engine.create(
        "doubles",
        [
          ["x", types.double],
          ["v", types.integer],
        ],
        DOUBLES,
      );
      await engine.create(
        "dated",
        [
          ["d", types.date],
          ["v", types.integer],
        ],
        DATED,
      );
      const name = schemaOf(engine.id) === null ? "doubles" : `${schemaOf(engine.id)}.doubles`;
      for (const [index, value] of unbounded(engine).entries()) {
        await engine.raw(`INSERT INTO ${name} VALUES (${value}, ${100 + index})`, []);
      }
    }
  });

  /** Each engine's rows, twice, checked to be the same both times and on every engine. */
  async function twiceEverywhere(
    table: "keyed" | "loose" | "dated",
    stages: StructuredQuery["stages"],
  ): Promise<Value[][]> {
    const found: { engine: string; rows: Value[][] }[] = [];
    for (const engine of engines) {
      const query: StructuredQuery = {
        type: "structured",
        version: 1,
        datasourceId: DATASOURCE,
        source: { type: "table", schema: schemaOf(engine.id), table },
        stages,
      };
      const resolved = resolve(query, metadataFrom(relationsFor(engine.descriptor)));
      expect(resolved.diagnostics).toEqual([]);
      const settings = { reportTimeZone: "UTC", sourceTimeZone: "UTC", weekStart: 1 as const };
      const compiled = compile(resolved, engine.dialect, { ...settings, maxRows: 2000 });
      for (let time = 0; time < 2; time++) {
        const rows = tidy(await run(engine, compiled.request, compiled.decoding, settings));
        found.push({ engine: engine.name, rows });
      }
    }
    const first = found[0]?.rows ?? [];
    for (const each of found) expect(each).toEqual({ engine: each.engine, rows: first });
    if (engines[0] !== undefined) expectAgreed(engines[0], first, JSON.stringify([table, stages]));
    return first;
  }

  /** One engine's statement and rows for a question on `table`, the rows as the engine gave them. */
  async function on(
    engine: Engine,
    table: "keyed" | "loose" | "doubles",
    stages: StructuredQuery["stages"],
  ): Promise<{ text: string; rows: Value[][] }> {
    const query: StructuredQuery = {
      type: "structured",
      version: 1,
      datasourceId: DATASOURCE,
      source: { type: "table", schema: schemaOf(engine.id), table },
      stages,
    };
    const resolved = resolve(query, metadataFrom(relationsFor(engine.descriptor)));
    expect(resolved.diagnostics).toEqual([]);
    const settings = { reportTimeZone: "UTC", sourceTimeZone: "UTC", weekStart: 1 as const };
    const compiled = compile(resolved, engine.dialect, { ...settings, maxRows: 2000 });
    const rows = tidy(await run(engine, compiled.request, compiled.decoding, settings));
    return { text: compiled.request.text, rows };
  }

  /** Whether a dialect reads `keyed` in the order of its key for nothing. */
  const keyIsFree = (engine: Engine): boolean =>
    (engine.dialect.freeOrder?.(relationsFor(engine.descriptor)[0] as RelationInfo) ?? []).length >
    0;

  /** The rows as a set: sorted, so rows in any order compare. */
  const asSet = (rows: Value[][]): string[] => rows.map((row) => JSON.stringify(row)).sort();

  describe("some rows", () => {
    it("are taken in the order a table is read in for nothing, where it has one, else in none", async () => {
      for (const engine of engines) {
        const { text, rows } = await on(engine, "keyed", [{ fields: [col("id")], limit: 2 }]);
        expect(limitsWhole(engine.dialect, text, 2), `${engine.name}: ${text}`).toBe(true);
        if (keyIsFree(engine)) {
          // Only the key, as stored and ascending as the engine reads it: no other key.
          const { tail } = limitText(engine.dialect, 2, { ordered: true });
          const order = tail === "" ? text : text.slice(0, -tail.length).trimEnd();
          // Where a select sorts by an output of its input alone, that output is the key as stored.
          const output =
            engine.dialect.orderByInputs === "always" ? /\.(\w+) ASC$/.exec(order) : null;
          if (output === null) expect(order, engine.name).toMatch(/ORDER BY [^,\n]*id\W* ASC$/);
          else {
            expect(order, engine.name).toMatch(/ORDER BY \w+\.\w+ ASC$/);
            expect(order, engine.name).toMatch(new RegExp(`\\.\\W?id\\W? AS ${output[1]}\\b`));
          }
          expect(rows, engine.name).toEqual([[1], [2]]);
        } else {
          expect(text, engine.name).not.toMatch(/ORDER BY/);
          expect(rows, engine.name).toHaveLength(2);
          expect(new Set(rows.flat()).size, engine.name).toBe(2);
        }
      }
    });

    it("are taken where a table has no key, and leave the result with no order", async () => {
      for (const engine of engines) {
        const limited = await on(engine, "loose", [{ fields: [col("v"), col("w")], limit: 3 }]);
        expect(limited.text, engine.name).not.toMatch(/ORDER BY/);
        expect(limited.rows, engine.name).toHaveLength(3);
        // Under the most a result holds, with no limit of its own, every row comes.
        const whole = await on(engine, "loose", [{ fields: [col("v"), col("w")] }]);
        expect(whole.text, engine.name).not.toMatch(/ORDER BY/);
        expect(asSet(whole.rows), engine.name).toEqual(asSet(LOOSE));
      }
    });

    it("of groupings alone with a limit and no sort are any groups, read until there are enough", async () => {
      for (const engine of engines) {
        const { text, rows } = await on(engine, "keyed", [
          { breakouts: [{ name: "status", expr: col("status") }], limit: 2 },
        ]);
        expect(text, engine.name).not.toMatch(/ORDER BY/);
        expect(text, engine.name).toMatch(/^SELECT DISTINCT /);
        expect(rows, engine.name).toHaveLength(2);
        for (const [status] of rows) expect(["a", "b", "m", "z"], engine.name).toContain(status);
      }
    });

    it("are taken by a later step of a step with no order", async () => {
      for (const engine of engines) {
        const { text, rows } = await on(engine, "loose", [
          { fields: [col("v"), col("w")] },
          { filters: [call("=", [col("v"), lit(1)])], limit: 2 },
        ]);
        expect(text, engine.name).not.toMatch(/ORDER BY/);
        expect(rows, engine.name).toHaveLength(2);
        for (const [v] of rows) expect(v, engine.name).toBe(1);
      }
    });
  });

  describe("a sort by a stored double the table is kept in order of", () => {
    it("takes the finite values in order and the missing ones last, in either direction", async () => {
      for (const engine of engines) {
        const sorted = (direction: "asc" | "desc", limit: number) =>
          on(engine, "doubles", [
            { fields: [col("x"), col("v")], orderBy: [{ by: col("x"), direction }], limit },
          ]);
        const missing = 1 + unbounded(engine).length;
        const first = await sorted("asc", 3);
        expect(
          first.rows.map(([value]) => value),
          engine.name,
        ).toEqual([-1, -0.5, 0]);
        const last = await sorted("desc", 2);
        expect(
          last.rows.map(([value]) => value),
          engine.name,
        ).toEqual([10, 3.5]);
        // Past the finite values, the missing ones, whichever end the engine stores them at.
        const every = await sorted("asc", 50);
        expect(
          every.rows.map(([value]) => value),
          engine.name,
        ).toEqual([-1, -0.5, 0, 2, 3.5, 10, ...Array.from({ length: missing }, () => null)]);
        // Where the engine reads the column in order for nothing and stores what
        // is not finite, the finite values are one branch read in that order.
        const branched = keyIsFree(engine) && engine.dialect.storedRead !== undefined;
        const kept = (engine.dialect.freeOrder?.(
          relationsFor(engine.descriptor)[2] as RelationInfo,
        ) ?? [])[0];
        if (kept === "x" && unbounded(engine).length > 0) {
          expect(first.text, engine.name).toMatch(/\bUNION ALL\b/);
          expect(last.text, engine.name).toMatch(/x\W* DESC\n/);
        } else if (!branched) {
          expect(first.text, engine.name).not.toMatch(/\bUNION ALL\b/);
        }
      }
    });
  });

  describe("a grouping by a stored double the table is kept in order of, sorted by it", () => {
    it("takes the first groups of finite values in order, and the missing ones last as one group", async () => {
      for (const engine of engines) {
        const grouped = (direction: "asc" | "desc", limit?: number) =>
          on(engine, "doubles", [
            {
              breakouts: [{ name: "x", expr: col("x") }],
              aggregations: [{ name: "n", expr: call("count", []) }],
              orderBy: [{ by: { type: "output", name: "x" }, direction }],
              ...(limit === undefined ? {} : { limit }),
            },
          ]);
        const missing = 1 + unbounded(engine).length;
        const first = await grouped("asc", 3);
        expect(first.rows, engine.name).toEqual([
          [-1, 1],
          [-0.5, 1],
          [0, 1],
        ]);
        expect((await grouped("desc", 2)).rows, engine.name).toEqual([
          [10, 1],
          [3.5, 1],
        ]);
        // Under the most a result holds: every finite group, then the missing ones as one.
        expect((await grouped("asc")).rows, engine.name).toEqual([
          [-1, 1],
          [-0.5, 1],
          [0, 1],
          [2, 1],
          [3.5, 1],
          [10, 1],
          [null, missing],
        ]);
        // Where `x` is the key the engine reads in order (not ClickHouse's sort key, whose values repeat).
        if (keyIsFree(engine) && unbounded(engine).length > 0) {
          // The rows of the first groups, bounded by the third value of the key read in order.
          expect(first.text, engine.name).toMatch(/SELECT [^\n]*x[^\n]* AS v FROM/);
          expect(first.text, engine.name).toMatch(/\bUNION ALL\b/);
        } else {
          expect(first.text, engine.name).not.toMatch(/\bUNION ALL\b/);
        }
      }
    });
  });

  describe("a summary with a limit and no sort", () => {
    it("is sorted by its groupings: count by month, limit 12, is the first twelve months, each time", async () => {
      const rows = await twiceEverywhere("dated", [
        {
          breakouts: [{ name: "month", expr: call("time-bucket", [col("d")], { unit: "month" }) }],
          aggregations: [{ name: "count", expr: call("count", []) }],
          limit: 12,
        },
      ]);
      expect(rows).toEqual(Array.from({ length: 12 }, (_, month) => [Date.UTC(2024, month, 1), 2]));
    });
  });

  describe("a complete order", () => {
    it("names the least frequent status by the groupings when counts tie", async () => {
      const count = call("count", []);
      expect(
        await twiceEverywhere("keyed", [
          {
            breakouts: [{ name: "status", expr: col("status") }],
            aggregations: [{ name: "count", expr: count }],
            orderBy: [{ by: { type: "output", name: "count" }, direction: "asc" }],
            limit: 1,
          },
        ]),
      ).toEqual([["a", 1]]);
      // Every group, in the order of their counts and then their names.
      expect(
        await twiceEverywhere("keyed", [
          {
            breakouts: [{ name: "status", expr: col("status") }],
            aggregations: [{ name: "count", expr: count }],
            orderBy: [{ by: { type: "output", name: "count" }, direction: "asc" }],
          },
        ]),
      ).toEqual([
        ["a", 1],
        ["m", 1],
        ["z", 1],
        ["b", 7],
      ]);
    });

    it("takes rows of a table that tie in the order of its key", async () => {
      expect(
        await twiceEverywhere("keyed", [
          { fields: [col("id")], orderBy: [{ by: col("v"), direction: "asc" }], limit: 3 },
        ]),
      ).toEqual([[1], [2], [4]]);
    });

    it("is the person's sort alone on a table without a key: rows that tie come in any order", async () => {
      for (const engine of engines) {
        const sorted = await on(engine, "loose", [
          { fields: [col("v"), col("w")], orderBy: [{ by: col("v"), direction: "asc" }] },
        ]);
        // Sorted by v and by nothing else: no column is added to tell ties apart.
        expect(sorted.text.split("ORDER BY")[1] ?? "", engine.name).not.toMatch(/\bw\b/);
        expect(
          sorted.rows.map(([v]) => v),
          engine.name,
        ).toEqual([1, 1, 1, 1, 2]);
        expect(asSet(sorted.rows), engine.name).toEqual(asSet(LOOSE));
        const limited = await on(engine, "loose", [
          { fields: [col("v"), col("w")], orderBy: [{ by: col("v"), direction: "asc" }], limit: 3 },
        ]);
        expect(limited.rows, engine.name).toHaveLength(3);
        for (const [v] of limited.rows) expect(v, engine.name).toBe(1);
      }
    });

    it("takes rows of a later step that tie in the order of the summary's groupings", async () => {
      expect(
        await twiceEverywhere("keyed", [
          {
            breakouts: [
              { name: "status", expr: col("status") },
              { name: "v", expr: col("v") },
            ],
            aggregations: [{ name: "count", expr: call("count", []) }],
          },
          {
            fields: [col("status"), col("count")],
            orderBy: [{ by: col("count"), direction: "asc" }],
            limit: 3,
          },
        ]),
      ).toEqual([
        ["a", 1],
        ["b", 1],
        ["m", 1],
      ]);
    });
  });
});
