import { type ChartMark, estimateText, rule } from "herceg";
import type { VizColumn } from "../columns.ts";
import type { BuildInput, DrawnLine, SettingIssue } from "../contracts.ts";
import { formatOf, valueWriter } from "../fields.ts";
import type { IssueList } from "../issues.ts";
import type { GoalSettings } from "../settings.ts";
import { wordsOf } from "../words.ts";
import { isSmall } from "./common.ts";
import { shareText } from "./single.ts";

/**
 * A chart's goal: whether its axis can show it, what is said of it, and
 * the line. Every chart that draws a goal draws it with `goalOf`, so its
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
  /** Whether the chart writes values on its marks as it is drawn now, which a small one may not. */
  values?: boolean;
}

/** What a chart draws of its goal, and says of it: nothing of one it does not draw. */
export interface Goal {
  /** The line, for the chart's marks. */
  mark: ChartMark;
  /** What is said of it, for the drawing's `lines`. */
  line: DrawnLine;
  /** That it was set for a measure the chart does not draw, for the drawing's `settingIssues`. */
  moved: SettingIssue[];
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
  settings: GoalSettings,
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
  const owner = axis.measures.find((column) => column.name === settings.goalFor);
  const text = axis.shares
    ? goalShare(value, input.context.locale)
    : amountOf(input, owner ? [owner] : axis.measures, value);
  if (!shows(axis, value)) {
    const column = (owner ?? axis.measures[0])?.name ?? "";
    issues.add("goal-outside", column, input.result.rowCount, {
      // One set for a measure that is not here is not this one's either.
      words: { goal: settings.goalMoved === null ? name : title, value: text },
    });
    return undefined;
  }
  const words = say("{goal}: {value}", { goal: name, value: text });
  // Among several measures it is written whose it is, where there is room: with its value, which
  // is left out among the values written on the marks.
  const whole = axis.values ? name : words;
  const fits =
    !isSmall(input.context) && estimateText(whole, LABEL_FONT) <= input.context.width / 2;
  const longest = name !== title && label !== "" && fits ? whole : label;
  const line: DrawnLine = { id: GOAL, label: longest, words };
  const moved: SettingIssue[] =
    settings.goalMoved === null
      ? []
      : [
          {
            key: "goalFor",
            message: "The goal was set for {column}; it is drawn for {instead}.",
            values: { ...settings.goalMoved },
          },
        ];
  const along = axis.along ?? "y";
  const side = axis.side === "left" ? {} : { axis: axis.side };
  const mark = rule({
    id: GOAL,
    ...side,
    ...(along === "x" ? { x: value } : { y: value }),
    dash: "--",
    contributeDomain: true,
    pick: false,
    description: `${words}.`,
    label: { ...placed, text: longest, style: LABEL_STYLE },
  });
  return { mark, line, moved };
}

/** The font a chart writes a line's label in, as Herceg's estimate of its width takes it. */
const LABEL_FONT = "12px sans-serif";
/** Keeps a label over bars readable. */
const LABEL_STYLE = { halo: "auto" } as const;

/** A value of some measures: in their format where they agree on one, else as a plain number. */
function amountOf(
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
 * A goal on a stack to 100%, as every share is written, but for one a hair
 * past the whole, which that rule lets read 100%: a stack reaches 100% and
 * not such a goal, so it says it is past.
 */
function goalShare(value: number, locale: string): string {
  const text = shareText(value, locale);
  return value > 1 && text === shareText(1, locale) ? `>${text}` : text;
}
