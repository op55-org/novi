import type { ClickedValue } from "@novi/core";
import {
  type ChartConfig,
  type ChartMark,
  type ColumnInput,
  category,
  colorbar,
  contour,
  estimateText,
  heatmap,
  hexbin,
  table,
} from "herceg";
import type { FieldRule } from "herceg/fields";
import {
  axisTitle,
  baseOptions,
  requireColumn,
  valueAxisFormat,
  wholeTicks,
} from "../../charts/common.ts";
import { fromValue } from "../../click.ts";
import { columnNamed, isBinned, isDimension, isNumber, type VizColumn } from "../../columns.ts";
import type {
  BuildInput,
  ChartDrawing,
  MarkInfo,
  StoredSettings,
  VisualizationImplementation,
} from "../../contracts.ts";
import { amountsOf, carriedAsDigits, exactColumn, sumDigits, writeDigits } from "../../exact.ts";
import { formatOf, labelOf, valueWriter } from "../../fields.ts";
import { countKept, IssueList, keptRows, type Needed, rowsMeeting } from "../../issues.ts";
import {
  type CommonSettings,
  columnsSection,
  columnTitle,
  readCommon,
  SettingsReader,
  titleSection,
} from "../../settings.ts";
import { statsOf } from "../../stats.ts";
import { isAdditiveMeasure } from "../../suitability.ts";
import { MARK } from "../../table.ts";
import { wordsOf } from "../../words.ts";
import { type Cell, type Cut, cellsFor, cellsOf, cellsUp, cutOf, endOf } from "./cells.ts";
import { fieldOf, levelsOf } from "./field.ts";

export interface DensitySettings extends CommonSettings {
  /** The number across: a column of rows, or a grouping the query put in bins. */
  x: string | null;
  /** The number up. */
  y: string | null;
  /** What a cell adds up: a measure of its rows; null counts them. */
  value: string | null;
  /** Rectangular cells, hexagonal ones, or the contours of a smooth surface over the cells. */
  shape: "squares" | "hexagons" | "contours";
  /**
   * How amounts are placed along the color ramp: evenly, or by their
   * logarithm, for amounts spanning several orders. Never logarithmic
   * unless chosen, and only where every amount is above zero.
   */
  colorScale: "linear" | "log";
  /** About this many cells across, of numbers cut into cells here; null for as many as the rows ask. */
  cells: number | null;
  xTitle: string;
  yTitle: string;
}

/** Keys name rows; how many lie near one another says nothing. */
const KEYS = ["key", "foreign-key"];

/** A number that can be cut into cells, or that the query put in bins. */
const placeable = (column: VizColumn): boolean =>
  isNumber(column) &&
  !KEYS.includes(column.semanticType ?? "") &&
  (isBinned(column) || !isDimension(column));

