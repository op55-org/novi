import type { Json, ResultSet } from "@novi/core";
import { describe, expect, it } from "vitest";
import {
  type ColumnControl,
  type Drawn,
  drawWith,
  resultStats,
  staleSettings,
  type VisualizationRegistry,
} from "../src/index.ts";
import { account, drawnFaults, PRIVATE_KEY, readText } from "./accounting.ts";
import { crossBases, crossResults } from "./cross.ts";
import { fixtureResults, render, staticContext } from "./helpers.ts";

/**
 * The suite every visualization of a registry is held to, without a test
 * of its own. Over every fixture and every result of the cross
 * (`cross.ts`) it says it fits, each visualization:
 *
 * - draws, as Herceg's static renderer (or its own `toSVG`) accepts;
 * - draws every row, or counts it as not drawn (`account`);
 * - draws what the numbers are, read from the SVG Herceg draws
 *   (`drawnFaults`);
 * - writes no key, such as `EMPTY`, as text.
 *
 * Saved with every column it chose, and a title written for each, then
 * drawn where one of those columns is gone, it is refused naming the
 * column, or drawn without it where it was one of a list that keeps the
 * rest: never with another column in its place, or under the title
 * written for the one that is gone.
 *
 * And every result draws as its automatic choice. `ids` limits the suite
 * to some of the registry's visualizations.
 */
export function describeEveryVisualization(
  registry: VisualizationRegistry,
  ids?: readonly string[],
): void {
  const definitions = registry
    .list()
    .filter((definition) => ids === undefined || ids.includes(definition.id));
  const results = [...fixtureResults(), ...crossResults()];

  describe("every visualization, over every result it fits", () => {
    it("has results to draw", () => {
      expect(fixtureResults().length).toBeGreaterThan(20);
      expect(crossResults().length).toBeGreaterThan(100);
    });

    for (const definition of definitions) {
      it(`${definition.id} draws every row or counts it, and draws what the numbers are`, async () => {
        const implementation = await definition.load();
        const failures: string[] = [];
        for (const { name, result } of results) {
          const stats = resultStats(result);
          if (!definition.suitability(result.columns, stats).fits) continue;
          let drawn: Drawn;
          try {
            drawn = drawWith(implementation, definition.id, result, {}, staticContext(), stats);
            const shown = readText(render(drawn.drawing, result, drawn.settings));
            if (PRIVATE_KEY.test(shown)) failures.push(`${name}: a key is written as text`);
          } catch (error) {
            failures.push(`${name}: ${error instanceof Error ? error.message : String(error)}`);
            continue;
          }
          const { drawing } = drawn;
          if (drawing.truncated !== result.truncated) failures.push(`${name}: cut short unsaid`);
          const { rows, shown } = account(drawing, result);
          for (const mark of shown) {
            if (mark.rows + mark.left !== rows) {
              failures.push(
                `${name}: ${mark.mark} shows ${mark.rows} of ${rows} rows; the issues count ${mark.left}`,
              );
            }
          }
          for (const fault of drawnFaults(drawing, result)) failures.push(`${name}: ${fault}`);
        }
        expect(failures).toEqual([]);
      });
    }

    if (ids === undefined) {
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
          const saved = savedWithEveryColumn(
            pickers,
            implementation.resolve(result.columns, stats, {}),
          );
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

/** Settings saved as a visualization draws now: every column it chose, and a title for each. */
function savedWithEveryColumn(
  pickers: readonly ColumnControl[],
  resolved: { settings: unknown },
): Record<string, Json> {
  const settings = resolved.settings as Record<string, unknown>;
  const saved: Record<string, Json> = {};
  for (const picker of pickers) {
    const value = settings[picker.key];
    if (typeof value === "string" || (Array.isArray(value) && value.length > 0)) {
      saved[picker.key] = value as Json;
      for (const title of picker.titles ?? []) saved[title] = SAVED_TITLE;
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
