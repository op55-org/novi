/**
 * The gallery: every visualization drawn with its defaults (and a few with
 * settings people change) against fixture results of a small online shop,
 * written as SVG in light and dark through Herceg's static rendering, with
 * an `index.html` showing them all. Tables, pivots, and tiles, which the web
 * app draws as HTML, are shown as plain HTML of the text Herceg's grid models
 * and the tiles write.
 *
 *   node packages/viz/scripts/gallery.ts [directory]   (default tmp/viz-gallery)
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createGridModel } from "herceg/grid/model";
import { createPivotGridModel } from "herceg/grid/pivot";
import * as fixtures from "../src/fixtures.ts";
import {
  builtinVisualizations,
  chartToSVG,
  createVisualizationRegistry,
  type Drawing,
  drawVisualization,
  gridModelOptions,
  pivotModelOptions,
  resultStats,
  type StoredSettings,
  toHercegTable,
} from "../src/index.ts";

const WIDTH = 640;
const HEIGHT = 360;

interface Entry {
  type: string;
  title: string;
  result: ReturnType<typeof fixtures.makeResult>;
  settings?: StoredSettings;
  size?: { width: number; height: number };
}

const onTime = fixtures.makeResult(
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

const entries: Entry[] = [
  { type: "table", title: "Orders, as rows", result: fixtures.rawOrders(40) },
  {
    type: "table",
    title: "Revenue by month, with totals and colors",
    result: fixtures.revenueByMonth(),
    settings: {
      totals: true,
      bars: ["count"],
      columns: {
        avg_total: {
          display: {
            thresholds: {
              base: "#fbe9e7",
              steps: [
                { value: 66, color: "#fff4cc" },
                { value: 70, color: "#e3f3ea" },
              ],
            },
          },
        },
      },
    },
  },
  {
    type: "pivot",
    title: "Orders and revenue by category and status",
    result: fixtures.revenueByCategoryAndStatus(),
  },
  { type: "number", title: "Revenue this year", result: fixtures.totalRevenue() },
  { type: "trend", title: "Revenue by month", result: fixtures.revenueTrend() },
  {
    type: "progress",
    title: "Revenue against the year's goal",
    result: fixtures.totalRevenue(),
    settings: { goal: 1_500_000 },
  },
  {
    type: "gauge",
    title: "Orders delivered on time",
    result: onTime,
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
  {
    type: "line",
    title: "Revenue by month and category",
    result: fixtures.revenueByMonthAndCategory(),
  },
  {
    type: "line",
    title: "Revenue by month, with a goal",
    result: fixtures.revenueByMonth(),
    settings: { y: ["sum_total"], goal: 60_000, goalLabel: "Monthly goal" },
  },
  {
    type: "area",
    title: "Revenue by month and category, stacked",
    result: fixtures.revenueByMonthAndCategory(),
  },
  {
    type: "area",
    title: "Share of revenue by category",
    result: fixtures.revenueByMonthAndCategory(),
    settings: { stack: "normalized" },
  },
  { type: "bar", title: "Orders by status", result: fixtures.ordersByStatus() },
  {
    type: "bar",
    title: "Revenue by month and category, stacked",
    result: fixtures.revenueByMonthAndCategory(),
    settings: { stack: "stacked" },
  },
  {
    type: "bar",
    title: "Revenue by category and year",
    result: fixtures.revenueByCategoryAndYear(),
  },
  {
    type: "row",
    title: "Revenue by product, colored by category",
    result: fixtures.revenueByProduct(),
    size: { width: WIDTH, height: 480 },
  },
  {
    type: "row",
    title: "Revenue by product, in one color",
    result: fixtures.revenueByProduct(),
    settings: { series: null },
    size: { width: WIDTH, height: 480 },
  },
  {
    type: "combo",
    title: "Revenue and orders by month",
    result: fixtures.revenueByMonth(),
    settings: { y: ["sum_total", "count"] },
  },
  { type: "pie", title: "Revenue by category", result: fixtures.revenueByCategory() },
  {
    type: "bar",
    title: "Revenue by category, the largest group with no category",
    result: fixtures.revenueByUncategorized(),
  },
  {
    type: "pie",
    title: "Revenue by category, the largest group with no category",
    result: fixtures.revenueByUncategorized(),
  },
  {
    type: "line",
    title: "Revenue by month, two rows with no month",
    result: fixtures.revenueByMonthUndated(),
    settings: { y: ["sum_total"] },
  },
  {
    type: "pie",
    title: "Orders by status, as a pie",
    result: fixtures.ordersByStatus(),
    settings: { style: "pie" },
  },
  { type: "funnel", title: "Checkout", result: fixtures.checkoutFunnel() },
  {
    type: "treemap",
    title: "Revenue by category and product",
    result: fixtures.revenueByProduct(),
  },
  {
    type: "sunburst",
    title: "Revenue by category and product",
    result: fixtures.revenueByProduct(),
  },
  {
    type: "scatter",
    title: "Orders: quantity and total",
    result: fixtures.rawOrders(400),
    settings: { x: "quantity", y: "total", color: "product__category" },
  },
  {
    type: "scatter",
    title: "Cities: customers and revenue",
    result: fixtures.customersByCity(),
    settings: { x: "count", y: "sum_total", size: "count_2" },
  },
  {
    type: "histogram",
    title: "Orders by total, in $20 bins",
    result: fixtures.ordersByTotalBins(),
  },
  {
    type: "histogram",
    title: "Order totals, binned here",
    result: fixtures.rawOrders(400),
    settings: { x: "total" },
  },
  { type: "boxplot", title: "Order totals by category", result: fixtures.rawOrders(400) },
  {
    type: "heatmap",
    title: "Orders by weekday and hour",
    result: fixtures.ordersByWeekdayAndHour(),
  },
  {
    type: "sankey",
    title: "Orders from each channel to each category",
    result: fixtures.ordersByChannelAndCategory(),
  },
  { type: "radar", title: "Revenue mix by year", result: fixtures.revenueByCategoryAndYear() },
  { type: "candlestick", title: "Euro to dollar, by week", result: fixtures.weeklyExchangeRate() },
  { type: "map", title: "Customers by city", result: fixtures.customersByCity() },
];

const out = resolve(process.argv[2] ?? join(import.meta.dirname, "../../../tmp/viz-gallery"));
mkdirSync(out, { recursive: true });
const registry = createVisualizationRegistry(builtinVisualizations());
// Every other visualization by its own example.
for (const definition of registry.list()) {
  if (entries.some(({ type }) => type === definition.id)) continue;
  const example = await definition.example?.();
  if (example === undefined) continue;
  const { title, result, settings } = example;
  entries.push({ type: definition.id, title, result, ...(settings ? { settings } : {}) });
}

const escapeHTML = (text: string) =>
  text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** A table drawing as HTML: the header and first rows as Herceg's grid model writes them. */