export const implementation: VisualizationImplementation<DensitySettings> = {
  panel: {
    sections: [
      {
        title: "Data",
        controls: [
          {
            kind: "column",
            key: "x",
            label: "X axis",
            accepts: { families: ["number"], binnable: true, exceptSemanticTypes: KEYS },
            min: 1,
            max: 1,
            owns: ["xTitle"],
          },
          {
            kind: "column",
            key: "y",
            label: "Y axis",
            accepts: { families: ["number"], binnable: true, exceptSemanticTypes: KEYS },
            min: 1,
            max: 1,
            owns: ["yTitle"],
            apartFrom: ["x"],
          },
          {
            kind: "column",
            key: "value",
            label: "Color by",
            help: "Empty counts rows.",
            accepts: { role: "measure", families: ["number"], additive: true },
            min: 0,
            max: 1,
            apartFrom: ["x", "y"],
          },
        ],
      },
      {
        title: "Display",
        controls: [
          {
            kind: "choice",
            key: "shape",
            label: "Cells",
            help: "A click opens the rows of a square, not of a hexagon.",
            options: [
              { value: "squares", label: "Squares" },
              { value: "hexagons", label: "Hexagons" },
              { value: "contours", label: "Contours" },
            ],
          },
          {
            kind: "choice",
            key: "colorScale",
            label: "Color scale",
            options: [
              { value: "linear", label: "Linear" },
              { value: "log", label: "Logarithmic" },
            ],
          },
          {
            kind: "number",
            key: "cells",
            label: "About this many cells across",
            min: 4,
            max: 200,
            integer: true,
            advanced: true,
          },
        ],
      },
      {
        title: "Axes",
        controls: [
          { kind: "text", key: "xTitle", label: "X axis title" },
          { kind: "text", key: "yTitle", label: "Y axis title" },
        ],
      },
      titleSection(),
      columnsSection(),
    ],
  },

  resolve(columns, stats, stored) {
    const reader = new SettingsReader(columns, stored, implementation.panel);
    const common = readCommon(reader);
    // Numbers the query put in bins before any other: they are what it was asked for.
    const ranked = columns
      .filter(placeable)
      .sort((a, b) => Number(isBinned(b)) - Number(isBinned(a)));
    const x = reader.column("x", placeable, (free) => ranked.find(free)?.name ?? null);
    const y = reader.column(
      "y",
      placeable,
      (free) => ranked.find((column) => column.name !== x && free(column))?.name ?? null,
    );
    const binned = [x, y].map((name) => {
      const column = columnNamed(columns, name);
      return column !== undefined && isBinned(column);
    });
    // A bin the query made is a row, whose amount is a measure of it; rows
    // cut here are counted unless a measure of each is chosen.
    const value = reader.column(
      "value",
      isAdditiveMeasure,
      (free) =>
        binned.includes(true)
          ? (columns.find((column) => isAdditiveMeasure(column) && free(column))?.name ?? null)
          : null,
      true,
    );
    let shape = reader.choice("shape", ["squares", "hexagons", "contours"] as const, "squares");
    if (shape === "hexagons" && binned.includes(true)) {
      reader.issues.push({
        key: "shape",
        message: "Hexagons need rows; the question's bins are drawn as squares.",
      });
      shape = "squares";
    }
    // Counts are above zero; a measure's sums are where every row's amount is.
    let colorScale = reader.choice("colorScale", ["linear", "log"] as const, "linear");
    const lowest = value === null ? 1 : statsOf(stats, value).min;
    if (colorScale === "log" && !(typeof lowest === "number" && lowest > 0)) {
      reader.issues.push({
        key: "colorScale",
        message: "Logarithmic colors need values above zero; the colors are linear.",
      });
      colorScale = "linear";
    }
    let cells = reader.number("cells", null);
    if (cells !== null && !binned.includes(false)) {
      reader.issues.push({
        key: "cells",
        message: "The question groups both numbers into bins; those are the cells drawn.",
      });
      cells = null;
    }
    return {
      settings: {
        ...common,
        x,
        y,
        value,
        shape,
        colorScale,
        cells,
        xTitle: reader.text("xTitle", columnTitle(columns, common.columns, x)),
        yTitle: reader.text("yTitle", columnTitle(columns, common.columns, y)),
      },
      issues: reader.issues,
    };
  },

  variations: (): StoredSettings[] => [
    { cells: 5 },
    { cells: 60 },
    { cells: 12, shape: "hexagons" },
    { cells: 12, shape: "contours" },
    { shape: "contours", colorScale: "log" },
    { shape: "hexagons", colorScale: "log" },
  ],

  build(input): ChartDrawing {
    const { result, settings, context, stats } = input;
    const x = requireColumn(result.columns, settings.x, "a number for the X axis");
    const y = requireColumn(result.columns, settings.y, "a number for the Y axis");
    const value = columnNamed(result.columns, settings.value);
    // A row is in a cell by its two numbers, and adds an amount of zero or more to it.
    const issues = new IssueList(input);
    const needs: Needed[] = [
      { column: x.name, need: "value" },
      { column: y.name, need: "value" },
    ];
    if (value) needs.push({ column: value.name, need: "zero-or-more" });
    const kept = rowsMeeting(input.table, needs, issues);
    const across = settings.cells ?? cellsFor(countKept(kept));
    const xs = input.table.numbers(x.name);
    const ys = input.table.numbers(y.name);
    const cuts = {
      x: cutOf(x, xs, kept, across),
      y: cutOf(y, ys, kept, cellsUp(across)),
    };
    const drawn =
      settings.shape === "hexagons"
        ? hexagons(input, { x, y, value }, cuts, kept, across)
        : squares(input, { x, y, value }, cuts, cellsOf(cuts.x, cuts.y, xs, ys, kept));
    const xFormat = valueAxisFormat([x], settings.columns, stats);
    const yFormat = valueAxisFormat([y], settings.columns, stats);
    const options: ChartConfig = {
      ...baseOptions(input, settings),
      fields: [...input.fields, ...drawn.rules],
      marks: drawn.marks,
      ...keyOf(input, value),
      x: {
        ...axisTitle(settings.xTitle, context),
        ...(xFormat ? { format: xFormat } : {}),
        ...wholeTicks([x]),
      },
      y: {
        ...axisTitle(settings.yTitle, context),
        ...(yFormat ? { format: yFormat } : {}),
        ...wholeTicks([y]),
      },
    };
    return {
      kind: "chart",
      options,
      series: [],
      marks: { cells: drawn.info },
      ...(settings.shape === "contours" ? { annotations: ["contours"] } : {}),
      truncated: result.truncated,
      issues: issues.issues,
    };
  },
};

