import {
  COLUMN_SETTINGS_KEY,
  columnHint,
  type Json,
  NoviError,
  type ResultSet,
  zonedParts,
} from "@novi/core";
import { ChartError, type MeasureText, type OmissionReport, renderToSVG } from "herceg";
import { fitSizeKeys } from "./charts/common.ts";
import { columnNamed } from "./columns.ts";
import type {
  Drawing,
  Notice,
  Resolved,
  SettingIssue,
  StoredSettings,
  VisualizationImplementation,
  VizContext,
} from "./contracts.ts";
import { exactRules } from "./exact.ts";
import { type ColumnSettings, fieldRules, fieldRulesWithIssues } from "./fields.ts";
import { IssueList } from "./issues.ts";
import { savedName } from "./names.ts";
import { GONE, noticesOf, noticeTexts, SHARED, UNFIT, writeSettingIssues } from "./notices.ts";
import { columnPickers, type SettingsPanel } from "./panel.ts";
import { ownValue } from "./records.ts";
import type { VisualizationRegistry } from "./registry.ts";
import { type ResultStats, resultStats, statsOf } from "./stats.ts";
import { chartTable, keyRules } from "./table.ts";
import { drawingColors } from "./theme.ts";
import { upgradeSettings } from "./versions.ts";
import { english, type Translate, wordsOf } from "./words.ts";

/**
 * What a question draws: its visualization's id ("auto" until someone
 * picks one), its stored settings, and the version they were stored at
 * (1 where left out).
 */
export interface VisualizationChoice {
  type: string;
  settings: StoredSettings;
  version?: number | undefined;
}

/** A drawing, with what it was drawn as and what of the stored settings was left out. */
export interface Drawn {
  /** The visualization drawn: the one chosen, or the automatic one. */
  type: string;
  /** The complete settings, for the panel to show. */
  settings: unknown;
  /** Every stored setting left out, written for a person, for the panel to show. */
  issues: SettingIssue[];
  /**
   * The issues that change what is drawn from what was stored: every one
   * but a dropped entry for a column the result no longer has, which draws
   * nothing.
   */
  changed: SettingIssue[];
  /**
   * Everything the drawing says of itself (`noticesOf`): beside it, in its
   * accessible description (a chart's own, which ends with them), and in
   * its exports, in the same words.
   */
  notices: Notice[];
  /** Words for the same drawing while it reads past the row limit. */
  readingNotices?: Notice[];
  stats: ResultStats;
  /** What draws the rows of the answer. */
  drawing: Drawing;
  /**
   * What draws them while it reads past the row limit, where that is
   * another drawing: a pivot whose own rows are shown as a table
   * (`PivotDrawing.held`).
   */
  readingDrawing?: Drawing;
}

/** What a choice comes to for a result, loaded: what `drawWith` draws. */
export interface ChosenVisualization {
  /** The visualization's id: the one chosen, or the automatic one. */
  type: string;
  implementation: VisualizationImplementation;
  /** The stored settings, brought up to the implementation's version. */
  settings: StoredSettings;
  stats: ResultStats;
}

/**
 * The first half of `drawVisualization`, for a caller that tells loading
 * from drawing: chooses a visualization for "auto" (the registry's
 * `automatic`), loads it, and brings the stored settings up from the
 * version they were stored at (refusing a newer one: `upgradeSettings`).
 */
export async function loadChosen(
  registry: VisualizationRegistry,
  result: ResultSet,
  choice: VisualizationChoice,
): Promise<ChosenVisualization> {
  const stats = resultStats(result);
  const type = choice.type === "auto" ? registry.automatic(result.columns, stats) : choice.type;
  if (type === undefined) {
    throw new NoviError("not-found", "There is no visualization to draw these results with.");
  }
  const implementation = await registry.load(type);
  const settings = upgradeSettings(implementation, choice.settings, choice.version);
  return { type, implementation, settings, stats };
}

/**
 * A result drawn as a question's visualization: the one-call path for the
 * web app and exports. Chooses and loads the visualization
 * (`loadChosen`), resolves its settings against the result, makes the
 * field rules and the Herceg table, and builds.
 */
