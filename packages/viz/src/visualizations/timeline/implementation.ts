import { bucketEnd, SERIES_SETTINGS_KEY } from "@novi/core";
import {
  axis,
  type ChartConfig,
  type ChartMark,
  category,
  estimateText,
  rule,
  segment,
  table,
  text,
  time,
} from "herceg";
import type { FieldRule } from "herceg/fields";
import {
  baseOptions,
  categoryValues,
  legendDepth,
  type LegendOption,
  legendOption,
  legendWidth,
  requireColumn,
  timeAxisFormat,
  valueNames,
  withNames,
  withSeriesTitles,
} from "../../charts/common.ts";
import { colorScale, inkOver } from "../../colors.ts";
import {
  columnNamed,
  isDimension,
  isTemporal,
  rowDimensions,
  type VizColumn,
} from "../../columns.ts";
import type {
  ChartDrawing,
  SeriesInfo,
  VisualizationImplementation,
  VizContext,
} from "../../contracts.ts";
import { labelOf, valueWriter } from "../../fields.ts";
import { IssueList, rowsMeeting, rowsOf } from "../../issues.ts";
import {
  type CommonSettings,
  columnsSection,
  LEGEND_PLACES,
  type LegendPlace,
  legendControl,
  readCommon,
  readSeriesSettings,
  type SeriesSettings,
  SettingsReader,
  seriesSection,
  titleSection,
} from "../../settings.ts";
import { type ResultStats, statsOf } from "../../stats.ts";
import { EMPTY, MARK } from "../../table.ts";
import { chromeColors, paletteColor } from "../../theme.ts";
import { endsOf, isLane } from "./definition.ts";
import { type Bar, placeBars } from "./lanes.ts";

export interface TimelineSettings extends CommonSettings {
  /** The times each bar runs from and to. */
  start: string | null;
  end: string | null;
  /** The grouping whose values are the lanes. */
  lane: string | null;
  /** A grouping coloring the bars; one color for all where null. */
  color: string | null;
  /** What is written on each bar, where it fits. */
  label: string | null;
  legend: LegendPlace;
  seriesSettings: Record<string, SeriesSettings>;
}

const isColor = (column: VizColumn) =>
  isDimension(column) && (column.baseType === "string" || column.baseType === "boolean");

const isName = (column: VizColumn) => isLane(column) && column.baseType !== "boolean";

