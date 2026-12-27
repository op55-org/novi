import { shiftBucket, startOf, type WeekStart } from "@novi/core";
import { type ChartConfig, heatmap } from "herceg";
import type { FieldRule } from "herceg/fields";
import { partsOf, summedRows } from "../../charts/amounts.ts";
import { baseOptions, requireColumn, weeksFrom } from "../../charts/common.ts";
import { type RampScale, rampControl, rampKey, rampRoom, readRamp } from "../../charts/ramp.ts";
import { isAdditive, isMeasure } from "../../columns.ts";
import type { ChartDrawing, VisualizationImplementation, VizContext } from "../../contracts.ts";
import { labelOf, timeFormat, valueWriter } from "../../fields.ts";
import { countKept, IssueList, keptRows, originalRow, rowsMeeting } from "../../issues.ts";
import {
  type CommonSettings,
  columnsSection,
  readCommon,
  SettingsReader,
  titleSection,
} from "../../settings.ts";
import { type ResultStats, statsOf } from "../../stats.ts";
import { chromeColors } from "../../theme.ts";
import { wordsOf } from "../../words.ts";
import { dayColumn, isDay, isWholeDay, oneRowADay } from "./definition.ts";

/** How the days are laid out: a column for each week, or a row for each month. */
export type CalendarLayout = "weeks" | "months";

export interface CalendarSettings extends CommonSettings {
  /** The time whose days are drawn. */
  date: string | null;
  /** The number each day is colored by. */
  color: string | null;
  layout: CalendarLayout;
  colorScale: RampScale;
}

export const implementation: VisualizationImplementation<CalendarSettings> = {
  panel: {
    sections: [
      {
        title: "Data",
        controls: [
          {
            kind: "column",
            key: "date",
            label: "Day",
            accepts: { families: ["temporal"], coarsest: "day" },
            min: 1,
            max: 1,
          },
          {
            kind: "column",
            key: "color",
            label: "Color by",
            accepts: { role: "measure", families: ["number"] },
            min: 1,
            max: 1,
          },
        ],
      },
      {
        title: "Display",
        controls: [
          {
            kind: "choice",
            key: "layout",
            label: "Layout",
            options: [
              { value: "weeks", label: "A column for each week" },
              { value: "months", label: "A row for each month" },
            ],
          },
          rampControl(),
        ],
      },
      titleSection(),
      columnsSection(),
    ],
  },

  resolve(columns, stats, stored) {
    const reader = new SettingsReader(columns, stored, implementation.panel);
    const common = readCommon(reader);
    const date = reader.column("date", isDay, () => dayColumn(columns)?.name ?? null);
    const color = reader.column("color", isMeasure, () => {
      // Where days hold several rows, a number that adds up, if there is one.
      const day = columns.find((column) => column.name === date);
      const alone = day !== undefined && oneRowADay(stats, day);
      const measures = columns.filter(isMeasure);
      return ((alone ? undefined : measures.find(isAdditive)) ?? measures[0])?.name ?? null;
    });
    return {
      settings: {
        ...common,
        date,
        color,
        layout: reader.choice("layout", ["weeks", "months"] as const, layoutOf(stats, date)),
        colorScale: readRamp(reader, stats, color),
      },
      issues: reader.issues,
    };
  },

  build(input): ChartDrawing {
    const { result, settings, context } = input;
    const date = requireColumn(
      result.columns,
      settings.date,
      "a date, or a time grouped by the day, the hour, or the minute",
    );
    const color = requireColumn(result.columns, settings.color, "a number to color the days by");
    const say = wordsOf(context);
    const zone = result.timeZone;
    const weekStart = (result.weekStart ?? 1) as WeekStart;
    // A day needs its time; one with no value is an empty place.
    const issues = new IssueList(input);
    const kept = rowsMeeting(
      input.table,
      [
        { column: date.name, need: "value" },
        { column: color.name, need: "finite" },
      ],
      issues,
    );
    // The day each row stands on, in the result's zone.
    const times = input.table.numbers(date.name);
    const days = Float64Array.from({ length: input.table.length }, (_, row) =>
      kept[row] ? startOf(times[row] ?? Number.NaN, "day", zone) : Number.NaN,
    );
    const last = days.reduce(
      (late, day) => (Number.isNaN(day) ? late : Math.max(late, day)),
      Number.NEGATIVE_INFINITY,
    );
    // Weeks or months with no room are the earliest, left out and said.
    if (Number.isFinite(last)) {
      const from =
        settings.layout === "weeks"
          ? shiftBucket(last, 1 - weeksThatFit(context), "week", zone, weekStart)
          : shiftBucket(
              last,
              1 - monthsThatFit(context, labelOf(input.fields, color)),
              "month",
              zone,
            );
      const earlier = new Set<number>();
      let rows = 0;
      days.forEach((day, row) => {
        if (!kept[row] || day >= from) return;
        kept[row] = 0;
        earlier.add(day);
        rows++;
      });
      issues.add("no-room", date.name, rows, { count: earlier.size, without: "days" });
    }
    // Rows of one day are summed where their measure adds up; otherwise the
    // last is shown, and the others counted.
    const summed = isAdditive(color);
    if (!summed) {
      const shown = new Map<number, number>();
      let repeated = 0;
      days.forEach((day, row) => {
        if (!kept[row]) return;
        const before = shown.get(day);
        if (before !== undefined) {
          kept[before] = 0;
          repeated++;
        }
        shown.set(day, row);
      });
      issues.add("repeated", date.name, repeated, { words: { place: say("day") } });
    }
    const rows = keptRows(input.table, kept, [date.name, color.name]);
    const dayAt = (row: number) => days[originalRow(rows, row)] ?? Number.NaN;
    const shared = summed && countKept(kept) > new Set(days.filter((_, row) => kept[row])).size;
    const parts = shared ? partsOf(input, rows, dayAt, color.name) : undefined;
    const sums = parts
      ? summedRows(input, rows, [date.name], color, input.fields, {
          parts,
          times: parts.map((part) => dayAt(part.rows[0] ?? 0)),
        })
      : undefined;
    const data = sums?.table ?? rows;
    // A day is written as a day, whatever unit its column's times have.
    const fields: FieldRule[] = [
      ...(sums?.fields ?? input.fields),
      ...(isWholeDay(date) ? [] : [{ match: date.name, format: { time: DAY } }]),
    ];
    const write = valueWriter(fields, color, context);
    const first = days.reduce(
      (early, day, row) => (kept[row] && day < early ? day : early),
      Number.POSITIVE_INFINITY,
    );
    const weeks =
      settings.layout === "weeks" && Number.isFinite(first)
        ? weeksBetween(first, last, zone, weekStart)
        : undefined;
    const options: ChartConfig = {
      ...baseOptions(input, settings),
      ...weeksFrom(weekStart),
      fields,
      ...rampKey(
        context,
        data.numbers(color.name),
        { name: color.name, title: write.label, write: (value) => write.text(value) },
        issues,
        result.rowCount,
      ),
      ...(weeks === undefined
        ? {}
        : {
            x: {
              ticks: { finest: weeks < MONTH_TICKS ? "week" : "month" },
              tooltipFormat: { time: DAY },
            },
          }),
      marks: [
        heatmap(data, {
          id: "days",
          date: date.name,
          color: color.name,
          calendar: settings.layout,
          // A line in the surface's color between the days of two months; in a row a month, none meet.
          ...(weeks === undefined
            ? {}
            : { borders: { every: "month" as const, stroke: chromeColors(context.theme).card } }),
          ...(settings.colorScale === "log" ? { colorType: "log" as const } : {}),
          tooltip: {
            heading: [{ field: date.name }],
            content: [{ label: color.name }, ": ", { value: true }],
          },
        }),
      ],
    };
    return {
      kind: "chart",
      options,
      series: [],
      marks: {
        days: {
          table: data,
          members: sums?.members,
          dimensions: [date.name],
          measures: [color.name],
          // A plain date's click is its day too, from midnight to midnight.
          drawnBy: { [date.name]: "day" },
        },
      },
      truncated: result.truncated,
      issues: issues.issues,
    };
  },
};

