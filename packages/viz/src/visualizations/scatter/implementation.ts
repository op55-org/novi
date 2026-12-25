import { SERIES_SETTINGS_KEY } from "@novi/core";
import { type ChartConfig, type ChartMark, point } from "herceg";
import { boundedDomain, passes, usableBounds } from "../../charts/bounds.ts";
import {
  axisTitle,
  baseOptions,
  categoryValues,
  legendOption,
  requireColumn,
  valueAxisFormat,
  valueNames,
  wholeTicks,
  withSeriesTitles,
} from "../../charts/common.ts";
import { type GoalAxis, goalOf, reaching } from "../../charts/goal.ts";
import { chosenColor, colorScale } from "../../colors.ts";
import {
  columnNamed,
  isDimension,
  isMeasure,
  isNumber,
  rowDimensions,
  type VizColumn,
} from "../../columns.ts";
import type {
  ChartDrawing,
  SeriesInfo,
  StoredSettings,
  VisualizationImplementation,
} from "../../contracts.ts";
import { IssueList, keptRows, type Needed, rowsMeeting } from "../../issues.ts";
import { measureNames } from "../../names.ts";
import { recordByName } from "../../records.ts";
import {
  type AxesSettings,
  axesSection,
  type CommonSettings,
  columnsSection,
  columnTitle,
  type GoalSettings,
  goalControls,
  LEGEND_PLACES,
  type LegendPlace,
  legendControl,
  readAxes,
  readCommon,
  readGoal,
  readSeriesSettings,
  type SeriesSettings,
  SettingsReader,
  seriesSection,
  titleSection,
} from "../../settings.ts";
import { statsOf } from "../../stats.ts";
import { paletteColor } from "../../theme.ts";
import { endsToTry, spanOf } from "../../variations.ts";

/**
 * Scatter and bubble: a point per row at two numbers, sized by a third
 * (bubbles) and colored by a grouping. A point stands for its row: a click
 * names every grouping of it, so it says which group, or which row, a
 * point is.
 */
export interface ScatterSettings extends CommonSettings, AxesSettings, GoalSettings {
  x: string | null;
  y: string | null;
  /** A number sizing each point: bubbles. */
  size: string | null;
  /** A grouping coloring the points. */
  color: string | null;
  legend: LegendPlace;
  xScale: "linear" | "log";
  seriesSettings: Record<string, SeriesSettings>;
}

/** Keys name rows; they are no amount to place or size a point by. */
const KEYS = ["key", "foreign-key"];

/** Numbers worth placing: not identifiers. */
const numeric = (column: VizColumn) =>
  isNumber(column) && !KEYS.includes(column.semanticType ?? "");

