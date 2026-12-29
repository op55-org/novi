import { NoviError } from "@novi/core";
import { type ChartConfig, category, estimateText, segment } from "herceg";
import type { FieldRule } from "herceg/fields";
import { amountWriter, nearPlaces } from "../../charts/amounts.ts";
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
import { besidePlot, NAME_FONT, NAME_HEIGHT, namedLines, plotRoom } from "../../charts/room.ts";
import { colorScale } from "../../colors.ts";
import { isDimension, isMeasure, type VizColumn } from "../../columns.ts";
import type {
  BuildInput,
  ChartDrawing,
  VisualizationImplementation,
  VizContext,
} from "../../contracts.ts";
import {
  amountsOf,
  aRoundingApart,
  carriedAsDigits,
  changeBetween,
  compareDigits,
  exactColumn,
  writeDigits,
} from "../../exact.ts";
import { formatOf, labelOf, mappingsOf, valueWriter } from "../../fields.ts";
import { IssueList, rowsMeeting, rowsOf } from "../../issues.ts";
import { ownValue } from "../../records.ts";
import {
  type CommonSettings,
  columnsSection,
  readCommon,
  SettingsReader,
  titleSection,
} from "../../settings.ts";
import { EMPTY, type HercegTable, keyText, ownFields } from "../../table.ts";
import { chromeColors, paletteColor } from "../../theme.ts";
import { wordsOf } from "../../words.ts";
import { endsOf, inOrder, JUST_TWO, ONE_ROW_A_NAME, pairOf } from "./definition.ts";

/** The order the names run down the side: the result's, or by the change, the largest rise or fall first. */
export type ChangeOrder = "data" | "descending" | "ascending";

/**
 * An arrow goes between two numbers of a name's row (`from`, `to`), or, in
 * a result of two groupings, between one number's rows of the two values of
 * the second (`value`, `split`): the other two are then null.
 */
export interface ChangeSettings extends CommonSettings {
  /** The grouping whose values each have an arrow. */
  name: string | null;
  /** The numbers each arrow goes from and to. */
  from: string | null;
  to: string | null;
  /** The number compared, and the grouping whose two values it is compared between. */
  value: string | null;
  split: string | null;
  /** The second value is the one before. */
  swap: boolean;
  sort: ChangeOrder;
  /** Colors of arrows that rise and that fall; null for the theme's. */
  increase: string | null;
  decrease: string | null;
  /** Null for the two ends' own names, which the drawing reads. */
  xTitle: string | null;
}

