import { call, col, custom, lit, metadataFrom, type Stage } from "@novi/core";
import { define, type FunctionDef, resolve } from "@novi/query";
import { describe, expect, it } from "vitest";
import {
  type Compiled,
  compile,
  createFunctions,
  type FunctionWriter,
  postgres,
  raw,
  type SqlFunction,
  sql,
} from "../src/index.ts";
import { isLacking } from "./engines/descriptor.ts";
import { type Engine, forEachEngine, run } from "./engines.ts";
import { relations, tableQuery } from "./fixtures.ts";

/**
 * How the compiler treats a function added to it by what the function says
 * of itself, and what it assumes of one that says nothing: that a double it
 * gives may be infinite, that it tells false from missing, that it cannot
 * tell a time no result shows from one it does, and that a value can make
 * it fail.
 */

const SETTINGS = { reportTimeZone: "UTC", weekStart: 1 as const };

/** A function of one argument written alike on every engine. */
const added = (
  engine: Engine,
  definition: Pick<FunctionDef, "name" | "params" | "returns"> & Partial<FunctionDef>,
  writer: FunctionWriter,
): SqlFunction => ({
  definition: define({ category: "math", displayName: definition.name, ...definition }),
  writers: { [engine.id]: writer },
});

/** A question over PostgreSQL's orders, which keeps times past any calendar, that may call `fn`. */
function written(fn: SqlFunction, ...stages: Stage[]): string {
  const query = tableQuery("postgres", "orders", ...stages);
  const functions = createFunctions([fn]);
  const resolved = resolve(query, metadataFrom(relations("postgres")), { functions });
  expect(resolved.diagnostics).toEqual([]);
  const { request } = compile(resolved, postgres, { ...SETTINGS, maxRows: 10 });
  return String(request.text);
}

describe("a function of times", () => {
  const moment = (says: Partial<FunctionDef>): SqlFunction => ({
    definition: define({
      name: "moment",
      category: "time",
      displayName: "Moment",
      params: [{ name: "time", type: "temporal" }],
      returns: "string",
      ...says,
    }),
    writers: { postgres: ({ args }) => ({ sql: sql`MOMENT(${only(args)})`, type: "string" }) },
  });
  const asked: Stage = {
    custom: [{ name: "v", expr: call("moment", [col("created_at")]) }],
    fields: [custom("v")],
  };

  it("is given one that reads as blank as missing, unless it says it takes it", () => {
    expect(written(moment({}), asked)).toContain("MOMENT(CASE WHEN ");
    const taken = written(moment({ takesBlankTimes: true }), asked);
    expect(taken).toContain("MOMENT(");
    expect(taken).not.toContain("MOMENT(CASE WHEN ");
  });
});

describe("an aggregate over rows a filter would have dropped", () => {
  const spread = (says: Partial<FunctionDef>): SqlFunction => ({
    definition: define({
      name: "spread",
      kind: "aggregate",
      category: "aggregate",
      displayName: "Spread",
      params: [{ name: "value", type: "number" }],
      returns: "integer",
      missing: "no-values",
      ...says,
    }),
    writers: { postgres: ({ args }) => ({ sql: sql`SPREAD(${only(args)})`, type: "integer" }) },
  });
  const asked: Stage[] = [
    {
      breakouts: [{ name: "at", expr: col("created_at") }],
      aggregations: [{ name: "n", expr: call("count", []) }],
    },
    {
      filters: [call(">", [col("n"), lit(1)])],
      breakouts: [{ name: "at", expr: col("at") }],
      aggregations: [{ name: "s", expr: call("spread", [col("n")]) }],
    },
  ];

  it("is computed for them only where it says no value makes it fail", () => {
    expect(written(spread({}), ...asked)).not.toContain(" AS whole FROM ");
    expect(written(spread({ neverFails: true }), ...asked)).toContain(" AS whole FROM ");
  });
});

const only = (args: readonly (Compiled | undefined)[]) => (args[0] as Compiled).sql;

