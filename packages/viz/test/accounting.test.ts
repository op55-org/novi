import type { Json, ResultSet } from "@novi/core";
import { describe, expect, it } from "vitest";
import {
  type ColumnControl,
  type Drawn,
  drawWith,
  resultStats,
  staleSettings,
} from "../src/index.ts";
import { account, drawnFaults, PRIVATE_KEY, readText } from "./accounting.ts";
import { crossBases, crossResults } from "./cross.ts";
import { fixtureResults } from "./fits.test.ts";
import { registry, render, staticContext } from "./helpers.ts";

/**
 * Every registered visualization, over every result of the fixtures and
 * of the cross (`cross.ts`) it says it fits: it draws; every row is drawn
 * or counted as not drawn; and what Herceg draws is what the numbers are
 * (`drawnFaults`). A visualization registered later is held to the same
 * without a test of its own.
 */

const results = [...fixtureResults(), ...crossResults()];

describe("every visualization, over every result it fits", () => {
  for (const definition of registry.list()) {
    it(`${definition.id} draws every row or counts it, and draws what the numbers are`, async () => {
      const implementation = await definition.load();
      const failures: string[] = [];
      for (const { name, result } of results) {
        const stats = resultStats(result);
        if (!definition.suitability(result.columns, stats).fits) continue;
        let drawing: ReturnType<typeof drawWith>["drawing"];
        try {
          const drawn = drawWith(implementation, definition.id, result, {}, staticContext(), stats);
          drawing = drawn.drawing;
          const shown = readText(render(drawing, result, drawn.settings));
          if (PRIVATE_KEY.test(shown)) failures.push(`${name}: a key is written as text`);
        } catch (error) {
          failures.push(`${name}: ${error instanceof Error ? error.message : String(error)}`);
          continue;
        }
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

  it("draws every result as its automatic choice", async () => {
    const failures: string[] = [];
    for (const { name, result } of results) {
      const stats = resultStats(result);
      const type = registry.automatic(result.columns, stats) ?? "";
      try {
        drawWith(await registry.load(type), type, result, {}, staticContext(), stats);
      } catch (error) {
        failures.push(
          `${name} as ${type}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    expect(failures).toEqual([]);
  });
});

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

describe("every visualization, saved for a result its query no longer gives", () => {
  for (const definition of registry.list()) {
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
        // Saved as drawn now: every column chosen, and a title for each.
        const resolved = implementation.resolve(result.columns, stats, {}).settings as Record<
          string,
          unknown
        >;
        const saved: Record<string, Json> = {};
        for (const picker of pickers) {
          const value = resolved[picker.key];
          if (typeof value === "string" || (Array.isArray(value) && value.length > 0)) {
            saved[picker.key] = value as Json;
            for (const title of picker.titles ?? []) saved[title] = "Saved title";
          }
        }
        for (const column of result.columns) {
          const chosen = pickers.some((picker) => {
            const value = saved[picker.key];
            return value === column.name || (Array.isArray(value) && value.includes(column.name));
          });
          if (!chosen) continue;
          checked++;
          // The column is gone. Either the drawing is refused, naming it,
          // or it is drawn without it, where it was one of a list that keeps
          // the rest; never with another column in its place.
          const next = renamed(result, column.name);
          let drawn: Drawn | undefined;
          let refused: unknown;
          try {
            drawn = drawWith(implementation, definition.id, next, saved, staticContext());
          } catch (error) {
            refused = error;
          }
          if (drawn) {
            const dropped = drawn.issues.some(
              (issue) => issue.column === column.name && issue.reason === "dropped",
            );
            const gone = drawn.issues.filter(
              (issue) => issue.column === column.name && issue.reason !== "dropped",
            );
            if (!dropped || gone.length > 0) {
              failures.push(`${name}, ${column.name} gone: drawn with another in its place`);
            }
            const texts = readText(render(drawn.drawing, next, drawn.settings));
            if (texts.includes("Saved title")) {
              failures.push(`${name}, ${column.name} gone: drawn under its saved title`);
            }
          } else if (!staleSettings(refused)?.some((entry) => entry.column === column.name)) {
            failures.push(
              `${name}, ${column.name} gone: refused without naming it (${String(refused)})`,
            );
          }
        }
      }
      if (pickers.length > 0)
        expect(checked, "no result it fits has a column chosen").toBeGreaterThan(0);
      expect(failures).toEqual([]);
    });
  }
});