export async function drawVisualization(
  registry: VisualizationRegistry,
  result: ResultSet,
  choice: VisualizationChoice,
  context: VizContext,
): Promise<Drawn> {
  const { type, implementation, settings, stats } = await loadChosen(registry, result, choice);
  return drawWith(implementation, type, result, settings, context, stats);
}

/**
 * `drawVisualization` once the implementation is loaded: synchronous, so
 * a page that redraws as settings or its size change draws in the same
 * frame. `type` is the visualization's id (not "auto"); `stats` are
 * `resultStats(result)`, computed again when left out.
 */
export function drawWith(
  implementation: VisualizationImplementation,
  type: string,
  result: ResultSet,
  settings: StoredSettings,
  context: VizContext,
  stats: ResultStats = resultStats(result),
): Drawn {
  const say = wordsOf(context);
  const resolved = resolveSettings(implementation, result.columns, stats, settings, say);
  // A chart is never drawn as something it was not saved as: a column chosen
  // for a part of it that is gone is not filled with another.
  const stale = staleOf(implementation.panel, resolved.issues, result, settings);
  if (stale.length > 0) {
    throw new NoviError("unsupported", staleMessage(stale, context), {
      details: { stale: stale.map((entry) => ({ ...entry })) },
    });
  }
  // Year 1 and 1 BC have the same numeral. The report clock decides
  // which side of the boundary an instant falls on.
  const eras = new Set<string>();
  for (const column of result.columns) {
    if (column.encoding !== "epoch-ms" || column.unit) continue;
    const first = ownValue(stats.columns, column.name)?.min;
    if (typeof first === "number" && first < 0 && zonedParts(first, result.timeZone).year < 1)
      eras.add(column.name);
  }
  const fractions = new Set(
    result.columns.map(({ name }) => name).filter((name) => statsOf(stats, name).fractions),
  );
  const words = { empty: say("(empty)"), eras, fractions };
  const own = fieldRules(result.columns, columnSettingsOf(resolved.settings), words);
  // Numbers carried as digits are written as their digits, and texts held as other keys as themselves.
  const rules = [...own, ...exactRules(result, own, context.locale), ...keyRules(result, own)];
  const input = {
    result,
    table: chartTable(result),
    fields: rules,
    stats,
    settings: resolved.settings,
    context,
  };
  const built = fitSizeKeys(implementation.build(input), input);
  const losses = new IssueList(input);
  // What the result says of a whole column, whatever draws it: its values
  // rounded on the way, or missing for being infinite, not a number, or not
  // readable as the column's type.
  for (const column of result.columns) {
    if (column.unread) losses.add("unread", column.name, result.rowCount);
    else if (column.lossy) losses.add("lossy", column.name, result.rowCount);
    if (column.nonFinite) losses.add("not-finite", column.name, result.rowCount);
  }
  const withLosses = (drawing: Drawing): Drawing =>
    losses.issues.length
      ? { ...drawing, issues: [...(drawing.issues ?? []), ...losses.issues] }
      : drawing;
  const drawing = withLosses(built);
  const held = built.kind === "pivot" && built.held ? withLosses(built.held) : undefined;
  const found = drawing.kind === "chart" ? (drawing.settingIssues ?? []) : [];
  const { panel } = implementation;
  const issues = [
    ...resolved.issues,
    ...writeSettingIssues(found, { panel, columns: result.columns, stored: settings, say }),
  ];
  const changed = issues.filter((issue) => issue.reason !== "dropped");
  const notices = noticesOf(held ?? drawing, changed, result, say);
  const reading = "reading" in drawing ? drawing.reading : undefined;
  const readingNotices =
    reading && drawing.truncated
      ? noticesOf(
          {
            truncated: false,
            issues: drawing.issues?.filter((issue) => issue.reason !== "shared"),
            ...(reading.notice ? { layerNotice: reading.notice } : {}),
          },
          changed,
          result,
          say,
        )
      : undefined;
  const sourced = (drawing: Drawing): Drawing => {
    if (drawing.kind !== "grid" && drawing.kind !== "pivot") return drawing;
    const sourceFields = fieldRules(result.columns, columnSettingsOf(resolved.settings), {
      ...words,
      raw: true,
    });
    const fields = [
      ...sourceFields,
      ...exactRules(result, sourceFields, context.locale),
      ...keyRules(result, sourceFields, true),
      ...drawing.fields.slice(rules.length),
    ];
    return drawing.kind === "grid"
      ? { ...drawing, fields, sourceFields }
      : {
          ...drawing,
          fields,
          ...(reading
            ? { sourceFields: [...sourceFields, ...drawing.fields.slice(rules.length)] }
            : {}),
        };
  };
  return {
    type,
    settings: resolved.settings,
    issues,
    changed,
    notices,
    ...(readingNotices ? { readingNotices } : {}),
    stats,
    drawing: described(sourced(held ?? drawing), notices),
    ...(held && reading ? { readingDrawing: sourced(drawing) } : {}),
  };
}

