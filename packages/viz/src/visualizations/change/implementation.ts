import { NoviError } from "@novi/core";
import { category, type ChartConfig, segment } from "herceg";
import type { FieldRule } from "herceg/fields";
import {
  axisTitle,
  baseOptions,
  categoryValues,
  requireColumn,
  valueAxisFormat,
  valueNames,
  wholeTicks,
  withNames,
  withSeriesTitles,
} from "../../charts/common.ts";
import { besidePlot, NAME_HEIGHT, namedLines, plotRoom } from "../../charts/room.ts";
import { colorScale } from "../../colors.ts";
import { isDimension, isMeasure, rowDimensions, type VizColumn } from "../../columns.ts";
import type { ChartDrawing, VisualizationImplementation } from "../../contracts.ts";
import { amountsOf, carriedAsDigits, compareDigits, difference, writeDigits } from "../../exact.ts";
import { formatOf, labelOf, valueWriter } from "../../fields.ts";
import { IssueList, rowsMeeting, rowsOf } from "../../issues.ts";
import {
  type CommonSettings,
  columnsSection,
  columnTitle,
  readCommon,
  SettingsReader,
  titleSection,
} from "../../settings.ts";
import { MARK } from "../../table.ts";
import { chromeColors, paletteColor } from "../../theme.ts";
import { wordsOf } from "../../words.ts";
import { endsOf, ONE_ROW_A_NAME } from "./definition.ts";

/** The order the names run down the side: the result's, or by the change, the largest rise or fall first. */
export type ChangeOrder = "data" | "descending" | "ascending";

export interface ChangeSettings extends CommonSettings {
  /** The grouping whose values each have an arrow. */
  name: string | null;
  /** The numbers each arrow goes from and to. */
  from: string | null;
  to: string | null;
  sort: ChangeOrder;
  /** Colors of arrows that rise and that fall; null for the theme's. */
  increase: string | null;
  decrease: string | null;
  xTitle: string;
}

