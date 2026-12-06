import {
  type ColumnData,
  RESULT_VERSION,
  type ResultColumn,
  type ResultSet,
  zonedToEpoch,
} from "@novi/core";
import { resultStats, type StoredSettings, type VisualizationDefinition } from "@novi/viz";
import * as fixtures from "@novi/viz/fixtures";

/**
 * Results the visualization gallery draws: the sample shop's (the same the
 * definitions are tested on), the awkward ones a real warehouse gives, and
 * large ones to time. Each is made once, when first asked for, and kept
 * outside React.
 */

/** A result to draw, with what it is called in the gallery. */
export interface Sample {
  key: string;
  title: string;
  result: () => ResultSet;
}

const made = new Map<string, ResultSet>();

/** A sample's result, made once. */
function once(key: string, make: () => ResultSet): () => ResultSet {
  return () => {
    let result = made.get(key);
    if (result === undefined) {
      result = make();
      made.set(key, result);
    }
    return result;
  };
}

const onTime = () =>
  fixtures.makeResult(
    [
      {
        name: "on_time_share",
        displayName: "Delivered on time",
        baseType: "float",
        kind: "aggregation",
        semanticType: "percentage",
      },
    ],
    [[0.874]],
  );

/** The sample shop's results, by key. */
export const SHOP: readonly Sample[] = [
  { key: "orders", title: "Orders, as rows", result: once("orders", () => fixtures.rawOrders(40)) },
  {
    key: "orders-400",
    title: "400 orders, as rows",
    result: once("orders-400", () => fixtures.rawOrders(400)),
  },
  {
    key: "revenue-by-month",
    title: "Revenue by month",
    result: once("revenue-by-month", () => fixtures.revenueByMonth()),
  },
  {
    key: "revenue-by-month-category",
    title: "Revenue by month and category",
    result: once("revenue-by-month-category", () => fixtures.revenueByMonthAndCategory()),
  },
  {
    key: "orders-by-status",
    title: "Orders by status",
    result: once("orders-by-status", fixtures.ordersByStatus),
  },
  {
    key: "revenue-by-category",
    title: "Revenue by category",
    result: once("revenue-by-category", fixtures.revenueByCategory),
  },
  {
    key: "revenue-by-product",
    title: "Revenue by product",
    result: once("revenue-by-product", fixtures.revenueByProduct),
  },
  { key: "checkout", title: "Checkout", result: once("checkout", fixtures.checkoutFunnel) },
  {
    key: "total-revenue",
    title: "Revenue this year",
    result: once("total-revenue", fixtures.totalRevenue),
  },
  { key: "on-time", title: "Delivered on time", result: once("on-time", onTime) },
  {
    key: "orders-by-total",
    title: "Orders by total, in $20 bins",
    result: once("orders-by-total", fixtures.ordersByTotalBins),
  },
  {
    key: "customers-by-city",
    title: "Customers by city",
    result: once("customers-by-city", fixtures.customersByCity),
  },
  {
    key: "weekday-hour",
    title: "Orders by weekday and hour",
    result: once("weekday-hour", fixtures.ordersByWeekdayAndHour),
  },
  {
    key: "channel-category",
    title: "Orders from each channel to each category",
    result: once("channel-category", fixtures.ordersByChannelAndCategory),
  },
  {
    key: "category-year",
    title: "Revenue by category and year",
    result: once("category-year", fixtures.revenueByCategoryAndYear),
  },
  {
    key: "exchange-rate",
    title: "Euro to dollar, by week",
    result: once("exchange-rate", fixtures.weeklyExchangeRate),
  },
  {
    key: "category-status",
    title: "Orders and revenue by category and status",
    result: once("category-status", fixtures.revenueByCategoryAndStatus),
  },
  {
    key: "revenue-trend",
    title: "Revenue by month, for a trend",
    result: once("revenue-trend", fixtures.revenueTrend),
  },
];

/** A visualization drawn in the gallery: on which sample, with what settings people set. */
export interface Showcase {
  type: string;
  sample: string;
  settings?: StoredSettings;
}

/**
 * The samples that show built-in visualizations best, with settings people
 * set. A visualization not listed is drawn on the shop's sample it fits
 * best (`showcaseOf`), so one added needs nothing here.
 */
