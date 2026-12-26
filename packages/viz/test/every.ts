import type { Json, ResultSet } from "@novi/core";
import { renderToSVG } from "herceg";
import { describe, expect, it } from "vitest";
import {
  type ColumnControl,
  type Drawing,
  type Drawn,
  drawingToSVG,
  drawPicture,
  drawsAsImage,
  drawsAsPicture,
  drawWith,
  fieldKind,
  type Notice,
  noticeTexts,
  offeredColumns,
  type PanelControl,
  type ResultStats,
  resolveSettings,
  resultStats,
  type SettingsPanel,
  type StoredSettings,
  shownWhen,
  staleSettings,
  type VisualizationImplementation,
  type VisualizationRegistry,
} from "../src/index.ts";
import { ISSUE_MESSAGES, SAID_FOR_ROOM } from "../src/issues.ts";
import { account, readText, specOf, writesKey } from "./accounting.ts";
import { crossBases, crossResults } from "./cross.ts";
import { decoded, readDrawing } from "./drawn.ts";
import { fixtureResults, render, staticContext, withResources } from "./helpers.ts";
import { KNOWN, type KnownFault, knows } from "./known.ts";
import { NOTICES } from "./notices.ts";
import { reported } from "./omissions.ts";
import { colorScaleOf } from "./placed.ts";
import { type PlannedResult, planned } from "./plan.ts";
import { drawingFaults, MARK_KINDS, MARKS_READ, SIZE } from "./read.ts";
import { columnsRead, columnsTold, roleFaults } from "./roles.ts";

/** Said where a column a picker chose is gone, or cannot be used there. */
const GONE = "{setting}: “{column}” is no longer in the results.";
const UNFIT = "{setting}: {column} can no longer be used there.";

/** Everything the drawings the suite made said, by its English text. */
const said = new Set<string>();

/**
 * The suite every visualization of a registry is held to, without a test
 * of its own. Over every fixture and every result of the cross
 * (`cross.ts`) it says it fits, drawn with no settings, with each option of
 * its panel's choices and toggles, with text in every text setting, with a
 * title, a color, and each option of each choice for every series it
 * draws, with a title and a format for every column, saved as it draws
 * (every column it chose, a title for each), and with each setting it
 * declares worth trying (`variations`), each visualization:
 *
 * - draws, as Herceg's static renderer (or its own `toSVG`) accepts: no
 *   setting a person can choose makes it throw, or refuse a result it fits;
 * - draws every row, or counts it as not drawn (`account`);
 * - draws what the numbers are, read from what Herceg draws against the
 *   result's values (`read.ts`), and no mark it does not declare;
 * - writes no key, such as `EMPTY`, as text.
 *
 * Each kind of mark it draws is read from its drawing, or registered with
 * why not (`MARK_KINDS`), and one that draws itself is named in `unread`
 * with why; every control of its panel, those set for each series
 * and each column among them, is set by some setting tried, and the
 * numbers and bands, which only it knows the ranges of, by its variations.
 *
 * Saved with every column it chose, and a title written for each, then
 * drawn where one of those columns is gone, it is refused naming the
 * column, or drawn without it where it was one of a list that keeps the
 * rest: never with another column in its place, or under the title
 * written for the one that is gone.
 *
 * And every result draws as its automatic choice.
 */
export interface SuiteOptions {
  /** Hold only these of the registry's visualizations to the suite. */
  only?: readonly string[];
  /**
   * Hold this part of the registry's visualizations in this run, of the
   * whole suite run in `PARTS` files so test workers share it; the
   * built-in list of known faults applies.
   */
  part?: number;
  /**
   * The visualizations that draw themselves (an element), each with why
   * the suite does not read what they draw. A chart's marks are known by
   * their kind (`MARK_KINDS`), not by the visualization drawing them.
   */
  unread?: Readonly<Record<string, string>>;
  /**
   * Faults found and not mended yet, each named with why (`KNOWN` for the
   * built-in ones): left out of a visualization's failures, and a failure
   * themselves once nothing shows them, where every setting is drawn.
   */
  known?: readonly KnownFault[];
}

/** One setting of each option of the panel's choices and toggles, as the suite tries them. */
export function panelVariations(implementation: VisualizationImplementation): StoredSettings[] {
  const tried: StoredSettings[] = [];
  for (const section of implementation.panel.sections) {
    for (const control of section.controls) {
      if (control.kind === "choice") {
        for (const option of control.options) tried.push({ [control.key]: option.value });
      } else if (control.kind === "toggle") {
        tried.push({ [control.key]: true }, { [control.key]: false });
      }
    }
  }
  return tried;
}

/** Text the suite writes into every text setting. */
const SUITE_TEXT = "Written by the suite";

/** Colors the suite gives series, one after another: none of the palette's. */
const SUITE_COLORS = ["#7a3fb2", "#2b8a3e", "#b4541a", "#1c6e8c", "#8c1c4a", "#5c6b00"];

/** The controls of a panel, those set for each series or column as `key.inner`. */
function controlsOf(panel: SettingsPanel): { path: string; control: PanelControl }[] {
  return panel.sections.flatMap((section) =>
    section.controls.flatMap((control) =>
      control.kind === "per-series" || control.kind === "per-column"
        ? control.controls.map((inner) => ({ path: `${control.key}.${inner.key}`, control: inner }))
        : [{ path: control.key, control }],
    ),
  );
}

/**
 * Settings the suite makes for a result as a visualization drew it with
 * none: text in every text setting; for every series drawn, a title and
 * a color of the suite's own, and each option of each choice; for every
 * column, a title and a format its kind takes; the settings saved as it
 * draws (`savedWithEveryColumn`); and, for each picker it leaves empty,
 * the first column the picker offers, with the settings for each series
 * that choice draws.
 */
