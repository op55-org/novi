import type { FieldDisplay as StoredDisplay, TimeUnit } from "@novi/core";
import type { DisplayedKind, FieldDisplay, FieldRule, ValueMapping } from "herceg/fields";
import { displayOf } from "herceg/fields";
import { family, isDimension, type VizColumn } from "./columns.ts";
import { ownValue } from "./records.ts";
import { chartKey, EMPTY, FALSE_LABEL, TRUE_LABEL } from "./table.ts";

/**
 * Field rules: how each result column is named and its values written and
 * colored, as Herceg field displays. A chart, a grid, and a tile given the
 * same rules write a value alike on axes, in tooltips, legends, cells, and
 * tiles. Rules are plain JSON, so they compare by value and travel as they
 * are; formats are never closures.
 *
 * Each column's display is, from lowest to highest: a default from its type,
 * semantic type, and unit; the display its field's metadata gives
 * (`ResultColumn.display`); and what a person set in the chart's settings.
 */

/** What a person set for one column in a chart's settings. */
export interface ColumnSettings {
  /** The column's name where the chart names it; its display name by default. */
  title?: string | undefined;
  /** How its values are written and colored, as a Herceg field display. */
  display?: StoredDisplay | undefined;
}

/** A display that could not be used for a column, and why. */
export interface DisplayIssue {
  column: string;
  /** Where it came from: the field's metadata or the chart's settings. */
  source: "metadata" | "settings";
  message: string;
}

/** The kind of Herceg field a column becomes (see `toHercegTable`). */
export function fieldKind(column: Pick<VizColumn, "baseType" | "encoding">): DisplayedKind {
  switch (family(column)) {
    case "number":
      return "number";
    case "temporal":
      return "time";
    default:
      return "category";
  }
}

/** Times written per truncation unit: a month reads "Jan 2026", a day "Jan 5, 2026". */
const UNIT_FORMATS: Record<TimeUnit, string> = {
  minute: "%b %-d, %Y %H:%M",
  hour: "%b %-d, %Y %H:00",
  day: "%b %-d, %Y",
  week: "%b %-d, %Y",
  month: "%b %Y",
  quarter: "Q%q %Y",
  year: "%Y",
};

/** The format of a time column's values: by its unit, or as a day for dates. */
export function timeFormat(column: Pick<VizColumn, "unit" | "baseType">): string | undefined {
  if (column.unit !== undefined) return UNIT_FORMATS[column.unit];
  if (column.baseType === "date") return UNIT_FORMATS.day;
  return undefined;
}

/**
 * A column's display before its metadata and settings: from what it is.
 * One declared whole that holds a fraction all the same (`fractions`; an
 * engine may give each value a type of its own) is written as a decimal
 * column is, or a value that is not zero would read 0.
 */
export function defaultDisplay(column: VizColumn, fractions = false): FieldDisplay {
  const display: FieldDisplay = { label: column.displayName };
  const kind = fieldKind(column);
  if (kind === "time") {
    const format = timeFormat(column);
    if (format !== undefined) display.format = { time: format };
    return display;
  }
  if (kind === "category") {
    if (column.baseType === "boolean") {
      display.mappings = [
        { value: TRUE_LABEL, text: "Yes" },
        { value: FALSE_LABEL, text: "No" },
      ];
    }
    if (column.semanticType === "email") {
      display.link = { url: ["mailto:", { value: true }] };
    }
    return display;
  }
  switch (column.semanticType) {
    case "currency":
      display.format = { minimumFractionDigits: 2, maximumFractionDigits: 2 };
      break;
    case "percentage":
      display.format = { style: "percent", maximumFractionDigits: 1 };
      break;
    case "key":
    case "foreign-key":
    case "postal-code":
      display.format = { useGrouping: false, maximumFractionDigits: 0 };
      break;
    case "latitude":
    case "longitude":
      display.format = { maximumFractionDigits: 4 };
      break;
    default:
      if (column.baseType !== "integer" || fractions) break;
      if (column.binning === undefined && isDimension(column)) {
        // Years, codes, and counts people group by: "2026", not "2,026".
        display.format = { useGrouping: false, maximumFractionDigits: 0 };
      } else if (column.kind !== "aggregation") {
        display.format = { maximumFractionDigits: 0 };
      }
  }
  return display;
}