interface Columns {
  x: VizColumn;
  y: VizColumn;
  value: VizColumn | undefined;
}

/** What a shape draws: its marks, and what the one of rows stands for. */
interface Drawn {
  marks: ChartMark[];
  info: MarkInfo;
  /** How amounts are written, where that is not as their column's are. */
  rules: FieldRule[];
}

/** What amounts are called: the measure's name, or "Rows". */
const amountLabel = (input: BuildInput<DensitySettings>, value: VizColumn | undefined): string =>
  value === undefined ? wordsOf(input.context)("Rows") : labelOf(input.fields, value);

// The fields of the cells' table beside the result's: no column is named so.
const X_END = `${MARK}x end`;
const Y_END = `${MARK}y end`;
const ROWS = `${MARK}rows`;
const X_TEXT = `${MARK}x text`;
const Y_TEXT = `${MARK}y text`;
const AMOUNT_TEXT = `${MARK}amount text`;

/** Two edges in a column's format; as they are where its places write both alike. */
function range(from: number, to: number, write: (value: number) => string): string {
  const [low, high] = [write(from), write(to)];
  return low === high ? `${from} – ${to}` : `${low} – ${high}`;
}

/** What contours are of. */
const smoothedLabel = (input: BuildInput<DensitySettings>, value: VizColumn | undefined): string =>
  wordsOf(input.context)("{name}, smoothed", { name: amountLabel(input, value) });

/** Pixels high a drawing is at least for its key to have a title over it. */
const TITLED_HEIGHT = 220;

/** Pixels high a drawing is at least for its key to lie above it; in a lower one it stands beside. */
const KEY_ABOVE_HEIGHT = 150;

/**
 * Pixels wide a drawing is at least for a key beside it, which takes some 60
 * with its amounts: in a narrower one it would leave the cells less than half.
 */
const KEY_BESIDE_WIDTH = 150;

/** Pixels a ramp takes in a legend's line beside its name: the ramp, its two ends written, and gaps. */
const RAMP_LINE = 220;

/**
 * The key of the colors as one bar with its amounts along it, where a
 * legend would not do: contours, whose bands it names each apart, in as
 * many rows as a small card has for the drawing itself; and cells of a
 * drawing narrower than a ramp's one line, which it cuts at the edge. The
 * smallest cards have none: the tooltip says each amount.
 */