export const implementation: VisualizationImplementation<ChangeSettings> = {
  panel: {
    sections: [
      {
        title: "Data",
        controls: [
          {
            kind: "column",
            key: "name",
            label: "Names",
            accepts: { role: "dimension" },
            min: 1,
            max: 1,
          },
          {
            kind: "column",
            key: "from",
            label: "Before",
            accepts: { role: "measure", families: ["number"] },
            min: 1,
            max: 1,
            owns: ["xTitle"],
          },
          {
            kind: "column",
            key: "to",
            label: "After",
            accepts: { role: "measure", families: ["number"] },
            min: 1,
            max: 1,
            owns: ["xTitle"],
            apartFrom: ["from"],
          },
        ],
      },
      {
        title: "Display",
        controls: [
          {
            kind: "choice",
            key: "sort",
            label: "Order",
            options: [
              { value: "data", label: "As in the results" },
              { value: "descending", label: "Largest rise first" },
              { value: "ascending", label: "Largest fall first" },
            ],
          },
        ],
      },
      {
        title: "Colors",
        controls: [
          { kind: "color", key: "increase", label: "Increase" },
          { kind: "color", key: "decrease", label: "Decrease" },
        ],
      },
      { title: "Axes", controls: [{ kind: "text", key: "xTitle", label: "X axis title" }] },
      titleSection(),
      columnsSection(),
    ],
  },

  resolve(columns, _stats, stored) {
    const reader = new SettingsReader(columns, stored, implementation.panel);
    const common = readCommon(reader);
    const ends = endsOf(columns);
    const numbers = columns.filter(isMeasure);
    const pick = (wanted: VizColumn | undefined, free: (column: VizColumn) => boolean) =>
      (wanted !== undefined && free(wanted) ? wanted : numbers.find(free))?.name ?? null;
    const from = reader.column("from", isMeasure, (free) => pick(ends?.from, free));
    const to = reader.column("to", isMeasure, (free) =>
      pick(ends?.to.name === from ? ends?.from : ends?.to, free),
    );
    const title = (name: string | null) => columnTitle(columns, common.columns, name);
    return {
      settings: {
        ...common,
        name: reader.column("name", isDimension, () => columns.find(isDimension)?.name ?? null),
        from,
        to,
        sort: reader.choice("sort", ["data", "descending", "ascending"] as const, "data"),
        increase: reader.color("increase"),
        decrease: reader.color("decrease"),
        // Which end is which, as the arrows point.
        xTitle: reader.text(
          "xTitle",
          from === null || to === null ? "" : `${title(from)} → ${title(to)}`,
        ),
      },
      issues: reader.issues,
    };
  },

  variations() {
    // Colors of the suite's own for each way an arrow points.
    return [{ increase: "#7a3fb2", decrease: "#2b8a3e" }];
  },

  build(input): ChartDrawing {
    const { result, settings, stats, context } = input;
    const name = requireColumn(result.columns, settings.name, "a grouping to name the arrows");
    const from = requireColumn(result.columns, settings.from, "a number each arrow starts at");
    const to = requireColumn(result.columns, settings.to, "a number each arrow ends at");
    const say = wordsOf(context);
    const issues = new IssueList(input);
    // Names are bands down the side: a time or a number as its column writes it.
    const named = withNames(input, input.table, name);
    const source = named.table;
    // A row with no time or number to name it has no line, as on an axis of
    // them; one with no name has the empty group's.
    const byValue = input.table.kind(name.name) !== "category";
    const kept = rowsMeeting(
      input.table,
      [
        ...(byValue ? [{ column: name.name, need: "value" } as const] : []),
        { column: from.name, need: "value" },
        { column: to.name, need: "value" },
      ],
      issues,
    );
    const moves = movesOf(result, source, kept, { name, from, to }, settings.sort);

    const fields = withSeriesTitles(named.fields, name.name, named.titles);
    const nameOf = valueNames(fields, name.name);
    const title = axisTitle(settings.xTitle, context);
    // As many lines as fit a name each, so every arrow is named.
    const plot = plotRoom(context, [], title);
    const drawn = moves.slice(0, Math.max(1, Math.floor(plot.height / NAME_HEIGHT)));
    issues.add("no-room", name.name, moves.length - drawn.length);
    const lines = drawn.map((move) => besidePlot(nameOf(move.key), context.width));

    // How far each went, as the column of the number after writes its values.
    const write = valueWriter(named.fields, to, context);
    const format = formatOf(named.fields, to.name);
    const written = (digits: string) =>
      carriedAsDigits(to) || carriedAsDigits(from)
        ? writeDigits(digits, format, context.locale)
        : write.amount(Number(digits));
    const rows = rowsOf(
      source,
      drawn.map((move) => move.row),
      [...new Set([name.name, from.name, to.name, ...rowDimensions(result.columns)])],
      {
        [LINE]: category(drawn.map((move) => move.key)),
        [DIRECTION]: category(drawn.map((move) => move.direction)),
        [CHANGE]: category(
          drawn.map(({ change, direction }) =>
            direction === "rise" ? `+${written(change)}` : written(change),
          ),
        ),
      },
    );
    const head = Math.max(
      LEAST_HEAD,
      Math.min(LARGEST_HEAD, Math.round((plot.height / Math.max(1, drawn.length)) * 0.45)),
    );
    const options: ChartConfig = {
      ...baseOptions(input, settings),
      fields: [
        ...fields,
        {
          match: DIRECTION,
          mappings: [
            { value: "rise", text: say("Increase") },
            { value: "fall", text: say("Decrease") },
            { value: "same", text: say("No change") },
          ],
        } satisfies FieldRule,
        { match: CHANGE, label: say("Change") },
        {
          match: LINE,
          label: labelOf(input.fields, name),
          mappings: drawn.map(({ key }, line) => ({ value: key, text: lines[line] ?? "" })),
        } satisfies FieldRule,
      ],
      scales: {
        color: colorScale(DIRECTIONS, context.theme, {
          rise: settings.increase ?? paletteColor(RISE, context.theme),
          fall: settings.decrease ?? paletteColor(FALL, context.theme),
          same: chromeColors(context.theme).muted,
        }),
      },
      // The tooltip's line names the arrow.
      tooltip: { heading: false },
      // An arrow points the way its color says.
      legend: false,
      x: {
        grid: true,
        // An end on the least or the most value stands clear of the names and the edge.
        nice: true,
        padding: { px: head / 2 },
        ...title,
        ...formatted(valueAxisFormat([from, to], settings.columns, stats)),
        ...wholeTicks([from, to]),
      },
      y: { domain: drawn.map((move) => move.key) },
      ...namedLines(lines, plot.height),
      marks: [
        segment(rows, {
          id: "arrows",
          x: [from.name, to.name],
          y: LINE,
          series: DIRECTION,
          width: Math.max(1.5, head / 4),
          // The dot stands where an arrow starts, and alone where a number stayed.
          caps: {
            from: { dot: { radius: head * 0.3 } },
            to: { arrow: { length: head, width: head } },
          },
          tooltip: {
            content: [{ field: name.name }],
            fields: [from.name, to.name, CHANGE],
          },
        }),
      ],
    };
    return {
      kind: "chart",
      options,
      series: [],
      marks: {
        // Of its two numbers, a click names the one an arrow points at.
        arrows: { table: rows, dimensions: [name.name], measures: [to.name] },
      },
      truncated: result.truncated,
      issues: issues.issues,
    };
  },
};

