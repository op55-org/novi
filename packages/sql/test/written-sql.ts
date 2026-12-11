import type { StructuredQuery } from "@novi/core";
import { call, col, lit } from "@novi/core";
import { type EngineId, tableQuery } from "./fixtures.ts";

/**
 * The summary whose SQL the engines' own tests assert as text: paid orders
 * since 2026 by month and category, the ten largest totals, read from
 * `orders` in `schema`.
 */
export function summary(engine: EngineId, schema: string | null): StructuredQuery {
  return {
    ...tableQuery(engine, "orders", {
      filters: [
        call("=", [col("status"), lit("paid")]),
        call("time-range", [
          col("created_at"),
          lit("2026-01-01T05:00:00.000Z", "datetime"),
          lit(null),
        ]),
      ],
      breakouts: [
        {
          name: "created_at_month",
          expr: call("time-bucket", [col("created_at")], { unit: "month" }),
        },
        { name: "category", expr: col("category", { via: ["product_id"] }) },
      ],
      aggregations: [{ name: "sum_total", expr: call("sum", [col("total")]) }],
      orderBy: [{ by: { type: "output", name: "sum_total" }, direction: "desc" }],
      limit: 10,
    }),
    source: { type: "table", schema, table: "orders" },
  } as StructuredQuery;
}

/** The settings SQL asserted as text is written with. */
export const WRITTEN = { reportTimeZone: "America/New_York", weekStart: 1 as const, maxRows: 2000 };
