import { type ChartMark, custom, estimateText, rule, table } from "herceg";
import type { VizColumn } from "../columns.ts";
import type { BuildInput, DrawnLine } from "../contracts.ts";
import { formatOf, valueWriter } from "../fields.ts";
import type { IssueList } from "../issues.ts";
import type { GoalSettings } from "../settings.ts";
import { wordsOf } from "../words.ts";
import { isSmall } from "./common.ts";

/**
 * A chart's goal: whether its axis can show it, what is said of it, and
 * the line. Every chart that draws a goal draws it with `goalOf`, so the
 * label, the chart's description, the keyboard's reading, a picture's
 * description, and a report's text say one thing, and none of them speaks
 * of a line that is not there.
 */

/** The value axis a goal reads on, as the chart draws it. */
export interface GoalAxis {
  /** "left", "right", or the name of a measure's own; the one along x of horizontal bars is "left". */
  side: string;
  /** Whether it runs along x, as horizontal bars' does. */
  along?: "x" | "y";
  /** The measures read on it. */
  measures: readonly VizColumn[];
  scale: "linear" | "log";
  /** The ends a person set. One left open grows to hold the goal. */
  min: number | null;
  max: number | null;
  /**
   * The lowest and highest point drawn, where the axis writes shares of
   * each place's whole (a stack to 100%): it shows those, and no more.
   */
  shares?: readonly [number, number] | undefined;
}

/** What a chart draws of its goal, and says of it. */
export interface Goal {
  /** The line, for the chart's marks. */
  mark: ChartMark;
  /** What is said of it, for the drawing's `lines`. */
  line: DrawnLine;
}

/** Where a goal's label goes along its line, and how it keeps off other text. */
export interface GoalLabel {
  place?: { attachment: "start" | "end" };
  overlap?: "move";
  /** The labels it keeps off, by Herceg's name for the group. */
  overlapGroup?: string;
}

/** The goal's mark among a chart's. */
const GOAL = "goal" as const;

/** Whether an axis can show a value: its scale has it, and it lies within the ends that hold still. */
export function shows(axis: GoalAxis, value: number): boolean {
  if (axis.scale === "log" && value <= 0) return false;
  const [low, high] = axis.shares ?? [Number.NEGATIVE_INFINITY, Number.POSITIVE_INFINITY];
  if (value < Math.min(0, low) || value > Math.max(1, high)) return false;
  return (axis.min === null || value >= axis.min) && (axis.max === null || value <= axis.max);
}

/** What a chart draws along its value axis, stretched to a goal the axis shows. */
export function reaching(
  span: readonly [number, number] | undefined,
  goal: number | null,
  axis: GoalAxis,
): readonly [number, number] | undefined {
  if (goal === null || !shows(axis, goal)) return span;
  return span === undefined ? [goal, goal] : [Math.min(span[0], goal), Math.max(span[1], goal)];
}

/**
 * The goal of a chart, or undefined where it has none or its axis cannot
 * show it, which `issues` then says, with its value. `measures` are the
 * chart's, by the names they are told apart by; the goal names its own only
 * among several.
 */
export function goalOf(
  input: Pick<BuildInput<unknown>, "context" | "fields" | "result">,
  settings: GoalSettings & { labels?: boolean },
  axis: GoalAxis,
  measures: ReadonlyMap<string, string>,
  issues: IssueList,
  placed: GoalLabel = {},
): Goal | undefined {
  const value = settings.goal;
  if (value === null) return undefined;
  const say = wordsOf(input.context);
  const label = settings.goalLabel.trim();
  const own = settings.goalFor === null ? undefined : measures.get(settings.goalFor);
  const title = label || say("Goal");
  const name =
    own === undefined || measures.size < 2
      ? title
      : say("{goal} for {measure}", { goal: title, measure: own });
  const written = axisText(input, axis.measures, value);
  const owner = axis.measures.find((column) => column.name === settings.goalFor);
  const text = axis.shares
    ? shareText(value, input.context.locale)
    : owner === undefined
      ? written
      : valueWriter(input.fields, owner, input.context).amount(value);
  if (!shows(axis, value)) {
    const column = (owner ?? axis.measures[0])?.name ?? "";
    issues.add("goal-outside", column, input.result.rowCount, {
      words: { goal: name, value: text },
    });
    return undefined;
  }
  const words = say("{goal}: {value}", { goal: name, value: text });
  // Its own name is written on it in full where it says more and has room to.
  const full =
    name !== title &&
    label !== "" &&
    settings.labels !== true &&
    !isSmall(input.context) &&
    estimateText(words, LABEL_FONT) <= input.context.width / 2;
  // Herceg describes a rule by its value as the axis writes it, and takes no other words for it.
  // Where that is not how the goal's measure writes it (a share beside counts, a stack's shares),
  // the line is a mark of Novi's own, which says the goal's words. Its label keeps off nothing, so
  // it is left out among values. A rule that took a description would do for both.
  const ruled = text === written;
  const shown = ruled || settings.labels !== true ? (full ? words : label) : "";
  const line: DrawnLine = {
    id: GOAL,
    label: shown,
    words,
    described: !ruled || full || name === title,
  };
  const along = axis.along ?? "y";
  const side = axis.side === "left" ? {} : { axis: axis.side };
  if (ruled) {
    const mark = rule({
      id: GOAL,
      ...side,
      ...(along === "x" ? { x: value } : { y: value }),
      dash: "--",
      contributeDomain: true,
      pick: false,
      ...(shown === "" ? {} : { label: { ...placed, text: shown, style: LABEL_STYLE } }),
    });
    return { mark, line };
  }
  return { mark: ownLine(value, along, side, shown, `${words}.`), line };
}