function gridHtml(drawing: Drawing, result: Entry["result"]): string {
  if (drawing.kind !== "grid" && drawing.kind !== "pivot") return "";
  const table = toHercegTable(result);
  const model =
    drawing.kind === "grid"
      ? createGridModel(gridModelOptions(drawing, table))
      : createPivotGridModel(pivotModelOptions(drawing, table));
  const layout = model.columnLayout;
  const rows = Math.min(model.rowCount, 14);
  const head = layout
    .map((column) => `<th class="${column.align}">${escapeHTML(column.title)}</th>`)
    .join("");
  const body: string[] = [];
  for (let row = 0; row < rows; row++) {
    body.push(
      `<tr>${layout
        .map((column, index) => {
          const cell = model.cellAt(row, index);
          const fill = cell.look?.fill ? ` style="background:${escapeHTML(cell.look.fill)}"` : "";
          return `<td class="${column.align}"${fill}>${escapeHTML(cell.text)}</td>`;
        })
        .join("")}</tr>`,
    );
  }
  const totals = model.totalsRow;
  if (totals) {
    body.push(
      `<tr class="totals">${layout.map((column, index) => `<td class="${column.align}">${escapeHTML(totals.textAt(index))}</td>`).join("")}</tr>`,
    );
  }
  const more =
    model.rowCount > rows ? `<p class="note">… ${model.rowCount - rows} more rows</p>` : "";
  return `<div class="grid"><table><thead><tr>${head}</tr></thead><tbody>${body.join("")}</tbody></table>${more}</div>`;
}

/** A tile as HTML, as the web app might draw it. */
function tileHtml(drawing: Drawing, mode: "light" | "dark", name: string): string {
  if (drawing.kind !== "tile") return "";
  const { tile } = drawing;
  if (tile.type === "number") {
    return `<div class="tile"><div class="value">${escapeHTML(tile.text)}</div><div class="label">${escapeHTML(tile.label)}</div><div class="note">short: ${escapeHTML(tile.compact)}</div></div>`;
  }
  if (tile.type === "progress") {
    const width = Math.min(100, Math.max(0, (tile.share ?? 0) * 100));
    return `<div class="tile"><div class="value">${escapeHTML(tile.text)}</div><div class="label">${escapeHTML(tile.label)}</div><div class="bar"><span style="width:${width}%;background:${escapeHTML(tile.color)}"></span></div><div class="note">${escapeHTML(tile.shareText)} of ${escapeHTML(tile.goalText)}</div></div>`;
  }
  const sparkline = tile.sparkline ? `${name}-${mode}-sparkline.svg` : null;
  if (tile.sparkline && sparkline) {
    writeFileSync(
      join(out, sparkline),
      chartToSVG(
        { kind: "chart", options: tile.sparkline, series: [], marks: {}, truncated: false },
        { width: 280, height: 64 },
      ),
    );
  }
  const tone = tile.good === null ? "flat" : tile.good ? "good" : "bad";
  return `<div class="tile"><div class="value">${escapeHTML(tile.text)}</div><div class="label">${escapeHTML(tile.label)} · ${escapeHTML(tile.period)}</div><div class="change ${tone}">${escapeHTML(tile.changeText ?? "–")} vs. ${escapeHTML(tile.previousPeriod ?? "–")} (${escapeHTML(tile.previousText ?? "–")})</div>${sparkline ? `<img src="${sparkline}" alt="">` : ""}</div>`;
}