function madeSettings(
  implementation: VisualizationImplementation,
  id: string,
  result: ResultSet,
  first: Drawn | undefined,
  depth = 0,
): StoredSettings[] {
  const { panel } = implementation;
  const made: StoredSettings[] = [];
  const pickers = panel.sections.flatMap((section) =>
    section.controls.filter((control): control is ColumnControl => control.kind === "column"),
  );
  if (first !== undefined && depth === 0) {
    const saved = savedWithEveryColumn(panel, pickers, first);
    const drawnSettings = first.settings as Record<string, unknown>;
    // Columns another picker of one column chose; a list (a table's order) may share them.
    const chosen = new Set(
      pickers.flatMap((picker) => {
        const value = drawnSettings[picker.key];
        return picker.max === 1 && typeof value === "string" ? [value] : [];
      }),
    );
    for (const picker of pickers) {
      const value = drawnSettings[picker.key];
      const offered = offeredBy(panel, picker, result, first.settings);
      // A picker that chose for itself is moved: to another column it
      // offers, and a list reversed and grown by one.
      if (typeof value === "string") {
        const other = offered.find((one) => one.name !== value && !chosen.has(one.name));
        if (other !== undefined) made.push({ [picker.key]: other.name });
        continue;
      }
      if (Array.isArray(value) && value.length > 0) {
        const list = value.filter((name): name is string => typeof name === "string");
        if (list.length > 1) made.push({ [picker.key]: [...list].reverse() });
        const other = offered.find((one) => !list.includes(one.name) && !chosen.has(one.name));
        if (other !== undefined && list.length < picker.max) {
          made.push({ [picker.key]: [...list, other.name] });
        }
        continue;
      }
      const column = offered.find((one) => !chosen.has(one.name));
      if (column === undefined) continue;
      const choice: StoredSettings = {
        ...saved,
        [picker.key]: picker.max === 1 ? column.name : [column.name],
      };
      made.push(choice);
      // What the choice draws, set for each series it draws.
      let next: Drawn | undefined;
      try {
        next = drawWith(implementation, id, result, choice, staticContext());
      } catch {
        // Its failure is reported where it is tried.
      }
      if (next !== undefined) {
        for (const more of madeSettings(implementation, id, result, next, depth + 1)) {
          if (more.seriesSettings !== undefined) made.push({ ...choice, ...more });
        }
      }
    }
    // Two pickers of one column each that offer each other's choice trade them.
    const singles = pickers.filter(
      (picker) => picker.max === 1 && typeof drawnSettings[picker.key] === "string",
    );
    for (const [index, one] of singles.entries()) {
      for (const other of singles.slice(index + 1)) {
        const mine = String(drawnSettings[one.key]);
        const theirs = String(drawnSettings[other.key]);
        if (
          offeredBy(panel, one, result, first.settings).some((column) => column.name === theirs) &&
          offeredBy(panel, other, result, first.settings).some((column) => column.name === mine)
        ) {
          made.push({ [one.key]: theirs, [other.key]: mine });
        }
      }
    }
  }
  const texts = controlsOf(panel).filter(
    ({ path, control }) => !path.includes(".") && control.kind === "text",
  );
  if (texts.length > 0) {
    made.push(Object.fromEntries(texts.map(({ control }) => [control.key, SUITE_TEXT])));
  }
  const series = first?.drawing.kind === "chart" ? first.drawing.series : [];
  for (const section of panel.sections) {
    for (const control of section.controls) {
      if (control.kind === "per-series" && series.length > 0) {
        const each = (own: (index: number) => Record<string, Json>) =>
          Object.fromEntries(
            series.map((entry, index) => [entry.settingKey ?? entry.key, own(index)]),
          );
        made.push({
          [control.key]: each((index) => ({
            ...(control.controls.some((inner) => inner.kind === "text")
              ? { title: `${SUITE_TEXT} ${index + 1}` }
              : {}),
            ...(control.controls.some((inner) => inner.kind === "color")
              ? { color: SUITE_COLORS[index % SUITE_COLORS.length] ?? "" }
              : {}),
          })),
        });
        for (const inner of control.controls) {
          if (inner.kind !== "choice") continue;
          for (const option of inner.options) {
            made.push({ [control.key]: each(() => ({ [inner.key]: option.value })) });
          }
        }
      }
      if (control.kind === "per-column") {
        made.push({
          [control.key]: Object.fromEntries(
            result.columns.map((column) => [
              column.name,
              {
                title: `${SUITE_TEXT}: ${column.displayName}`,
                display: displayFor(fieldKind(column)),
              },
            ]),
          ),
        });
        // A display alone, so what it changes is its own.
        made.push({
          [control.key]: Object.fromEntries(
            result.columns.map((column) => [
              column.name,
              { display: displayFor(fieldKind(column)) },
            ]),
          ),
        });
      }
    }
  }
  if (first !== undefined && depth === 0) made.push(savedWithEveryColumn(panel, pickers, first));
  return made;
}

/**
 * The columns of a result a picker offers, as the panel offers them
 * (`offeredColumns`) over settings `resolved` and none stored: a column
 * another picker holds is offered, as choosing it moves that one.
 */
function offeredBy(
  panel: SettingsPanel,
  picker: ColumnControl,
  result: ResultSet,
  resolved: unknown,
): ResultSet["columns"] {
  return offeredColumns(picker, {
    panel,
    columns: result.columns,
    stats: resultStats(result),
    stored: {},
    resolved: (key) =>
      resolved !== null && typeof resolved === "object"
        ? (resolved as Record<string, unknown>)[key]
        : undefined,
  });
}

/** A display a column of a kind takes: a format and a missing text, or a missing text alone. */
function displayFor(kind: "number" | "time" | "category"): Record<string, Json> {
  switch (kind) {
    case "number":
      return { format: { maximumFractionDigits: 1 }, missing: "Not given" };
    case "time":
      return { format: { time: "%Y-%m-%d" }, missing: "Not given" };
    case "category":
      return { missing: "Not given" };
  }
}

/**
 * Every setting a result is drawn with: none, the panel's options, the
 * suite's own (`madeSettings`, from the drawing with none), and those
 * the visualization declares.
 */
