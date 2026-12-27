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
  amountDiffers,
  amountWriter,
  sayApproximate,
  sumsNeedDigits,
} from "../../charts/amounts.ts";
import {
  axisTitle,
  baseOptions,
  requireColumn,
  valueAxisFormat,
  wholeTicks,
} from "../../charts/common.ts";
import { fromValue } from "../../click.ts";
import { columnNamed, isBinned, isSummary, type VizColumn } from "../../columns.ts";
import type {
  BuildInput,
  ChartDrawing,
  MarkInfo,
  StoredSettings,
  VisualizationImplementation,
} from "../../contracts.ts";
import {
  amountsOf,
  carriedAsDigits,
  exactColumn,
  numberOf,
  sumDigits,
  writeDigits,
} from "../../exact.ts";
import { formatOf, labelOf, mappingsOf, valueWriter } from "../../fields.ts";
import { columnsOf, countKept, IssueList, type Needed, rowsMeeting } from "../../issues.ts";
import { recordByName } from "../../records.ts";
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
import { AXIS, axesOf, MOST_ACROSS, MOST_UP } from "./axes.ts";
import {
  type Cell,
  type Cut,
  cellsFor,
  cellsOf,
  cellsUp,
  cutOf,
  LARGEST_DRAWN,
  type Span,
} from "./cells.ts";
import { fieldOf, levelsOf } from "./field.ts";
import { type Hexagon, hexAxis, hexagonsOf } from "./hexagons.ts";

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
            accepts: AXIS,
            min: 1,
            max: 1,
            owns: ["xTitle"],
          },
          {
            kind: "column",
            key: "y",
            label: "Y axis",
            accepts: AXIS,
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
            helpFromDrawing: true,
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
            max: MOST_ACROSS,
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
    const axes = axesOf(columns);
    const ranked = [...axes].sort((a, b) => Number(isBinned(b)) - Number(isBinned(a)));
    const isAxis = (column: VizColumn) => axes.includes(column);
    const x = reader.column("x", isAxis, (free) => ranked.find(free)?.name ?? null);
    const y = reader.column(
      "y",
      isAxis,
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
    const [xs, ys] = [input.table.numbers(x.name), input.table.numbers(y.name)];
    const needs: Needed[] = [
      { column: x.name, need: "value" },
      { column: y.name, need: "value" },
    ];
    if (value) needs.push({ column: value.name, need: "zero-or-more" });
    const kept = rowsMeeting(input.table, needs, issues);
    // Rows with a place, whether or not they have an amount to add there.
    const placed = Uint8Array.from(kept, (_, row) =>
      Number(isDrawable(xs[row]) && isDrawable(ys[row])),
    );
    for (let row = 0; row < kept.length; row++) {
      if (!kept[row] || placed[row]) continue;
      kept[row] = 0;
      issues.add("too-large", isDrawable(xs[row]) ? y.name : x.name, 1);
    }
    const across = settings.cells ?? cellsFor(countKept(kept));
    const cuts = {
      x: cutOf(x, exactAt(input, x), xs, { kept, placed }, { about: across, most: MOST_ACROSS }),
      y: cutOf(
        y,
        exactAt(input, y),
        ys,
        { kept, placed },
        { about: cellsUp(across), most: MOST_UP },
      ),
    };
    const drawn =
      settings.shape === "hexagons"
        ? hexagons(input, { x, y, value }, cuts, kept, across, issues)
        : squares(input, { x, y, value }, cuts, cellsOf(cuts.x, cuts.y, kept), issues);
    const help = helpOf(input, cuts);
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
      ...(help === undefined ? {} : { settingHelp: { shape: help } }),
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

const isDrawable = (place: number | undefined): boolean =>
  place !== undefined && Math.abs(place) <= LARGEST_DRAWN;

/** A column's number at a row as the result holds it: its digits where it is carried so, else its double. */
function exactAt(
  { result, table }: Pick<BuildInput<unknown>, "result" | "table">,
  column: VizColumn,
): (row: number) => number | string {
  const places = table.numbers(column.name);
  if (!carriedAsDigits(column)) return (row) => places[row] ?? 0;
  const digits = amountsOf(result, column.name);
  return (row) => digits(places[row] ?? 0);
}

/** What the panel says of the cells for this answer, where they are not all they could be. */
function helpOf(
  { result, settings }: BuildInput<DensitySettings>,
  cuts: { x: Cut; y: Cut },
): string | undefined {
  if (result.truncated && !(cuts.x.made && cuts.y.made)) {
    return "These are cells of the first rows alone. To draw every row, count rows by bins of both numbers in the question.";
  }
  return settings.shape === "hexagons" ? "A click on a hexagon opens nothing." : undefined;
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
function range({ from, to }: Span, write: (digits: string) => string): string {
  const [low, high] = [write(from), write(to)];
  return low === high ? `${from} – ${to}` : `${low} – ${high}`;
}

/**
 * The rules that write a cell's two edges in the description, each a field
 * of its own there, as its tooltip does (`range`).
 */
function edgeRules(
  { fields, context }: BuildInput<DensitySettings>,
  column: VizColumn,
  end: string,
  spans: readonly Span[],
): FieldRule[] {
  const format = formatOf(fields, column.name);
  const written = amountWriter(fields, column, context);
  const alike = spans.filter(({ from, to }) => written(from) === written(to));
  const lows = new Map(alike.map(({ low, from }) => [low, from]));
  const highs = new Map(alike.map(({ high, to }) => [high, to]));
  const mapped = (texts: ReadonlyMap<number, string>) =>
    [...texts].map(([value, text]) => ({ value, text }));
  return [
    ...(format === undefined ? [] : [{ match: end, format }]),
    ...(alike.length === 0
      ? []
      : [
          {
            match: column.name,
            mappings: [...mappingsOf(fields, column.name), ...mapped(lows)],
          },
          { match: end, mappings: mapped(highs) },
        ]),
  ];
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

/** What groups of rows add up to: their rows' amounts, or how many they are. */
interface Sums {
  /** In digits, so 0.1 and 0.2 are 0.3 and whole numbers keep every digit. */
  digits: string[];
  /** The doubles they are colored by, in their order. */
  places: Float64Array;
  /** As a person reads them. */
  texts: string[];
}

function sumsOf(
  input: BuildInput<DensitySettings>,
  value: VizColumn | undefined,
  groups: readonly (readonly number[])[],
): Sums {
  const amount = value && amountsOf(input.result, value.name);
  const each = value && input.table.numbers(value.name);
  const digits = groups.map((rows) =>
    amount && each ? sumDigits(rows.map((row) => amount(each[row] ?? 0))) : String(rows.length),
  );
  const { fields, context } = input;
  const writer = (column: VizColumn): ((amount: string) => string) => {
    const parts = groups.map((rows, at) => ({ rows: [...rows], amount: digits[at] ?? null }));
    if (sumsNeedDigits(input, input.table, column, fields, parts))
      return amountWriter(fields, column, context);
    // Each reads as its double, which is what the scale and the description write.
    const own = valueWriter(fields, column, context);
    return (amount) => own.amount(Number(amount));
  };
  const write = value
    ? writer(value)
    : (count: string) => writeDigits(count, undefined, context.locale);
  return {
    digits,
    places: exactColumn(digits, digits.length).values,
    texts: digits.map(write),
  };
}

/**
 * The groups whose sums a double is near, each with its sum; the rows of
 * the others are counted as not drawn.
 */
function drawnGroups<G extends { rows: readonly number[] }>(
  input: BuildInput<DensitySettings>,
  value: VizColumn | undefined,
  all: readonly G[],
  issues: IssueList,
): { groups: G[]; sums: Sums } {
  const sums = sumsOf(
    input,
    value,
    all.map(({ rows }) => rows),
  );
  if (value === undefined || sums.places.every(Number.isFinite)) return { groups: [...all], sums };
  const groups = all.filter((_, at) => Number.isFinite(sums.places[at]));
  const drawn = groups.reduce((count, { rows }) => count + rows.length, 0);
  const rows = all.reduce((count, group) => count + group.rows.length, 0);
  issues.add("too-large", value.name, rows - drawn);
  return {
    groups,
    sums: sumsOf(
      input,
      value,
      groups.map((group) => group.rows),
    ),
  };
}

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
  all: readonly Cell[],
  issues: IssueList,
): Drawn {
  const { result, settings, context, fields } = input;
  const { groups: cells, sums } = drawnGroups(input, value, all, issues);
  const { places: amounts, texts } = sums;
  const extents = (column: VizColumn, cut: Cut, spans: readonly Span[]) => {
    const label = labelOf(fields, column);
    const written = amountWriter(fields, column, {
      locale: context.locale,
      timeZone: result.timeZone,
    });
    return category(
      spans.map((span) =>
        isOne(column, cut)
          ? `${label}: ${written(span.from)}`
          : `${label}: ${range(span, written)}`,
      ),
    );
  };
  const across = cells.map((cell) => cell.x);
  const up = cells.map((cell) => cell.y);
  const label = amountLabel(input, value);
  const color = value?.name ?? ROWS;
  const data = table(
    recordByName<ColumnInput>([
      [x.name, Float64Array.from(across, ({ low }) => low)],
      [X_END, Float64Array.from(across, ({ high }) => high)],
      [y.name, Float64Array.from(up, ({ low }) => low)],
      [Y_END, Float64Array.from(up, ({ high }) => high)],
      [color, amounts],
      [X_TEXT, extents(x, cuts.x, across)],
      [Y_TEXT, extents(y, cuts.y, up)],
      [AMOUNT_TEXT, category(texts.map((text) => `${label}: ${text}`))],
    ]),
    { origin: input.table },
  );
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
  return {
    marks,
    rules: [
      ...edgeRules(input, x, X_END, across),
      ...edgeRules(input, y, Y_END, up),
      // The scale's ends and the description write an amount no double holds by its digits.
      ...(value === undefined ? [] : digitRules(value, sums)),
    ],
    info: {
      table: data,
      members: cells.map((cell) => cell.rows),
      dimensions: [x.name, y.name],
      measures: value === undefined ? [] : [value.name],
      click: (target) => {
        const cell = cells[target.rows?.().positions[0] ?? target.row ?? -1];
        return cell === undefined ? [] : clicked(input, { x, y, value }, cuts, cell);
      },
    },
  };
}

/** Whether a cell along an axis is one whole number, which is said and clicked as that number. */
const isOne = (column: VizColumn, cut: Cut): boolean =>
  column.baseType === "integer" && cut.width === 1;

/** The rules that write each sum by its digits, where its measure is carried so. */
const digitRules = (value: VizColumn, { places, texts }: Sums): FieldRule[] =>
  carriedAsDigits(value)
    ? [
        {
          match: value.name,
          mappings: texts.map((text, at) => ({ value: places[at] ?? Number.NaN, text })),
        },
      ]
    : [];

/**
 * What a cell stands for: exactly the rows its number counts.
 *
 * A summary's rows are clicked as they are on any chart (undefined:
 * `click.ts` reads them, and says their groups, which no axis may show).
 * Where a cell of several of the query's bins counts rows, there is no
 * number of the result's to say those groups by, and it stands for
 * nothing. Rows of a table are those between the cell's edges, with an
 * amount as theirs are where others lie there without one that could be
 * added.
 */
function clicked(
  input: BuildInput<DensitySettings>,
  { x, y, value }: Columns,
  cuts: { x: Cut; y: Cut },
  cell: Cell,
): ClickedValue[] | undefined {
  const { result, table } = input;
  const joined = cuts.x.joined || cuts.y.joined;
  if (joined && value === undefined && cell.rows.length > 1) return [];
  if (joined || isSummary(result.columns)) return undefined;
  const between = (column: VizColumn, cut: Cut, span: Span): ClickedValue =>
    // A bin the query made is named as any chart names it; one whole number is that number.
    cut.made || isOne(column, cut)
      ? fromValue(column, exactAt(input, column)(cell.rows[0] ?? 0), result.timeZone)
      : {
          column: column.name,
          from: numberOf(span.from),
          to: numberOf(span.to),
          ...(span.closed ? { closed: true as const } : {}),
        };
  const values = [between(x, cuts.x, cell.x), between(y, cuts.y, cell.y)];
  if (value === undefined || !cell.others) return values;
  const amounts = table.numbers(value.name);
  const amount = amountsOf(result, value.name);
  const held = cell.rows.map((row) => amounts[row] ?? 0);
  const ends = [Math.min(...held), Math.max(...held)].map((end) => numberOf(amount(end)));
  const [from = 0, to = 0] = ends;
  return [...values, { column: value.name, from, to, closed: true }];
}

/**
 * Hexagons, about as wide as high on a page and on most cards. Which one a
 * row is in, and what it adds up to, are worked out here as Herceg does
 * the first, which adds doubles alone: it is handed each hexagon's whole
 * amount in one of its rows and nothing in the others. No condition on the
 * two numbers says which rows a hexagon holds, so a click on one names
 * nothing.
 */
function hexagons(
  input: BuildInput<DensitySettings>,
  { x, y, value }: Columns,
  cuts: { x: Cut; y: Cut },
  kept: Uint8Array,
  across: number,
  issues: IssueList,
): Drawn {
  const { settings, fields, context } = input;
  const places = { x: input.table.numbers(x.name), y: input.table.numbers(y.name) };
  const drawn = Array.from(kept.keys()).filter((row) => kept[row]);
  // Over the rows' own extent, or around the one value they have; and no more of them than
  // there are whole numbers, or they would stand apart in stripes.
  const axis = (cut: Cut, at: ArrayLike<number>, count: number, parts: 2 | 6) => {
    const [low, high] = drawn.reduce(
      ([least, most], row) => [Math.min(least, at[row] ?? 0), Math.max(most, at[row] ?? 0)],
      [Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY],
    );
    const most = Math.max(1, Math.round((cut.high - cut.low) / cut.width));
    const ends = low < high ? ([low, high] as const) : ([cut.low, cut.high] as const);
    return hexAxis(...ends, Math.min(count, most), parts);
  };
  const grid = {
    x: axis(cuts.x, places.x, across, 2),
    y: axis(cuts.y, places.y, Math.max(1, Math.round(cellsUp(across) / Math.sqrt(3))), 6),
  };
  const { groups, sums } = drawnGroups(input, value, hexagonsOf(places, drawn, grid), issues);
  const rows = groups.flatMap((group) => group.rows).sort((a, b) => a - b);
  const columns = columnsOf(input.table, rows, [x.name, y.name]);
  if (value !== undefined) {
    const whole = new Map(groups.map((group, at) => [group.rows[0], sums.places[at] ?? 0]));
    columns[value.name] = Float64Array.from(rows, (row) => whole.get(row) ?? 0);
  }
  const data = table(columns, { origin: input.table });
  // Herceg writes a hexagon's amount from its double, in no format or mapping of a rule's.
  const rounded = groups.flatMap((group, at) =>
    value && amountDiffers(sums.digits[at] ?? "0", sums.places[at] ?? 0) ? [{ group, at }] : [],
  );
  if (value !== undefined && rounded.length > 0) {
    const write = { x: valueWriter(fields, x, context), y: valueWriter(fields, y, context) };
    const named = (at: Hexagon) =>
      `${write.x.label} ${write.x.amount(at.x)}, ${write.y.label} ${write.y.amount(at.y)}`;
    sayApproximate(
      issues,
      value,
      rounded.reduce((count, { group }) => count + group.rows.length, 0),
      rounded.map(({ group, at }) => ({
        near: true,
        words: () => `${named(group)}: ${sums.texts[at]}`,
      })),
    );
  }
  return {
    marks: [
      hexbin(data, {
        id: "cells",
        x: x.name,
        y: y.name,
        bins: { x: grid.x.count, y: grid.y.count },
        extent: { x: [grid.x.low, grid.x.high], y: [grid.y.low, grid.y.high] },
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
