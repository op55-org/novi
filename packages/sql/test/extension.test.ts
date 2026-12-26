import { call, col, lit, metadataFrom } from "@novi/core";
import { define, resolve } from "@novi/query";
import { describe, expect, it } from "vitest";
import {
  type Compiled,
  compile,
  createFunctions,
  registerFunction,
  type SqlFunction,
  sql,
  supportedFunctions,
} from "../src/index.ts";
import { forEachDialect, forEachEngine, run } from "./engines.ts";
import { relations, tableQuery } from "./fixtures.ts";

/** A function added with one registration: its definition and its SQL, together. */

/** `cube`, with SQL for the dialects named. */
const cubeFor = (dialects: readonly string[]): SqlFunction => ({
  definition: define({
    name: "cube",
    category: "math",
    displayName: "Cube",
    description: "A number times itself, three times.",
    params: [{ name: "value", type: "number" }],
    returns: "float",
  }),
  writers: Object.fromEntries(
    dialects.map((id) => [
      id,
      (context: { args: readonly (Compiled | undefined)[] }) => {
        const value = (context.args[0] as Compiled).sql;
        return { sql: sql`(${value} * ${value} * ${value})`, type: "float" as const };
      },
    ]),
  ),
});

forEachEngine(({ engines, it }) => {
  describe("a function added by registration", () => {
    it("resolves, compiles, and runs where it has SQL for the engine", async () => {
      for (const engine of engines) {
        const functions = createFunctions([cubeFor([engine.id])]);
        expect(supportedFunctions(engine.dialect, functions).has("cube")).toBe(true);
        const query = tableQuery(engine.id, "orders", {
          custom: [{ name: "v", expr: call("cube", [col("quantity")]) }],
          filters: [call("=", [col("id"), lit(4)])],
          fields: [{ type: "custom", name: "v" } as never],
        });
        const resolved = resolve(query, metadataFrom(relations(engine.id)), { functions });
        expect(resolved.diagnostics).toEqual([]);
        const compiled = compile(resolved, engine.dialect, { reportTimeZone: "UTC", weekStart: 1 });
        const rows = await run(engine, compiled.request, compiled.decoding, {
          reportTimeZone: "UTC",
          sourceTimeZone: "UTC",
        });
        // Order 4's quantity is 3.
        expect({ engine: engine.name, rows }).toEqual({ engine: engine.name, rows: [[27]] });
      }
    });
  });
});

forEachDialect(({ id, dialect }) => {
  describe("a function added by registration", () => {
    it("is not offered where it has no SQL for the dialect (R6)", () => {
      const others = createFunctions([cubeFor(["another"])]);
      expect(supportedFunctions(dialect, others).has("cube")).toBe(false);
    });

    it("is refused where no registration names it, and a name is registered once", () => {
      const query = tableQuery(id, "orders", {
        custom: [{ name: "v", expr: call("cube", [col("quantity")]) }],
      });
      expect(resolve(query, metadataFrom(relations(id))).diagnostics.map((d) => d.code)).toEqual([
        "unknown-function",
      ]);
      const cube = cubeFor([id]);
      const functions = createFunctions([cube]);
      expect(() => registerFunction(functions, cube)).toThrow(
        "The function “cube” (Cube) cannot be added: “Cube” has that name already.",
      );
      // The very same one in the list twice is one.
      expect(createFunctions([cube, cube]).list()).toHaveLength(functions.list().length);
    });
  });
});