export function settingsToTry(
  implementation: VisualizationImplementation,
  id: string,
  result: ResultSet,
  stats: ResultStats,
  first?: Drawn,
): StoredSettings[] {
  const declared = implementation.variations?.(result.columns, stats) ?? [];
  return [
    {},
    ...panelVariations(implementation),
    ...madeSettings(implementation, id, result, first),
    ...declared,
    ...declared.flatMap((variation) => seriesSettingsOf(implementation, id, result, variation)),
  ];
}

/**
 * The settings for each series a declared variation draws, with it, where
 * it chooses the column the series come from and draws with none.
 */
function seriesSettingsOf(
  implementation: VisualizationImplementation,
  id: string,
  result: ResultSet,
  variation: StoredSettings,
): StoredSettings[] {
  const owner = implementation.panel.sections.some((section) =>
    section.controls.some(
      (control) =>
        control.kind === "column" &&
        control.key in variation &&
        (control.owns ?? []).includes("seriesSettings"),
    ),
  );
  if (!owner || variation.seriesSettings !== undefined) return [];
  let drawn: Drawn;
  try {
    drawn = drawWith(implementation, id, result, variation, staticContext());
  } catch {
    // Its failure is reported where it is tried.
    return [];
  }
  return madeSettings(implementation, id, result, drawn, 1)
    .filter((made) => made.seriesSettings !== undefined)
    .map((made) => ({ ...variation, ...made }));
}

/**
 * The controls of a panel no setting tried sets: by key, and those set
 * for each series or column as `key.inner`, set where any series' or
 * column's entry holds it. Every control a person can set is tried.
 */
export function untriedControls(panel: SettingsPanel, tried: readonly StoredSettings[]): string[] {
  const set = new Set<string>();
  for (const settings of tried) {
    for (const [key, value] of Object.entries(settings)) {
      set.add(key);
      if (value === null || typeof value !== "object" || Array.isArray(value)) continue;
      for (const entry of Object.values(value)) {
        if (entry === null || typeof entry !== "object" || Array.isArray(entry)) continue;
        for (const inner of Object.keys(entry)) set.add(`${key}.${inner}`);
      }
    }
  }
  return controlsOf(panel)
    .map(({ path }) => path)
    .filter((path) => !set.has(path));
}

/** A setting tried over a result: as drawn, and the drawing with none over the same result. */
export interface Trial {
  result: ResultSet;
  settings: StoredSettings;
  seen: Seen;
  none: Seen;
}

/**
 * The controls a setting moves: those it gives a value other than the
 * drawing it is seen against resolved (with none, or the same setting
 * without it), where the drawing then differs from that one in the way
 * the value says. A column chosen is read by a mark, the columns of a
 * list each read (a list reversed is held to its order by `roleFaults`),
 * a text written is shown or names a field in the field rules Herceg is
 * handed (which it writes wherever it names the field), and a color saved
 * is drawn. Any other value changes what is drawn, and counts only where
 * it is the one value changed, so the change is its own. A control set
 * for each series or column moves when one entry does.
 */
export function movedControls(panel: SettingsPanel, trial: Trial): string[] {
  const { seen, none, result, settings } = trial;
  if (seen.drawn === undefined || seen.shown === undefined || seen.text === undefined) return [];
  if (none.drawn === undefined || none.shown === undefined) return [];
  const differs = seen.shown !== none.shown;
  const text = seen.text;
  const shown = seen.shown.toLowerCase();
  const drawing = seen.drawn.drawing;
  const read = new Set([
    ...[...columnsRead(drawing, result).values()].flat(),
    ...columnsTold(drawing, result),
  ]);
  const labels = new Set(labelsOf(drawing));
  const defaults = none.drawn.settings as Record<string, unknown>;
  const controls = controlsOf(panel);
  // The values each control is given that are not those it is seen against.
  const given = controls.map(({ path, control }) => ({
    path,
    control,
    values: offDefault(settings, defaults, path),
  }));
  const changed = given.filter(({ values }) => values.length > 0).length;
  const says = (control: PanelControl, value: unknown): boolean => {
    switch (control.kind) {
      case "column":
        // What a drawing of its own reads, the suite cannot see: the
        // change is its own where it is the one value changed.
        if (drawing.kind === "element") return differs && changed === 1;
        if (typeof value === "string") return differs && read.has(value);
        return (
          differs &&
          changed === 1 &&
          Array.isArray(value) &&
          value.every((name) => typeof name === "string" && read.has(name))
        );
      case "text":
        return (
          typeof value === "string" && value !== "" && (text.includes(value) || labels.has(value))
        );
      case "color":
        return typeof value === "string" && shown.includes(value.toLowerCase());
      default:
        return differs && changed === 1;
    }
  };
  return given.flatMap(({ path, control, values }) =>
    values.some((value) => says(control, value)) ? [path] : [],
  );
}

/**
 * The values a setting gives a control (by its path, `key.inner` for each
 * series or column) that differ from the ones it is seen against.
 */
function offDefault(
  settings: StoredSettings,
  defaults: Record<string, unknown>,
  path: string,
): unknown[] {
  const [key = "", inner] = path.split(".");
  const own = settings[key];
  if (inner === undefined) return own !== undefined && !same(own, defaults[key]) ? [own] : [];
  if (own === null || typeof own !== "object" || Array.isArray(own)) return [];
  const before = record(defaults[key]);
  return Object.entries(own).flatMap(([entry, values]) => {
    const value = record(values)?.[inner];
    return value !== undefined && !same(value, record(before?.[entry])?.[inner]) ? [value] : [];
  });
}

/** A stored value as a record, where it is one. */
function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** The labels a drawing's field rules give fields: Herceg writes them wherever it names one. */
function labelsOf(drawing: Drawing): string[] {
  const fields =
    drawing.kind === "chart"
      ? drawing.options.fields
      : drawing.kind === "grid" || drawing.kind === "pivot"
        ? drawing.fields
        : undefined;
  const rules = Array.isArray(fields) ? fields : Object.values(fields ?? {});
  return rules.flatMap((rule) => {
    const label = record(rule)?.label;
    return typeof label === "string" ? [label] : [];
  });
}

