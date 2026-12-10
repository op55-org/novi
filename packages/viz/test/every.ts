import type { Json, ResultSet } from "@novi/core";
import { describe, expect, it } from "vitest";
import {
  accepts,
  type ColumnControl,
  type Drawn,
  drawingToSVG,
  drawsAsImage,
  drawWith,
  family,
  fieldKind,
  isAdditive,
  noticeTexts,
  type PanelControl,
  type ResultStats,
  resultStats,
  type SettingsPanel,
  type StoredSettings,
  staleSettings,
  type VisualizationImplementation,
  type VisualizationRegistry,
} from "../src/index.ts";
import { account, PRIVATE_KEY, readText, specOf } from "./accounting.ts";
import { crossBases, crossResults } from "./cross.ts";
import { fixtureResults, render, staticContext } from "./helpers.ts";
import { KNOWN, type KnownFault } from "./known.ts";
import { NOTICES } from "./notices.ts";
import { drawingFaults, MARKS_READ } from "./read.ts";
import { roleFaults } from "./roles.ts";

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
 * Its marks are read from its drawing, or it is named in `unread` with why
 * they cannot be; every control of its panel, those set for each series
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
   * The visualizations whose marks the suite cannot read from their
   * drawing, each with why; the built-in ones' are `UNREAD`.
   */
  unread?: Readonly<Record<string, string>>;
  /**
   * Faults found and not mended yet, each named with why (`KNOWN` for the
   * built-in ones): left out of a visualization's failures, and a failure
   * themselves once nothing drawn shows them.
   */
  known?: readonly KnownFault[];
}

/**
 * The built-in visualizations whose marks the suite does not read from
 * their drawing, and why. Their rows are still accounted for by Herceg's
 * rules of what each mark places (`account`), and their values held by
 * what each mark hands Herceg, digit for digit (`prepared.ts`): a cell's
 * color, a box's values, a flow's amount, a spoke's value, and a point's
 * place and size are the result's, though their pixels are not read.
 */
export const UNREAD: Readonly<Record<string, string>> = {
  heatmap: "Herceg draws a heatmap's cells as one raster image in its SVG.",
  boxplot:
    "A box stands for its rows' quartiles, which Herceg computes; reading them back needs its method of quartiles.",
  sankey: "A flow is a band between nodes whose width the reader does not yet measure.",
  radar: "A radar's points lie on spokes about a center the reader does not yet find.",
  map: "Points stand on a projection of the earth the reader does not invert.",
};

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
      if (value !== null && value !== undefined && !(Array.isArray(value) && value.length === 0)) {
        continue;
      }
      const offered = result.columns.filter((one) =>
        accepts(picker.accepts, {
          role: one.role,
          family: family(one),
          semanticType: one.semanticType,
          additive: isAdditive(one),
        }),
      );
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
          Object.fromEntries(series.map((entry, index) => [entry.key, own(index)]));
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
      }
    }
  }
  if (first !== undefined && depth === 0) made.push(savedWithEveryColumn(panel, pickers, first));
  return made;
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
  const failures: string[] = [];
  let drawn: Drawn;
  try {
    drawn = drawWith(implementation, id, result, settings, staticContext(), stats);
    const shown = readText(render(drawn.drawing, result, drawn.settings));
    if (PRIVATE_KEY.test(shown)) failures.push("a key is written as text");
  } catch (error) {
    for (const entry of staleSettings(error) ?? [])
      said.add(entry.reason === "gone" ? GONE : UNFIT);
    return [error instanceof Error ? error.message : String(error)];
  }
  for (const notice of drawn.notices) {
    for (const one of [notice, ...(notice.each ?? [])]) said.add(one.source);
  }
  for (const issue of drawn.issues) said.add(issue.source ?? issue.message);
  // What changes the reading is said in the export, in the notices' words.
  if (drawsAsImage(drawn.drawing)) {
    const exported = readText(drawingToSVG(drawn, result, staticContext()));
    for (const text of noticeTexts(drawn.notices)) {
      if (!exported.includes(text)) failures.push(`its export does not say "${text}"`);
    }
  }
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
  failures.push(...drawingFaults(drawing, result, settings, drawn.settings));
  return failures;
}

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
  const scale = drawing.options.scales?.color;
  const map: Record<string, unknown> = scale && "map" in scale && scale.map ? scale.map : {};
  const said = noticeTexts(drawn.notices).join(" ");
  const faults: string[] = [];
  for (const series of drawing.series) {
    const own = saved[series.key];
    const color =
      own !== null && typeof own === "object" && !Array.isArray(own) ? own.color : undefined;
    if (typeof color !== "string") continue;
    const shown = String(map[series.key] ?? series.color).toLowerCase();
    if (shown !== color.toLowerCase() && !said.includes(`Color of ${series.label}`)) {
      faults.push(`${series.label} is drawn in ${shown}, not the ${color} saved for it`);
    }
  }
  return faults;
}