export const implementation: VisualizationImplementation<ScatterSettings> = {
  panel: {
    sections: [
      {
        title: "Data",
        controls: [
          {
            kind: "column",
            key: "x",
            label: "X axis",
            accepts: { families: ["number"], exceptSemanticTypes: KEYS },
            min: 1,
            max: 1,
            owns: ["xTitle"],
          },
          {
            kind: "column",
            key: "y",
            label: "Y axis",
            accepts: { families: ["number"], exceptSemanticTypes: KEYS },
            min: 1,
            max: 1,
            owns: ["yTitle"],
          },
          {
            kind: "column",
            key: "size",
            label: "Bubble size",
            accepts: { families: ["number"], exceptSemanticTypes: KEYS },
            min: 0,
            max: 1,
            apartFrom: ["x", "y"],
          },
          {
            kind: "column",
            key: "color",
            label: "Color by",
            accepts: { role: "dimension", families: ["string", "boolean"] },
            min: 0,
            max: 1,
            owns: [SERIES_SETTINGS_KEY],
          },
        ],
      },
      { title: "Display", controls: [legendControl(), ...goalControls()] },
      {
        ...axesSection(),
        controls: [
          ...axesSection().controls,
          {
            kind: "choice",
            key: "xScale",
            label: "X axis scale",
            options: [
              { value: "linear", label: "Linear" },
              { value: "log", label: "Logarithmic" },
            ],
            advanced: true,
          },
        ],
      },
      seriesSection(),
      titleSection(),
      columnsSection(),
    ],
  },

  resolve(columns, stats, stored) {
    const reader = new SettingsReader(columns, stored, implementation.panel);
    const common = readCommon(reader);
    const numbers = columns.filter(numeric);
    const measures = numbers.filter(isMeasure);
    const pool = measures.length >= 2 ? measures : numbers;
    const x = reader.column("x", numeric, (free) => pool.find(free)?.name ?? null);
    const y = reader.column(
      "y",
      numeric,
      (free) => pool.find((column) => column.name !== x && free(column))?.name ?? null,
    );
    const size = reader.column(
      "size",
      numeric,
      // Bubbles for a summary of three measures; rows are points.
      (free) =>
        measures.length >= 3 && columns.some((column) => column.kind === "aggregation")
          ? (measures.find(free)?.name ?? null)
          : null,
      true,
    );
    const colorCandidate = (column: VizColumn) =>
      isDimension(column) && (column.baseType === "string" || column.baseType === "boolean");
    const color = reader.column(
      "color",
      colorCandidate,
      () => {
        const candidate = columns.find(colorCandidate);
        if (!candidate) return null;
        const { distinct } = statsOf(stats, candidate.name);
        // A grouping with a value per point names points; one with few values colors them.
        return distinct <= 12 && distinct < stats.rowCount ? candidate.name : null;
      },
      true,
    );
    const axes = readAxes(reader, {
      xTitle: columnTitle(columns, common.columns, x),
      yTitle: columnTitle(columns, common.columns, y),
    });
    const positive = (name: string | null) => {
      if (name === null) return false;
      const { min } = statsOf(stats, name);
      return typeof min === "number" && min > 0;
    };
    let xScale = reader.choice("xScale", ["linear", "log"] as const, "linear");
    if (xScale === "log" && !positive(x)) {
      reader.issues.push({
        key: "xScale",
        message: "A logarithmic axis needs values above zero; the x axis is linear.",
      });
      xScale = "linear";
    }
    if (axes.yScale === "log" && !positive(y)) {
      reader.issues.push({
        key: "yScale",
        message: "A logarithmic axis needs values above zero; the y axis is linear.",
      });
      axes.yScale = "linear";
    }
    usableBounds(reader, axes);
    return {
      settings: {
        ...common,
        ...axes,
        ...readGoal(reader, y === null ? [] : [y], (name) =>
          columnTitle(columns, common.columns, name),
        ),
        x,
        y,
        size,
        color,
        xScale,
        // A key of its colors, or of its sizes, is shown at the top.
        legend: reader.choice(
          "legend",
          LEGEND_PLACES,
          color === null && size === null ? "none" : "top",
        ),
        seriesSettings: readSeriesSettings(reader),
      },
      issues: reader.issues,
    };
  },

  variations(columns, stats): StoredSettings[] {
    // The y axis' ends against the second number (the y the scatter takes),
    // and a goal among its values.
    const numbers = columns.filter(numeric);
    const measures = numbers.filter(isMeasure);
    const y = (measures.length >= 2 ? measures : numbers)[1]?.name;
    const span = spanOf(stats, y);
    return [...endsToTry(span, true), { goal: span?.mid ?? 1 }, { xScale: "log", yScale: "log" }];
  },

  build(input): ChartDrawing {
    const { result, settings, stats, context, table } = input;
    const x = requireColumn(result.columns, settings.x, "a number for the x axis");
    const y = requireColumn(result.columns, settings.y, "a number for the y axis");
    const size = columnNamed(result.columns, settings.size);
    const color = columnNamed(result.columns, settings.color);
    // The groupings that name each point: a summary's breakouts. One names
    // the points as items only where each point has a name of its own:
    // Herceg takes the points sharing an item's key for one, in a click's
    // rows and in what a hover marks.
    const names = result.columns.filter(
      (column) => column.kind === "breakout" && column.name !== x.name && column.name !== y.name,
    );
    const [naming] = names;
    const own = naming === undefined ? undefined : statsOf(stats, naming.name);
    const itemKey =
      names.length === 1 &&
      own !== undefined &&
      !own.distinctCapped &&
      own.distinct === stats.rowCount &&
      own.missing === 0
        ? naming?.name
        : undefined;

    const keys = color ? categoryValues(table, color.name) : [y.name];
    const overrides = recordByName<string>();
    const titles = recordByName<string>();
    for (const key of keys) {
      const own = settings.seriesSettings[key];
      if (own?.color) overrides[key] = own.color;
      if (own?.title) titles[key] = own.title;
    }
    const scale = colorScale(keys, context.theme, overrides);
    if (!color) {
      const own = overrides[y.name];
      scale.map[y.name] =
        own === undefined ? paletteColor(0, context.theme) : chosenColor(own, context.theme);
    }
    const fields = color ? withSeriesTitles(input.fields, color.name, titles) : input.fields;
    const name = color ? valueNames(fields, color.name) : undefined;
    const series: SeriesInfo[] = name
      ? keys.map((key) => ({ key, label: name(key), color: scale.map[key] ?? "" }))
      : [];
    // A point needs both numbers, and a size of zero or more where bubbles
    // are sized: rows without are counted and not handed to Herceg, which
    // would draw a negative size at its smallest.
    const issues = new IssueList(input);
    const needs: Needed[] = [
      { column: x.name, need: "value" },
      { column: y.name, need: "value" },
    ];
    if (size) needs.push({ column: size.name, need: "zero-or-more" });
    // A point stands for its row: every grouping of the result (of a
    // summary, its groups; of rows, each row's own values), then the
    // numbers it is placed and sized by that measure.
    const groupings = rowDimensions(result.columns);
    const rows = keptRows(table, rowsMeeting(table, needs, issues), [
      ...new Set([
        x.name,
        y.name,
        ...(size ? [size.name] : []),
        ...(color ? [color.name] : []),
        ...names.map((column) => column.name),
        ...groupings,
      ]),
    ]);

    const marks: ChartMark[] = [
      point(rows, {
        id: "points",
        x: x.name,
        y: y.name,
        // A grouping names series by field: a bare `color` name could also read as a CSS color.
        ...(color ? { series: color.name } : { color: scale.map[y.name] ?? "" }),
        ...(size
          ? { size: size.name, radiusRange: [3, 22] as [number, number] }
          : { radius: stats.rowCount > 2000 ? 2 : 3.5 }),
        fillOpacity: size || stats.rowCount > 500 ? 0.65 : 0.85,
        ...(itemKey ? { itemKey } : {}),
        ...(names.length > 0 ? { tooltip: { fields: names.map((column) => column.name) } } : {}),
      }),
    ];
    const goalAxis: GoalAxis = {
      side: "left",
      measures: [y],
      scale: settings.yScale,
      min: settings.yMin,
      max: settings.yMax,
    };
    const goal = goalOf(
      input,
      settings,
      goalAxis,
      measureNames([y.name], (name) => columnTitle(result.columns, settings.columns, name)),
      issues,
    );
    if (goal) marks.push(goal.mark);
    // Ends a person set for the y axis: points past them are not drawn, and counted.
    let yDomain: [number, number] | undefined;
    if (settings.yMin !== null || settings.yMax !== null) {
      const ys = rows.numbers(y.name);
      let low = Number.POSITIVE_INFINITY;
      let high = Number.NEGATIVE_INFINITY;
      for (let row = 0; row < rows.length; row++) {
        const value = ys[row] ?? Number.NaN;
        if (!Number.isFinite(value)) continue;
        low = Math.min(low, value);
        high = Math.max(high, value);
      }
      yDomain = boundedDomain(
        { min: settings.yMin, max: settings.yMax },
        reaching(Number.isFinite(low) ? [low, high] : undefined, settings.goal, goalAxis),
        settings.yScale,
        false,
      );
      let cut = 0;
      for (let row = 0; row < rows.length; row++) {
        const value = ys[row] ?? Number.NaN;
        if (passes(value, value, yDomain)) cut++;
      }
      issues.add("cut-off", y.name, cut);
    }
    const xFormat = valueAxisFormat([x], settings.columns, stats);
    const yFormat = valueAxisFormat([y], settings.columns, stats);
    const options: ChartConfig = {
      ...baseOptions(input, settings),
      fields,
      marks,
      scales: { color: scale },
      legend: legendOption(
        settings.legend,
        series.length > 0 ? series.map((one) => one.label) : keys,
        context,
        color ? { issues, column: color.name, rows: result.rowCount } : undefined,
        size ? [{ mark: "points", channel: "size" }] : [],
      ),
      x: {
        show: settings.showXAxis,
        zero: false,
        ...axisTitle(settings.xTitle, context),
        ...(settings.xScale === "log" ? { type: "log" as const } : wholeTicks([x])),
        ...(xFormat ? { format: xFormat } : {}),
      },
      y: {
        show: settings.showYAxis,
        zero: false,
        ...axisTitle(settings.yTitle, context),
        ...(settings.yScale === "log" ? { type: "log" as const } : wholeTicks([y])),
        ...(yFormat ? { format: yFormat } : {}),
        ...(yDomain ? { domain: yDomain } : {}),
      },
    };
    const dimensions = groupings;
    return {
      kind: "chart",
      options,
      series,
      ...(goal
        ? { annotations: [goal.line.id], lines: [goal.line], settingIssues: goal.moved }
        : {}),
      marks: {
        points: {
          table: rows,
          dimensions,
          measures: [x.name, y.name, ...(size ? [size.name] : [])].filter(
            (name) => !dimensions.includes(name),
          ),
        },
      },
      truncated: result.truncated,
      issues: issues.issues,
    };
  },
};
