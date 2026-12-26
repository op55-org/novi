import type { VisualizationDefinition } from "./contracts.ts";
import { area } from "./visualizations/area/definition.ts";
import { bar } from "./visualizations/bar/definition.ts";
import { boxplot } from "./visualizations/boxplot/definition.ts";
import { calendar } from "./visualizations/calendar/definition.ts";
import { candlestick } from "./visualizations/candlestick/definition.ts";
import { change } from "./visualizations/change/definition.ts";
import { combo } from "./visualizations/combo/definition.ts";
import { countries } from "./visualizations/countries/definition.ts";
import { density } from "./visualizations/density/definition.ts";
import { funnel } from "./visualizations/funnel/definition.ts";
import { gauge } from "./visualizations/gauge/definition.ts";
import { heatmap } from "./visualizations/heatmap/definition.ts";
import { histogram } from "./visualizations/histogram/definition.ts";
import { line } from "./visualizations/line/definition.ts";
import { map } from "./visualizations/map/definition.ts";
import { network } from "./visualizations/network/definition.ts";
import { number } from "./visualizations/number/definition.ts";
import { pie } from "./visualizations/pie/definition.ts";
import { pivot } from "./visualizations/pivot/definition.ts";
import { progress } from "./visualizations/progress/definition.ts";
import { radar } from "./visualizations/radar/definition.ts";
import { row } from "./visualizations/row/definition.ts";
import { sankey } from "./visualizations/sankey/definition.ts";
import { scatter } from "./visualizations/scatter/definition.ts";
import { sunburst } from "./visualizations/sunburst/definition.ts";
import { table } from "./visualizations/table/definition.ts";
import { timeline } from "./visualizations/timeline/definition.ts";
import { tree } from "./visualizations/tree/definition.ts";
import { treemap } from "./visualizations/treemap/definition.ts";
import { trend } from "./visualizations/trend/definition.ts";
import { violin } from "./visualizations/violin/definition.ts";
import { waterfall } from "./visualizations/waterfall/definition.ts";

/**
 * The built-in visualizations, in the picker's order within each group.
 * Each one is a folder of `visualizations/`: its definition (what the
 * picker needs at once) and its implementation (loaded when it is first
 * used). Adding one is its folder and a line here; ids are stored in
 * questions and never change.
 */
const BUILTIN: readonly VisualizationDefinition[] = [
  table,
  pivot,
  number,
  trend,
  gauge,
  progress,
  line,
  area,
  bar,
  row,
  combo,
  waterfall,
  calendar,
  timeline,
  change,
  pie,
  funnel,
  treemap,
  sunburst,
  scatter,
  histogram,
  boxplot,
  heatmap,
  sankey,
  violin,
  density,
  network,
  tree,
  radar,
  candlestick,
  map,
  countries,
];

/** The ids of the built-in visualizations. */
export const BUILTIN_IDS: readonly string[] = BUILTIN.map((definition) => definition.id);

/** The visualization a result's table view draws: the result as its rows. */
export const TABLE_VISUALIZATION = "table";

const OFFERED: readonly VisualizationDefinition[] = BUILTIN.map((definition) => ({
  ...definition,
  async load() {
    const [implementation, { withValueSeries }] = await Promise.all([
      definition.load(),
      import("./series.ts"),
    ]);
    return withValueSeries(implementation);
  },
}));

/** Every built-in visualization, for a registry to hold: the same definitions each time. */
export const builtinVisualizations = (): VisualizationDefinition[] => [...OFFERED];