/**
 * A drawing whose own description says the amounts its marks' sentences
 * are only near, and ends with what it says of itself: a chart's is its
 * text alternative, and its exports'.
 */
function described(drawing: Drawing, notices: readonly Notice[]): Drawing {
  if (drawing.kind !== "chart") return drawing;
  if (notices.length === 0 && drawing.said === undefined) return drawing;
  const own = drawing.options.description;
  const description = [
    typeof own === "string" ? own.trim() : "",
    drawing.said ?? "",
    ...noticeTexts(notices),
  ]
    .filter((text) => text !== "")
    .join(" ");
  return { ...drawing, options: { ...drawing.options, description } };
}

/**
 * A visualization's complete settings for a result: `resolve`, with what
 * was written for a column read only for that column. Settings a column
 * picker owns (`ColumnControl.owns`: its titles, and the settings per
 * series where its values are the series) belong to the column it stored;
 * where it draws another (the stored one is gone, or cannot be used
 * there, and one is chosen in its place), they are not read. Where it
 * stored nothing, they belong to the column it chooses, as settings saved
 * before a picker kept its column did.
 *
 * Its issues are written for a person in `say`'s words (English where
 * left out): what it could not use as saved, a format refused among them,
 * named as the panel names it.
 */
export function resolveSettings(
  implementation: VisualizationImplementation,
  columns: ResultSet["columns"],
  stats: ResultStats,
  stored: StoredSettings,
  say: Translate = english(),
): Resolved<unknown> {
  const first = implementation.resolve(columns, stats, stored);
  const strays = new Set<string>();
  for (const picker of columnPickers(implementation.panel)) {
    const own = stored[picker.key];
    if (own === undefined || sameChoice(own, chosenOf(first.settings, picker.key))) continue;
    for (const key of picker.owns ?? []) if (stored[key] !== undefined) strays.add(key);
  }
  const kept = Object.fromEntries(Object.entries(stored).filter(([key]) => !strays.has(key)));
  // The issues are the first reading's: they say why the column was not drawn.
  const settings =
    strays.size === 0 ? first.settings : implementation.resolve(columns, stats, kept).settings;
  // A format the drawing cannot use for its column's kind is left out.
  const formats = fieldRulesWithIssues(columns, columnSettingsOf(settings)).issues;
  const issues: SettingIssue[] = [
    ...first.issues,
    ...formats.map((issue) => ({
      key: COLUMN_SETTINGS_KEY,
      column: issue.column,
      reason: "invalid" as const,
      message:
        issue.source === "settings"
          ? "The saved format cannot be used for {column}; its usual format is shown."
          : "The format {column} has in the data model cannot be used; its usual format is shown.",
    })),
  ];
  return {
    settings,
    issues: writeSettingIssues(issues, { panel: implementation.panel, columns, stored, say }),
  };
}

/** What resolved settings hold for a key, as a column picker would store it. */
function chosenOf(settings: unknown, key: string): unknown {
  return settings !== null && typeof settings === "object" && key in settings
    ? (settings as Record<string, unknown>)[key]
    : undefined;
}

/** Whether a picker's stored choice is what it resolved to: the same column, or columns in order. */
function sameChoice(stored: Json, resolved: unknown): boolean {
  return JSON.stringify(stored) === JSON.stringify(resolved ?? null);
}