function keyOf(
  input: BuildInput<DensitySettings>,
  value: VizColumn | undefined,
): Pick<ChartConfig, "guides" | "legend"> {
  const { settings, context, stats } = input;
  const contours = settings.shape === "contours";
  const name = contours ? smoothedLabel(input, value) : amountLabel(input, value);
  if (!contours && estimateText(name, "12px sans-serif") + RAMP_LINE <= context.width) return {};
  const format = value && valueAxisFormat([value], settings.columns, stats);
  const above = context.height >= KEY_ABOVE_HEIGHT;
  if (!above && context.width < KEY_BESIDE_WIDTH) return { legend: false };
  return {
    guides: [
      colorbar({
        scale: { mark: contours ? "contours" : "cells", channel: "color" },
        place: { side: above ? "top" : "right" },
        length: above
          ? Math.min(240, Math.round(context.width * 0.6))
          : Math.round(context.height * 0.6),
        thickness: 8,
        labels: { overlap: "hide" },
        ...(format ? { format } : {}),
        ...(context.height >= TITLED_HEIGHT ? { title: name } : {}),
      }),
    ],
  };
}

/** An end of the ramp so far off that every amount drawn takes the color at its start. */
const FAINT = Number.MAX_VALUE;

/**
 * Cells between their edges, a row of the mark's table each, with the rows
 * of the result it holds (`members`). With contours over them, all are one
 * faint color: where rows lie too sparsely for a contour, their cell still
 * shows, and it is the cells that are read and clicked.
 */
function squares(
  input: BuildInput<DensitySettings>,
  { x, y, value }: Columns,
  cuts: { x: Cut; y: Cut },
  cells: readonly Cell[],
): Drawn {
  const { result, settings, context, fields } = input;
  const amount = value === undefined ? undefined : amountsOf(result, value.name);
  const each = value === undefined ? undefined : input.table.numbers(value.name);
  // Added up in decimals, so 0.1 and 0.2 are 0.3 and whole numbers keep every digit.
  const sums = cells.map(({ rows }) =>
    amount === undefined || each === undefined
      ? String(rows.length)
      : sumDigits(rows.map((row) => amount(each[row] ?? 0))),
  );
  const amounts = exactColumn(sums, sums.length).values;
  const places = (cut: Cut, column: VizColumn, starts: readonly number[]) => {
    const write = valueWriter(fields, column, {
      locale: context.locale,
      timeZone: result.timeZone,
    });
    // A whole number with a cell of its own is that number, not a range.
    const one = column.baseType === "integer" && cut.binning.width === 1;
    return category(
      starts.map((start) =>
        one
          ? `${write.label}: ${write.amount(start)}`
          : `${write.label}: ${range(start, endOf(cut, start), write.amount)}`,
      ),
    );
  };
  const startsX = cells.map((cell) => cell.x);
  const startsY = cells.map((cell) => cell.y);
  const label = amountLabel(input, value);
  const format = value === undefined ? undefined : formatOf(fields, value.name);
  const texts = sums.map((sum) => writeDigits(sum, format, context.locale));
  const color = value?.name ?? ROWS;
  const columns: Record<string, ColumnInput> = {
    [x.name]: Float64Array.from(startsX),
    [X_END]: Float64Array.from(startsX, (start) => endOf(cuts.x, start)),
    [y.name]: Float64Array.from(startsY),
    [Y_END]: Float64Array.from(startsY, (start) => endOf(cuts.y, start)),
    [color]: amounts,
    [X_TEXT]: places(cuts.x, x, startsX),
    [Y_TEXT]: places(cuts.y, y, startsY),
    [AMOUNT_TEXT]: category(texts.map((text) => `${label}: ${text}`)),
  };
  const data = table(columns, { origin: input.table });
  const contours = settings.shape === "contours";
  const most = amounts.reduce((top, one) => Math.max(top, one), 0) || 1;
  const log = settings.colorScale === "log";
  const marks: ChartMark[] = [
    heatmap(data, {
      id: "cells",
      x1: x.name,
      x2: X_END,
      y1: y.name,
      y2: Y_END,
      color,
      label,
      tooltip: {
        heading: [{ field: X_TEXT }],
        content: [{ field: Y_TEXT }, "\n", { field: AMOUNT_TEXT }],
      },
      ...(contours
        ? // Every cell at the ramp's low end, in the theme's light or dark.
          { colorDomain: [0, FAINT] as const, legend: false as const }
        : log
          ? { colorType: "log" as const }
          : // From nothing, so a cell of twice the rows is twice as far along the ramp.
            { colorDomain: [0, most] as const }),
    }),
  ];
  if (contours) {
    const surface = fieldOf(cuts.x, cuts.y, cells, amounts);
    const levels = levelsOf(surface.most, settings.colorScale);
    const [lowest = 0] = levels;
    marks.push(
      contour(table({ x: surface.x, y: surface.y, value: surface.value }), {
        id: "contours",
        x: "x",
        y: "y",
        color: "value",
        variant: "bands",
        thresholds: levels,
        // By logarithms, from half the lowest level: the surface itself
        // comes as near nothing as it likes, which would leave every level
        // at the ramp's far end.
        ...(log
          ? {
              colorType: "log" as const,
              colorDomain: [lowest / 2, levels.at(-1) ?? 1] as const,
            }
          : {}),
        label: smoothedLabel(input, value),
        pick: false,
        inspect: false,
      }),
    );
  }
  const named = (column: VizColumn, cut: Cut, start: number): ClickedValue => {
    // The query's bin, as a click on any chart names it.
    if (cut.made) return fromValue(column, start, result.timeZone);
    const closed = cut.closed?.from === start;
    return {
      column: column.name,
      from: start,
      to: endOf(cut, start),
      ...(closed ? { closed: true as const } : {}),
    };
  };
  // The scale's ends and the description write an amount no double holds by its digits.
  const rules =
    value !== undefined && carriedAsDigits(value)
      ? [
          {
            match: value.name,
            mappings: texts.map((text, at) => ({ value: amounts[at] ?? Number.NaN, text })),
          },
        ]
      : [];
  return {
    marks,
    rules,
    info: {
      table: data,
      members: cells.map((cell) => cell.rows),
      dimensions: [x.name, y.name],
      measures: value === undefined ? [] : [value.name],
      click: (target) => {
        const cell = cells[target.rows?.().positions[0] ?? target.row ?? -1];
        return cell === undefined ? [] : [named(x, cuts.x, cell.x), named(y, cuts.y, cell.y)];
      },
    },
  };
}

