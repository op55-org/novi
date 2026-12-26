import type { Expr, Json } from "@novi/core";
import { call, col, lit } from "@novi/core";
import { builtinFunctions, type FunctionDef, resolveRelativeTimes } from "@novi/query";
import { describe, expect, it } from "vitest";
import { forEachEngine, skipsLacking, type Value } from "./engines.ts";
import { type EngineId, tableQuery } from "./fixtures.ts";
import { everywhere, supports } from "./harness.ts";

/**
 * Missing values (R5, and each function's `missing` rule): every function of
 * the registry is called with a missing argument in each place, on every
 * engine that runs it, and its result is held to the rule its definition
 * declares. Temporal functions are among them: none makes a time out of a
 * missing one.
 */

describe("missing arguments", () => {
  it("cover every function of the registry with arguments", () => {
    const defs = builtinFunctions()
      .list()
      .filter((def) => def.params.length > 0);
    expect(defs.map((def) => def.missing).sort()).toContain("any");
    expect(new Set(defs.map((def) => def.missing))).toEqual(
      new Set(["any", "all", "never", "no-values", "described"]),
    );
  });
});

forEachEngine(({ engines, it }) => {
  /** A value of each kind from row 1 of `events`, where nothing is missing. */
  const PRESENT: Record<string, Expr> = {
    number: col("count"),
    string: col("label"),
    boolean: call("=", [col("count"), lit(4)]),
    temporal: col("at_seconds"),
  };

  /** The same kind of value, missing: a `case` whose only condition is false. */
  const missing = (expr: Expr): Expr => call("case", [lit(false), expr]);

  /** Options a call needs. */
  const OPTIONS: Record<string, Record<string, Json>> = {
    "time-bucket": { unit: "day" },
    "time-part": { part: "hour-of-day" },
    "time-diff": { unit: "day" },
    "time-add": { unit: "day" },
    "time-relative": { direction: "last", amount: 7, unit: "day", includeCurrent: true },
    bin: { width: 2 },
    percentile: { p: 0.5 },
  };

  /** The kind of value a parameter takes here, given the first argument's kind. */
  function kindOf(type: string, first: string): string {
    if (type === "same") return first;
    if (type === "any" || type === "ordered") return "number";
    return type;
  }

  /** The arguments of a call to `def`: present everywhere but at `gap`, where missing. */
  function argsOf(def: FunctionDef, gap: number | "all" | "none"): Expr[] {
    const params = def.params.flatMap((param) =>
      param.variadic
        ? Array.from({ length: Math.max(2, param.minRepeat ?? 0) }, () => param)
        : [param],
    );
    if (def.name === "case") {
      // A condition and a value: the value is what may be missing.
      const value = gap === "none" ? PRESENT.number : missing(PRESENT.number as Expr);
      return [PRESENT.boolean as Expr, value as Expr];
    }
    const first = kindOf(params[0]?.type ?? "number", "number");
    return params.map((param, index) => {
      const kind = kindOf(param.type, first);
      const lacking = gap === "all" || gap === index;
      if (def.name === "time-range" && index > 0) {
        return lacking ? lit(null) : lit("2026-01-01T00:00:00Z", "datetime");
      }
      if (param.literal) return lacking ? lit(null) : lit(2);
      const present = PRESENT[kind] as Expr;
      return lacking ? missing(present) : present;
    });
  }

  /**
   * One value of `expr` on every engine that can run `fn`: a row's value,
   * or an aggregate's, over the rows with these ids where they are given.
   */
  async function valueOn(
    fn: string,
    expr: Expr,
    aggregate: boolean,
    ids?: readonly number[],
  ): Promise<Value> {
    const able = engines.filter((engine) => supports(engine, fn));
    if (able.length === 0) return "not run";
    const build = (engine: EngineId) =>
      resolveRelativeTimes(
        aggregate
          ? tableQuery(engine, "events", {
              ...(ids ? { filters: [call("in", [col("id"), ...ids.map((id) => lit(id))])] } : {}),
              aggregations: [{ name: "v", expr }],
            })
          : tableQuery(engine, "events", {
              custom: [{ name: "v", expr }],
              filters: [call("=", [col("id"), lit(1)])],
              fields: [{ type: "custom", name: "v" } as never],
            }),
        Date.parse("2026-03-10T12:00:00Z"),
        "UTC",
        1,
      );
    const rows = await everywhere(able, build);
    expect(rows).toHaveLength(1);
    return rows[0]?.[0] ?? null;
  }

  const call_ = (def: FunctionDef, args: Expr[]): Expr =>
    OPTIONS[def.name] ? call(def.name, args, OPTIONS[def.name]) : call(def.name, args);

  describe("missing arguments", () => {
    const defs = builtinFunctions()
      .list()
      .filter((def) => def.params.length > 0);

    for (const def of defs) {
      const aggregate = def.kind === "aggregate";
      it(`${def.name} (${def.missing})`, async (context) => {
        const [engine] = engines;
        if (engine !== undefined && skipsLacking(context, engine, def.name)) return;
        const slots = argsOf(def, "none").length;
        switch (def.missing) {
          case "any":
            // Missing in any place: missing. A constant such as round's digits is never missing.
            for (let gap = 0; gap < slots; gap++) {
              if (def.params[Math.min(gap, def.params.length - 1)]?.literal) continue;
              expect({
                gap,
                value: await valueOn(def.name, call_(def, argsOf(def, gap)), aggregate),
              }).toEqual({
                gap,
                value: null,
              });
            }
            break;
          case "all":
            expect(await valueOn(def.name, call_(def, argsOf(def, "all")), aggregate)).toBeNull();
            for (let gap = 0; gap < slots; gap++) {
              expect(
                await valueOn(def.name, call_(def, argsOf(def, gap)), aggregate),
              ).not.toBeNull();
            }
            break;
          case "never":
            for (const gap of [
              ...Array.from({ length: slots }, (_, index) => index),
              "all" as const,
            ]) {
              expect({
                gap,
                value: await valueOn(def.name, call_(def, argsOf(def, gap)), aggregate),
              }).not.toEqual({
                gap,
                value: null,
              });
            }
            break;
          case "no-values":
            // Every row's value missing: the group has none. One value is enough for an answer.
            expect(await valueOn(def.name, call_(def, argsOf(def, "all")), aggregate)).toBeNull();
            expect(
              await valueOn(def.name, call_(def, argsOf(def, "none")), aggregate, [1]),
            ).not.toBeNull();
            break;
          case "described":
            if (def.name === "case") {
              // No condition holds and there is no value for that: missing.
              expect(
                await valueOn(def.name, call("case", [lit(false), PRESENT.number as Expr]), false),
              ).toBeNull();
              expect(await valueOn(def.name, call_(def, argsOf(def, 1)), false)).toBeNull();
            } else if (def.name === "variance" || def.name === "stddev") {
              // Fewer than two values: none, then one.
              const present = call_(def, argsOf(def, "none"));
              expect(await valueOn(def.name, call_(def, argsOf(def, "all")), true)).toBeNull();
              expect(await valueOn(def.name, present, true, [1])).toBeNull();
              expect(await valueOn(def.name, present, true, [1, 2])).not.toBeNull();
            } else if (def.name === "share") {
              // The share of rows where a missing condition holds: none of them.
              expect(await valueOn(def.name, call_(def, argsOf(def, "all")), true)).toBe(0);
            } else {
              throw new Error(`No test of ${def.name}'s described missing values.`);
            }
            break;
        }
      });
    }
  });

  describe("temporal functions", () => {
    it("never make a time out of a missing one, on any storage", async () => {
      const columns = ["at_local", "at_text", "at_seconds", "at_ms", "day"];
      const temporal = builtinFunctions()
        .list()
        .filter((def) => def.category === "time" && def.params.length > 0);
      expect(temporal.map((def) => def.name).sort()).toEqual([
        "time-add",
        "time-bucket",
        "time-diff",
        "time-part",
        "time-range",
        "time-relative",
      ]);
      // Row 5 of `events` has no time in any column.
      for (const name of columns) {
        for (const unit of ["minute", "hour", "day", "week", "month", "quarter", "year"]) {
          const exprs: [string, Expr][] = [
            ["time-bucket", call("time-bucket", [col(name)], { unit })],
            ["time-add", call("time-add", [col(name), lit(1)], { unit })],
            ["time-diff", call("time-diff", [col(name), col("at_ms")], { unit })],
            ["time-diff", call("time-diff", [col("at_ms"), col(name)], { unit })],
          ];
          for (const [fn, expr] of exprs) {
            const rows = await everywhere(engines, (engine) =>
              tableQuery(engine, "events", {
                custom: [{ name: "v", expr }],
                filters: [call("=", [col("id"), lit(5)])],
                fields: [{ type: "custom", name: "v" } as never],
              }),
            );
            expect({ fn, name, unit, rows }).toEqual({ fn, name, unit, rows: [[null]] });
          }
        }
        // A missing amount moves nothing anywhere: the result is missing.
        const moved = await everywhere(engines, (engine) =>
          tableQuery(engine, "events", {
            custom: [
              { name: "v", expr: call("time-add", [col(name), lit(null)], { unit: "day" }) },
            ],
            filters: [call("=", [col("id"), lit(1)])],
            fields: [{ type: "custom", name: "v" } as never],
          }),
        );
        expect({ name, moved }).toEqual({ name, moved: [[null]] });
      }
    });
  });
});
