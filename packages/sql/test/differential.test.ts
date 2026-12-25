import type { BaseType, ColumnExpr, Expr, NamedExpr, Stage, StructuredQuery } from "@novi/core";
import { call, col, lit, metadataFrom, typeFamily } from "@novi/core";
import { builtinFunctions, describe as describeQuery, resolve } from "@novi/query";
import { describe, expect } from "vitest";
import { compile, dialectSupport } from "../src/index.ts";
import { expectAgreed, forEachEngine, run, tidy, type Value } from "./engines.ts";
import { type EngineId, relations, tableQuery } from "./fixtures.ts";

/**
 * A differential test: for a generated variety of queries, the columns
 * `describe()` promises match what every engine returns, by position, count,
 * and type, and the engines agree on the values.
 */

/** A small seeded generator, so a failure can be replayed. */
function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const UNITS = ["minute", "hour", "day", "week", "month", "quarter", "year"];
const PARTS = [
  "hour-of-day",
  "day-of-week",
  "day-of-month",
  "month-of-year",
  "week-of-year",
  "year",
];

const DIMENSIONS: ((pick: <T>(items: T[]) => T) => NamedExpr)[] = [
  () => ({ name: "status", expr: col("status") }),
  () => ({ name: "quantity", expr: col("quantity") }),
  () => ({ name: "category", expr: col("category", { via: ["product_id"] }) }),
  () => ({ name: "person", expr: col("name", { via: ["user_id"] }) }),
  () => ({ name: "country", expr: col("country", { via: ["product_id", "vendor_id"] }) }),
  () => ({ name: "active", expr: col("active", { via: ["user_id"] }) }),
  (pick) => ({
    name: "bucket",
    expr: call("time-bucket", [col("created_at")], { unit: pick(UNITS) }),
  }),
  (pick) => ({
    name: "signed",
    expr: call("time-bucket", [col("signed_up", { via: ["user_id"] })], { unit: pick(UNITS) }),
  }),
  (pick) => ({ name: "part", expr: call("time-part", [col("created_at")], { part: pick(PARTS) }) }),
  () => ({ name: "bins", expr: call("bin", [col("total")], { width: 25 }) }),
];

const MEASURES: NamedExpr[] = [
  { name: "count", expr: call("count", []) },
  { name: "count_total", expr: call("count", [col("total")]) },
  { name: "sum_total", expr: call("sum", [col("total")]) },
  { name: "avg_quantity", expr: call("avg", [col("quantity")]) },
  { name: "min_created", expr: call("min", [col("created_at")]) },
  { name: "max_total", expr: call("max", [col("total")]) },
  { name: "distinct_status", expr: call("count-distinct", [col("status")]) },
  { name: "share_paid", expr: call("share", [call("=", [col("status"), lit("paid")])]) },
  { name: "sum_if", expr: call("sum-if", [col("quantity"), call(">", [col("total"), lit(10)])]) },
  { name: "stddev", expr: call("stddev", [col("total")]) },
  { name: "ratio", expr: call("/", [call("sum", [col("total")]), call("count", [])]) },
];

const FILTERS: Expr[] = [
  call("not-null", [col("created_at")]),
  call(">", [col("total"), lit(5)]),
  call("in", [col("status"), lit("paid"), lit("pending")]),
  call("contains", [col("title", { via: ["product_id"] }), lit("g")]),
  call("time-range", [col("created_at"), lit("2026-02-01", "date"), lit("2026-11-01", "date")]),
  call("or", [call("is-null", [col("user_id")]), call("<", [col("quantity"), lit(3)])]),
];

const RAW_FIELDS: ColumnExpr[] = [
  col("total"),
  col("status"),
  col("created_at"),
  col("signed_up", { via: ["user_id"] }),
  col("price", { via: ["product_id"] }),
  col("active", { via: ["user_id"] }),
];