/**
 * A setting that chose a column for a part of a drawing (an axis, its
 * slices, a size) which the result no longer has (`gone`), or has but
 * cannot use there (`unfit`). Such a drawing is not made:
 * `drawWith` refuses with `unsupported`, naming them in its details.
 */
export interface StaleSetting {
  key: string;
  /** The setting's label in the panel ("Y axis"), in English. */
  label: string;
  /** The column's name as stored. */
  column: string;
  /** The column's display name, where the result still has it. */
  columnLabel?: string | undefined;
  /**
   * The name a person saw the column by when the settings were saved,
   * where they hold one: the column's own title, its series' title, or a
   * title written for it on the part that chose it alone (an axis title).
   */
  savedName?: string | undefined;
  reason: "gone" | "unfit";
  /** Where `unfit` because another picker that may not share a column holds it: that picker's label, in English. */
  otherLabel?: string | undefined;
}

/** The settings of the panel's column pickers left out as gone or unfit. */
function staleOf(
  panel: SettingsPanel,
  issues: readonly SettingIssue[],
  result: ResultSet,
  stored: StoredSettings,
): StaleSetting[] {
  const pickers = new Map(columnPickers(panel).map((picker) => [picker.key, picker]));
  return issues.flatMap((issue) => {
    const picker = pickers.get(issue.key);
    if (picker === undefined || issue.column === undefined) return [];
    if (issue.reason !== "gone" && issue.reason !== "unfit") return [];
    const column = columnNamed(result.columns, issue.column);
    const saved = savedName({ stored, panel }, issue.column, picker);
    const other = issue.heldBy === undefined ? undefined : pickers.get(issue.heldBy);
    return [
      {
        key: issue.key,
        label: picker.label,
        column: issue.column,
        ...(column ? { columnLabel: column.displayName } : {}),
        ...(saved !== undefined ? { savedName: saved } : {}),
        reason: issue.reason,
        ...(other !== undefined ? { otherLabel: other.label } : {}),
      },
    ];
  });
}

/** One line saying which columns are gone, in the context's words. */
function staleMessage(stale: readonly StaleSetting[], context: VizContext): string {
  const say = wordsOf(context);
  return stale
    .map((entry) =>
      entry.reason === "gone"
        ? say(GONE, {
            setting: say(entry.label),
            column: entry.savedName ?? columnHint(entry.column) ?? say("Missing column"),
          })
        : say(entry.otherLabel === undefined ? UNFIT : SHARED, {
            setting: say(entry.label),
            ...(entry.otherLabel !== undefined ? { other: say(entry.otherLabel) } : {}),
            column:
              entry.savedName ??
              entry.columnLabel ??
              columnHint(entry.column) ??
              say("Missing column"),
          }),
    )
    .join(" ");
}

/**
 * The stale settings an error from `drawWith` names: a drawing refused
 * because a column it was saved with is gone, or undefined for any other
 * error.
 */
export function staleSettings(error: unknown): StaleSetting[] | undefined {
  if (!(error instanceof NoviError) || error.code !== "unsupported") return undefined;
  const stale: Json | undefined = error.details?.stale;
  if (!Array.isArray(stale) || stale.length === 0) return undefined;
  const out: StaleSetting[] = [];
  for (const entry of stale) {
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) return undefined;
    const { key, label, column, columnLabel, savedName, reason, otherLabel } = entry;
    if (typeof key !== "string" || typeof label !== "string" || typeof column !== "string") {
      return undefined;
    }
    if (reason !== "gone" && reason !== "unfit") return undefined;
    out.push({
      key,
      label,
      column,
      ...(typeof columnLabel === "string" ? { columnLabel } : {}),
      ...(typeof savedName === "string" ? { savedName } : {}),
      reason,
      ...(typeof otherLabel === "string" ? { otherLabel } : {}),
    });
  }
  return out;
}

/** The per-column settings resolved settings carry, if any. */
function columnSettingsOf(settings: unknown): Record<string, ColumnSettings> | undefined {
  if (settings === null || typeof settings !== "object" || !(COLUMN_SETTINGS_KEY in settings))
    return undefined;
  const columns = settings.columns;
  return columns !== null && typeof columns === "object"
    ? (columns as Record<string, ColumnSettings>)
    : undefined;
}