forEachEngine(({ engines, it }) => {
  /** The rows of a question over the products that may call `fn`. */
  async function rowsOf(engine: Engine, fn: SqlFunction, ...stages: Stage[]) {
    const query = tableQuery(engine.id, "products", ...stages);
    const functions = createFunctions([fn]);
    const resolved = resolve(query, metadataFrom(relations(engine.id)), { functions });
    expect(resolved.diagnostics).toEqual([]);
    const compiled = compile(resolved, engine.dialect, SETTINGS);
    return run(engine, compiled.request, compiled.decoding, {
      reportTimeZone: "UTC",
      sourceTimeZone: "UTC",
    });
  }

  /** The products' answers of a function, in the order of their ids. */
  async function answers(engine: Engine, fn: SqlFunction, argument: Parameters<typeof call>[1]) {
    const rows = await rowsOf(engine, fn, {
      fields: [col("id"), custom("v")],
      custom: [{ name: "v", expr: call(fn.definition.name, argument) }],
      orderBy: [{ by: col("id"), direction: "asc" }],
    });
    return rows.map((row) => row.at(-1));
  }

  describe("a function that says nothing of itself", () => {
    it("gives a missing value, not an infinity, where its double leaves the range", async (context) => {
      const infinite = engines.filter((engine) => engine.dialect.overflow === "infinity");
      if (infinite.length === 0) context.skip("The engine fails a double past the range");
      for (const engine of infinite) {
        const huge = added(
          engine,
          { name: "huge", params: [{ name: "value", type: "number" }], returns: "float" },
          ({ args }) => ({ sql: sql`(${only(args)} * 1e308)`, type: "float" }),
        );
        // Prices of 2.5, 10, and 7.25: each product is past the largest double.
        expect(await answers(engine, huge, [col("price")])).toEqual([null, null, null]);
      }
    });

    it("is given a condition that is true or false, never missing", async () => {
      for (const engine of engines) {
        const said = added(
          engine,
          { name: "said", params: [{ name: "condition", type: "boolean" }], returns: "string" },
          ({ args }) => {
            const value = only(args);
            const holds = engine.dialect.truth?.condition(value) ?? value;
            return {
              sql: sql`CASE WHEN ${holds} THEN 'yes' WHEN NOT ${holds} THEN 'no' ELSE 'missing' END`,
              type: "string",
            };
          },
        );
        // The third product has no category.
        const gadgets = call("=", [col("category"), lit("Gadgets")]);
        expect(await answers(engine, said, [gadgets])).toEqual(["yes", "yes", "no"]);
      }
    });
  });

  describe("an aggregate that says nothing of itself", () => {
    /** A total that is past the largest double, or an infinity where the engine fails there, but for the value 1. */
    const largeTotal = (engine: Engine, infinity: string) =>
      added(
        engine,
        {
          name: "large-total",
          kind: "aggregate",
          category: "aggregate",
          params: [{ name: "value", type: "number" }],
          returns: "float",
          missing: "no-values",
        },
        ({ args }) => ({
          sql:
            engine.dialect.overflow === "infinity"
              ? sql`SUM(${only(args)} * 1e308)`
              : sql`SUM(CASE WHEN ${only(args)} > 1 THEN ${raw(infinity)} ELSE ${only(args)} * 1.0 END)`,
          type: "float",
        }),
      );

    it("gives a missing value, not an infinity, whatever kind of number it adds up", async (context) => {
      for (const engine of engines) {
        const { nonFinite } = engine.descriptor;
        if (isLacking(nonFinite)) context.skip(nonFinite.lacking);
        else {
          const large = largeTotal(engine, nonFinite.infinity);
          // Whole numbers of 1 to 3, and doubles.
          for (const value of [col("id"), col("price")]) {
            const total = call("large-total", [value]);
            const asked = await rowsOf(engine, large, {
              aggregations: [
                { name: "total", expr: total },
                { name: "missing", expr: call("is-null", [total]) },
                { name: "otherwise", expr: call("coalesce", [total, lit(-1)]) },
              ],
            });
            expect(asked).toEqual([[null, true, -1]]);
          }
        }
      }
    });

    it("sorts such a total as missing, and passes it on as missing", async (context) => {
      for (const engine of engines) {
        const { nonFinite } = engine.descriptor;
        if (isLacking(nonFinite)) context.skip(nonFinite.lacking);
        else {
          const large = largeTotal(engine, nonFinite.infinity);
          const each: Stage = {
            breakouts: [{ name: "id", expr: col("id") }],
            aggregations: [{ name: "total", expr: call("large-total", [col("id")]) }],
          };
          const ids = async (...stages: Stage[]) =>
            (await rowsOf(engine, large, ...stages)).map((row) => row[0]);
          // The one total in range is first, though the others would be larger.
          const sorted: Stage = {
            ...each,
            orderBy: [
              { by: { type: "output", name: "total" }, direction: "desc" },
              { by: { type: "output", name: "id" }, direction: "asc" },
            ],
          };
          expect(await ids(sorted)).toEqual([1, 2, 3]);
          expect(await ids(each, { filters: [call("not-null", [col("total")])] })).toEqual([1]);
        }
      }
    });
  });
});