/** A result a visualization is drawn over: the settings tried, and the drawing with none. */
interface Run {
  name: string;
  result: ResultSet;
  stats: ResultStats;
  none: Seen;
  tried: StoredSettings[];
  /** The visualization's own variations for the result. */
  variations: readonly StoredSettings[];
}

/** How a setting tried over a result is named in a failure. */
function labelOf(name: string, settings: StoredSettings): string {
  return Object.keys(settings).length === 0 ? name : `${name} ${JSON.stringify(settings)}`;
}

/** At most this many settings are tried to move one control the others left. */
const TRIES = 64;

/**
 * Moves the controls the settings tried left where they were: each seen
 * against a setting that gave it a value, less that value; then given
 * each value it was given or offers, over each of the visualization's own
 * variations, seen against the variation. Every setting so drawn is held
 * to the suite (`hold`). Returns the controls moved.
 */
function moveTheRest(
  implementation: VisualizationImplementation,
  id: string,
  runs: readonly Run[],
  moved: ReadonlySet<string>,
  hold: (label: string, faults: readonly string[]) => void,
): string[] {
  const { panel } = implementation;
  const out: string[] = [];
  const seenOf = new Map<string, Seen>();
  const see = (run: Run, settings: StoredSettings): Seen => {
    const key = labelOf(run.name, settings);
    let seen = seenOf.get(key);
    if (seen === undefined) {
      seen = examine(implementation, id, run.result, settings, run.stats);
      seenOf.set(key, seen);
      // A setting tried already has been held.
      if (!run.tried.some((one) => same(one, settings))) hold(key, seen.faults);
    }
    return seen;
  };
  // A control requiring an instance resource can affect the page alone.
  // Compare both views there too, keeping every static check above.
  const page = (run: Run, settings: StoredSettings): Seen => {
    const drawn = drawWith(implementation, id, run.result, settings, withResources, run.stats);
    // Read the marks handed to the page, before an export replaces a layer.
    const markup =
      drawn.drawing.kind === "chart"
        ? reported(drawn.drawing, SIZE).svg
        : render(drawn.drawing, run.result, drawn.settings);
    return { drawn, shown: shownOf(drawn.drawing, markup), text: readText(markup), faults: [] };
  };
  for (const { path, control } of controlsOf(panel)) {
    if (moved.has(path)) continue;
    const [key = "", inner] = path.split(".");
    const tries: { run: Run; settings: StoredSettings; base: StoredSettings }[] = [];
    const values: unknown[] = [];
    for (const run of runs) {
      const defaults = (run.none.drawn?.settings ?? {}) as Record<string, unknown>;
      for (const settings of run.tried) {
        const given = offDefault(settings, defaults, path);
        if (given.length === 0) continue;
        for (const value of given) if (!values.some((one) => same(one, value))) values.push(value);
        const base = without(settings, key, inner);
        if (Object.keys(base).length > 0) tries.push({ run, settings, base });
      }
    }
    if (inner === undefined) {
      if (control.kind === "choice") values.push(...control.options.map((option) => option.value));
      if (control.kind === "toggle") values.push(true, false);
      for (const run of runs) {
        // A picker chooses among the run's own columns.
        const own =
          control.kind === "column"
            ? new Set(
                offeredBy(
                  implementation.panel,
                  control,
                  run.result,
                  resolveSettings(implementation, run.result.columns, run.stats, {}).settings,
                ).map((column) => column.name),
              )
            : undefined;
        const fit = values.filter(
          (value) =>
            own === undefined ||
            (typeof value === "string"
              ? own.has(value)
              : Array.isArray(value) && value.every((name) => own.has(String(name)))),
        );
        for (const variation of run.variations) {
          if (key in variation) continue;
          for (const value of fit.slice(0, 6)) {
            tries.push({ run, settings: { ...variation, [key]: value as Json }, base: variation });
          }
        }
      }
    }
    for (const { run, settings, base } of tries.slice(0, TRIES)) {
      const view = "requires" in control && control.requires ? page : see;
      const none = view(run, base);
      const seen = view(run, settings);
      if (movedControls(panel, { result: run.result, settings, seen, none }).includes(path)) {
        out.push(path);
        break;
      }
    }
  }
  return out;
}

/** A setting without one control's values: a key, or one key of each series' or column's entry. */
function without(settings: StoredSettings, key: string, inner: string | undefined): StoredSettings {
  const { [key]: own, ...rest } = settings;
  if (inner === undefined) return rest;
  const entries = record(own);
  if (entries === undefined) return rest;
  const kept: Record<string, Json> = {};
  for (const [entry, values] of Object.entries(entries)) {
    const { [inner]: _, ...others } = record(values) ?? {};
    if (Object.keys(others).length > 0) kept[entry] = others as Json;
  }
  return Object.keys(kept).length > 0 ? { ...rest, [key]: kept } : rest;
}

/** The controls of a panel none of the trials moved (`movedControls`): each must be moved by some. */
export function unmovedControls(panel: SettingsPanel, moved: Iterable<string>): string[] {
  const all = new Set(moved);
  return controlsOf(panel)
    .map(({ path }) => path)
    .filter((path) => !all.has(path));
}

/** A drawing's markup without the ids Herceg numbers each drawing's parts by. */
function withoutIds(markup: string): string {
  return markup.replace(/herceg-[a-z]+-\d+/g, "herceg");
}

/**
 * What a drawing shows, to tell two apart: as the suite renders it, and
 * for a chart the field rules Herceg writes its values by, for a table its
 * columns as a page draws them (a bar behind numbers, colored cells), and
 * for a tile all a page draws of it (its sparkline drawn).
 */