/** The line and its label as a rule draws them, described in words of its own. */
function ownLine(
  value: number,
  along: "x" | "y",
  side: { axis?: string },
  label: string,
  description: string,
): ChartMark {
  return custom(table({ [GOAL]: Float64Array.of(value) }), {
    id: GOAL,
    ...side,
    ...(along === "x" ? { x: GOAL } : { y: GOAL }),
    series: false,
    description,
    pick: false,
    inspect: false,
    draw({ x, y, plot, theme, line, text }) {
      const look = { stroke: theme.muted, dash: "--" as const };
      const half = theme.fontSize / 2;
      const width = estimateText(label, LABEL_FONT);
      // A custom mark's text has no halo: a wide stroke of the card's color, which the tooltip's
      // is, keeps the label readable over bars.
      const write = (left: number, middle: number) => {
        if (label === "") return;
        const card = { stroke: theme.style.tooltip.fill, strokeWidth: 2 * half + 2, opacity: 0.8 };
        line(left, middle, left + width, middle, card);
        text(left, middle, label, { anchor: "start", fill: theme.muted });
      };
      if (along === "x") {
        const at = x(value);
        line(at, plot.y, at, plot.y + plot.height, look);
        const right = at + LABEL_GAP + width <= plot.x + plot.width;
        write(right ? at + LABEL_GAP : at - LABEL_GAP - width, plot.y + half + LABEL_GAP);
        return;
      }
      const at = y(value);
      line(plot.x, at, plot.x + plot.width, at, look);
      const over = at - 2 * half - LABEL_GAP >= plot.y;
      write(plot.x + LABEL_GAP, at + (over ? -1 : 1) * (half + LABEL_GAP));
    },
  });
}

/** The font a chart writes a line's label in, as Herceg's estimate of its width takes it. */
const LABEL_FONT = "12px sans-serif";
/** Keeps a label over bars readable. */
const LABEL_STYLE = { halo: "auto" } as const;
/** Pixels between the line and its label. */
const LABEL_GAP = 4;

/**
 * A value as Herceg writes it where a mark names it by its axis alone (a
 * rule's description): in the format of the fields read on that axis where
 * they agree on one, else as a plain number.
 */
function axisText(
  { fields, context }: Pick<BuildInput<unknown>, "fields" | "context">,
  measures: readonly VizColumn[],
  value: number,
): string {
  const [first] = measures;
  const formats = new Set(measures.map(({ name }) => JSON.stringify(formatOf(fields, name))));
  if (first !== undefined && formats.size === 1)
    return valueWriter(fields, first, context).amount(value);
  return new Intl.NumberFormat(
    context.locale,
    Math.abs(value) >= 1 || value === 0
      ? { maximumFractionDigits: 2 }
      : { maximumSignificantDigits: 3 },
  ).format(value);
}

/**
 * A share as a stack to 100% writes its own: to a tenth of a percent, and
 * finer where that would read as none or the whole.
 */
function shareText(value: number, locale: string): string {
  const write = (share: number, digits: number) =>
    new Intl.NumberFormat(locale, { style: "percent", maximumFractionDigits: digits }).format(
      share,
    );
  const text = write(value, 1);
  const other = value !== 0 && value !== 1 && (text === write(0, 1) || text === write(1, 1));
  return other ? write(value, 3) : text;
}
