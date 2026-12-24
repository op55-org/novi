import {
  COLUMN_SETTINGS_KEY,
  type Json,
  type ResultSet,
  SERIES_SETTINGS_KEY,
  someRowsOf,
} from "@novi/core";
import { columnNamed, isMeasure, type VizColumn } from "./columns.ts";
import type {
  Drawing,
  DrawingIssue,
  DrawnLine,
  Notice,
  SettingIssue,
  StoredSettings,
} from "./contracts.ts";
import { DRAWN_OTHERWISE } from "./issues.ts";
import { measureNames } from "./names.ts";
import { pairName, pairOf } from "./pairs.ts";
import type { ColumnControl, PanelControl, SettingsPanel } from "./panel.ts";
import { ownValue } from "./records.ts";
import { EMPTY, keyText } from "./table.ts";
import type { MessageValues, Translate } from "./words.ts";

/**
 * What a drawing says of itself, written once: the settings it could not
 * use as saved, named as the panel names them, and the one list of
 * notices said beside the drawing, in its accessible description, and in
 * its exports. A notice names a setting by its label in the panel and a
 * column by the name it was saved under, says what is shown instead, and
 * never shows a stored key, a stored value, or a library's message.
 */

/** What setting issues are written with. */
export interface IssueContext {
  panel: SettingsPanel;
  /** The result's columns. */
  columns: readonly VizColumn[];
  /** The settings as stored, for the names columns were saved under. */
  stored: StoredSettings;
  say: Translate;
}

/** Said where a stored setting has no control in the panel to name it by. */
const UNNAMED = "A saved setting could not be used.";

/** Said of a column a picker chose that is gone: the same words in the panel and in place of the drawing. */
export const GONE = "{setting}: “{column}” is no longer in the results.";
/** Said of a column a picker chose that the result has but that cannot be used there. */
export const UNFIT = "{setting}: {column} can no longer be used there.";
/** Said of a column two pickers that may not share one both chose (`ColumnControl.apartFrom`). */
export const SHARED = "{setting} and {other} cannot both be {column}.";

/** Several settings of the wrong kind, said as one line. */
const SEVERAL = "{count} saved settings could not be used.";

/** The settings a resolve could not use, written for a person. */
export function writeSettingIssues(
  issues: readonly SettingIssue[],
  context: IssueContext,
): SettingIssue[] {
  return issues.map((issue) => {
    const { source, values } = wordsOf(issue, context);
    const { values: _values, columns: _columns, ...rest } = issue;
    return { ...rest, source, message: context.say(source, values) };
  });
}

/** An issue's English text and the values of its placeholders. */
function wordsOf(
  issue: SettingIssue,
  context: IssueContext,
): { source: string; values: MessageValues } {
  const { say } = context;
  const control = controlOf(context.panel, issue.key, issue.entry?.key);
  const setting =
    control === undefined
      ? ""
      : issue.entry === undefined
        ? say(control.label)
        : say("{setting} of {name}", {
            setting: say(control.label),
            name: entryName(context, issue.entry.name),
          });
  const column = issue.column;
  switch (issue.reason) {
    case "gone":
    case "dropped":
      if (control === undefined || column === undefined) return { source: UNNAMED, values: {} };
      return {
        source: GONE,
        values: { setting, column: savedName(context, column, control) ?? column },
      };
    case "unfit": {
      if (control === undefined || column === undefined) return { source: UNNAMED, values: {} };
      const other = issue.heldBy === undefined ? undefined : controlOf(context.panel, issue.heldBy);
      return other === undefined
        ? { source: UNFIT, values: { setting, column: nameOf(context, column) } }
        : {
            source: SHARED,
            values: { setting, other: say(other.label), column: nameOf(context, column) },
          };
    }
    case "invalid":
      // A value of the wrong kind says what is shown instead; an issue
      // with words of its own (a format refused) says them.
      if (!("shown" in issue)) break;
      if (control === undefined) return { source: UNNAMED, values: {} };
      return instead(control, setting, issue.shown, context);
  }
  const named = Object.entries({
    ...issue.columns,
    ...(column !== undefined ? { column } : {}),
  });
  // Where it names several, namesakes are told apart, as the chart's measures are.
  const names =
    named.length < 2
      ? undefined
      : measureNames(
          [
            ...new Set([
              ...context.columns.filter(isMeasure).map((each) => each.name),
              ...named.map(([, name]) => name),
            ]),
          ],
          (name) => nameOf(context, name),
        );
  return {
    source: issue.message,
    values: {
      ...(control !== undefined ? { setting } : {}),
      ...issue.values,
      ...Object.fromEntries(
        named.map(([key, name]) => [key, names?.get(name) ?? nameOf(context, name)]),
      ),
    },
  };
}

