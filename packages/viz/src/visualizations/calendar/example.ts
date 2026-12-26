import type { ResultSet } from "@novi/core";
import type { VisualizationExample } from "../../contracts.ts";
import { makeResult, periods, random } from "../../fixtures.ts";

/** Days the sample shop was closed in 2025: they have no row. */
const CLOSED = new Set(["2025-01-01", "2025-04-20", "2025-12-25", "2025-12-26"]);

/**
 * The sample shop's orders on each day of 2025: fewer at weekends, more
 * towards the holidays, and none on the days it was closed.
 */
export function ordersByDay(timeZone = "UTC"): ResultSet {
  const next = random(20_250_101);
  const rows = periods({ year: 2025, month: 1 }, 365, "day", timeZone).flatMap((day, index) => {
    const date = new Date(Date.UTC(2025, 0, 1 + index));
    const weekend = date.getUTCDay() % 6 === 0;
    const season = 1 + Math.max(0, (index - 300) / 60) - Math.max(0, (index - 352) / 14);
    const orders = Math.round((weekend ? 14 : 34) * season * (0.75 + next() * 0.5));
    return CLOSED.has(date.toISOString().slice(0, 10)) ? [] : [[day, orders]];
  });
  return makeResult(
    [
      {
        name: "created_at_day",
        displayName: "Created at: Day",
        baseType: "datetime",
        unit: "day",
        semanticType: "created-at",
      },
      {
        name: "count",
        displayName: "Count",
        baseType: "integer",
        kind: "aggregation",
        additive: true,
      },
    ],
    rows,
    { timeZone },
  );
}

/** The calendar's example: a year of the sample shop's orders. */
export function example(): VisualizationExample {
  return { title: "Orders by day", result: ordersByDay() };
}
