import { NoviError } from "@novi/core";
import { type ChartConfig, type ChartMark, type ColumnInput, histogram } from "herceg";
import { amountWriter, layoutAmounts, partsOf } from "../../charts/amounts.ts";
import {
  axisTitle,
  baseOptions,
  requireColumn,
  valueAxisFormat,
  wholeTicks,
} from "../../charts/common.ts";
import { columnNamed, isBinned, isDimension, isNumber, type VizColumn } from "../../columns.ts";
import type {
  BuildInput,
  ChartDrawing,
  StoredSettings,
  VisualizationImplementation,
} from "../../contracts.ts";
import { labelOf, valueWriter } from "../../fields.ts";
import { IssueList, keptRows, type Needed, rowsMeeting, tableOf } from "../../issues.ts";
import {
  axisTitlesSection,
  type CommonSettings,
  columnsSection,
  columnTitle,
  readCommon,
  SettingsReader,
  titleSection,
} from "../../settings.ts";
import { isAdditiveMeasure, NEEDS_ADDITIVE } from "../../suitability.ts";
import type { HercegTable } from "../../table.ts";
import { paletteColor } from "../../theme.ts";
import { wordsOf } from "../../words.ts";

export interface HistogramSettings extends CommonSettings {
  /** The number binned: a grouping already binned, or a column of rows. */
  x: string | null;
  /**
   * What a bin's height adds up: a measure of each row, or of each bin the
   * query made (its count); null counts rows, where they are binned here.
   */
  value: string | null;
  /** Bins, about this many, where the rows are binned here; null for automatic. */
  bins: number | null;
  xTitle: string;
  yTitle: string;
}

const binnable = (column: VizColumn) =>
  isNumber(column) && (isBinned(column) || !isDimension(column));

export const implementation: VisualizationImplementation<HistogramSettings> = {
  panel: {
    sections: [
      {
        title: "Data",
        controls: [
          {
            kind: "column",
            key: "x",
            label: "Values",
            accepts: { families: ["number"], binnable: true },
            min: 1,
            max: 1,
            owns: ["xTitle"],
          },
          {
            kind: "column",
            key: "value",
            label: "Height",
            help: "Empty counts rows.",
            accepts: { role: "measure", families: ["number"], additive: true },
            min: 0,
            max: 1,
            owns: ["yTitle"],
            apartFrom: ["x"],
          },
          {
            kind: "number",
            key: "bins",
            label: "About this many bins",
            min: 2,
            max: 200,
            integer: true,
            advanced: true,
          },
        ],
      },
      axisTitlesSection(),
      titleSection(),
      columnsSection(),
    ],
  },

  resolve(columns, _stats, stored) {
    const reader = new SettingsReader(columns, stored, implementation.panel);
    const common = readCommon(reader);
    const x = reader.column("x", binnable, (free) => {
      const open = columns.filter(free);
      return (open.find(isBinned) ?? open.find(binnable))?.name ?? null;
    });
    const xColumn = columnNamed(columns, x);
    const binned = xColumn !== undefined && isBinned(xColumn);
    // A bin the query made is a row, whose height is a measure of it; rows
    // binned here are counted unless a measure of each is chosen.
    const value = reader.column(
      "value",
      isAdditiveMeasure,
      (free) =>
        binned
          ? (columns.find((column) => isAdditiveMeasure(column) && free(column))?.name ?? null)
          : null,
      true,
    );
    const bins = reader.number("bins", null);
    return {
      settings: {
        ...common,
        x,
        value,
        bins,
        xTitle: reader.text("xTitle", columnTitle(columns, common.columns, x)),
        yTitle: reader.text(
          "yTitle",
          value === null ? "Rows" : columnTitle(columns, common.columns, value),
        ),
      },
      issues: reader.issues,
    };
  },

  variations: (): StoredSettings[] => [{ bins: 2 }, { bins: 7 }, { bins: 200 }],

  build(input): ChartDrawing {
    const { result, settings, context, stats } = input;
    const x = requireColumn(result.columns, settings.x, "a number to bin");
    const value = columnNamed(result.columns, settings.value);
    const color = paletteColor(0, context.theme);
    // A row counts in a bin by its number; a bin the query made counts by
    // its height, which must be a number of zero or more.
    const issues = new IssueList(input);
    const needs: Needed[] = [{ column: x.name, need: "value" }];
    if (value) needs.push({ column: value.name, need: "zero-or-more" });
    const kept = rowsMeeting(input.table, needs, issues);
    // The rows left out are counted there alone: Herceg would say them again.
    const rows = keptRows(
      input.table,
      kept,
      needs.map(({ column }) => column),
    );
    const near = value ? approximateSums(input, issues, rows, x, value) : undefined;
    // A sum past every double would read "Infinity".
    const past =
      value &&
      Array.from(rows.numbers(value.name)).reduce((sum, one) => sum + one, 0) > Number.MAX_VALUE;
    const said =
      value && (past || issues.has("approximate", value.name))
        ? { description: exactTotal(input, rows, x, value) }
        : {};
    let data = rows;
    let mark: ChartMark;
    if (x.binning !== undefined) {
      // Each row is a bin already counted: its height is a count or sum,
      // never the number of rows, which is one per bin.
      if (!value || !isAdditiveMeasure(value)) throw new NoviError("unsupported", NEEDS_ADDITIVE);
      // Bins the query made: each row is a bin, at its lower edge. Drawn at
      // the bins' middles so each falls inside its own bin, weighted by its
      // value, in bins of the query's width starting at the smallest edge:
      // Herceg leaves out values below a fixed start, and an edge lies on
      // the origin's alignment, whichever side of the origin it is.
      const { width, origin } = x.binning;
      const edges = rows.numbers(x.name);
      let lowest = Number.POSITIVE_INFINITY;
      for (const edge of edges) lowest = Math.min(lowest, edge);
      const start = Number.isFinite(lowest)
        ? origin + Math.floor((lowest - origin) / width) * width
        : origin;
      const columns: Record<string, ColumnInput> = {
        [x.name]: Float64Array.from(edges, (edge) => edge + width / 2),
        [value.name]: Float64Array.from(rows.numbers(value.name)),
      };
      data = tableOf(columns, rows);
      mark = histogram(data, {
        id: "histogram",
        x: x.name,
        weight: value.name,
        bins: { step: width, start },
        fill: color,
        fillOpacity: 0.9,
        ...said,
      });
    } else {
      // Rows binned here, each adding its measure where one is chosen.
      mark = histogram(data, {
        id: "histogram",
        x: x.name,
        ...(value ? { weight: value.name } : {}),
        ...(settings.bins !== null ? { bins: settings.bins } : {}),
        fill: color,
        fillOpacity: 0.9,
        ...said,
      });
    }
    const xFormat = valueAxisFormat([x], settings.columns, stats);
    const options: ChartConfig = {
      ...baseOptions(input, settings),
      fields: input.fields,
      marks: [mark],
      legend: false,
      // The bin's range is in its line; the heading would be its middle.
      tooltip: { heading: false },
      x: {
        ...axisTitle(settings.xTitle, context),
        ...(xFormat ? { format: xFormat } : {}),
      },
      // Counts of rows, or sums of a measure in each bin.
      y: {
        ...axisTitle(settings.yTitle, context),
        ...(near ? { tooltipFormat: near } : {}),
        ...wholeTicks([value ?? "rows"]),
      },
    };
    return {
      kind: "chart",
      options,
      series: [],
      marks: {
        histogram: { table: data, dimensions: [x.name], measures: value ? [value.name] : [] },
      },
      truncated: result.truncated,
      issues: issues.issues,
    };
  },
};