/**
 * A chart drawing as a standalone SVG document, for exports and scheduled
 * reports: Herceg's static rendering at a size. Only charts draw this way;
 * tables, pivots, and tiles are HTML.
 */
export function chartToSVG(
  drawing: Drawing,
  size: { width: number; height: number },
  measureText?: MeasureText,
  onReport?: (report: OmissionReport) => void,
): string {
  if (drawing.kind !== "chart") {
    throw new NoviError("unsupported", `A ${drawing.kind} is drawn as a page, not as an image.`);
  }
  const image = drawing.imageOptions?.(drawing.options) ?? drawing.options;
  const options = { ...image, width: size.width, height: size.height };
  const settings = measureText === undefined ? {} : { measureText };
  // Each item carries its tooltip as a title, which viewers show under the
  // pointer; Herceg refuses titles for a custom mark, candles that merge
  // into pixel columns, and more items than it titles, and such a chart is
  // written without them.
  const render = (titles: boolean) => {
    const request = titles ? { ...settings, tooltip: "title" as const } : settings;
    if (!onReport) return renderToSVG(options, request);
    const { output, reports } = renderToSVG(options, { ...request, report: true });
    if (reports[0]) onReport(reports[0]);
    return output;
  };
  try {
    return render(true);
  } catch (error) {
    if (!refusesTitles(error)) throw error;
    return render(false);
  }
}

/**
 * Whether Herceg refused a chart's titles, and would write it without: an
 * `unsupported` error at the export's `tooltip`. Anything else it says of
 * that setting (a value it does not know) is a fault of this code, and thrown.
 */
function refusesTitles(error: unknown): boolean {
  return error instanceof ChartError && error.code === "unsupported" && error.path === "tooltip";
}

/**
 * Whether a drawing can be drawn as an image without a page: charts can,
 * and self-drawn visualizations whose renderer writes SVG. Tables, pivots,
 * and tiles are HTML.
 */
export function drawsAsImage(drawing: Drawing): boolean {
  return (
    drawing.kind === "chart" || (drawing.kind === "element" && drawing.renderer.toSVG !== undefined)
  );
}

/**
 * A drawing as a standalone SVG document at the context's size and in its
 * (static) theme, for exports and scheduled reports, saying what the
 * drawing says of itself (`Drawn.notices`): a chart's description ends
 * with them, and a self-drawn one's document gains them as its
 * description. Refuses with `unsupported` what cannot be drawn as an image
 * (see `drawsAsImage`).
 */
export function drawingToSVG(
  drawn: Pick<Drawn, "drawing" | "settings"> & Partial<Pick<Drawn, "notices">>,
  result: ResultSet,
  context: VizContext,
): string {
  const { drawing } = drawn;
  const size = { width: context.width, height: context.height };
  if (drawing.kind === "chart") return chartToSVG(drawing, size);
  if (drawing.kind !== "element" || drawing.renderer.toSVG === undefined) {
    throw new NoviError("unsupported", `A ${drawing.kind} is drawn in a page, not as an image.`);
  }
  const svg = drawing.renderer.toSVG({
    result,
    settings: drawn.settings,
    ...size,
    colors: drawingColors(context.theme),
    timeZone: result.timeZone,
    locale: context.locale,
  });
  return withDescription(svg, noticeTexts(drawn.notices ?? []).join(" "));
}

/**
 * An SVG document that says `text` too: in its own description where it
 * has one, else in one put first in it.
 */
function withDescription(svg: string, text: string): string {
  if (text === "") return svg;
  const escaped = text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
  const own = /<desc(\s[^>]*)?>([^<]*)<\/desc>/.exec(svg);
  if (own) {
    const said = own[2]?.trim() ?? "";
    const desc = `<desc${own[1] ?? ""}>${said === "" ? escaped : `${said} ${escaped}`}</desc>`;
    return svg.slice(0, own.index) + desc + svg.slice(own.index + own[0].length);
  }
  const open = /<svg\b[^>]*>/.exec(svg);
  if (!open) return svg;
  const at = open.index + open[0].length;
  return `${svg.slice(0, at)}<desc>${escaped}</desc>${svg.slice(at)}`;
}
