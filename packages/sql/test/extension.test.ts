import { call, col, lit, metadataFrom } from "@novi/core";
import { define, resolve } from "@novi/query";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  type Compiled,
  compile,
  createFunctions,
  mysql,
  registerFunction,
  type SqlFunction,
  sql,
  supportedFunctions,
} from "../src/index.ts";
import { type Engine, openEngines, run } from "./engines.ts";
import { relations, tableQuery } from "./fixtures.ts";

/** A function added with one registration: its definition and its SQL, together. */

const cube: SqlFunction = {
  definition: define({
    name: "cube",
    category: "math",
    displayName: "Cube",
    description: "A number times itself, three times.",
    params: [{ name: "value", type: "number" }],
    returns: "float",
  }),
  writers: Object.fromEntries(
    ["postgres", "sqlite", "duckdb", "clickhouse", "redshift", "mariadb", "influxdb"].map((id) => [
      id,
      (context: { args: readonly (Compiled | undefined)[] }) => {
        const value = (context.args[0] as Compiled).sql;
        return { sql: sql`(${value} * ${value} * ${value})`, type: "float" as const };
      },
    ]),
  ),
};

let engines: Engine[] = [];
beforeAll(async () => {
  engines = await openEngines();
});
afterAll(async () => {
  for (const engine of engines) await engine.close();
});

describe("a function added by registration", () => {
  it("resolves, compiles, and runs on every engine it has SQL for", async () => {
    const functions = createFunctions([cube]);
    for (const engine of engines.filter((each) => Object.hasOwn(cube.writers ?? {}, each.id))) {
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
    // Without SQL for a dialect, the function is not offered there (R6).
    expect(supportedFunctions(mysql, functions).has("cube")).toBe(false);
  });

  it("is refused where no registration names it, and a name is registered once", () => {
    const query = tableQuery("postgres", "orders", {
      custom: [{ name: "v", expr: call("cube", [col("quantity")]) }],
    });
    expect(
      resolve(query, metadataFrom(relations("postgres"))).diagnostics.map((d) => d.code),
    ).toEqual(["unknown-function"]);
    const functions = createFunctions([cube]);
    expect(() => registerFunction(functions, cube)).toThrow('"cube" is already registered');
  });
});