/** Whether a display is one Herceg takes for a field of this kind. */
function check(display: StoredDisplay, name: string, kind: DisplayedKind): string | undefined {
  try {
    displayOf([{ match: name, ...(display as FieldDisplay) }], { field: name, kind });
    return undefined;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

/** What field rules write that is not the columns' own: the empty group's name. */
export interface RuleWords {
  /** The empty group's name where a column's display gives no missing text: "(empty)". */
  empty: string;
  /** A grid reads raw values, including text equal to the missing key. */
  raw?: boolean;
  /** Date and datetime columns whose default format must distinguish eras. */
  eras?: ReadonlySet<string>;
  /** Columns that hold a number with a fraction (`ColumnStats.fractions`), which their default format must show. */
  fractions?: ReadonlySet<string>;
}

const ENGLISH_RULE_WORDS: RuleWords = { empty: "(empty)" };

/**
 * The field rules for a result's columns and the chart's per-column
 * settings. Displays Herceg refuses for a column's kind (a format on text,
 * thresholds on times) are left out and reported, so one stale setting
 * never keeps a chart from drawing. Text and boolean columns write the
 * empty group's key (`EMPTY`, in a chart's table) as their missing text
 * where their display gives one, else as `words.empty`.
 */
export function fieldRules(
  columns: readonly VizColumn[],
  columnSettings?: Readonly<Record<string, ColumnSettings | undefined>>,
  words: RuleWords = ENGLISH_RULE_WORDS,
): FieldRule[] {
  return fieldRulesWithIssues(columns, columnSettings, words).rules;
}

/** `fieldRules`, with what was left out and why. */
export function fieldRulesWithIssues(
  columns: readonly VizColumn[],
  columnSettings?: Readonly<Record<string, ColumnSettings | undefined>>,
  words: RuleWords = ENGLISH_RULE_WORDS,
): { rules: FieldRule[]; issues: DisplayIssue[] } {
  const rules: FieldRule[] = [];
  const issues: DisplayIssue[] = [];
  for (const column of columns) {
    const kind = fieldKind(column);
    const defaults = defaultDisplay(column, words.fractions?.has(column.name));
    if (words.eras?.has(column.name)) {
      const date = { year: "numeric", month: "short", day: "numeric", era: "short" } as const;
      defaults.format =
        column.baseType === "date"
          ? date
          : { ...date, hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" };
    }
    rules.push({ match: column.name, ...defaults });
    if (column.display !== undefined) {
      const problem = check(column.display, column.name, kind);
      if (problem === undefined)
        rules.push({ match: column.name, ...(column.display as FieldDisplay) });
      else issues.push({ column: column.name, source: "metadata", message: problem });
    }
    const own = ownValue(columnSettings, column.name);
    if (own?.display !== undefined) {
      const problem = check(own.display, column.name, kind);
      if (problem === undefined)
        rules.push({ match: column.name, ...(own.display as FieldDisplay) });
      else issues.push({ column: column.name, source: "settings", message: problem });
    }
    if (own?.title !== undefined && own.title.trim() !== "") {
      rules.push({ match: column.name, label: own.title });
    }
    if (kind === "category") {
      if (!words.raw) rules.push(emptyRule(rules, column.name, words.empty));
    }
    // A measure's missing value is an empty place by Novi's rules, said
    // in its notices where a chart leaves the row out: Herceg counts none.
    else if (column.role === "measure") rules.push({ match: column.name, expectMissing: true });
  }
  return { rules, issues };
}

/**
 * The last rule of a text or boolean column: the empty group's key written
 * as the column's missing text, or `fallback`, before the mappings its
 * rules end with (a later rule's mappings replace earlier ones whole).
 */
function emptyRule(rules: readonly FieldRule[], name: string, fallback: string): FieldRule {
  const mappings = mappingsOf(rules, name);
  const text = missingText(rules, name) ?? fallback;
  return {
    match: name,
    mappings: [
      { value: EMPTY, text },
      ...mappings.map((mapping) =>
        "value" in mapping && typeof mapping.value === "string"
          ? { ...mapping, value: chartKey(mapping.value) }
          : mapping,
      ),
    ],
  };
}

/** The value mappings the rules end with for a column: a later rule's replace earlier ones whole. */
export function mappingsOf(rules: readonly FieldRule[], name: string): readonly ValueMapping[] {
  let mappings: readonly ValueMapping[] = [];
  for (const rule of rules) {
    if (rule.match === name && rule.mappings !== undefined) mappings = rule.mappings || [];
  }
  return mappings;
}

/** The missing text the rules end with for a column, where they give one. */
export function missingText(rules: readonly FieldRule[], name: string): string | undefined {
  let missing: string | undefined;
  for (const rule of rules) {
    if (rule.match !== name) continue;
    if (rule.missing === false) missing = undefined;
    else if (typeof rule.missing === "string") missing = rule.missing;
    else if (rule.missing?.text !== undefined) missing = rule.missing.text;
  }
  return missing !== undefined && missing.trim() !== "" ? missing : undefined;
}

/** Writing a column's values as every surface writes them, for tiles and descriptions. */
export interface ValueWriter {
  /** The column's name for people. */
  readonly label: string;
  /** A value of the column as its display writes it (mappings, format, missing text). */
  text(value: number | string | null): string;
  /** A value computed from the column's values (a total, a change) in its format. */
  amount(value: number): string;
}

/**
 * How `rules` show one column. Herceg reads every rule it is given, so it is
 * given those that can apply to the column: a result of many columns asks
 * this of each, and has rules for all of them.
 */
function displayedBy(
  rules: readonly FieldRule[],
  column: VizColumn,
  settings?: Parameters<typeof displayOf>[2],
) {
  const own = rules.filter(({ match }) => typeof match !== "string" || match === column.name);
  return displayOf(own, { field: column.name, kind: fieldKind(column) }, settings);
}

/** A writer of `column`'s values through `rules`, in a locale and time zone. */
export function valueWriter(
  rules: readonly FieldRule[],
  column: VizColumn,
  settings: { locale?: string | undefined; timeZone?: string | undefined },
): ValueWriter {
  const displayed = displayedBy(rules, column, settings);
  return {
    label: displayed.label,
    text: (value) => displayed.text(value),
    amount: (value) => displayed.format(value),
  };
}

/** The label `rules` give a column: what people call it. */
export function labelOf(rules: readonly FieldRule[], column: VizColumn): string {
  return displayedBy(rules, column).label;
}

/** The format the rules end with for a column, if any: what its axis writes ticks in. */
export function formatOf(
  rules: readonly FieldRule[],
  name: string,
): Exclude<FieldDisplay["format"], false> {
  let format: FieldDisplay["format"];
  for (const rule of rules) {
    if (rule.match === name && rule.format !== undefined) format = rule.format;
  }
  return format === false ? undefined : format;
}
