import { call, col, custom, lit, metadataFrom } from "@novi/core";
import { define, type FunctionDef, resolve } from "@novi/query";
import { describe, expect } from "vitest";
import {
  type Compiled,
  compile,
  createFunctions,
  type FunctionWriter,
  type SqlFunction,
  sql,
} from "../src/index.ts";
import { type Engine, forEachEngine, run } from "./engines.ts";
import { relations, tableQuery } from "./fixtures.ts";

/**
 * How the compiler treats a function added to it by what the function says
 * of itself, and what it assumes of one that says nothing: that a double it
 * gives may be infinite, and that it tells false from missing.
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

const only = (args: readonly (Compiled | undefined)[]) => (args[0] as Compiled).sql;

forEachEngine(({ engines, it }) => {
  /** The products' answers of a function, in the order of their ids, and the statement asked. */
  async function answers(engine: Engine, fn: SqlFunction, argument: Parameters<typeof call>[1]) {
    const query = tableQuery(engine.id, "products", {
      fields: [col("id"), custom("v")],
      custom: [{ name: "v", expr: call(fn.definition.name, argument) }],
      orderBy: [{ by: col("id"), direction: "asc" }],
    });
    const functions = createFunctions([fn]);
    const resolved = resolve(query, metadataFrom(relations(engine.id)), { functions });
    expect(resolved.diagnostics).toEqual([]);
    const compiled = compile(resolved, engine.dialect, SETTINGS);
    const rows = await run(engine, compiled.request, compiled.decoding, {
      reportTimeZone: "UTC",
      sourceTimeZone: "UTC",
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
          ({ args }) => ({
            sql: sql`CASE WHEN ${only(args)} THEN 'yes' WHEN NOT ${only(args)} THEN 'no' ELSE 'missing' END`,
            type: "string",
          }),
        );
        // The third product has no category.
        const gadgets = call("=", [col("category"), lit("Gadgets")]);
        expect(await answers(engine, said, [gadgets])).toEqual(["yes", "yes", "no"]);
      }
    });
  });
});