function generate(seed: number): (engine: EngineId) => StructuredQuery {
  const next = random(seed);
  const pick = <T>(items: T[]): T => items[Math.floor(next() * items.length)] as T;
  const some = <T>(items: T[], most: number): T[] => {
    const count = Math.floor(next() * (most + 1));
    const chosen = new Set<T>();
    while (chosen.size < Math.min(count, items.length)) chosen.add(pick(items));
    return [...chosen];
  };
  const filters = some(FILTERS, 2);
  const shape = pick(["summary", "summary", "raw", "two-stage"]);
  const stages: Stage[] = [];
  if (shape === "raw") {
    stages.push({
      filters,
      custom: [{ name: "doubled", expr: call("*", [col("quantity"), lit(2)]) }],
      fields: [col("id"), ...some(RAW_FIELDS, 4), { type: "custom", name: "doubled" }],
      orderBy: [{ by: col("id"), direction: "asc" }],
    });
  } else {
    const breakouts = new Map<string, NamedExpr>();
    for (const make of some(DIMENSIONS, 2)) {
      const part = make(pick);
      breakouts.set(part.name, part);
    }
    const aggregations = some(MEASURES, 2);
    stages.push({
      filters,
      breakouts: [...breakouts.values()],
      aggregations: aggregations.length > 0 ? aggregations : [MEASURES[0] as NamedExpr],
    });
    if (shape === "two-stage") {
      const first = (aggregations[0] ?? MEASURES[0]) as NamedExpr;
      stages.push({
        filters: [call("not-null", [col(first.name)])],
        orderBy: [...[...breakouts.keys()], first.name].map((name) => ({
          by: col(name),
          direction: "asc" as const,
        })),
      });
    }
  }
  return (engine) => tableQuery(engine, "orders", ...stages);
}

function fits(value: Value, type: BaseType): boolean {
  if (value === null) return true;
  if (type === "unknown") return true;
  switch (typeFamily(type)) {
    case "number":
    case "temporal":
      return typeof value === "number" && Number.isFinite(value);
    case "boolean":
      return typeof value === "boolean";
    case "string":
      return typeof value === "string";
    default:
      return true;
  }
}

forEachEngine(({ engines, it }) => {
  describe("describe() against the engines", () => {
    const SEEDS = Array.from({ length: 60 }, (_, index) => index + 1);
    for (const seed of SEEDS) {
      it(`query ${seed}`, async (context) => {
        const build = generate(seed);
        for (const engine of engines) {
          const metadata = metadataFrom(relations(engine.id));
          const query = build(engine.id);
          const supports = dialectSupport(engine.dialect, builtinFunctions());
          const resolved = resolve(query, metadata, { supports });
          // A measure the engine cannot compute is refused by its data sources: the case does not apply.
          const unsupported = resolved.diagnostics.filter(
            (diagnostic) => diagnostic.code === "unsupported-function",
          );
          if (unsupported.length > 0 && unsupported.length === resolved.diagnostics.length) {
            const { lacks = {}, withholds = {} } = engine.descriptor.differences;
            const reasons = [
              ...Object.entries(lacks),
              ...Object.entries(withholds).map(([fn, { why }]) => [fn, why] as const),
            ];
            const used = JSON.stringify(query);
            const met = reasons.filter(([fn]) => used.includes(`"fn":"${fn}"`));
            context.skip(met.map(([, reason]) => reason).join(" "));
            return;
          }
          expect(resolved.diagnostics).toEqual([]);
          const columns = describeQuery(query, metadata);
          const compiled = compile(resolved, engine.dialect, {
            reportTimeZone: "America/New_York",
            weekStart: 0,
          });
          expect(compiled.columns).toEqual(columns);
          const raw = await engine.raw(
            compiled.request.text,
            compiled.request.params,
            compiled.request.kinds,
          );
          for (const row of raw) expect(row).toHaveLength(columns.length);
          const rows = tidy(
            await run(engine, compiled.request, compiled.decoding, {
              reportTimeZone: "America/New_York",
              sourceTimeZone: "UTC",
            }),
          );
          for (const row of rows) {
            row.forEach((value, index) => {
              const column = columns[index];
              expect({
                column: column?.name,
                value,
                fits: fits(value, column?.baseType ?? "unknown"),
              }).toMatchObject({
                fits: true,
              });
            });
          }
          expectAgreed(engine, rows);
        }
      });
    }
  });
});
