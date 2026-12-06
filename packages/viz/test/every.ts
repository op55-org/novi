import type { Json, ResultSet } from "@novi/core";
import { describe, expect, it } from "vitest";
import {
  type ColumnControl,
  type Drawn,
  drawingToSVG,
  drawsAsImage,
  drawWith,
  noticeTexts,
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
import { NOTICES } from "./notices.ts";
import { drawingFaults, MARKS_READ } from "./read.ts";

/** Said where a column a picker chose is gone, or cannot be used there. */
const GONE = "{setting}: “{column}” is no longer in the results.";
const UNFIT = "{setting}: {column} can no longer be used there.";

/** Everything the drawings the suite made said, by its English text. */
const said = new Set<string>();

/**
 * The suite every visualization of a registry is held to, without a test
 * of its own. Over every fixture and every result of the cross
 * (`cross.ts`) it says it fits, drawn with no settings, with each option of
 * its panel's choices and toggles, and with each setting it declares worth
 * trying (`variations`), each visualization:
 *
 * - draws, as Herceg's static renderer (or its own `toSVG`) accepts: no
 *   setting a person can choose makes it throw, or refuse a result it fits;
 * - draws every row, or counts it as not drawn (`account`);
 * - draws what the numbers are, read from what Herceg draws against the
 *   result's values (`read.ts`), and no mark it does not declare;
 * - writes no key, such as `EMPTY`, as text.
 *
 * Its marks are read from its drawing, or it is named in `unread` with why
 * they cannot be; every number of its panel is among its variations.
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
}

/**
 * The built-in visualizations whose marks the suite does not read from
 * their drawing, and why. Their rows are still accounted for by Herceg's
 * rules of what each mark places (`account`).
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

/** Every setting a result is drawn with: none, the panel's, and those the visualization declares. */
export function settingsToTry(
  implementation: VisualizationImplementation,
  result: ResultSet,
  stats: ResultStats,
): StoredSettings[] {
  return [
    {},
    ...panelVariations(implementation),
    ...(implementation.variations?.(result.columns, stats) ?? []),
  ];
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
  failures.push(...drawingFaults(drawing, result));
  return failures;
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
        const numbers = new Set<string>();
        let read = true;
        for (const { name, result } of results) {
          const stats = resultStats(result);
          if (!definition.suitability(result.columns, stats).fits) continue;
          for (const settings of settingsToTry(implementation, result, stats)) {
            for (const key of Object.keys(settings)) numbers.add(key);
            const label =
              Object.keys(settings).length === 0 ? name : `${name} ${JSON.stringify(settings)}`;
            for (const fault of faultsOf(implementation, definition.id, result, settings, stats)) {
              failures.push(`${label}: ${fault}`);
            }
          }
          try {
            read &&= marksRead(
              drawWith(implementation, definition.id, result, {}, staticContext(), stats),
            );
          } catch {
            // Its failure is reported above.
          }
        }
        expect(failures).toEqual([]);
        // Every number a person can set is tried.
        const unset = implementation.panel.sections.flatMap((section) =>
          section.controls.flatMap((control) =>
            control.kind === "number" && !numbers.has(control.key) ? [control.key] : [],
          ),
        );
        expect(unset, "numbers of the panel no variation sets").toEqual([]);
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