/** The palette's green and red, as Herceg draws a waterfall's and a candle's rise and fall. */
const RISE = 2;
const FALL = 4;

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
            accepts: { role: "dimension", rowsPlaced: "pair" },
            min: 1,
            max: 1,
          },
          {
            kind: "column",
            key: "from",
            label: "Before",
            accepts: { role: "measure", families: ["number"], groupings: 1 },
            min: 1,
            max: 1,
            owns: ["xTitle"],
          },
          {
            kind: "column",
            key: "to",
            label: "After",
            accepts: { role: "measure", families: ["number"], groupings: 1 },
            min: 1,
            max: 1,
            owns: ["xTitle"],
            apartFrom: ["from"],
          },
          {
            kind: "column",
            key: "value",
            label: "Number",
            accepts: { role: "measure", families: ["number"], groupings: 2 },
            min: 1,
            max: 1,
            owns: ["xTitle"],
          },
          {
            kind: "column",
            key: "split",
            label: "Compare",
            accepts: { role: "dimension", values: 2, groupings: 2 },
            min: 1,
            max: 1,
            // Which of its two values is before is said of this grouping alone.
            owns: ["xTitle", "swap"],
            apartFrom: ["name"],
          },
          {
            kind: "toggle",
            key: "swap",
            label: "Swap before and after",
            visibleWhen: { key: "split", set: true },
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
          {
            kind: "color",
            key: "increase",
            label: "Increase",
            automatic: paletteColor(RISE, "auto"),
          },
          {
            kind: "color",
            key: "decrease",
            label: "Decrease",
            automatic: paletteColor(FALL, "auto"),
          },
        ],
      },
      {
        title: "Axes",
        controls: [
          { kind: "text", key: "xTitle", label: "X axis title", placeholder: "Automatic" },
        ],
      },
      titleSection(),
      columnsSection(),
    ],
  },

  resolve(columns, stats, stored) {
    const reader = new SettingsReader(columns, stored, implementation.panel);
    const common = readCommon(reader);
    const groupings = columns.filter(isDimension);
    const numbers = columns.filter(isMeasure);
    // Two groupings: one names the arrows, and they go between the other's values.
    const paired = groupings.length > 1;
    const pair = paired ? pairOf(columns, stats) : undefined;
    const ends = paired ? undefined : endsOf(columns, stats);
    const first = (
      list: readonly (VizColumn | undefined)[],
      free: (column: VizColumn) => boolean,
    ) => list.find((column) => column !== undefined && free(column))?.name ?? null;
    const name = reader.column("name", isDimension, (free) =>
      first([pair?.name, ...groupings], free),
    );
    const from = reader.column(
      "from",
      (column) => !paired && isMeasure(column),
      (free) => (paired ? null : first([ends?.from, ...numbers], free)),
    );
    const to = reader.column(
      "to",
      (column) => !paired && isMeasure(column),
      (free) => (paired ? null : first([ends?.to, ends?.from, ...numbers], free)),
    );
    const value = reader.column(
      "value",
      (column) => paired && isMeasure(column),
      (free) => {
        // A number some name has at both values, where one does.
        const both = (pair && stats.pairs && ownValue(stats.pairs, pair.split.name)) ?? [];
        const compared = numbers.find((column) => both.includes(column.name));
        return paired ? first([compared, ...numbers], free) : null;
      },
    );
    const split = reader.column(
      "split",
      (column) => paired && isDimension(column),
      (free) => (paired ? first([pair?.split, ...groupings.toReversed()], free) : null),
    );
    return {
      settings: {
        ...common,
        name,
        from,
        to,
        value,
        split,
        swap: reader.boolean("swap", false),
        sort: reader.choice("sort", ["data", "descending", "ascending"] as const, "data"),
        increase: reader.color("increase"),
        decrease: reader.color("decrease"),
        xTitle: reader.has("xTitle") ? reader.text("xTitle", "") : null,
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
    const say = wordsOf(context);
    const issues = new IssueList(input);
    // Names are bands down the side: a time or a number as its column writes it.
    const named = withNames(input, input.table, name);
    const compared =
      settings.value === null && settings.split === null
        ? betweenNumbers(input, issues, name, named)
        : betweenValues(input, issues, name, named);
    const { from, to, measure } = compared;
    // The drawing's own columns: where an arrow is drawn to (`seenEnds`), the
    // line it stands on, which way it points, and how far it goes, written.
    const own = ownFields(result);
    const moves = inPlaces(compared.moves, named.table, name, settings.sort);

    const fields = withSeriesTitles(named.fields, name.name, named.titles);
    const nameOf = valueNames(fields, name.name);
    const title = endsTitle(settings.xTitle ?? compared.title, context);
    // As many lines as fit a name each, so every arrow is named.
    const plot = plotRoom(context, [], title);
    const drawn = moves.slice(0, Math.max(1, Math.floor(plot.height / NAME_HEIGHT)));
    issues.add(
      "no-room",
      name.name,
      moves.slice(drawn.length).reduce((sum, { rows }) => sum + rows.length, 0),
    );
    const lines = drawn.map((move) => besidePlot(nameOf(move.key), context.width));

    const head = Math.max(
      LEAST_HEAD,
      Math.min(LARGEST_HEAD, Math.round((plot.height / Math.max(1, drawn.length)) * 0.45)),
    );
    const { starts, ends } = compared.places(drawn);
    const seen = seenEnds(drawn, { starts, ends }, plotRoom(context, lines, title).width, head);
    const lengthened = seen.some((end, index) => end !== ends[index]);
    // How far each went, as the column of the number after writes its values.
    const written = amountWriter(named.fields, measure, context);
    const rows = rowsOf(
      named.table,
      drawn.map((move) => move.rows[0]),
      compared.columns,
      {
        [from]: starts,
        [to]: ends,
        ...(lengthened ? { [own("seen")]: seen } : {}),
        [own("line")]: category(drawn.map((move) => move.key)),
        [own("direction")]: category(drawn.map((move) => move.direction)),
        [own("change")]: category(
          drawn.map(({ change, direction }) =>
            direction === "rise" ? `+${written(change)}` : written(change),
          ),
        ),
      },
    );
    // The description reads the least and the most of the arrows that point
    // one way, and the keyboard where each starts, off the places drawn.
    const extremes = extremesOf(drawn, starts, seen);
    const writeBefore = amountWriter(named.fields, compared.measures[0] ?? measure, context);
    const near = nearPlaces(
      input,
      measure,
      named.fields,
      drawn.map((move, index) => ({
        places: [
          { value: starts[index] ?? 0, amount: move.before },
          ...(extremes.has(seen[index] ?? 0)
            ? [{ value: seen[index] ?? 0, amount: move.after }]
            : []),
        ],
        words: () =>
          `${nameOf(move.key)} ${say("{before} to {after}", {
            before: writeBefore(move.before),
            after: written(move.after),
          })}`,
      })),
    );
    const options: ChartConfig = {
      ...baseOptions(input, settings),
      fields: [
        ...fields,
        ...compared.fields,
        {
          match: own("direction"),
          mappings: [
            { value: "rise", text: say("Increase") },
            { value: "fall", text: say("Decrease") },
            { value: "same", text: say("No change") },
          ],
        } satisfies FieldRule,
        { match: own("change"), label: say("Change") },
        {
          match: own("line"),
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
        ...exactEnds(drawn, starts, seen),
        ...title,
        ...formatted(valueAxisFormat(compared.measures, settings.columns, stats)),
        ...(near ? { tooltipFormat: near.tooltipFormat } : {}),
        ...wholeTicks(compared.measures),
      },
      y: { domain: drawn.map((move) => move.key) },
      ...namedLines(lines, plot.height),
      marks: [
        segment(rows, {
          id: "arrows",
          x: [from, lengthened ? own("seen") : to],
          y: own("line"),
          series: own("direction"),
          // A tooltip is shown over the arrow itself alone, so a thin one could not be pointed at.
          width: head / 2,
          // The dot stands where an arrow starts, and alone where a number stayed.
          caps: {
            from: { dot: { radius: head * 0.3 } },
            to: { arrow: { length: head, width: head } },
          },
          tooltip: {
            content: [{ field: name.name }],
            fields: [from, to, own("change")],
          },
        }),
      ],
    };
    return {
      kind: "chart",
      options,
      series: [],
      marks: {
        // Of two numbers of a row, a click names the one an arrow points at;
        // of two rows, it stands for both, by their name.
        arrows: {
          table: rows,
          dimensions: [name.name],
          measures: [measure.name],
          ...(compared.pairs ? { members: drawn.map((move) => move.rows) } : {}),
        },
      },
      ...(near ? { said: near.said } : {}),
      truncated: result.truncated,
      issues: issues.issues,
    };
  },
};

/** Why no arrow can be drawn where the grouping compared by holds one value. */
const ONE_SIDE =
  "{column} is only “{value}” in the results, and an arrow goes between two of its values.";

/** Which way a number went. */
const DIRECTIONS = ["rise", "fall", "same"] as const;
type Direction = (typeof DIRECTIONS)[number];

/**
 * CSS pixels an arrow's head is long and across, at least and at most. Half
 * of one may be drawn past the plot's edge, and the names stand 8 px from it.
 */
const LEAST_HEAD = 9;
const LARGEST_HEAD = 12;

/** How many lengths of its head an arrow is long at least: one, and what the axis may take to end on a round number. */
const LEAST_ARROW = 1.25;

/**
 * Where each arrow is drawn to: the number it ends at, or as far past where
 * it starts, the way it points, as its head takes to be seen. One of a
 * number that stayed is a dot. `width` is CSS pixels, the plot's.
 */
function seenEnds(
  moves: readonly Move[],
  { starts, ends }: Places,
  width: number,
  head: number,
): Float64Array {
  let [low, high] = [Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY];
  for (const place of [...starts, ...ends]) {
    low = Math.min(low, place);
    high = Math.max(high, place);
  }
  const least = ((high - low) / width) * head * LEAST_ARROW;
  return Float64Array.from(moves, ({ direction }, index) => {
    const [start, end] = [starts[index] ?? 0, ends[index] ?? 0];
    if (direction === "same") return end;
    return direction === "rise" ? Math.max(end, start + least) : Math.min(end, start - least);
  });
}

/**
 * The axis' ends where the numbers are so near that Herceg would show them
 * as one, while some went from one to another: by their digits, so exactly.
 */
function exactEnds(
  moves: readonly Move[],
  starts: Float64Array,
  seen: Float64Array,
): { domain?: [number, number] } {
  if (moves.every(({ direction }) => direction === "same")) return {};
  const places = [...starts, ...seen];
  const low = places.reduce((a, b) => Math.min(a, b));
  const high = places.reduce((a, b) => Math.max(a, b));
  return aRoundingApart(low, high) ? { domain: [low, high] } : {};
}

/** The least and the most place of the arrows that point each way. */
function extremesOf(
  moves: readonly Move[],
  starts: Float64Array,
  seen: Float64Array,
): ReadonlySet<number> {
  return new Set(
    DIRECTIONS.flatMap((way) => {
      const own = moves.flatMap(({ direction }, index) =>
        direction === way ? [starts[index] ?? 0, seen[index] ?? 0] : [],
      );
      return own.length === 0
        ? []
        : [own.reduce((a, b) => Math.min(a, b)), own.reduce((a, b) => Math.max(a, b))];
    }),
  );
}

/** CSS pixels a drawing is high at least to name the two ends under its axis. */
const TITLED_HEIGHT = 220;

/**
 * The axis' title, which says what the arrows go from and to: kept on a
 * phone too, where other charts leave theirs out (`axisTitle`), since
 * nothing else says it before an arrow is pointed at.
 */
function endsTitle(
  text: string,
  context: Pick<VizContext, "width" | "height">,
): { title?: string } {
  const fits = estimateText(text, NAME_FONT) <= context.width - 2 * PADDING;
  return fits && text.trim() !== "" && context.height >= TITLED_HEIGHT
    ? { title: text }
    : axisTitle(text, context);
}

/** CSS pixels Herceg leaves around a drawing. */
const PADDING = 8;

const formatted = (format: ReturnType<typeof valueAxisFormat>) =>
  format === undefined ? {} : { format };

/**
 * A name's arrow, by the digits of its numbers: which way it points and how
 * far it goes are read from them, never from where its ends are drawn.
 */
interface Move {
  /** The result's row of both numbers, or its rows of the one before and the one after. */
  rows: readonly [number] | readonly [before: number, after: number];
  /** The name's key in the chart's table. */
  key: string;
  before: string;
  after: string;
  change: string;
  direction: Direction;
}

/** Where some arrows' numbers stand on their axis, before and after. */
interface Places {
  starts: Float64Array;
  ends: Float64Array;
}

/** What is compared: each name's arrow, and what the drawing reads its ends from. */
interface Compared {
  moves: Map<string, Move>;
  /** The fields of the ends, and where they stand. */
  from: string;
  to: string;
  places: (moves: readonly Move[]) => Places;
  /** The result's columns in the arrows' table. */
  columns: readonly string[];
  /** Rules that name the ends and write them as their column does. */
  fields: readonly FieldRule[];
  /** The number after's column, which writes the change; every number along the axis. */
  measure: VizColumn;
  measures: readonly VizColumn[];
  /** The two ends, named as the arrows point. */
  title: string;
  /** Whether an arrow stands for two rows. */
  pairs: boolean;
}

type Input = BuildInput<ChangeSettings>;
type Named = ReturnType<typeof withNames>;

const moveOf = (
  rows: Move["rows"],
  key: string,
  [before, after]: readonly [string, string],
  columns: readonly VizColumn[],
): Move => {
  const change = changeBetween(before, after, columns);
  const direction = change === "0" ? "same" : change.startsWith("-") ? "fall" : "rise";
  return { rows, key, before, after, change, direction };
};

/** What each row needs to be drawn: a time or a number that names it, as on an axis of them, and its numbers. */
const needsOf = (input: Input, named: readonly VizColumn[], numbers: readonly VizColumn[]) =>
  [...named.filter(({ name }) => input.table.kind(name) !== "category"), ...numbers].map(
    ({ name }) => ({ column: name, need: "value" as const }),
  );

/**
 * Where the numbers of two columns stand on the one axis they share, by
 * their digits. Each column by itself keeps its own values apart in their
 * order (`exactColumn`), and would put 2^53 + 1 of one below 2^53 of the
 * other, or apart from its equal. `rule` writes a column's numbers there.
 */
function onOneAxis(input: Input, columns: readonly VizColumn[], digits: readonly string[]) {
  const placed = exactColumn([...digits], digits.length);
  const at = new Map(digits.map((text, index) => [text, placed.values[index] ?? Number.NaN]));
  const { result, fields, context } = input;
  const rule = (column: VizColumn): FieldRule[] => {
    if (!columns.some(carriedAsDigits)) return [];
    // The column's own digits are written at doubles this axis may give to other numbers.
    const data = result.data[result.columns.findIndex((each) => each.name === column.name)];
    const alone = carriedAsDigits(column) ? exactColumn(data, result.rowCount).digits : undefined;
    const own = mappingsOf(fields, column.name).filter(
      (one) => !("value" in one && typeof one.value === "number" && alone?.has(one.value)),
    );
    const format = formatOf(fields, column.name);
    const exact = [...placed.digits].map(([value, text]) => ({
      value,
      text: writeDigits(text, format, context.locale),
    }));
    return [{ match: column.name, mappings: [...own, ...exact] }];
  };
  return { at: (text: string) => at.get(text) ?? Number.NaN, rule };
}

/** Arrows between two numbers of each row. */
function betweenNumbers(input: Input, issues: IssueList, name: VizColumn, named: Named): Compared {
  const { result, settings, table } = input;
  const from = requireColumn(result.columns, settings.from, "a number each arrow starts at");
  const to = requireColumn(result.columns, settings.to, "a number each arrow ends at");
  const kept = rowsMeeting(table, needsOf(input, [name], [from, to]), issues);
  const { codes, dictionary } = named.table.categories(name.name);
  const [starts, ends] = [table.numbers(from.name), table.numbers(to.name)];
  const [before, after] = [amountsOf(result, from.name), amountsOf(result, to.name)];
  const moves = new Map<string, Move>();
  for (let row = 0; row < table.length; row++) {
    if (!kept[row]) continue;
    const key = dictionary[codes[row] ?? -1] ?? "";
    if (moves.has(key)) throw new NoviError("unsupported", ONE_ROW_A_NAME);
    const digits = [before(starts[row] ?? 0), after(ends[row] ?? 0)] as const;
    moves.set(key, moveOf([row], key, digits, [from, to]));
  }
  const axis = onOneAxis(
    input,
    [from, to],
    [...moves.values()].flatMap((move) => [move.before, move.after]),
  );
  return {
    moves,
    from: from.name,
    to: to.name,
    places: (all) => ({
      starts: Float64Array.from(all, (move) => axis.at(move.before)),
      ends: Float64Array.from(all, (move) => axis.at(move.after)),
    }),
    columns: [name.name, from.name, to.name],
    fields: [...axis.rule(from), ...axis.rule(to)],
    measure: to,
    measures: [from, to],
    title: wordsOf(input.context)("{before} to {after}", {
      before: labelOf(input.fields, from),
      after: labelOf(input.fields, to),
    }),
    pairs: false,
  };
}

/** Arrows between one number's rows of the two values of a grouping, for each name. */
function betweenValues(input: Input, issues: IssueList, name: VizColumn, named: Named): Compared {
  const { result, settings, table, fields, context } = input;
  const split = requireColumn(
    result.columns,
    settings.split,
    "a grouping of two values to compare",
  );
  const value = requireColumn(result.columns, settings.value, "a number to compare");
  const kept = rowsMeeting(table, needsOf(input, [name, split], [value]), issues);
  const sides = valuesOf(table, split.name);
  const found = [...new Set(sides)].filter((side) => side !== undefined);
  const write = valueWriter(fields, split, { locale: context.locale, timeZone: result.timeZone });
  const nameOf = (side: string | number | undefined) =>
    side === undefined
      ? ""
      : typeof side === "string"
        ? valueNames(fields, split.name)(side)
        : write.text(side);
  const [one, other, ...more] = found.sort((a, b) => (a < b ? -1 : 1));
  if (more.length > 0) throw new NoviError("unsupported", JUST_TWO);
  if (one !== undefined && other === undefined) {
    // A side is gone: what is left is said, as people see it.
    const words = { column: labelOf(fields, split), value: nameOf(one) };
    throw new NoviError("unsupported", wordsOf(context)(ONE_SIDE, words));
  }
  const textOf = (side: string | number) =>
    typeof side === "string" ? keyText(side) : write.text(side);
  const ordered = one === undefined || other === undefined ? [] : inOrder([one, other], textOf);
  const [before, after] = settings.swap ? ordered.toReversed() : ordered;

  // The rows of each name at either end.
  const { codes, dictionary } = named.table.categories(name.name);
  const rowsAt = new Map<string, { before?: number; after?: number }>();
  let nowhere = 0;
  for (let row = 0; row < table.length; row++) {
    if (!kept[row]) continue;
    const side = sides[row];
    if (side === undefined) {
      nowhere++;
      continue;
    }
    const key = dictionary[codes[row] ?? -1] ?? "";
    const own = rowsAt.get(key) ?? {};
    const end = side === before ? "before" : "after";
    if (own[end] !== undefined) throw new NoviError("unsupported", ONE_ROW_A_NAME);
    rowsAt.set(key, { ...own, [end]: row });
  }
  issues.add("missing", split.name, nowhere);

  const amounts = table.numbers(value.name);
  const amount = amountsOf(result, value.name);
  const moves = new Map<string, Move>();
  let alone = 0;
  for (const [key, own] of rowsAt) {
    if (own.before === undefined || own.after === undefined) {
      alone++;
      continue;
    }
    const digits = [amount(amounts[own.before] ?? 0), amount(amounts[own.after] ?? 0)] as const;
    moves.set(key, moveOf([own.before, own.after], key, digits, [value]));
  }
  issues.add("unpaired", split.name, alone);

  const [first, last] = [nameOf(before), nameOf(after)];
  const rules = fields.filter((rule) => rule.match === value.name);
  const own = ownFields(result);
  const [from, to] = [own("from"), own("to")];
  const at = (end: 0 | 1) => (all: readonly Move[]) =>
    Float64Array.from(all, ({ rows }) => amounts[rows[end] ?? -1] ?? Number.NaN);
  const measured = labelOf(fields, value);
  return {
    moves,
    from,
    to,
    places: (all) => ({ starts: at(0)(all), ends: at(1)(all) }),
    columns: [name.name],
    fields: [
      ...rules.map((rule) => ({ ...rule, match: from })),
      { match: from, label: first },
      ...rules.map((rule) => ({ ...rule, match: to })),
      { match: to, label: last },
    ],
    measure: value,
    measures: [value],
    title:
      found.length === 0
        ? measured
        : wordsOf(context)("{measure}: {before} to {after}", {
            measure: measured,
            before: first,
            after: last,
          }),
    pairs: true,
  };
}

/** Each row's value of a grouping as the chart's table holds it; undefined for a row with none. */
function valuesOf(table: HercegTable, name: string): (string | number | undefined)[] {
  return Array.from({ length: table.length }, (_, row) => {
    const value = table.value(name, row);
    if (value === null || value === EMPTY || Number.isNaN(value)) return undefined;
    return value;
  });
}

/** The arrows down the side in the order asked for; ties keep the result's. */
function inPlaces(
  moves: ReadonlyMap<string, Move>,
  source: HercegTable,
  name: VizColumn,
  order: ChangeOrder,
): Move[] {
  const own = categoryValues(source, name.name).flatMap((key) => moves.get(key) ?? []);
  if (order === "data") return own;
  const sign = order === "descending" ? -1 : 1;
  return own.sort((a, b) => sign * compareDigits(a.change, b.change));
}