/** A stored value of the wrong kind: the setting's label, and what is shown in its place. */
function instead(
  control: PanelControl,
  setting: string,
  shown: Json | undefined,
  context: IssueContext,
): { source: string; values: MessageValues } {
  const { say } = context;
  switch (control.kind) {
    case "choice": {
      const option = control.options.find((each) => each.value === shown);
      return option === undefined
        ? { source: "{setting} could not be used as saved; it is automatic.", values: { setting } }
        : {
            source: "{setting} could not be used as saved; “{option}” is shown.",
            values: { setting, option: say(option.label) },
          };
    }
    case "toggle":
      return shown === true
        ? { source: "{setting} could not be used as saved; it is on.", values: { setting } }
        : { source: "{setting} could not be used as saved; it is off.", values: { setting } };
    case "number":
      return typeof shown === "number"
        ? {
            source: "{setting} could not be used as saved; it is {number}.",
            values: { setting, number: shown },
          }
        : { source: "{setting} could not be used as saved; it is automatic.", values: { setting } };
    case "text":
      return typeof shown === "string" && shown.trim() !== ""
        ? {
            source: "{setting} could not be used as saved; “{text}” is shown.",
            values: { setting, text: shown },
          }
        : {
            source: "{setting} could not be used as saved; it is left empty.",
            values: { setting },
          };
    case "color":
      return {
        source: "{setting} could not be used as saved; the automatic color is shown.",
        values: { setting },
      };
    case "column": {
      const names = (Array.isArray(shown) ? shown : [shown]).filter(
        (name): name is string => typeof name === "string",
      );
      return names.length === 0
        ? { source: "{setting} could not be used as saved; none is chosen.", values: { setting } }
        : {
            source: "{setting} could not be used as saved; “{chosen}” is shown.",
            values: { setting, chosen: names.map((name) => nameOf(context, name)).join(", ") },
          };
    }
    default:
      return {
        source: "{setting} could not be used as saved; it is automatic.",
        values: { setting },
      };
  }
}

/**
 * The control of a panel that stores a key, at the top of a section; with
 * `inner`, the control of that key inside it (a setting per series or per
 * column).
 */
function controlOf(panel: SettingsPanel, key: string, inner?: string): PanelControl | undefined {
  for (const section of panel.sections) {
    const control = section.controls.find((each) => each.key === key);
    if (control === undefined) continue;
    if (inner === undefined) return control;
    return control.kind === "per-series" || control.kind === "per-column"
      ? control.controls.find((each) => each.key === inner)
      : undefined;
  }
  return undefined;
}

/**
 * A series' or column's name: a column's as people see it, a series'
 * value as it is, a pair by its measure's name and its value.
 */
function entryName(context: IssueContext, name: string): string {
  const pair = pairOf(name);
  if (pair !== undefined) {
    return pairName(entryName(context, pair.measure), entryName(context, pair.value));
  }
  if (name === EMPTY) return context.say("(empty)");
  return columnNamed(context.columns, name) === undefined ? keyText(name) : nameOf(context, name);
}

/**
 * The name a column was saved under, as a person saw it: its own title
 * (`columns`), its series' title (`seriesSettings`, where measures are the
 * series), or a title its picker owns where it chose that column alone.
 */