export const EVERY_VISUALIZATION: readonly Showcase[] = [
  { type: "table", sample: "orders" },
  { type: "pivot", sample: "category-status" },
  { type: "number", sample: "total-revenue" },
  { type: "trend", sample: "revenue-trend" },
  { type: "progress", sample: "total-revenue", settings: { goal: 1_500_000 } },
  {
    type: "gauge",
    sample: "on-time",
    settings: {
      min: 0,
      max: 1,
      bands: [
        { to: 0.8, color: "#e0464f" },
        { to: 0.9, color: "#c18300" },
        { to: 1, color: "#109e7f" },
      ],
    },
  },
  { type: "line", sample: "revenue-by-month-category" },
  { type: "area", sample: "revenue-by-month-category" },
  { type: "bar", sample: "orders-by-status" },
  { type: "row", sample: "revenue-by-product" },
  { type: "combo", sample: "revenue-by-month", settings: { y: ["sum_total", "count"] } },
  { type: "pie", sample: "revenue-by-category" },
  { type: "funnel", sample: "checkout" },
  { type: "treemap", sample: "revenue-by-product" },
  { type: "sunburst", sample: "revenue-by-product" },
  {
    type: "scatter",
    sample: "orders-400",
    settings: { x: "quantity", y: "total", color: "product__category" },
  },
  { type: "histogram", sample: "orders-by-total" },
  { type: "boxplot", sample: "orders-400" },
  { type: "heatmap", sample: "weekday-hour" },
  { type: "sankey", sample: "channel-category" },
  { type: "radar", sample: "category-year" },
  { type: "candlestick", sample: "exchange-rate" },
  { type: "map", sample: "customers-by-city" },
];

const MONTH = {
  name: "created_at_month",
  displayName: "Created at: Month",
  baseType: "datetime",
  unit: "month",
} as const;
const REVENUE = {
  name: "sum_total",
  displayName: "Sum of Total",
  baseType: "float",
  kind: "aggregation",
  semanticType: "currency",
  additive: true,
} as const;

/**
 * Orders by hour through a night when New York's clocks change, as the
 * instants the hours start at: 8 hours from midnight, the changed one included.
 */