function shownOf(drawing: Drawing, markup: string): string {
  switch (drawing.kind) {
    case "grid":
      return `${markup}\n${JSON.stringify(drawing.columns)}`;
    case "tile": {
      const tile = drawing.tile;
      const sparkline =
        tile.type === "trend" && tile.sparkline !== null
          ? withoutIds(renderToSVG({ ...tile.sparkline, width: 200, height: 60 }))
          : null;
      return `${markup}\n${JSON.stringify({ ...tile, sparkline })}`;
    }
    case "chart":
      // The field rules Herceg is handed: it writes values by them wherever
      // it names a field, tooltips among them.
      return `${withoutIds(markup)}\n${JSON.stringify(drawing.options.fields ?? null)}`;
    default:
      return withoutIds(markup);
  }
}

/** Whether two stored values are the same: equal, or lists and records of the same. */
function same(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object") return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  return [...keys].every((key) =>
    same((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key]),
  );
}

/**
 * What is wrong with a visualization drawn: that it throws, writes a key
 * as text, leaves a row out unsaid, or draws what is not the numbers.
 */
export function faultsOf(
  implementation: VisualizationImplementation,
  id: string,
  result: ResultSet,
  settings: StoredSettings,
  stats: ResultStats = resultStats(result),
): string[] {
  return examine(implementation, id, result, settings, stats).faults;
}

/** A visualization drawn with a setting: what is wrong with it, and what it shows. */
export interface Seen {
  faults: string[];
  /** The drawing, where it is drawn. */
  drawn?: Drawn | undefined;
  /**
   * What it shows, to tell two drawings apart: as the suite renders it
   * (`render`), with what a page draws of a table's columns and a tile
   * beside the words, where it is drawn.
   */
  shown?: string | undefined;
  /** The words it shows, where it is drawn. */
  text?: string | undefined;
}

/** A visualization drawn with a setting, held to the suite (`faultsOf`). */
export function examine(
  implementation: VisualizationImplementation,
  id: string,
  result: ResultSet,
  settings: StoredSettings,
  stats: ResultStats = resultStats(result),
): Seen {
  const failures: string[] = [];
  let drawn: Drawn;
  let markup: string;
  let drawnChart: ReturnType<typeof reported> | undefined;
  try {
    drawn = drawWith(implementation, id, result, settings, staticContext(), stats);
    // A chart is drawn once, as `render` draws it, with Herceg's report.
    drawnChart = drawn.drawing.kind === "chart" ? reported(drawn.drawing, SIZE) : undefined;
    markup = drawnChart?.svg ?? render(drawn.drawing, result, drawn.settings);
    if (writesKey(readText(markup), result)) failures.push("a key is written as text");
  } catch (error) {
    for (const entry of staleSettings(error) ?? [])
      said.add(entry.reason === "gone" ? GONE : UNFIT);
    return { faults: [error instanceof Error ? error.message : String(error)] };
  }
  for (const notice of drawn.notices) {
    for (const one of [notice, ...(notice.each ?? [])]) said.add(one.source);
  }
  for (const issue of drawn.issues) said.add(issue.source ?? issue.message);
  // What changes the reading is said in the export, in the notices' words.
  const notices = noticeTexts(drawn.notices);
  if (notices.length > 0 && drawsAsImage(drawn.drawing)) {
    // Its lines wrapped to the drawing's width: read word by word.
    const exported = words(decoded(readText(drawingToSVG(drawn, result, staticContext()))));
    for (const text of notices) {
      if (!exported.includes(words(text))) failures.push(`its export does not say "${text}"`);
    }
  }
  // A picture says what its drawing says, every row left out among it.
  // Drawn whenever it says something, and with no settings, where a
  // picture could say what its drawing does not.
  const pictured = notices.length > 0 || Object.keys(settings).length === 0;
  if (pictured && drawsAsPicture(drawn.drawing))
    failures.push(...pictureFaults(implementation, id, result, settings, drawn, stats));
  const { drawing } = drawn;
  if (drawing.truncated !== result.truncated) failures.push("cut short unsaid");
  const { rows, shown } = account(drawing, result);
  for (const mark of shown) {
    if (mark.rows + mark.left !== rows) {
      failures.push(
        `${mark.mark} shows ${mark.rows} of ${rows} rows; the issues count ${mark.left}`,
      );
    }
  }
  failures.push(...colorFaults(drawn, settings));
  failures.push(
    ...roleFaults(implementation.panel, drawn, result, settings, (pinned) => {
      try {
        return drawWith(implementation, id, result, pinned, staticContext(), stats);
      } catch {
        return undefined;
      }
    }),
  );
  failures.push(...drawingFaults(drawing, result, settings, drawn.settings, drawnChart));
  return { faults: failures, drawn, shown: shownOf(drawing, markup), text: readText(markup) };
}

/**
 * Faults of a drawing's picture (`drawPicture`): it says the notices its
 * drawing says, no more and no fewer, each in the same words and written
 * in the picture, its lines wrapped to its width; so what the suite
 * accounts for of the drawing (every row drawn or said to be left out)
 * holds for the picture too.
 */
function pictureFaults(
  implementation: VisualizationImplementation,
  id: string,
  result: ResultSet,
  settings: StoredSettings,
  drawn: Drawn,
  stats: ResultStats,
): string[] {
  let picture: ReturnType<typeof drawPicture>;
  try {
    picture = drawPicture(implementation, id, result, settings, PICTURE, stats);
  } catch (error) {
    return [
      `its picture cannot be drawn: ${error instanceof Error ? error.message : String(error)}`,
    ];
  }
  const faults: string[] = [];
  // What is left out for want of room (a legend, the rows a timeline has no
  // line for) depends on the size drawn at: the picture says it where its
  // own drawing leaves it out, and only there. Where rows are, so does how
  // many of those drawn are still open.
  const roomless = [...drawn.notices, ...picture.notices].some(
    (notice) => notice.source === ISSUE_MESSAGES["no-room"],
  );
  const sized = (notices: readonly Notice[]) =>
    noticeTexts(
      notices.filter(
        (notice) =>
          !SAID_FOR_ROOM.has(notice.source) && !(roomless && notice.source === ISSUE_MESSAGES.open),
      ),
    );
  const said = sized(drawn.notices);
  const pictured = sized(picture.notices);
  const unnamed = picture.notices.some((notice) => notice.source === ISSUE_MESSAGES.unnamed);
  if (unnamed && readDrawing(picture.svg).legend.length > 0) {
    faults.push("its picture says its series are unnamed, and draws a legend");
  }
  for (const text of said)
    if (!pictured.includes(text)) faults.push(`its picture does not say "${text}"`);
  for (const text of pictured)
    if (!said.includes(text)) faults.push(`its picture says "${text}", which its drawing does not`);
  const written = words(decoded(readText(picture.svg)));
  for (const text of noticeTexts(picture.notices)) {
    if (!written.includes(words(text))) faults.push(`its picture does not write "${text}"`);
  }
  return faults;
}