export const implementation: VisualizationImplementation<TimelineSettings> = {
  panel: {
    sections: [
      {
        title: "Data",
        controls: [
          {
            kind: "column",
            key: "start",
            label: "Starts",
            accepts: { families: ["temporal"] },
            min: 1,
            max: 1,
          },
          {
            kind: "column",
            key: "end",
            label: "Ends",
            accepts: { families: ["temporal"] },
            min: 1,
            max: 1,
            apartFrom: ["start"],
          },
          {
            kind: "column",
            key: "lane",
            label: "Lanes",
            accepts: { role: "dimension", families: ["string", "boolean", "number"] },
            min: 1,
            max: 1,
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
          {
            kind: "column",
            key: "label",
            label: "Names on bars",
            accepts: { role: "dimension", families: ["string", "number"] },
            min: 0,
            max: 1,
          },
        ],
      },
      { title: "Display", controls: [legendControl()] },
      seriesSection(),
      titleSection(),
      columnsSection(),
    ],
  },

  resolve(columns, stats, stored) {
    const reader = new SettingsReader(columns, stored, implementation.panel);
    const common = readCommon(reader);
    const ends = endsOf(columns, stats);
    const times = columns.filter(isTemporal);
    const pick = (wanted: VizColumn | undefined, free: (column: VizColumn) => boolean) =>
      (wanted !== undefined && free(wanted) ? wanted : times.find(free))?.name ?? null;
    const start = reader.column("start", isTemporal, (free) => pick(ends?.start, free));
    const end = reader.column("end", isTemporal, (free) =>
      pick(ends?.end.name === start ? ends?.start : ends?.end, free),
    );
    const lane = reader.column("lane", isLane, () => laneColumn(columns, stats)?.name ?? null);
    const color = reader.column(
      "color",
      isColor,
      () =>
        columns.find(
          (column) =>
            isColor(column) && column.name !== lane && repeats(stats, column, MOST_COLORS),
        )?.name ?? null,
      true,
    );
    // A name of each row's own, where the lanes do not name the rows already.
    const naming = columns.find((column) => column.name === lane);
    const label = reader.column(
      "label",
      isName,
      () =>
        naming === undefined || namesRows(stats, naming)
          ? null
          : (columns.find(
              (column) =>
                column.baseType === "string" &&
                isName(column) &&
                column.name !== lane &&
                column.name !== color &&
                namesRows(stats, column),
            )?.name ?? null),
      true,
    );
    return {
      settings: {
        ...common,
        start,
        end,
        lane,
        color,
        label,
        legend: reader.choice("legend", LEGEND_PLACES, color === null ? "none" : "top"),
        seriesSettings: readSeriesSettings(reader),
      },
      issues: reader.issues,
    };
  },

  build(input): ChartDrawing {
    const { result, settings, context } = input;
    const start = requireColumn(result.columns, settings.start, "a time each bar starts at");
    const end = requireColumn(result.columns, settings.end, "a time each bar ends at");
    const lane = requireColumn(result.columns, settings.lane, "a grouping to put the bars in lanes");
    const color = columnNamed(result.columns, settings.color);
    const label = columnNamed(result.columns, settings.label);
    const issues = new IssueList(input);
    // Lanes are bands of names, a number's its value as its column writes it.
    const named = withNames(input, input.table, lane);
    const source = named.table;
    const kept = rowsMeeting(
      source,
      [
        { column: start.name, need: "value" },
        { column: end.name, need: "finite" },
      ],
      issues,
    );
    const spans = spansOf(result.timeZone, source, kept, { start, end, lane });
    issues.add("ends-early", end.name, spans.early);

    const overrides: Record<string, string> = {};
    const titles: Record<string, string> = {};
    for (const [key, own] of Object.entries(settings.seriesSettings)) {
      if (own.color) overrides[key] = own.color;
      if (own.title) titles[key] = own.title;
    }
    let fields = withSeriesTitles(named.fields, lane.name, named.titles);
    if (color) fields = withSeriesTitles(fields, color.name, titles);
    const laneName = valueNames(fields, lane.name);
    const colorName = color ? valueNames(fields, color.name) : undefined;
    // The colors of some rows, the empty group's last.
    const colorsOf = (rows: readonly number[]) =>
      color ? categoryValues(rowsOf(source, rows, [color.name]), color.name) : [];
    const namesOf = (keys: readonly string[]) => keys.map((key) => colorName?.(key) ?? key);

    // How many lines fit the drawing, beside its lanes' names and legend.
    const everyRow = spans.bars.map((bar) => bar.row);
    const everyName = namesOf(colorsOf(everyRow));
    const plot = plotRoom(
      context,
      spans.lanes.map(laneName),
      legendOption(settings.legend, everyName, context),
      everyName,
    );
    const most = Math.max(1, Math.floor(plot.height / LINE_HEIGHT));
    const rough = scaleOf(spans.bars, plot.width);
    const lanes = placeBars(
      spans.bars.map((bar) => ({ ...bar, to: bar.open ? rough.to : drawnTo(bar, rough) })),
      most,
    );
    issues.add("no-room", lane.name, lanes.left.length);
    const drawn = lanes.placed;
    issues.add("open", end.name, drawn.filter(({ bar }) => bar.open).length);

    // The axis spans the bars drawn, and an open bar runs to its end.
    const scale = scaleOf(
      drawn.map(({ bar }) => bar),
      plot.width,
    );
    const lineOf = (at: { lane: number; line: number }) => `${at.lane}:${at.line}`;
    const until = untilOf(drawn, scale, lineOf);
    const rows = rowsOf(
      source,
      drawn.map(({ bar }) => bar.row),
      [
        ...new Set([
          start.name,
          end.name,
          lane.name,
          ...(color ? [color.name] : []),
          ...(label ? [label.name] : []),
          ...rowDimensions(result.columns),
        ]),
      ],
      {
        [LINE]: category(drawn.map(({ bar, line }) => lineOf({ lane: bar.lane, line }))),
        [UNTIL]: time(until),
      },
    );
    // Each lane's name stands at the middle of its lines.
    const lines = lanes.lines.flatMap(({ lane: at, count }) =>
      Array.from({ length: count }, (_, line) => ({
        key: lineOf({ lane: at, line }),
        text: line === Math.floor((count - 1) / 2) ? laneName(spans.lanes[at] ?? "") : "",
      })),
    );
    fields = [
      ...fields,
      {
        match: LINE,
        label: labelOf(fields, lane),
        mappings: lines.map(({ key, text }) => ({ value: key, text })),
      } satisfies FieldRule,
      { match: UNTIL, label: labelOf(fields, end) },
    ];
    const thickness = Math.max(
      LEAST_LENGTH,
      Math.min(THICKEST, Math.floor((plot.height / Math.max(1, lines.length)) * 0.7)),
    );

    const keys = colorsOf(drawn.map(({ bar }) => bar.row));
    const names = namesOf(keys);
    const colors = colorScale(keys, context.theme, overrides);
    const series: SeriesInfo[] = keys.map((key, index) => ({
      key,
      label: names[index] ?? key,
      color: colors.map[key] ?? "",
    }));
    const painted = color
      ? { series: color.name }
      : { color: paletteColor(0, context.theme) };
    const marks: ChartMark[] = [];
    const annotations: string[] = [];
    const annotate = (id: string, mark: ChartMark) => {
      annotations.push(id);
      marks.push(mark);
    };
    // Lanes of several lines are set apart by a line between them.
    if (lanes.lines.some(({ count }) => count > 1) && lanes.lines.length > 1) {
      let above = 0;
      const between = lanes.lines.slice(0, -1).map(({ count }) => {
        above += count;
        return 1 - (above + BAND_GAP / 2) / (lines.length + BAND_GAP);
      });
      annotate(
        "between lanes",
        rule(table({ at: Float64Array.from(between) }), {
          id: "between lanes",
          y: { fraction: { field: "at" } },
          stroke: chromeColors(context.theme).line,
          strokeWidth: 1,
          dash: "-",
          pick: false,
        }),
      );
    }
    marks.push(
      segment(rows, {
        id: "bars",
        x: [start.name, UNTIL],
        y: LINE,
        ...painted,
        width: thickness,
        // The bar's name, then its times as the result holds them.
        tooltip: {
          content: [{ field: (label ?? lane).name }],
          fields: [
            ...new Set([
              start.name,
              end.name,
              ...(label ? [lane.name] : []),
              ...(color ? [color.name] : []),
            ]),
          ].filter((name) => name !== (label ?? lane).name),
        },
      }),
    );
    // A bar with no end goes on past the last time drawn: an arrowhead.
    const open = drawn.flatMap(({ bar }, row) => (bar.open ? [row] : []));
    if (open.length > 0) {
      annotate(
        "still open",
        segment(
          rowsOf(rows, open, [LINE, UNTIL, ...(color ? [color.name] : [])], {
            [EDGE]: time(Float64Array.from(open, () => scale.to)),
          }),
          {
            id: "still open",
            x: [UNTIL, EDGE],
            y: LINE,
            ...painted,
            width: thickness,
            // Longer than its room, so Herceg draws the head alone, from the body's end.
            caps: { to: { arrow: { length: HEAD * 1.25, width: thickness } } },
            legend: false,
            pick: false,
            inspect: false,
          },
        ),
      );
    }
    if (label && thickness >= NAMED_THICKNESS) {
      const write = writerOf(fields, label, context, result.timeZone);
      const keyAt = (row: number) =>
        color ? String(source.value(color.name, row)) : undefined;
      // The names that fit their bars, by the ink that reads on them.
      const byInk = new Map<string, { row: number; name: string }[]>();
      drawn.forEach(({ bar }, row) => {
        const name = write(source.value(label.name, bar.row));
        const length = ((until[row] ?? 0) - bar.from) / scale.pixel;
        if (name === "" || estimateText(name, NAME_FONT) + 2 * NAME_INSET > length) return;
        const key = keyAt(bar.row);
        const ink = inkOver(
          (mode) =>
            key === undefined
              ? paletteColor(0, mode)
              : (colorScale(keys, mode, overrides).map[key] ?? paletteColor(0, mode)),
          context.theme,
        );
        const own = byInk.get(ink) ?? [];
        own.push({ row, name });
        byInk.set(ink, own);
      });
      for (const [index, [ink, own]] of [...byInk].entries()) {
        const id = `names ${index + 1}`;
        annotate(
          id,
          text(
            rowsOf(
              rows,
              own.map(({ row }) => row),
              [start.name, LINE],
              { [NAME]: category(own.map(({ name }) => name)) },
            ),
            {
              id,
              x: { field: start.name, offset: NAME_INSET },
              y: LINE,
              label: {
                field: NAME,
                style: { color: ink, halo: false, align: "start", verticalAlign: "middle" },
              },
              pick: false,
              inspect: false,
            },
          ),
        );
      }
    }

    const options: ChartConfig = {
      ...baseOptions(input, settings),
      fields,
      // The tooltip's line names the bar.
      tooltip: { heading: false },
      marks,
      ...(color ? { scales: { color: colors } } : {}),
      legend: legendOption(
        settings.legend,
        names,
        context,
        color ? { issues, column: color.name, rows: result.rowCount } : undefined,
      ),
      x: {
        grid: true,
        ...timeAxisFormat(fields, start),
        ...(drawn.length > 0 ? { domain: [scale.from, scale.to] } : {}),
      },
      y: { domain: lines.map(({ key }) => key) },
      // A lane's name is kept or left out whole, its other lines being blank.
      guides: [axis({ scale: "y", labels: { overlap: "hide" } })],
    };
    const dimensions = [lane, ...(color ? [color] : []), ...(label ? [label] : []), start, end]
      .filter(isDimension)
      .map((column) => column.name);
    return {
      kind: "chart",
      options,
      series,
      marks: {
        bars: {
          table: rows,
          dimensions: [...new Set(dimensions)],
          // Of two times the query worked out, a click names the start.
          measures: [start, end]
            .filter((column) => !isDimension(column))
            .map(({ name }) => name)
            .slice(0, 1),
        },
      },
      ...(annotations.length > 0 ? { annotations } : {}),
      truncated: result.truncated,
      issues: issues.issues,
    };
  },
};

/** The fields of the drawing's own: the line a bar stands on, where it is drawn to, a head's tip, and its name. */
const LINE = `${MARK}line`;
const UNTIL = `${MARK}until`;
const EDGE = `${MARK}edge`;
const NAME = `${MARK}name`;

/** The most values that color the bars unless a person asks. */
const MOST_COLORS = 8;

/** CSS pixels a line of bars takes at least: narrower, a bar is not told from its neighbors. */
const LINE_HEIGHT = 7;
/** The share of a band's step Herceg leaves between two bands, and before the first and after the last. */
const BAND_GAP = 0.2;
/** CSS pixels a bar is thick at most. */
const THICKEST = 28;
/** CSS pixels a bar is long and thick at least, so a moment is seen and can be pointed at. */
const LEAST_LENGTH = 3;
/** CSS pixels an open bar's head takes past its end. */
const HEAD = 8;
/** CSS pixels a bar is thick at least to hold a name, and from its ends to the name. */
const NAMED_THICKNESS = 14;
const NAME_INSET = 6;
const NAME_FONT = "12px sans-serif";

/** An hour in milliseconds: what the axis spans where every bar is one moment. */
const HOUR = 3_600_000;

/** Whether a grouping's values repeat over the rows, and there are at most `most`. */
function repeats(stats: ResultStats, column: VizColumn, most = Number.POSITIVE_INFINITY): boolean {
  const { distinct, distinctCapped } = statsOf(stats, column.name);
  return distinctCapped ? most === Number.POSITIVE_INFINITY : distinct <= most && distinct < stats.rowCount;
}

/** Whether a grouping names nearly every row apart. */
const namesRows = (stats: ResultStats, column: VizColumn): boolean =>
  statsOf(stats, column.name).distinctCapped ||
  statsOf(stats, column.name).distinct >= stats.rowCount * 0.9;

/** The grouping lanes are read from by default: names several rows share, else names, else any. */
function laneColumn(columns: readonly VizColumn[], stats: ResultStats): VizColumn | undefined {
  const lanes = columns.filter(isLane);
  const names = lanes.filter(
    (column) => column.baseType === "string" || column.baseType === "boolean",
  );
  return names.find((column) => repeats(stats, column)) ?? names[0] ?? lanes[0];
}

/** A row's span: a bar to place, and where it ends; an open one has no end known, and ends where it starts. */
interface Span extends Bar {
  ends: number;
  open: boolean;
}

/**
 * The spans of a result's rows, in its order, with the lanes they are in
 * by the order of their first row, and how many rows end before they
 * start. An end that is a date or a period holds until that is over: a
 * bar that ends on the 9th covers the 9th.
 */
function spansOf(
  timeZone: string,
  source: Parameters<typeof categoryValues>[0],
  kept: Uint8Array,
  { start, end, lane }: { start: VizColumn; end: VizColumn; lane: VizColumn },
): { bars: Span[]; lanes: string[]; early: number } {
  const from = source.numbers(start.name);
  const to = source.numbers(end.name);
  const { codes, dictionary } = source.categories(lane.name);
  const lanes = categoryValues(source, lane.name);
  const place = new Map(lanes.map((key, index) => [key, index]));
  const unit = end.unit ?? (end.baseType === "date" ? "day" : undefined);
  const bars: Span[] = [];
  let early = 0;
  for (let row = 0; row < source.length; row++) {
    if (!kept[row]) continue;
    const begins = from[row] ?? Number.NaN;
    const last = to[row] ?? Number.NaN;
    const open = Number.isNaN(last);
    const ends = open || unit === undefined ? last : bucketEnd(last, unit, timeZone);
    if (unit === undefined ? ends < begins : ends <= begins) {
      early++;
      continue;
    }
    const at = place.get(dictionary[codes[row] ?? -1] ?? "") ?? 0;
    const known = open ? begins : ends;
    bars.push({ row, lane: at, from: begins, to: known, ends: known, open });
  }
  return { bars, lanes, early };
}

/** The time axis: its ends, and the milliseconds a CSS pixel of it stands for. */
interface TimeScale {
  from: number;
  to: number;
  pixel: number;
}

/**
 * The time axis over some spans in a plot `width` wide: from the first
 * start to the last end, and as far past the last start as its bar needs
 * to be seen, with its head where it is open.
 */
function scaleOf(bars: readonly Span[], width: number): TimeScale {
  let from = Number.POSITIVE_INFINITY;
  let to = Number.NEGATIVE_INFINITY;
  let last = Number.NEGATIVE_INFINITY;
  let lastOpen = Number.NEGATIVE_INFINITY;
  for (const bar of bars) {
    from = Math.min(from, bar.from);
    to = Math.max(to, bar.ends);
    last = Math.max(last, bar.from);
    if (bar.open) lastOpen = Math.max(lastOpen, bar.from);
  }
  if (bars.length === 0) return { from: 0, to: HOUR, pixel: HOUR / width };
  if (to <= from) to = from + HOUR;
  const pixel = (to - from) / width;
  to = Math.max(to, last + LEAST_LENGTH * pixel, lastOpen + (LEAST_LENGTH + HEAD) * pixel);
  return { from, to, pixel: (to - from) / width };
}

/** Where a closed bar is drawn to: its end, or as far as it takes to be seen. */
const drawnTo = (bar: Span, scale: TimeScale): number =>
  Math.max(bar.ends, bar.from + LEAST_LENGTH * scale.pixel);

/**
 * Where each placed bar's body is drawn to: an open one to its head at the
 * axis' end, a closed one to its end, a pixel short of a bar that starts
 * there on its line, so two that touch read as two.
 */
function untilOf(
  placed: readonly { bar: Span; line: number }[],
  scale: TimeScale,
  lineOf: (at: { lane: number; line: number }) => string,
): Float64Array {
  const until = Float64Array.from(placed, ({ bar }) =>
    bar.open ? scale.to - HEAD * scale.pixel : drawnTo(bar, scale),
  );
  const onLine = new Map<string, number[]>();
  placed.forEach(({ bar, line }, index) => {
    const key = lineOf({ lane: bar.lane, line });
    onLine.set(key, [...(onLine.get(key) ?? []), index]);
  });
  const from = (index: number) => placed[index]?.bar.from ?? 0;
  for (const own of onLine.values()) {
    own.sort((a, b) => from(a) - from(b));
    own.forEach((index, at) => {
      const next = own[at + 1];
      if (next === undefined) return;
      const short = from(next) - scale.pixel;
      if ((until[index] ?? 0) > short && short > from(index)) until[index] = short;
    });
  }
  return until;
}

/** CSS pixels around a plot: the drawing's padding, and the time axis under it. */
const PADDING = 16;
const AXIS = 20;
const LEGEND_GAP = 8;

/**
 * The room the bars have, estimated before Herceg lays the drawing out:
 * beside the lanes' names, which take a third of the width at most, and
 * the legend.
 */
function plotRoom(
  { width, height }: Pick<VizContext, "width" | "height">,
  lanes: readonly string[],
  legend: LegendOption,
  names: readonly string[],
): { width: number; height: number } {
  const longest = lanes.reduce((most, name) => Math.max(most, estimateText(name, NAME_FONT)), 0);
  const beside = legend !== false && legend.place.side === "right" ? legendWidth(names) : 0;
  const above =
    legend !== false && legend.place.side !== "right" ? legendDepth(names, width) + LEGEND_GAP : 0;
  return {
    width: Math.max(1, width - PADDING - Math.min(longest + 8, width * 0.3) - beside),
    height: Math.max(1, height - PADDING - AXIS - above),
  };
}

/** Writes a name on a bar as its column writes its values; nothing for a row with none. */
function writerOf(
  fields: readonly FieldRule[],
  column: VizColumn,
  context: VizContext,
  timeZone: string,
): (value: string | number | null) => string {
  const write = valueWriter(fields, column, { locale: context.locale, timeZone });
  return (value) =>
    value === null || value === EMPTY || (typeof value === "number" && Number.isNaN(value))
      ? ""
      : write.text(value);
}