/** How a day is written. */
const DAY = timeFormat({ unit: "day", baseType: "datetime" }) ?? "%b %-d, %Y";

const DAY_MS = 86_400_000;

/** A year and the days that fill its first and last weeks: the longest laid out in weeks by default. */
const YEAR_OF_WEEKS = 53 * 7;

/**
 * The layout for a result's days: a column a week for a year or less,
 * whose weeks stay wide enough to point at on a card; a row a month for
 * more, which grows down by a row where weeks would grow across by four.
 */
function layoutOf(stats: ResultStats, date: string | null): CalendarLayout {
  const { min, max } = date === null ? { min: null, max: null } : statsOf(stats, date);
  if (typeof min !== "number" || typeof max !== "number") return "weeks";
  return (max - min) / DAY_MS <= YEAR_OF_WEEKS ? "weeks" : "months";
}

/** CSS pixels a week's column and a month's row take at least: narrower, a day is not seen or pointed at. */
const WEEK_WIDTH = 3;
const MONTH_HEIGHT = 5;

/** CSS pixels beside the days: the weekdays' names and the drawing's padding. */
const BESIDE = 56;
/** CSS pixels under them, the color key over them aside: the days' numbers, and the padding. */
const UNDER = 36;

/**
 * Herceg draws up to 4,096 cells one by one in a picture, more as an
 * image, which no longer reads as days at a larger size.
 */
const MOST_CELLS = 4096;

const weeksThatFit = ({ width }: Pick<VizContext, "width">): number =>
  Math.max(1, Math.min(Math.floor((width - BESIDE) / WEEK_WIDTH), Math.floor(MOST_CELLS / 7)));

/** As many months as fit under the key of a measure of this name. */
const monthsThatFit = (context: Pick<VizContext, "width" | "height">, title: string): number => {
  const rows = Math.floor((context.height - UNDER - rampRoom(context, title)) / MONTH_HEIGHT);
  return Math.max(1, Math.min(rows, Math.floor(MOST_CELLS / 31)));
};

/** Calendars of fewer weeks than this tick their weeks; longer ones their months. */
const MONTH_TICKS = 10;

/** How many weeks hold the days from the first to the last. */
const weeksBetween = (first: number, last: number, zone: string, weekStart: WeekStart): number => {
  const [from = 0, to = 0] = [first, last].map((day) => startOf(day, "week", zone, weekStart));
  return Math.round((to - from) / (7 * DAY_MS)) + 1;
};
