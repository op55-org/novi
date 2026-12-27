import {
  addUnits,
  type BaseType,
  type ColumnData,
  type ColumnEncoding,
  RESULT_VERSION,
  type ResultColumn,
  type ResultSet,
  type TimeUnit,
  valueAt,
  zonedToEpoch,
} from "@novi/core";

/**
 * Results of the kind Novi's sample database gives (three years of a small
 * online shop), written by hand in the result format, with numbers from a
 * seeded generator so every run draws the same charts. For tests, the
 * static gallery, and the web app's developer gallery (`@novi/viz/fixtures`);
 * never part of what an app draws.
 */

type Value = string | number | boolean | null;

/** A column's description; the encoding follows from the base type unless given. */
export type ColumnSpec = Partial<ResultColumn> & Pick<ResultColumn, "name" | "baseType">;

const ENCODINGS: Partial<Record<BaseType, ColumnEncoding>> = {
  integer: "f64",
  float: "f64",
  decimal: "f64",
  date: "epoch-ms",
  datetime: "epoch-ms",
  boolean: "bool",
};

let runs = 0;

/** A result from column descriptions and rows of values in column order. */
export function makeResult(
  specs: readonly ColumnSpec[],
  rows: readonly (readonly Value[])[],
  options: { timeZone?: string; truncated?: boolean; dictionary?: readonly string[] } = {},
): ResultSet {
  const columns: ResultColumn[] = specs.map((spec) => {
    const role = spec.role ?? (spec.kind === "aggregation" ? "measure" : "dimension");
    return {
      displayName: spec.displayName ?? humanize(spec.name),
      kind: spec.kind ?? "breakout",
      role,
      encoding: spec.encoding ?? ENCODINGS[spec.baseType] ?? "string",
      ...spec,
    } as ResultColumn;
  });
  const data: ColumnData[] = columns.map((column, index) => {
    const values = rows.map((row) => row[index] ?? null);
    if (column.encoding === "dict") {
      const dictionary = [
        ...new Set(values.filter((value): value is string => typeof value === "string")),
      ];
      return {
        codes: values.map((value) => (typeof value === "string" ? dictionary.indexOf(value) : -1)),
        dictionary,
      };
    }
    if (column.encoding === "bool")
      return values.map((value) => (typeof value === "boolean" ? value : null));
    if (column.encoding === "f64" || column.encoding === "epoch-ms") {
      return values.map((value) => (typeof value === "number" ? value : null));
    }
    return values.map((value) => (value === null ? null : String(value)));
  });
  runs += 1;
  return {
    version: RESULT_VERSION,
    runId: `fixture-${runs}`,
    timeZone: options.timeZone ?? "UTC",
    columns,
    data,
    rowCount: rows.length,
    truncated: options.truncated ?? false,
    durationMs: 12,
    computedAt: "2026-03-02T09:00:00.000Z",
    fromCache: false,
  };
}