/**
 * Hexagons, which Herceg counts the rows into: about as wide as high on a
 * page and on most cards. No condition on the two numbers says which rows
 * a hexagon holds, so a click on one names nothing.
 */
function hexagons(
  input: BuildInput<DensitySettings>,
  { x, y, value }: Columns,
  cuts: { x: Cut; y: Cut },
  kept: Uint8Array,
  across: number,
): Drawn {
  const { settings } = input;
  const data = keptRows(input.table, kept, [
    x.name,
    y.name,
    ...(value === undefined ? [] : [value.name]),
  ]);
  // No more hexagons than there are whole numbers for them, which would stand apart in stripes.
  const most = (cut: Cut) => Math.max(1, Math.round((cut.high - cut.low) / cut.binning.width));
  const bins = {
    x: Math.min(across, most(cuts.x)),
    y: Math.min(Math.max(1, Math.round(cellsUp(across) / Math.sqrt(3))), most(cuts.y)),
  };
  return {
    marks: [
      hexbin(data, {
        id: "cells",
        x: x.name,
        y: y.name,
        bins,
        ...(value === undefined ? {} : { aggregate: { op: "sum" as const, field: value.name } }),
        ...(settings.colorScale === "log" ? { colorType: "log" as const } : {}),
        label: amountLabel(input, value),
      }),
    ],
    rules: [],
    info: {
      table: data,
      dimensions: [x.name, y.name],
      measures: value === undefined ? [] : [value.name],
      click: () => [],
    },
  };
}