/** What the description says of the bars where Herceg, which adds doubles, would say another total. */
function exactTotal(
  input: BuildInput<HistogramSettings>,
  rows: HercegTable,
  x: VizColumn,
  value: VizColumn,
): string {
  const { fields, context } = input;
  const write = valueWriter(fields, x, context);
  const [from, to] = rows.extent(x.name) ?? [0, 0];
  const width = x.binning?.width;
  const total = partsOf(input, rows, [], value.name)[0]?.amount ?? "0";
  return wordsOf(context)(
    // Bins Herceg makes reach past the values in them.
    width === undefined
      ? "Histogram of {column}: {measure} {total} in all, of values from {from} to {to}."
      : "Histogram of {column}: {measure} {total} in all, in bins from {from} to {to}.",
    {
      column: write.label,
      from: write.text(from),
      to: write.text(to + (width ?? 0)),
      measure: labelOf(fields, value),
      total: amountWriter(fields, value, context)(total),
    },
  );
}

/**
 * Says the sums of bins that Herceg, which adds doubles and writes what it
 * gets, reads as others: of the bins the query made and of all of them, or
 * of all alone where Herceg chooses the bins. The format that says so where
 * it writes one.
 */
function approximateSums(
  input: BuildInput<HistogramSettings>,
  issues: IssueList,
  rows: HercegTable,
  x: VizColumn,
  value: VizColumn,
) {
  const { fields, context } = input;
  const edges = rows.numbers(x.name);
  const write = valueWriter(fields, x, context);
  const bins = {
    key: (row: number) => edges[row] ?? Number.NaN,
    name: (row: number) => {
      const edge = edges[row] ?? Number.NaN;
      return `${write.text(edge)} – ${write.text(edge + (x.binning?.width ?? 0))}:`;
    },
  };
  const [rule] = layoutAmounts(
    input,
    issues,
    rows,
    value,
    fields,
    x.binning === undefined ? [] : [bins],
    rows.numbers(value.name),
  );
  return rule?.format;
}