function humanize(name: string): string {
  const text = name.replace(/_/g, " ");
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** A seeded generator (mulberry32), so fixtures are the same on every run. */
export function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const round = (value: number, digits = 2) => Math.round(value * 10 ** digits) / 10 ** digits;

/** The starts of `count` units from `from`, in a zone. */
export function periods(
  from: { year: number; month: number; day?: number },
  count: number,
  unit: TimeUnit,
  timeZone = "UTC",
): number[] {
  const first = zonedToEpoch({ year: from.year, month: from.month, day: from.day ?? 1 }, timeZone);
  return Array.from({ length: count }, (_, index) => addUnits(first, index, unit, timeZone));
}

/** The shop's product categories, in the order fixtures list them. */
export const CATEGORIES = ["Kitchen", "Outdoor", "Books", "Toys", "Garden"] as const;
const SEASON = [0.82, 0.78, 0.9, 0.95, 1.02, 1.0, 0.97, 0.99, 1.04, 1.08, 1.32, 1.55];

const MONTH: ColumnSpec = {
  name: "created_at_month",
  displayName: "Created at: Month",
  baseType: "datetime",
  unit: "month",
  semanticType: "created-at",
};
const CATEGORY: ColumnSpec = {
  name: "product__category",
  displayName: "Product → Category",
  baseType: "string",
  encoding: "dict",
  semanticType: "category",
};
const REVENUE: ColumnSpec = {
  name: "sum_total",
  displayName: "Sum of Total",
  baseType: "float",
  kind: "aggregation",
  semanticType: "currency",
  additive: true,
};
const ORDERS: ColumnSpec = {
  name: "count",
  displayName: "Count",
  baseType: "integer",
  kind: "aggregation",
  additive: true,
};

/** Revenue by month and product category: 35 months of five categories. */
export function revenueByMonthAndCategory(timeZone = "UTC"): ResultSet {
  const next = random(7);
  const months = periods({ year: 2024, month: 1 }, 35, "month", timeZone);
  const base: Record<string, number> = {
    Kitchen: 9200,
    Outdoor: 6400,
    Books: 3100,
    Toys: 4800,
    Garden: 5200,
  };
  const growth: Record<string, number> = {
    Kitchen: 0.012,
    Outdoor: 0.02,
    Books: 0.004,
    Toys: 0.015,
    Garden: 0.018,
  };
  const rows: Value[][] = [];
  months.forEach((month, index) => {
    for (const category of CATEGORIES) {
      const season = SEASON[index % 12] ?? 1;
      const garden =
        category === "Garden" ? 1 + 0.6 * Math.sin((((index % 12) - 2) / 12) * Math.PI * 2) : 1;
      const value =
        (base[category] ?? 0) *
        (1 + (growth[category] ?? 0)) ** index *
        season *
        garden *
        (0.92 + next() * 0.16);
      rows.push([month, category, round(value)]);
    }
  });
  return makeResult([MONTH, CATEGORY, REVENUE], rows, { timeZone });
}

/**
 * Revenue and orders by month and product category: two measures split by
 * five categories, ten series, more than the palette has colors for.
 */
export function revenueAndOrdersByMonthAndCategory(): ResultSet {
  const source = revenueByMonthAndCategory();
  const next = random(29);
  const rows: Value[][] = [];
  const [months, categories, revenue] = source.data;
  for (let row = 0; row < 30; row++) {
    const total = (revenue as (number | null)[])[row] ?? 0;
    rows.push([
      (months as (number | null)[])[row] ?? null,
      (categories as { codes: number[]; dictionary: string[] }).dictionary[
        (categories as { codes: number[] }).codes[row] ?? -1
      ] ?? null,
      total,
      Math.round(total / (38 + next() * 8)),
    ]);
  }
  return makeResult([MONTH, CATEGORY, REVENUE, ORDERS], rows);
}

/** Revenue and cost by month and region: two measures split by a grouping, six months of two regions. */
export function revenueAndCostByMonthAndRegion(): ResultSet {
  const months = periods({ year: 2026, month: 1 }, 6, "month");
  const next = random(23);
  const rows: Value[][] = [];
  months.forEach((month, index) => {
    for (const [region, size] of [
      ["North", 1],
      ["South", 0.7],
    ] as const) {
      const revenue = round((40_000 + index * 2_500 + next() * 6_000) * size);
      rows.push([month, region, revenue, round(revenue * (0.55 + next() * 0.2))]);
    }
  });
  return makeResult(
    [
      MONTH,
      { name: "region", displayName: "Region", baseType: "string" },
      { ...REVENUE, displayName: "Revenue" },
      {
        name: "sum_cost",
        displayName: "Cost",
        baseType: "float",
        kind: "aggregation",
        semanticType: "currency",
        additive: true,
      },
    ],
    rows,
  );
}

/** Revenue, orders, and average order value by month. */
export function revenueByMonth(timeZone = "UTC"): ResultSet {
  const next = random(11);
  const months = periods({ year: 2024, month: 1 }, 35, "month", timeZone);
  const rows = months.map((month, index) => {
    const orders = Math.round(
      380 * 1.017 ** index * (SEASON[index % 12] ?? 1) * (0.93 + next() * 0.14),
    );
    const average = 61 + index * 0.35 + next() * 6;
    return [month, round(orders * average), orders, round(average)];
  });
  return makeResult(
    [
      MONTH,
      REVENUE,
      ORDERS,
      {
        name: "avg_total",
        displayName: "Average of Total",
        baseType: "float",
        kind: "aggregation",
        semanticType: "currency",
      },
    ],
    rows,
    { timeZone },
  );
}

/** Orders by status. */
export function ordersByStatus(): ResultSet {
  return makeResult(
    [
      {
        name: "status",
        displayName: "Status",
        baseType: "string",
        encoding: "dict",
        semanticType: "category",
      },
      ORDERS,
    ],
    [
      ["Delivered", 9412],
      ["Shipped", 1186],
      ["Paid", 742],
      ["Pending", 318],
      ["Cancelled", 441],
      ["Refunded", 203],
    ],
  );
}

/** Revenue by product category (one grouping). */
export function revenueByCategory(): ResultSet {
  return makeResult(
    [CATEGORY, REVENUE],
    [
      ["Kitchen", 412_870.4],
      ["Outdoor", 318_402.15],
      ["Garden", 287_115.9],
      ["Toys", 231_660.05],
      ["Books", 118_204.6],
    ],
  );
}

/**
 * Revenue by product category where products without a category make the
 * largest group: a database returns that group, with no category, for
 * every grouping of a column with missing values.
 */
export function revenueByUncategorized(): ResultSet {
  return makeResult(
    [CATEGORY, REVENUE],
    [
      ["Kitchen", 412_870.4],
      [null, 498_115.75],
      ["Outdoor", 318_402.15],
      ["Garden", 287_115.9],
      ["Books", 118_204.6],
    ],
  );
}

/** Revenue by month where two rows have no month: rows a time axis cannot place. */
export function revenueByMonthUndated(): ResultSet {
  const result = revenueByMonth();
  const months = result.data[0];
  if (Array.isArray(months)) {
    months[5] = null;
    months[17] = null;
  }
  return result;
}

/** Revenue by product: many categories, for row charts and treemaps. */
export function revenueByProduct(): ResultSet {
  const next = random(23);
  const products: [string, string][] = [
    ["Kitchen", "Chef's knife"],
    ["Kitchen", "Cast iron pan"],
    ["Kitchen", "Espresso maker"],
    ["Kitchen", "Cutting board"],
    ["Kitchen", "Kettle"],
    ["Outdoor", "Tent, 2 person"],
    ["Outdoor", "Sleeping bag"],
    ["Outdoor", "Headlamp"],
    ["Outdoor", "Hiking poles"],
    ["Books", "Field guide to birds"],
    ["Books", "Bread baking"],
    ["Books", "Atlas of islands"],
    ["Toys", "Wooden train set"],
    ["Toys", "Kite"],
    ["Toys", "Puzzle, 1000 pieces"],
    ["Garden", "Pruning shears"],
    ["Garden", "Raised bed kit"],
    ["Garden", "Watering can"],
    ["Garden", "Seed starter tray"],
  ];
  return makeResult(
    [
      CATEGORY,
      {
        name: "product__title",
        displayName: "Product → Title",
        baseType: "string",
        encoding: "string",
        semanticType: "title",
      },
      REVENUE,
    ],
    products.map(([category, title]) => [category, title, round(8000 + next() * 90_000)]),
  );
}

/** The checkout funnel: sessions reaching each step. */
export function checkoutFunnel(): ResultSet {
  return makeResult(
    [
      { name: "step", displayName: "Step", baseType: "string" },
      { ...ORDERS, displayName: "Sessions" },
    ],
    [
      ["Visited the shop", 48_210],
      ["Viewed a product", 31_877],
      ["Added to cart", 9_642],
      ["Started checkout", 5_903],
      ["Paid", 4_418],
    ],
  );
}

/** The checkout funnel as unique visitors reaching each step: a distinct count, which does not add up. */
export function checkoutVisitors(): ResultSet {
  return makeResult(
    [
      { name: "step", displayName: "Step", baseType: "string" },
      {
        name: "count_distinct_visitor",
        displayName: "Distinct values of Visitor",
        baseType: "integer",
        kind: "aggregation",
        additive: false,
      },
    ],
    [
      ["Visited the shop", 21_044],
      ["Viewed a product", 15_310],
      ["Added to cart", 5_206],
      ["Paid", 2_871],
    ],
  );
}

/** One number: revenue this year. */
export function totalRevenue(): ResultSet {
  return makeResult([REVENUE], [[1_368_253.1]]);
}

/** One share: the orders delivered on time, as a share of all orders. */
export function onTimeShare(): ResultSet {
  return makeResult(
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
}

/** Orders by the order total, in bins $20 wide. */
export function ordersByTotalBins(): ResultSet {
  const counts = [412, 1650, 2380, 2104, 1588, 1102, 760, 498, 330, 214, 140, 88, 51, 30, 17, 9];
  return makeResult(
    [
      {
        name: "total_bins",
        displayName: "Total: 20 bins",
        baseType: "float",
        semanticType: "currency",
        binning: { width: 20, origin: 0 },
      },
      ORDERS,
    ],
    counts.map((count, index) => [index * 20, count]),
  );
}

/** Orders by the order total, in bins $20 wide, and by the discount, in bins $4 wide. */
export function ordersByTotalAndDiscountBins(): ResultSet {
  const orders = rawOrders(4000);
  const binOf = (name: string, row: number, width: number) => {
    const data = orders.data[orders.columns.findIndex((column) => column.name === name)];
    return Math.floor(Number(data === undefined ? 0 : valueAt(data, row)) / width) * width;
  };
  const counts = new Map<string, [number, number, number]>();
  for (let row = 0; row < orders.rowCount; row++) {
    const total = binOf("total", row, 20);
    const discount = binOf("discount", row, 4);
    const bin = counts.get(`${total} ${discount}`) ?? [total, discount, 0];
    bin[2]++;
    counts.set(`${total} ${discount}`, bin);
  }
  return makeResult(
    [
      {
        name: "total_bins",
        displayName: "Total: $20 bins",
        baseType: "float",
        semanticType: "currency",
        binning: { width: 20, origin: 0 },
      },
      {
        name: "discount_bins",
        displayName: "Discount: $4 bins",
        baseType: "float",
        semanticType: "currency",
        binning: { width: 4, origin: 0 },
      },
      ORDERS,
    ],
    [...counts.values()].sort((a, b) => a[0] - b[0] || a[1] - b[1]),
  );
}

/** Raw orders, as an unsummarized question returns them. */
export function rawOrders(count = 400, options: { truncated?: boolean } = {}): ResultSet {
  const next = random(5);
  const statuses = ["Delivered", "Delivered", "Delivered", "Shipped", "Paid", "Cancelled"];
  const start = Date.UTC(2026, 9, 1);
  const rows: Value[][] = [];
  for (let id = 1; id <= count; id++) {
    const category = CATEGORIES[Math.floor(next() * CATEGORIES.length)] ?? "Books";
    const quantity = 1 + Math.floor(next() ** 2 * 5);
    const unit = { Kitchen: 38, Outdoor: 64, Books: 18, Toys: 27, Garden: 31 }[category];
    const total = round(quantity * unit * (0.7 + next() * 0.8));
    rows.push([
      1000 + id,
      start + Math.floor(next() * 60 * 86_400_000),
      statuses[Math.floor(next() * statuses.length)] ?? "Paid",
      category,
      quantity,
      total,
      round(total * (0.05 + next() * 0.1)),
      next() < 0.18,
    ]);
  }
  return makeResult(
    [
      {
        name: "id",
        displayName: "ID",
        baseType: "integer",
        kind: "raw",
        role: "dimension",
        semanticType: "key",
      },
      {
        name: "created_at",
        displayName: "Created at",
        baseType: "datetime",
        kind: "raw",
        semanticType: "created-at",
      },
      {
        name: "status",
        displayName: "Status",
        baseType: "string",
        kind: "raw",
        encoding: "dict",
        semanticType: "category",
      },
      {
        name: "product__category",
        displayName: "Product → Category",
        baseType: "string",
        kind: "raw",
        encoding: "dict",
        semanticType: "category",
      },
      {
        name: "quantity",
        displayName: "Quantity",
        baseType: "integer",
        kind: "raw",
        role: "measure",
        semanticType: "quantity",
      },
      {
        name: "total",
        displayName: "Total",
        baseType: "float",
        kind: "raw",
        role: "measure",
        semanticType: "currency",
      },
      {
        name: "discount",
        displayName: "Discount",
        baseType: "float",
        kind: "raw",
        role: "measure",
        semanticType: "currency",
      },
      { name: "first_order", displayName: "First order", baseType: "boolean", kind: "raw" },
    ],
    rows,
    options,
  );
}

/** Customers by city, with each city's place: for a map of points. */
export function customersByCity(): ResultSet {
  const cities: [string, number, number, number, number, number?][] = [
    ["Podgorica", 42.441, 19.263, 412, 31_240],
    ["Budva", 42.291, 18.84, 168, 14_410],
    ["Kotor", 42.425, 18.771, 133, 11_920],
    ["Herceg Novi", 42.453, 18.531, 121, 9_870],
    ["Bar", 42.093, 19.1, 140, 10_220],
    ["Nikšić", 42.773, 18.944, 188, 12_660],
    ["Ulcinj", 41.929, 19.224, 77, 5_130],
    ["Cetinje", 42.39, 18.914, 64, 4_480],
    ["Bijelo Polje", 43.038, 19.748, 58, 3_920],
    ["Pljevlja", 43.357, 19.358, 41, 2_870],
    ["Tivat", 42.436, 18.696, 96, 8_410],
    ["Berane", 42.843, 19.873, 37, 2_390],
  ];
  return makeResult(
    [
      { name: "city", displayName: "City", baseType: "string", semanticType: "city" },
      { name: "latitude", displayName: "Latitude", baseType: "float", semanticType: "latitude" },
      { name: "longitude", displayName: "Longitude", baseType: "float", semanticType: "longitude" },
      { ...ORDERS, name: "count", displayName: "Customers" },
      { ...ORDERS, name: "count_2", displayName: "Orders" },
      { ...REVENUE },
    ],
    cities.map(([city, lat, lon, customers, revenue]) => [
      city,
      lat,
      lon,
      customers,
      Math.round(revenue / 68),
      revenue,
    ]),
  );
}

/** Orders by weekday and hour of day: for a heatmap. */
export function ordersByWeekdayAndHour(): ResultSet {
  const next = random(31);
  const days = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
  const rows: Value[][] = [];
  days.forEach((day, d) => {
    for (let hour = 0; hour < 24; hour++) {
      const daytime =
        Math.exp(-(((hour - 20) / 4.5) ** 2)) + 0.6 * Math.exp(-(((hour - 12.5) / 2.5) ** 2));
      const weekend = d >= 5 ? 1.35 : 1;
      rows.push([day, hour, Math.round((6 + 120 * daytime * weekend) * (0.85 + next() * 0.3))]);
    }
  });
  return makeResult(
    [
      {
        name: "created_at_day_of_week",
        displayName: "Created at: Day of week",
        baseType: "string",
      },
      {
        name: "created_at_hour_of_day",
        displayName: "Created at: Hour of day",
        baseType: "integer",
      },
      ORDERS,
    ],
    rows,
  );
}

/** Orders from each marketing channel to each category: for a Sankey diagram. */
export function ordersByChannelAndCategory(): ResultSet {
  const flows: [string, string, number][] = [
    ["Search", "Kitchen", 2140],
    ["Search", "Outdoor", 1610],
    ["Search", "Books", 520],
    ["Social", "Toys", 1330],
    ["Social", "Kitchen", 810],
    ["Social", "Garden", 640],
    ["Email", "Garden", 1210],
    ["Email", "Kitchen", 930],
    ["Email", "Books", 380],
    ["Direct", "Outdoor", 990],
    ["Direct", "Toys", 450],
    ["Direct", "Garden", 700],
  ];
  return makeResult(
    [{ name: "channel", displayName: "Channel", baseType: "string" }, { ...CATEGORY }, ORDERS],
    flows,
  );
}

/** Items moved from shop to shop: both ways between some, and to one that sends none on. */
export function itemsBetweenShops(): ResultSet {
  const moves: [string, string, number][] = [
    ["Podgorica", "Budva", 940],
    ["Podgorica", "Kotor", 610],
    ["Podgorica", "Nikšić", 720],
    ["Podgorica", "Bar", 480],
    ["Budva", "Podgorica", 260],
    ["Budva", "Kotor", 190],
    ["Budva", "Cetinje", 120],
    ["Kotor", "Herceg Novi", 330],
    ["Kotor", "Budva", 150],
    ["Kotor", "Tivat", 270],
    ["Nikšić", "Podgorica", 310],
    ["Nikšić", "Plužine", 90],
    ["Bar", "Ulcinj", 240],
    ["Bar", "Budva", 110],
    ["Tivat", "Herceg Novi", 80],
  ];
  return makeResult(
    [
      { name: "from_shop", displayName: "From shop", baseType: "string" },
      { name: "to_shop", displayName: "To shop", baseType: "string" },
      {
        name: "sum_items",
        displayName: "Items moved",
        baseType: "integer",
        kind: "aggregation",
        additive: true,
      },
    ],
    moves,
  );
}

/**
 * The latest order and the first product title sold by channel and
 * category: measures that are a time and a text, not numbers. Email never
 * sold Toys, and Direct's latest Books order has no date.
 */
export function latestOrderByChannelAndCategory(): ResultSet {
  const days = periods({ year: 2026, month: 11, day: 2 }, 9, "day");
  return makeResult(
    [
      { name: "channel", displayName: "Channel", baseType: "string" },
      { ...CATEGORY },
      {
        name: "max_created_at",
        displayName: "Max of Created at",
        baseType: "date",
        kind: "aggregation",
        role: "measure",
      },
      {
        name: "min_product__title",
        displayName: "Min of Product → Title",
        baseType: "string",
        kind: "aggregation",
        role: "measure",
      },
    ],
    [
      ["Search", "Kitchen", days[8] ?? 0, "Bread knife"],
      ["Search", "Books", days[6] ?? 0, "Atlas of trees"],
      ["Email", "Kitchen", days[3] ?? 0, "Cast iron pan"],
      ["Email", "Books", days[7] ?? 0, "Atlas of trees"],
      ["Direct", "Kitchen", days[1] ?? 0, "Bread knife"],
      ["Direct", "Books", null, "Field guide"],
      ["Direct", "Toys", days[5] ?? 0, "Kite"],
    ],
  );
}

/** Revenue by category and year: for a radar of each year's mix. */
export function revenueByCategoryAndYear(): ResultSet {
  const next = random(41);
  const rows: Value[][] = [];
  for (const year of [2024, 2025, 2026]) {
    for (const category of CATEGORIES) {
      rows.push([category, String(year), round(60_000 + next() * 90_000 + (year - 2024) * 15_000)]);
    }
  }
  return makeResult(
    [
      CATEGORY,
      { name: "created_at_year", displayName: "Created at: Year", baseType: "string" },
      REVENUE,
    ],
    rows,
  );
}

/** A week's open, high, low, and close of the shop's euro to dollar rate. */
export function weeklyExchangeRate(): ResultSet {
  const next = random(53);
  const weeks = periods({ year: 2026, month: 3, day: 2 }, 30, "week");
  let close = 1.082;
  const rows = weeks.map((week) => {
    const open = close;
    close = round(open * (1 + (next() - 0.48) * 0.018), 4);
    const high = round(Math.max(open, close) * (1 + next() * 0.006), 4);
    const low = round(Math.min(open, close) * (1 - next() * 0.006), 4);
    return [week, open, high, low, close];
  });
  const price = (name: string): ColumnSpec => ({
    name,
    displayName: humanize(name),
    baseType: "float",
    kind: "aggregation",
  });
  return makeResult(
    [
      { name: "week", displayName: "Week", baseType: "date", unit: "week" },
      price("open"),
      price("high"),
      price("low"),
      price("close"),
    ],
    rows,
  );
}

/** Orders and revenue by category and status, for a pivot table. */
export function revenueByCategoryAndStatus(): ResultSet {
  const next = random(61);
  const statuses = ["Delivered", "Shipped", "Paid", "Cancelled"];
  const rows: Value[][] = [];
  for (const category of CATEGORIES) {
    for (const status of statuses) {
      const share = { Delivered: 0.78, Shipped: 0.1, Paid: 0.07, Cancelled: 0.05 }[status] ?? 0.1;
      const orders = Math.round(2400 * share * (0.6 + next() * 0.8));
      rows.push([category, status, orders, round(orders * (40 + next() * 30))]);
    }
  }
  return makeResult(
    [
      CATEGORY,
      { name: "status", displayName: "Status", baseType: "string", encoding: "dict" },
      ORDERS,
      REVENUE,
    ],
    rows,
  );
}

/** Revenue this month and last, by month: for a trend. */
export function revenueTrend(): ResultSet {
  const full = revenueByMonth();
  return makeResult(
    full.columns.slice(0, 2).map((column) => ({ ...column })),
    Array.from({ length: full.rowCount }, (_, row) => [
      (full.data[0] as number[])[row] ?? null,
      (full.data[1] as number[])[row] ?? null,
    ]),
  );
}

// Small results of shapes a drawing can get wrong, each the smallest of its
// kind: what the accounting tests and the galleries draw every
// visualization with.

const AVERAGE: ColumnSpec = {
  name: "avg_total",
  displayName: "Average of Total",
  baseType: "float",
  kind: "aggregation",
  semanticType: "currency",
  additive: false,
};
const TEAM: ColumnSpec = { name: "team", displayName: "Team", baseType: "string" };
const REGION: ColumnSpec = { name: "region", displayName: "Region", baseType: "string" };
const amount = (name: string, displayName: string): ColumnSpec => ({
  name,
  displayName,
  baseType: "integer",
  kind: "aggregation",
  additive: true,
});

/** Counts in bins 10 wide, two of them below the bins' origin of 0. */
export function binsAroundOrigin(): ResultSet {
  return makeResult(
    [
      {
        name: "change_bins",
        displayName: "Change: 10 bins",
        baseType: "integer",
        binning: { width: 10, origin: 0 },
      },
      ORDERS,
    ],
    [
      [-20, 1],
      [-10, 2],
      [0, 3],
      [10, 4],
    ],
  );
}

/** An average by team: numbers that do not add up. */
export function averageByTeam(): ResultSet {
  return makeResult(
    [TEAM, AVERAGE],
    [
      ["A", 10],
      ["B", 20],
      ["C", 30],
    ],
  );
}

/** Two counts by team and region: two groupings and two measures. */
export function twoCountsByTeamAndRegion(): ResultSet {
  return makeResult(
    [TEAM, REGION, amount("open", "Open"), amount("closed", "Closed")],
    [
      ["A", "East", 10, 4],
      ["A", "West", 6, 8],
      ["B", "East", 7, 3],
      ["B", "West", 9, 5],
    ],
  );
}

/** Two counts by group whose sums are larger than either. */
export function twoCountsByGroup(): ResultSet {
  return makeResult(
    [
      { name: "group", displayName: "Group", baseType: "string" },
      amount("a", "A"),
      amount("b", "B"),
    ],
    [
      ["A", 60, 70],
      ["B", 30, 40],
    ],
  );
}

/** A count by month and kind, with no row for February. */
export function countsWithMissingMonth(): ResultSet {
  const [january, , march] = periods({ year: 2026, month: 1 }, 3, "month");
  return makeResult(
    [MONTH, { name: "kind", displayName: "Kind", baseType: "string" }, ORDERS],
    [
      [january ?? 0, "Online", 5],
      [january ?? 0, "In store", 3],
      [march ?? 0, "Online", 6],
      [march ?? 0, "In store", 4],
    ],
  );
}

/** Revenue by month and year, the year a number. */
export function revenueByMonthAndYearNumber(): ResultSet {
  const months = periods({ year: 2026, month: 1 }, 3, "month");
  const rows: Value[][] = [];
  for (const year of [2025, 2026]) {
    months.forEach((month, index) => {
      rows.push([month, year, 1000 + index * 150 + (year - 2025) * 300]);
    });
  }
  return makeResult(
    [
      MONTH,
      { name: "created_at_year", displayName: "Created at: Year", baseType: "integer" },
      REVENUE,
    ],
    rows,
  );
}

/** Revenue by month and by week: two time groupings, so a month has several rows. */
export function revenueByMonthAndWeek(): ResultSet {
  const [january, february] = periods({ year: 2026, month: 1 }, 2, "month");
  const weeks = periods({ year: 2026, month: 1, day: 5 }, 6, "week");
  return makeResult(
    [
      MONTH,
      {
        name: "created_at_week",
        displayName: "Created at: Week",
        baseType: "datetime",
        unit: "week",
      },
      REVENUE,
    ],
    weeks.map((week, index) => [
      index < 4 ? (january ?? 0) : (february ?? 0),
      week,
      900 + index * 70,
    ]),
  );
}

/** An average by team and region where one team and region has two rows. */
export function averageByTeamAndRegion(): ResultSet {
  return makeResult(
    [TEAM, REGION, AVERAGE],
    [
      ["A", "East", 10],
      ["A", "East", 20],
      ["A", "West", 30],
      ["B", "East", 40],
      ["B", "West", 50],
    ],
  );
}

/** Revenue by month, the rows sorted by revenue, largest first, as a question may sort them. */
export function revenueByMonthSortedByRevenue(): ResultSet {
  const months = periods({ year: 2026, month: 1 }, 6, "month");
  const revenue = [3_200, 5_400, 4_100, 6_800, 2_900, 5_900];
  const rows = months.map((month, index) => [month, revenue[index] ?? 0]);
  return makeResult(
    [MONTH, REVENUE],
    rows.sort((a, b) => Number(b[1]) - Number(a[1])),
  );
}

export {
  type AskedWindow,
  blockAcross,
  type FixtureRow,
  type FixtureTarget,
  WindowsFixture,
  type WindowsFixtureOptions,
} from "./windows-fixture.ts";