function hoursAcross(month: number, day: number): ResultSet {
  const zone = "America/New_York";
  const next = fixtures.random(29 + month);
  const start = zonedToEpoch({ year: 2026, month, day }, zone);
  const rows = Array.from({ length: 8 }, (_, hour) => [
    start + hour * 3_600_000,
    Math.round(40 + next() * 30),
  ]);
  return fixtures.makeResult(
    [
      {
        name: "created_at_hour",
        displayName: "Created at: Hour",
        baseType: "datetime",
        unit: "hour",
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
    { timeZone: zone },
  );
}

/** The awkward results a real warehouse gives, each drawn automatically and as it fits best. */
export const AWKWARD: readonly (Sample & { types: readonly string[] })[] = [
  {
    key: "one-row",
    title: "One row",
    types: ["auto", "bar", "pie"],
    result: once("one-row", () =>
      fixtures.makeResult(
        [
          { name: "product__category", displayName: "Product → Category", baseType: "string" },
          REVENUE,
        ],
        [["Kitchen", 412_870.4]],
      ),
    ),
  },
  {
    key: "no-rows",
    title: "No rows",
    types: ["auto"],
    result: once("no-rows", () =>
      fixtures.makeResult(
        [
          { name: "product__category", displayName: "Product → Category", baseType: "string" },
          REVENUE,
        ],
        [],
      ),
    ),
  },
  {
    key: "many-series",
    title: "Many series: revenue by month for 30 stores",
    types: ["auto", "area"],
    result: once("many-series", () => {
      const next = fixtures.random(91);
      const months = fixtures.periods({ year: 2025, month: 1 }, 24, "month");
      const rows: (string | number)[][] = [];
      for (let store = 1; store <= 30; store++) {
        const base = 20_000 + next() * 60_000;
        for (const [index, month] of months.entries()) {
          rows.push([
            month,
            `Store ${String(store).padStart(2, "0")}`,
            base * (1 + index * 0.02) * (0.85 + next() * 0.3),
          ]);
        }
      }
      return fixtures.makeResult(
        [
          MONTH,
          { name: "store", displayName: "Store", baseType: "string", encoding: "dict" },
          REVENUE,
        ],
        rows,
      );
    }),
  },
  {
    key: "long-labels",
    title: "Long labels",
    types: ["auto", "bar", "pie"],
    result: once("long-labels", () =>
      fixtures.makeResult(
        [{ name: "product__title", displayName: "Product → Title", baseType: "string" }, REVENUE],
        [
          ["Stainless steel insulated water bottle with bamboo lid, 750 ml", 48_210],
          ["Hand-thrown stoneware serving bowl, glazed in deep Adriatic blue", 41_900],
          ["Four-season tent for two people with vestibule and footprint", 39_455],
          ["The complete field guide to birds of the eastern Mediterranean coast", 21_870],
          ["Wooden train set, 52 pieces, with bridge, tunnel, and signal box", 18_340],
          ["Self-watering seed starter tray with humidity dome and heat mat", 12_015],
        ],
      ),
    ),
  },
  {
    key: "negative",
    title: "Negative values: profit by month",
    types: ["auto", "bar", "area"],
    result: once("negative", () => {
      const next = fixtures.random(17);
      const months = fixtures.periods({ year: 2025, month: 1 }, 18, "month");
      return fixtures.makeResult(
        [
          MONTH,
          {
            name: "profit",
            displayName: "Profit",
            baseType: "float",
            kind: "aggregation",
            semanticType: "currency",
            additive: true,
          },
        ],
        months.map((month, index) => [
          month,
          Math.round((Math.sin(index / 2.4) * 40_000 + (next() - 0.4) * 30_000) * 100) / 100,
        ]),
      );
    }),
  },
  {
    key: "missing",
    title: "Missing values: gaps in months, a missing category",
    types: ["auto", "bar", "table"],
    result: once("missing", () => {
      const next = fixtures.random(23);
      const months = fixtures.periods({ year: 2025, month: 1 }, 18, "month");
      const rows: (string | number | null)[][] = [];
      for (const [index, month] of months.entries()) {
        if (index === 5 || index === 6 || index === 12) continue;
        rows.push([month, index === 9 ? null : Math.round(30_000 + next() * 20_000)]);
      }
      return fixtures.makeResult([MONTH, REVENUE], rows);
    }),
  },
  {
    key: "missing-category",
    title: "Missing values: a category with no name",
    types: ["auto", "pie"],
    result: once("missing-category", () =>
      fixtures.makeResult(
        [
          {
            name: "product__category",
            displayName: "Product → Category",
            baseType: "string",
            encoding: "dict",
          },
          REVENUE,
        ],
        [
          ["Kitchen", 412_870.4],
          [null, 98_120],
          ["Outdoor", 318_402.15],
          ["Books", null],
        ],
      ),
    ),
  },
  {
    key: "missing-month",
    title: "Missing values: rows with no month, which a time axis cannot place",
    types: ["auto", "line"],
    result: once("missing-month", fixtures.revenueByMonthUndated),
  },
  {
    key: "truncated",
    title: "Cut short: the first 2,000 rows",
    types: ["auto", "scatter"],
    result: once("truncated", () => fixtures.rawOrders(2000, { truncated: true })),
  },
  {
    key: "clock-change-spring",
    title: "Hours across a clock change: New York, March 8, 2026 (2 AM is skipped)",
    types: ["auto", "bar"],
    result: once("clock-change-spring", () => hoursAcross(3, 8)),
  },
  {
    key: "clock-change-fall",
    title: "Hours across a clock change: New York, November 1, 2026 (1 AM comes twice)",
    types: ["auto", "bar"],
    result: once("clock-change-fall", () => hoursAcross(11, 1)),
  },
  {
    key: "huge-integers",
    title: "Numbers too large for a double, kept as their digits",
    types: ["auto", "bar"],
    result: once("huge-integers", () =>
      fixtures.makeResult(
        [
          {
            name: "account_id",
            displayName: "Account ID",
            baseType: "integer",
            encoding: "string",
            semanticType: "key",
          },
          {
            name: "count",
            displayName: "Count",
            baseType: "integer",
            kind: "aggregation",
            additive: true,
          },
        ],
        [
          ["90071992547409930001", 412],
          ["90071992547409930002", 380],
          ["18446744073709551615", 211],
          ["12345678901234567890123", 96],
        ],
      ),
    ),
  },
];

/** A result made column by column: what a server sends for large results. */
function columnar(
  columns: readonly ResultColumn[],
  data: ColumnData[],
  rowCount: number,
  runId: string,
): ResultSet {
  return {
    version: RESULT_VERSION,
    runId,
    timeZone: "UTC",
    columns: [...columns],
    data,
    rowCount,
    truncated: false,
    durationMs: 0,
    cachedAt: null,
  };
}

/** 200,000 minutes of a sensor's readings: a long time series. */
function minuteSeries(): ResultSet {
  const count = 200_000;
  const next = fixtures.random(101);
  const start = Date.UTC(2026, 0, 1);
  const times: number[] = new Array(count);
  const values: number[] = new Array(count);
  let level = 50;
  for (let row = 0; row < count; row++) {
    times[row] = start + row * 60_000;
    level += (next() - 0.5) * 2 + (50 - level) * 0.001;
    values[row] = Math.round((level + Math.sin(row / 1440) * 8) * 100) / 100;
  }
  return columnar(
    [
      {
        name: "read_at",
        displayName: "Read at: Minute",
        baseType: "datetime",
        kind: "breakout",
        role: "dimension",
        unit: "minute",
        encoding: "epoch-ms",
      },
      {
        name: "avg_reading",
        displayName: "Average of Reading",
        baseType: "float",
        kind: "aggregation",
        role: "measure",
        encoding: "f64",
      },
    ],
    [times, values],
    count,
    "large-series",
  );
}

/** 50,000 orders' quantity and total: a dense scatter. */
function denseScatter(): ResultSet {
  const count = 50_000;
  const next = fixtures.random(103);
  const sizes: number[] = new Array(count);
  const totals: number[] = new Array(count);
  const codes: number[] = new Array(count);
  for (let row = 0; row < count; row++) {
    const size = Math.exp(next() * 4) + next();
    sizes[row] = Math.round(size * 100) / 100;
    totals[row] = Math.round(size * (8 + next() * 6) * (0.7 + next() * 0.6) * 100) / 100;
    codes[row] = Math.floor(next() * 5);
  }
  return columnar(
    [
      {
        name: "weight",
        displayName: "Weight (kg)",
        baseType: "float",
        kind: "raw",
        role: "measure",
        encoding: "f64",
      },
      {
        name: "total",
        displayName: "Total",
        baseType: "float",
        kind: "raw",
        role: "measure",
        semanticType: "currency",
        encoding: "f64",
      },
      {
        name: "product__category",
        displayName: "Product → Category",
        baseType: "string",
        kind: "raw",
        role: "dimension",
        encoding: "dict",
      },
    ],
    [sizes, totals, { codes, dictionary: [...fixtures.CATEGORIES] }],
    count,
    "large-scatter",
  );
}

/** 10,000 rows of 30 columns: a wide table. */
function wideTable(): ResultSet {
  const count = 10_000;
  const next = fixtures.random(107);
  const columns: ResultColumn[] = [];
  const data: ColumnData[] = [];
  for (let index = 0; index < 30; index++) {
    const kind = index % 3;
    if (kind === 0) {
      columns.push({
        name: `amount_${index}`,
        displayName: `Amount ${index}`,
        baseType: "float",
        kind: "raw",
        role: "measure",
        semanticType: "currency",
        encoding: "f64",
      });
      data.push(Array.from({ length: count }, () => Math.round(next() * 1_000_000) / 100));
    } else if (kind === 1) {
      columns.push({
        name: `label_${index}`,
        displayName: `Label ${index}`,
        baseType: "string",
        kind: "raw",
        role: "dimension",
        encoding: "dict",
      });
      data.push({
        codes: Array.from({ length: count }, () => Math.floor(next() * 40)),
        dictionary: Array.from({ length: 40 }, (_, at) => `Value ${index}-${at}`),
      });
    } else {
      columns.push({
        name: `at_${index}`,
        displayName: `Date ${index}`,
        baseType: "datetime",
        kind: "raw",
        role: "dimension",
        encoding: "epoch-ms",
      });
      const start = Date.UTC(2024, 0, 1);
      data.push(
        Array.from({ length: count }, () => start + Math.floor(next() * 3 * 365 * 86_400_000)),
      );
    }
  }
  return columnar(columns, data, count, "large-table");
}

/** The large results timed, with a setting each changes. */
export const LARGE: readonly (Sample & { type: string; change: StoredSettings })[] = [
  {
    key: "series",
    title: "A time series of 200,000 points",
    type: "line",
    change: { goal: 55, goalLabel: "Target" },
    result: once("large-series", minuteSeries),
  },
  {
    key: "scatter",
    title: "A scatter of 50,000 points",
    type: "scatter",
    change: { xScale: "log" },
    result: once("large-scatter", denseScatter),
  },
  {
    key: "table",
    title: "A table of 10,000 rows and 30 columns",
    type: "table",
    change: { totals: true },
    result: once("large-table", wideTable),
  },
];

/**
 * Results of shapes a drawing can get wrong, each drawn as the
 * visualization and settings that once drew it wrong: what is drawn must be
 * what the numbers are, and every row drawn or counted.
 */
export const EXACT: readonly (Sample & { type: string; settings?: StoredSettings })[] = [
  {
    key: "bins-around-origin",
    title: "Bins on both sides of their origin",
    type: "histogram",
    result: once("bins-around-origin", fixtures.binsAroundOrigin),
  },
  {
    key: "average-pie",
    title: "A pie of an average, two slices at most",
    type: "pie",
    settings: { maxSlices: 2 },
    result: once("average-by-team", fixtures.averageByTeam),
  },
  {
    key: "two-by-two",
    title: "Bars of two counts by two groupings",
    type: "bar",
    result: once("two-counts-by-team-and-region", fixtures.twoCountsByTeamAndRegion),
  },
  {
    key: "column-gone",
    title: "Bars saved for Sum of Total, titled Revenue, which the results no longer have",
    type: "bar",
    settings: { y: ["sum_total"], yTitle: "Revenue" },
    result: once("orders-by-status", fixtures.ordersByStatus),
  },
  {
    key: "stack-from-zero",
    title: "Stacked bars with the axis set to start at 0",
    type: "bar",
    settings: { stack: "stacked", yMin: 0 },
    result: once("two-counts-by-group", fixtures.twoCountsByGroup),
  },
  {
    key: "pivot-repeated",
    title: "A pivot of an average, two rows in one cell",
    type: "pivot",
    result: once("average-by-team-and-region", fixtures.averageByTeamAndRegion),
  },
  {
    key: "stack-across-gap",
    title: "Stacked areas across a month with no rows, leaving a gap",
    type: "area",
    settings: { stack: "stacked", missing: "gap" },
    result: once("counts-with-missing-month", fixtures.countsWithMissingMonth),
  },
  {
    key: "year-number",
    title: "Drawn automatically: revenue by month and year, the year a number",
    type: "auto",
    result: once("revenue-by-month-and-year-number", fixtures.revenueByMonthAndYearNumber),
  },
  {
    key: "trend-two-times",
    title: "A trend of two time groupings",
    type: "trend",
    result: once("revenue-by-month-and-week", fixtures.revenueByMonthAndWeek),
  },
  {
    key: "bar-labels",
    title: "Values written on bars beside a short axis",
    type: "bar",
    result: once("revenue-by-category-labels", fixtures.revenueByCategory),
  },
  {
    key: "line-sorted",
    title: "A line of months whose rows are sorted by revenue",
    type: "line",
    result: once("revenue-by-month-sorted", fixtures.revenueByMonthSortedByRevenue),
  },
  {
    key: "bars-single-times",
    title: "Bars of orders at the times they were placed",
    type: "bar",
    settings: { x: "created_at", y: ["total"] },
    result: once("raw-orders-times", () => fixtures.rawOrders(40)),
  },
];

/** A sample by key, among all the gallery's. */
export function sample(key: string): Sample | undefined {
  return [...SHOP, ...AWKWARD, ...EXACT, ...LARGE].find((entry) => entry.key === key);
}

/**
 * How the gallery shows a visualization: as listed in `EVERY_VISUALIZATION`,
 * or else on the shop's sample it fits best; undefined where it fits none.
 */
export function showcaseOf(definition: VisualizationDefinition): Showcase | undefined {
  const listed = EVERY_VISUALIZATION.find((entry) => entry.type === definition.id);
  if (listed) return listed;
  let best: { key: string; score: number } | undefined;
  for (const entry of SHOP) {
    const result = entry.result();
    const fit = definition.suitability(result.columns, resultStats(result));
    if (fit.fits && (best === undefined || fit.score > best.score)) {
      best = { key: entry.key, score: fit.score };
    }
  }
  return best && { type: definition.id, sample: best.key };
}