/** A text's words, one space apart: as it reads however its lines are wrapped. */
function words(text: string): string {
  return text
    .split(/\s+/)
    .filter((word) => word !== "")
    .join(" ");
}

/** How the suite draws a picture: the page's light mode, in English. */
const PICTURE = { title: "Drawn by the suite", theme: "light", locale: "en-US" } as const;

/**
 * A color saved for a series is the color it is drawn in (the chart's
 * color scale, which its marks and its legend take), or a notice says it
 * could not be used. Its marks' colors are read against that scale
 * (`read.ts`).
 */
function colorFaults(drawn: Drawn, stored: StoredSettings): string[] {
  const { drawing } = drawn;
  const saved = stored.seriesSettings;
  if (drawing.kind !== "chart" || saved === null || typeof saved !== "object") return [];
  if (Array.isArray(saved)) return [];
  const { map } = colorScaleOf(drawing.options);
  const said = noticeTexts(drawn.notices).join(" ");
  const faults: string[] = [];
  for (const series of drawing.series) {
    const own = saved[series.settingKey ?? series.key];
    const color =
      own !== null && typeof own === "object" && !Array.isArray(own) ? own.color : undefined;
    if (typeof color !== "string") continue;
    const shown = (map.get(series.key) ?? series.color).toLowerCase();
    if (shown !== color.toLowerCase() && !said.includes(`Color of ${series.label}`)) {
      faults.push(`${series.label} is drawn in ${shown}, not the ${color} saved for it`);
    }
  }
  return faults;
}

/** What a visualization that draws itself draws, which the suite does not read. */
export const ITSELF = "a drawing of its own";

/**
 * The kinds of data mark a drawing draws that the suite does not read
 * (`MARK_KINDS`); `ITSELF` for one that draws itself. Tiles, tables, and
 * pivots are read whole.
 */
function unreadMarks(drawn: Drawn): string[] {
  const { drawing } = drawn;
  if (drawing.kind === "element") return [ITSELF];
  if (drawing.kind !== "chart") return [];
  const annotations = new Set(drawing.annotations ?? []);
  return drawing.options.marks.flatMap((mark) => {
    const spec = specOf(mark);
    const id = typeof spec?.id === "string" ? spec.id : undefined;
    const kind = String(spec?.type);
    return (id !== undefined && annotations.has(id)) || MARKS_READ.has(kind) ? [] : [kind];
  });
}

/** What the suite found of a visualization over results: each fault with the setting that showed it. */
export interface Held {
  faults: { label: string; fault: string }[];
  /** Every setting tried. */
  tried: StoredSettings[];
  /** The visualization's own variations, over every result. */
  declared: StoredSettings[];
  /** The kinds of mark drawn that the suite does not read (`ITSELF` for a drawing of its own). */
  unread: Set<string>;
  /** Whether every setting worth trying was drawn over every result it is worth trying on. */
  whole: boolean;
}

/** A result to hold a visualization to, with settings of its own where it brings some. */
export interface SuiteResult extends Omit<PlannedResult, "settings"> {
  name: string;
  settings?: readonly StoredSettings[];
}

/**
 * A visualization held to the suite over the results it fits, with the
 * settings worth trying (`settingsToTry`), each over the results that
 * between them have every trait (`planned`): what each drawing shows wrong,
 * and every control no setting moves (`movedControls`, then `moveTheRest`).
 */
export function heldToSuite(
  implementation: VisualizationImplementation,
  id: string,
  results: readonly SuiteResult[],
  fits: (result: ResultSet, stats: ResultStats) => boolean,
): Held {
  const held: Held = { faults: [], tried: [], declared: [], unread: new Set(), whole: true };
  const moved = new Set<string>();
  // The column pickers a person sees over some result: one with no choice
  // to make there (`shownWhen`) cannot be moved, and is not held to.
  const pickers = controlsOf(implementation.panel).filter(
    ({ control }) => control.kind === "column",
  );
  const seenPickers = new Set<string>();
  const runs: Run[] = [];
  const hold = (label: string, faults: readonly string[]) => {
    for (const fault of faults) held.faults.push({ label, fault });
  };
  const worthTrying: (Omit<Run, "none" | "tried"> & PlannedResult)[] = [];
  /** The settings results bring of their own: each is drawn over its result. */
  const brought = new Map<ResultSet, readonly StoredSettings[]>();
  for (const { name, result, traits, settings: own = [] } of results) {
    const stats = resultStats(result);
    if (!fits(result, stats)) continue;
    let first: Drawn | undefined;
    try {
      first = drawWith(implementation, id, result, {}, staticContext(), stats);
      for (const kind of unreadMarks(first)) held.unread.add(kind);
    } catch {
      // Its failure is reported where it is tried.
    }
    const resolved = first?.settings as Record<string, unknown> | undefined;
    for (const { path, control } of pickers) {
      const context = {
        panel: implementation.panel,
        columns: result.columns,
        stats,
        stored: {},
        resolved: (key: string) => resolved?.[key],
      };
      if (resolved === undefined || shownWhen(control, context)) seenPickers.add(path);
    }
    const variations = implementation.variations?.(result.columns, stats) ?? [];
    held.declared.push(...variations);
    brought.set(result, own);
    const settings = settingsToTry(implementation, id, result, stats, first);
    worthTrying.push({ name, result, traits, stats, variations, settings });
  }
  planned(worthTrying).forEach((chosen, index) => {
    const { settings, traits: _, ...entry } = worthTrying[index] as (typeof worthTrying)[number];
    if (chosen.length < settings.length) held.whole = false;
    const { name, result, stats } = entry;
    let none: Seen | undefined;
    const run: Run = { ...entry, none: { faults: [] }, tried: [] };
    for (const settings of [...chosen, ...(brought.get(result) ?? [])]) {
      held.tried.push(settings);
      run.tried.push(settings);
      const seen = examine(implementation, id, result, settings, stats);
      // The first tried is none: what each other setting moves is seen against it.
      none ??= seen;
      run.none = none;
      for (const path of movedControls(implementation.panel, { result, settings, seen, none })) {
        moved.add(path);
      }
      hold(labelOf(name, settings), seen.faults);
    }
    runs.push(run);
  });
  // Controls left where they were are moved apart from the rest.
  for (const path of moveTheRest(implementation, id, runs, moved, hold)) moved.add(path);
  const unseen = pickers.map(({ path }) => path).filter((path) => !seenPickers.has(path));
  hold(
    id,
    unmovedControls(implementation.panel, [...moved, ...unseen]).map((path) => unmovedFault(path)),
  );
  return held;
}