export function savedName(
  context: Pick<IssueContext, "stored">,
  column: string,
  control?: PanelControl,
): string | undefined {
  const { stored } = context;
  const text = (value: Json | undefined): string | undefined =>
    typeof value === "string" && value.trim() !== "" ? value : undefined;
  const entry = (key: string): Record<string, Json> | undefined => {
    const settings = stored[key];
    if (settings === null || typeof settings !== "object" || Array.isArray(settings)) return;
    const own = ownValue(settings, column);
    return own !== null && typeof own === "object" && !Array.isArray(own) ? own : undefined;
  };
  const own = text(entry(COLUMN_SETTINGS_KEY)?.title) ?? text(entry(SERIES_SETTINGS_KEY)?.title);
  if (own !== undefined || control?.kind !== "column") return own;
  const picker: ColumnControl = control;
  const chosen = stored[picker.key];
  const alone =
    chosen === column || (Array.isArray(chosen) && chosen.length === 1 && chosen[0] === column);
  if (!alone) return undefined;
  for (const key of picker.owns ?? []) {
    const title = text(stored[key]);
    if (title !== undefined) return title;
  }
  return undefined;
}

/** The name people see for a column: the name it was saved under, else its display name. */
function nameOf(context: Pick<IssueContext, "stored" | "columns">, column: string): string {
  return savedName(context, column) ?? columnNamed(context.columns, column)?.displayName ?? column;
}

/**
 * Everything a drawing says of itself, in order: rows cut short, rows not
 * drawn, rows drawn otherwise (cut off, gathered), then the
 * settings it could not use as saved, several of the wrong kind as one
 * line that opens to each.
 */
export function noticesOf(
  drawing: Pick<Drawing, "truncated" | "issues"> & { layerNotice?: string },
  changed: readonly SettingIssue[],
  result: Pick<ResultSet, "rowCount" | "someRows">,
  say: Translate,
): Notice[] {
  const notices: Notice[] = [];
  if (drawing.truncated) {
    // Rows in no particular order are not "the first" of anything: the
    // notice says what the line under the answer says (`someRowsOf`).
    const some = someRowsOf(result);
    const source =
      some === undefined
        ? "Showing the first {count} rows."
        : some.of === null
          ? "Showing the first {count} rows the database returned."
          : "Showing {count} rows, in no particular order.";
    notices.push({ kind: "truncated", source, text: say(source, { count: result.rowCount }) });
  }
  const rows = (issue: DrawingIssue): Notice => ({
    kind: DRAWN_OTHERWISE.has(issue.reason) ? "drawn-otherwise" : "left-out",
    source: issue.source ?? issue.message,
    text: issue.message,
  });
  const issues = (drawing.issues ?? []).map(rows);
  notices.push(...issues.filter((notice) => notice.kind === "left-out"));
  notices.push(...issues.filter((notice) => notice.kind === "drawn-otherwise"));
  if (drawing.layerNotice) {
    const source = drawing.layerNotice;
    notices.push({ kind: "drawn-otherwise", source, text: say(source) });
  }
  const settings = changed.map(
    (issue): Notice => ({
      kind: "setting",
      source: issue.source ?? issue.message,
      text: issue.message,
    }),
  );
  const wrong = changed.flatMap((issue, index) =>
    issue.reason === "invalid" ? [settings[index] as Notice] : [],
  );
  if (wrong.length < 2) notices.push(...settings);
  else {
    const first = changed.findIndex((issue) => issue.reason === "invalid");
    settings.forEach((notice, index) => {
      if (index === first) {
        notices.push({
          kind: "setting",
          source: SEVERAL,
          text: say(SEVERAL, { count: wrong.length }),
          each: wrong,
        });
      } else if (changed[index]?.reason !== "invalid") notices.push(notice);
    });
  }
  return notices;
}

/** The lines drawn across a chart (its goal), a sentence each. */
export function linesText(lines: readonly DrawnLine[]): string[] {
  return lines.map((line) => `${line.words}.`);
}

/** The notices' words in order, a line of several followed by each of them. */
export function noticeTexts(notices: readonly Notice[]): string[] {
  return notices.flatMap((notice) => [
    notice.text,
    ...(notice.each ?? []).map((each) => each.text),
  ]);
}