const figures: string[] = [];
let failures = 0;
for (const [index, entry] of entries.entries()) {
  const name = `${String(index + 1).padStart(2, "0")}-${entry.type}`;
  const size = entry.size ?? { width: WIDTH, height: HEIGHT };
  const auto = registry.automatic(entry.result.columns, resultStats(entry.result));
  const panes: string[] = [];
  const notes: string[] = [];
  for (const mode of ["light", "dark"] as const) {
    try {
      const drawn = await drawVisualization(
        registry,
        entry.result,
        { type: entry.type, settings: entry.settings ?? {} },
        { timeZone: entry.result.timeZone, locale: "en-US", ...size, mode: "static", theme: mode },
      );
      if (mode === "light") {
        notes.push(...drawn.issues.map((issue) => issue.message));
        notes.push(...(drawn.drawing.issues ?? []).map((issue) => issue.message));
      }
      const { drawing } = drawn;
      let html: string;
      if (drawing.kind === "chart") {
        const file = `${name}-${mode}.svg`;
        writeFileSync(join(out, file), chartToSVG(drawing, size));
        html = `<img src="${file}" width="${size.width}" height="${size.height}" alt="${escapeHTML(entry.title)}">`;
      } else if (drawing.kind === "tile") {
        html = tileHtml(drawing, mode, name);
      } else {
        html = gridHtml(drawing, entry.result);
      }
      panes.push(`<div class="pane ${mode}">${html}</div>`);
    } catch (error) {
      failures++;
      const message = error instanceof Error ? error.message : String(error);
      panes.push(`<div class="pane ${mode}"><pre class="error">${escapeHTML(message)}</pre></div>`);
      console.error(`${name} (${mode}): ${message}`);
    }
  }
  const autoNote = auto === entry.type ? "automatic choice" : `automatic choice: ${auto}`;
  figures.push(
    `<section><h2>${escapeHTML(entry.title)} <small>${escapeHTML(entry.type)} · ${escapeHTML(autoNote)}${entry.settings ? " · with settings" : ""}</small></h2>${
      notes.length > 0 ? `<p class="note">${notes.map(escape).join("<br>")}</p>` : ""
    }<div class="panes">${panes.join("")}</div></section>`,
  );
}

writeFileSync(
  join(out, "index.html"),
  `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Novi visualizations</title>
<style>
  body { margin: 0; padding: 24px; font: 14px/20px system-ui, sans-serif; background: #f2f4f3; color: #10262b; }
  h1 { font-size: 22px; }
  h2 { font-size: 16px; margin: 32px 0 8px; }
  h2 small { font-weight: 400; color: #51666b; margin-left: 8px; }
  .panes { display: flex; flex-wrap: wrap; gap: 16px; }
  .pane { border: 1px solid #d8dfde; border-radius: 10px; padding: 12px; background: #ffffff; overflow: auto; max-width: 100%; }
  .pane.dark { background: #14232a; border-color: #27393f; color: #e7eeee; }
  .note { color: #7f9195; font-size: 12.5px; margin: 4px 0; }
  .error { color: #b3261e; white-space: pre-wrap; max-width: ${WIDTH}px; }
  .grid table { border-collapse: collapse; font-variant-numeric: tabular-nums; }
  .grid th, .grid td { padding: 4px 10px; border-bottom: 1px solid #d8dfde; white-space: nowrap; }
  .dark .grid th, .dark .grid td { border-color: #27393f; }
  .grid .end { text-align: right; } .grid .center { text-align: center; } .grid .start { text-align: left; }
  .grid .totals td { font-weight: 650; }
  .dark .grid td[style] { color: #10262b; }
  .tile { width: 280px; padding: 8px; }
  .tile .value { font-size: 40px; line-height: 48px; font-weight: 650; font-variant-numeric: tabular-nums; }
  .tile .label { color: #51666b; } .dark .tile .label { color: #9baeb1; }
  .tile .change.good { color: #1f7a4d; } .tile .change.bad { color: #b3261e; }
  .dark .tile .change.good { color: #6fd3a0; } .dark .tile .change.bad { color: #ff8a80; }
  .tile .bar { height: 10px; border-radius: 5px; background: #e9edec; margin: 8px 0; overflow: hidden; }
  .dark .tile .bar { background: #1b2e35; }
  .tile .bar span { display: block; height: 100%; }
</style>
</head>
<body>
<h1>Novi visualizations</h1>
<p>Each visualization with its defaults (and some with settings people change), light and dark, ${WIDTH} × ${HEIGHT} unless noted. Charts are Herceg's static SVG; tables and tiles are plain HTML of the text Herceg's grid models and the tiles write.</p>
${figures.join("\n")}
</body>
</html>
`,
);
console.log(
  `Wrote ${entries.length} entries to ${out}${failures > 0 ? `, ${failures} failed` : ""}.`,
);
if (failures > 0) process.exitCode = 1;