/** The suite's words for a control no setting moves. */
export function unmovedFault(path: string): string {
  return `“${path}” is moved by no setting`;
}

/**
 * The examples the registry's visualizations bring (`example`), each with
 * its visualization's id, loaded once per registry. The suite keeps its
 * own results besides (the fixtures, and the cross of what can go wrong:
 * missing values, negative and zero ones, a group on two rows, a period
 * with no rows, rows cut short), which the examples do not cover.
 */
function examplesOf(
  registry: VisualizationRegistry,
): Promise<{ id: string; result: ResultSet; settings?: StoredSettings | undefined }[]> {
  let loading = EXAMPLES.get(registry);
  if (loading === undefined) {
    loading = Promise.all(
      registry.list().map(async (definition) => {
        const example = await definition.example?.();
        return example === undefined ? [] : [{ id: definition.id, ...example }];
      }),
    ).then((each) => each.flat());
    EXAMPLES.set(registry, loading);
  }
  return loading;
}

/**
 * Results to hold a visualization to, each once: two that hold the same
 * columns and values draw the same, and most examples are fixtures too. One
 * that brings settings of its own is kept for them.
 */
function eachOnce<R extends { result: ResultSet; settings?: readonly StoredSettings[] }>(
  results: readonly R[],
): R[] {
  const held = new Set<string>();
  return results.filter(({ result, settings = [] }) => {
    const { runId: _, ...own } = result;
    const key = JSON.stringify(own);
    if (held.has(key) && settings.length === 0) return false;
    held.add(key);
    return true;
  });
}

const EXAMPLES = new WeakMap<
  VisualizationRegistry,
  Promise<{ id: string; result: ResultSet; settings?: StoredSettings | undefined }[]>
>();

/**
 * The files the built-in visualizations are held to the suite in
 * (`accounting*.test.ts`), so test workers share the run: part `n` holds
 * every `PARTS`-th visualization of the registry from the `n`th, so the
 * charts that take longest, which the registry lists together, fall in
 * parts apart, and one added falls in a part with no list to edit.
 */
export const PARTS = 8;