/** The fields of the drawing's own: the line an arrow stands on, which way it points, and how far it goes, written. */
const LINE = `${MARK}line`;
const DIRECTION = `${MARK}direction`;
const CHANGE = `${MARK}change`;

/** Which way a number went. */
const DIRECTIONS = ["rise", "fall", "same"] as const;
type Direction = (typeof DIRECTIONS)[number];

/** The palette's green and red, as Herceg draws a waterfall's and a candle's rise and fall. */
const RISE = 2;
const FALL = 4;

/** CSS pixels an arrow's head is long and across, at least and at most. */
const LEAST_HEAD = 7;
const LARGEST_HEAD = 11;

const formatted = (format: ReturnType<typeof valueAxisFormat>) =>
  format === undefined ? {} : { format };

/** A name's row, and how its number changed: the digits of the difference, exact. */
interface Move {
  row: number;
  /** The name's key in the chart's table. */
  key: string;
  change: string;
  direction: Direction;
}

/** How each kept row's number changed, in the order asked for; ties keep the result's. */
function movesOf(
  result: Parameters<typeof amountsOf>[0],
  source: Parameters<typeof categoryValues>[0],
  kept: Uint8Array,
  { name, from, to }: { name: VizColumn; from: VizColumn; to: VizColumn },
  order: ChangeOrder,
): Move[] {
  const { codes, dictionary } = source.categories(name.name);
  const starts = source.numbers(from.name);
  const ends = source.numbers(to.name);
  const before = amountsOf(result, from.name);
  const after = amountsOf(result, to.name);
  const byKey = new Map<string, Move>();
  for (let row = 0; row < source.length; row++) {
    if (!kept[row]) continue;
    const key = dictionary[codes[row] ?? -1] ?? "";
    if (byKey.has(key)) throw new NoviError("unsupported", ONE_ROW_A_NAME);
    const change = difference(after(ends[row] ?? 0), before(starts[row] ?? 0));
    const direction = change === "0" ? "same" : change.startsWith("-") ? "fall" : "rise";
    byKey.set(key, { row, key, change, direction });
  }
  const moves = categoryValues(source, name.name).flatMap((key) => byKey.get(key) ?? []);
  if (order === "data") return moves;
  const sign = order === "descending" ? -1 : 1;
  return moves.sort((a, b) => sign * compareDigits(a.change, b.change));
}