/** Whether the suite reads a drawing's marks: tiles, tables, pivots, and charts of marks it reads. */
function marksRead(drawn: Drawn): boolean {
  const { drawing } = drawn;
  if (drawing.kind === "element") return false;
  if (drawing.kind !== "chart") return true;
  const annotations = new Set(drawing.annotations ?? []);
  return drawing.options.marks.every((mark) => {
    const spec = specOf(mark);
    const id = typeof spec?.id === "string" ? spec.id : undefined;
    return (id !== undefined && annotations.has(id)) || MARKS_READ.has(String(spec?.type));
  });
}

export function describeEveryVisualization(
  registry: VisualizationRegistry,
  options: SuiteOptions = {},
): void {
  const { only } = options;
  const unread = options.unread ?? UNREAD;
  const known = options.known ?? (only === undefined ? KNOWN : []);
  const definitions = registry
    .list()
    .filter((definition) => only === undefined || only.includes(definition.id));
  const results = [...fixtureResults(), ...crossResults()];

  describe("every visualization, over every result it fits, with every setting worth trying", () => {
    it("has results to draw", () => {
      expect(fixtureResults().length).toBeGreaterThan(20);
      expect(crossResults().length).toBeGreaterThan(100);
    });

    for (const definition of definitions) {
      it(`${definition.id} draws every row or counts it, and draws what the numbers are`, async () => {
        const implementation = await definition.load();
        const failures: string[] = [];
        const tried: StoredSettings[] = [];
        const declared: StoredSettings[] = [];
        const own = known.filter((entry) => entry.visualizations.includes(definition.id));
        const shown = new Set<KnownFault>();
        let read = true;
        for (const { name, result } of results) {
          const stats = resultStats(result);
          if (!definition.suitability(result.columns, stats).fits) continue;
          let first: Drawn | undefined;
          try {
            first = drawWith(implementation, definition.id, result, {}, staticContext(), stats);
            read &&= marksRead(first);
          } catch {
            // Its failure is reported below.
          }
          declared.push(...(implementation.variations?.(result.columns, stats) ?? []));
          for (const settings of settingsToTry(
            implementation,
            definition.id,
            result,
            stats,
            first,
          )) {
            tried.push(settings);
            const label =
              Object.keys(settings).length === 0 ? name : `${name} ${JSON.stringify(settings)}`;
            for (const fault of faultsOf(implementation, definition.id, result, settings, stats)) {
              const entry = own.find((one) => one.fault.test(fault));
              if (entry === undefined) failures.push(`${label}: ${fault}`);
              else shown.add(entry);
            }
          }
        }
        expect(failures).toEqual([]);
        // A known fault nothing shows any more is mended: take it out of the list.
        expect(
          own.filter((entry) => !shown.has(entry)).map((entry) => entry.name),
          "known faults no drawing shows",
        ).toEqual([]);
        // Every control a person can set is tried; numbers and bands by its variations.
        const { panel } = implementation;
        expect(untriedControls(panel, tried), "controls of the panel no setting sets").toEqual([]);
        const ranged = controlsOf(panel).flatMap(({ path, control }) =>
          control.kind === "number" || control.kind === "bands" ? [path] : [],
        );
        const unset = untriedControls(
          { sections: [{ title: "", controls: panel.sections.flatMap((one) => one.controls) }] },
          declared,
        ).filter((path) => ranged.includes(path));
        expect(unset, "numbers and bands of the panel no variation sets").toEqual([]);
        // Its marks are read, or it is named with why not; never named once they are.
        if (read) {
          expect(unread[definition.id], "named as unread, yet its marks are read").toBeUndefined();
        } else {
          expect(unread[definition.id], "its marks are not read, and it is not named").toBeTypeOf(
            "string",
          );
        }
      }, 300_000);
    }

    if (only === undefined) {
      it("says nothing the table of notices does not hold", () => {
        // Each is read in `notices.ts` before it ships.
        const known = new Set(NOTICES.map((entry) => entry.source));
        expect([...said].filter((source) => !known.has(source))).toEqual([]);
        expect(said.size).toBeGreaterThan(20);
      });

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
 * title for each where its picker owns one, and a name for each series it
 * draws.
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
  const series = drawn.drawing.kind === "chart" ? drawn.drawing.series : [];
  const named = Object.fromEntries(series.map((entry) => [entry.key, { title: SAVED_TITLE }]));
  const saved: Record<string, Json> = {};
  for (const key of perSeries) if (series.length > 0) saved[key] = named;
  for (const picker of pickers) {
    const value = settings[picker.key];
    if (typeof value === "string" || (Array.isArray(value) && value.length > 0)) {
      saved[picker.key] = value as Json;
      for (const key of picker.owns ?? []) if (!perSeries.has(key)) saved[key] = SAVED_TITLE;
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