/** Describes the suite every visualization of a registry is held to (`SuiteOptions`). */
export function describeEveryVisualization(
  registry: VisualizationRegistry,
  options: SuiteOptions = {},
): void {
  const { only } = options;
  const named = options.unread ?? {};
  const known = options.known ?? (only === undefined ? KNOWN : []);
  const { part } = options;
  const definitions = registry
    .list()
    .filter(
      (definition, index) =>
        (only === undefined || only.includes(definition.id)) &&
        (part === undefined || index % PARTS === part),
    );
  const results = [...fixtureResults(), ...crossResults()];

  describe("every visualization, over every result it fits, with every setting worth trying", () => {
    it("has results to draw", () => {
      expect(fixtureResults().length).toBeGreaterThan(20);
      expect(crossResults().length).toBeGreaterThan(100);
    });

    for (const definition of definitions) {
      it(`${definition.id} draws every row or counts it, and draws what the numbers are`, async () => {
        const implementation = await definition.load();
        const own = known.filter((entry) => entry.visualizations.includes(definition.id));
        const shown = new Set<KnownFault>();
        // Its own example with the settings it was given; every other's as a result.
        const examples = (await examplesOf(registry)).map((example) => ({
          name: `the example of ${example.id}`,
          result: example.result,
          settings:
            example.id === definition.id && example.settings !== undefined
              ? [example.settings]
              : [],
        }));
        const held = heldToSuite(
          implementation,
          definition.id,
          eachOnce([...results, ...examples]),
          (result, stats) => definition.suitability(result.columns, stats).fits,
        );
        const failures: string[] = [];
        for (const { label, fault } of held.faults) {
          const entry = own.find((one) => knows(one, label, fault));
          if (entry === undefined) failures.push(`${label}: ${fault}`);
          else shown.add(entry);
        }
        const { tried, declared, unread } = held;
        const { panel } = implementation;
        expect(failures).toEqual([]);
        // A known fault nothing shows any more is mended: take it out of the list. Where only
        // some drawings are made, its example tells (`known.test.ts`).
        if (held.whole) {
          expect(
            own.filter((entry) => !shown.has(entry)).map((entry) => entry.name),
            "known faults no drawing shows",
          ).toEqual([]);
        }
        // Every control a person can set is moved, and changes the drawing as
        // its value says (above); numbers and bands by its variations.
        expect(untriedControls(panel, tried), "controls of the panel no setting sets").toEqual([]);
        const ranged = controlsOf(panel).flatMap(({ path, control }) =>
          control.kind === "number" || control.kind === "bands" ? [path] : [],
        );
        const unset = untriedControls(
          { sections: [{ title: "", controls: panel.sections.flatMap((one) => one.controls) }] },
          declared,
        ).filter((path) => ranged.includes(path));
        expect(unset, "numbers and bands of the panel no variation sets").toEqual([]);
        // Each kind of mark it draws is read, or registered with why not; a
        // drawing of its own is named with why, and only such a one.
        for (const kind of unread) {
          if (kind === ITSELF) {
            expect(named[definition.id], "it draws itself, and is not named").toBeTypeOf("string");
          } else {
            expect(
              MARK_KINDS[kind],
              `a ${kind} mark is drawn, which the suite neither reads nor says why not`,
            ).toBeTypeOf("string");
          }
        }
        if (!unread.has(ITSELF)) {
          expect(
            named[definition.id],
            "named as drawing itself, yet it draws marks",
          ).toBeUndefined();
        }
      });
    }

    if (only === undefined) {
      it("says nothing the table of notices does not hold", () => {
        // Each is read in `notices.ts` before it ships.
        const known = new Set(NOTICES.map((entry) => entry.source));
        expect([...said].filter((source) => !known.has(source))).toEqual([]);
        expect(said.size).toBeGreaterThan(part === undefined ? 20 : 0);
      });
    }

    // One part draws them for the whole suite.
    if (only === undefined && (part === undefined || part === 0)) {
      it("draws every result as its automatic choice", async () => {
        const failures: string[] = [];
        for (const { name, result } of results) {
          const stats = resultStats(result);
          const type = registry.automatic(result.columns, stats) ?? "";
          try {
            const drawn = drawWith(
              await registry.load(type),
              type,
              result,
              {},
              staticContext(),
              stats,
            );
            render(drawn.drawing, result, drawn.settings);
          } catch (error) {
            failures.push(
              `${name} as ${type}: ${error instanceof Error ? error.message : String(error)}`,
            );
          }
        }
        expect(failures).toEqual([]);
      });
    }
  });

  describe("every visualization, saved for a result its query no longer gives", () => {
    for (const definition of definitions) {
      it(`${definition.id} is never drawn with another column than it was saved with`, async () => {
        const implementation = await definition.load();
        const pickers = implementation.panel.sections.flatMap((section) =>
          section.controls.filter((control): control is ColumnControl => control.kind === "column"),
        );
        const failures: string[] = [];
        let checked = 0;
        for (const { name, result } of [...fixtureResults(), ...crossBases()]) {
          const stats = resultStats(result);
          if (!definition.suitability(result.columns, stats).fits) continue;
          let first: Drawn;
          try {
            first = drawWith(implementation, definition.id, result, {}, staticContext(), stats);
          } catch {
            // Its failure is reported by the suite above.
            continue;
          }
          const saved = savedWithEveryColumn(implementation.panel, pickers, first);
          for (const column of result.columns) {
            const chosen = pickers.some((picker) => {
              const value = saved[picker.key];
              return value === column.name || (Array.isArray(value) && value.includes(column.name));
            });
            if (!chosen) continue;
            checked++;
            const next = renamed(result, column.name);
            let drawn: Drawn | undefined;
            let refused: unknown;
            try {
              drawn = drawWith(implementation, definition.id, next, saved, staticContext());
            } catch (error) {
              refused = error;
            }
            if (drawn) {
              const own = drawn.issues.filter((issue) => issue.column === column.name);
              if (
                !own.some((issue) => issue.reason === "dropped") ||
                own.some((issue) => issue.reason !== "dropped")
              ) {
                failures.push(`${name}, ${column.name} gone: drawn with another in its place`);
              }
              if (readText(render(drawn.drawing, next, drawn.settings)).includes(SAVED_TITLE)) {
                failures.push(`${name}, ${column.name} gone: drawn under its saved title`);
              }
            } else if (!staleSettings(refused)?.some((entry) => entry.column === column.name)) {
              failures.push(
                `${name}, ${column.name} gone: refused without naming it (${String(refused)})`,
              );
            }
          }
        }
        if (pickers.length > 0) {
          expect(checked, "no result it fits has a column chosen").toBeGreaterThan(0);
        }
        expect(failures).toEqual([]);
      });
    }
  });
}

const SAVED_TITLE = "Saved title";

/**
 * Settings saved as a visualization draws now: every column it chose, a
 * title for each where its picker owns one, any other setting it owns as it
 * is drawn, and a name for each series it draws.
 */
function savedWithEveryColumn(
  panel: SettingsPanel,
  pickers: readonly ColumnControl[],
  drawn: Drawn,
): Record<string, Json> {
  const settings = drawn.settings as Record<string, unknown>;
  const perSeries = new Set(
    panel.sections.flatMap((section) =>
      section.controls.flatMap((control) => (control.kind === "per-series" ? [control.key] : [])),
    ),
  );
  const texts = new Set(
    panel.sections.flatMap((section) =>
      section.controls.flatMap((control) => (control.kind === "text" ? [control.key] : [])),
    ),
  );
  const series = drawn.drawing.kind === "chart" ? drawn.drawing.series : [];
  const named = Object.fromEntries(
    series.map((entry) => [entry.settingKey ?? entry.key, { title: SAVED_TITLE }]),
  );
  const saved: Record<string, Json> = {};
  for (const key of perSeries) if (series.length > 0) saved[key] = named;
  for (const picker of pickers) {
    const value = settings[picker.key];
    if (typeof value === "string" || (Array.isArray(value) && value.length > 0)) {
      saved[picker.key] = value as Json;
      for (const key of picker.owns ?? []) {
        if (perSeries.has(key)) continue;
        saved[key] = texts.has(key) ? SAVED_TITLE : (settings[key] as Json);
      }
    }
  }
  return saved;
}

/** A result with one column renamed: the column it had is gone. */
function renamed(result: ResultSet, column: string): ResultSet {
  return {
    ...result,
    runId: `${result.runId}-renamed`,
    columns: result.columns.map((entry) =>
      entry.name === column ? { ...entry, name: `${column}_now`, displayName: "Now" } : entry,
    ),
  };
}
