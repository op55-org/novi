import type { ResultSet } from "@novi/core";
import { describe, expect, it } from "vitest";
import * as fixtures from "../src/fixtures.ts";
import {
  type Drawn,
  drawWith,
  resolveSettings,
  resultStats,
  type StoredSettings,
  staleSettings,
  type VisualizationDefinition,
  type VizContext,
} from "../src/index.ts";
import { account, drawnOrUnsupported, readText, variants, writesKey } from "./accounting.ts";
import { interactiveContext, render, staticContext } from "./helpers.ts";
import { isKnown } from "./known.ts";
import { drawingFaults } from "./read.ts";

/**
 * The tests every visualization passes, built in or not: it fits the
 * result it is for and says why it does not fit another; it resolves
 * complete settings from none, keeps stored ones that make sense, and
 * drops a column the result no longer has; it draws, as Herceg (or its
 * own renderer) accepts, in the page's colors and in an export's; and it
 * draws every row of its result or says how many it does not and why,
 * over the result with missing, negative, and zero values in each column
 * in turn, and cut to one row (`accounting.ts`). Each visualization's test
 * file calls `describeVisualization` with its case.
 */

/** A column name no fixture has: a setting naming it is stale. */
export const GONE = "gone_column";

/** A result with no numbers at all: only names. */
export const namesOnly = () =>
  fixtures.makeResult(
    [{ name: "status", displayName: "Status", baseType: "string", kind: "raw" }],
    [["Paid"], ["Pending"], ["Shipped"]],
  );

/** What a visualization is tested with. */
export interface VisualizationCase {
  /** A result the visualization fits. */
  fits: () => ResultSet;
  /** A result it does not fit, and words of the reason it gives; none for one that shows anything. */
  misfits?: { result: () => ResultSet; reason: RegExp };
  /** Settings a person chose for the fitting result. */
  stored: StoredSettings;
  /** What the stored settings resolve to, in part. */
  resolvesTo: Record<string, unknown>;
  /** A setting naming a column the result no longer has (`GONE`). */
  gone: StoredSettings;
}

/** Runs the tests every visualization passes on `definition`, with its case. */
export function describeVisualization(
  definition: VisualizationDefinition,
  testCase: VisualizationCase,
): void {
  const id = definition.id;
  const draw = async (
    result: ResultSet,
    settings: StoredSettings,
    context: VizContext = staticContext(),
  ): Promise<Drawn> => drawWith(await definition.load(), id, result, settings, context);

  describe(id, () => {
    it("fits the result it is for", () => {
      const result = testCase.fits();
      const suitability = definition.suitability(result.columns, resultStats(result));
      expect(suitability.fits).toBe(true);
      if (suitability.fits) {
        expect(suitability.score).toBeGreaterThan(0);
        expect(suitability.score).toBeLessThanOrEqual(1);
      }
    });

    if (testCase.misfits) {
      const { result: make, reason } = testCase.misfits;
      it("says why it does not fit another", () => {
        const result = make();
        const suitability = definition.suitability(result.columns, resultStats(result));
        expect(suitability).toEqual({ fits: false, reason: expect.stringMatching(reason) });
      });
    }

    it("resolves complete settings from none, without issues", async () => {
      const result = testCase.fits();
      const implementation = await definition.load();
      const resolved = implementation.resolve(result.columns, resultStats(result), {});
      expect(resolved.issues).toEqual([]);
      // Every setting has a value: nothing is left to the build to guess.
      for (const [key, value] of Object.entries(resolved.settings as Record<string, unknown>)) {
        expect(value, key).not.toBeUndefined();
      }
    });

    it("keeps stored settings that still make sense", async () => {
      const result = testCase.fits();
      const implementation = await definition.load();
      const resolved = implementation.resolve(result.columns, resultStats(result), testCase.stored);
      expect(resolved.issues).toEqual([]);
      expect(resolved.settings).toMatchObject(testCase.resolvesTo);
    });

    it("drops and reports a stored column the result no longer has, named as the panel names it", async () => {
      const result = testCase.fits();
      const implementation = await definition.load();
      const resolved = resolveSettings(
        implementation,
        result.columns,
        resultStats(result),
        testCase.gone,
      );
      const labels = implementation.panel.sections.flatMap((section) =>
        section.controls.map((control) => control.label),
      );
      expect(resolved.issues).toContainEqual({
        key: expect.any(String),
        column: GONE,
        reason: expect.stringMatching(/^(gone|dropped)$/),
        message: expect.stringMatching(
          new RegExp(`^(${labels.join("|")}): “${GONE}” is no longer in the results\\.$`),
        ),
        source: "{setting}: “{column}” is no longer in the results.",
      });
      expect(JSON.stringify(resolved.settings)).not.toContain(GONE);
    });

    it("is not drawn as something it was not saved as: a column chosen for a part of it is gone", async () => {
      const result = testCase.fits();
      const implementation = await definition.load();
      const resolved = implementation.resolve(result.columns, resultStats(result), testCase.gone);
      const gone = resolved.issues.filter((issue) => issue.column === GONE);
      if (gone.every((issue) => issue.reason === "dropped")) {
        // A list that keeps the rest (a table's columns) draws without it.
        const drawn = await draw(result, testCase.gone);
        expect(drawn.changed.filter((issue) => issue.column === GONE)).toEqual([]);
        return;
      }
      const refused = await draw(result, testCase.gone).then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(staleSettings(refused)).toContainEqual(
        expect.objectContaining({ column: GONE, reason: "gone" }),
      );
      expect(refused).toMatchObject({ message: expect.stringContaining(`“${GONE}”`) });
    });

    it("draws with its defaults and with stored settings, as Herceg accepts them", async () => {
      const result = testCase.fits();
      for (const settings of [{}, testCase.stored]) {
        const drawn = await draw(result, settings);
        expect(drawn.type).toBe(id);
        const shown = render(drawn.drawing, result, drawn.settings);
        if (drawn.drawing.kind === "chart") expect(shown).toMatch(/^<svg/);
        else expect(shown.length).toBeGreaterThan(0);
      }
    });

    it("draws every row of its result, or says how many it does not and why", async () => {
      const implementation = await definition.load();
      const failures: string[] = [];
      for (const { name, result } of variants(testCase.fits())) {
        const stats = resultStats(result);
        if (!definition.suitability(result.columns, stats).fits) continue;
        // A visualization may say it cannot draw a result this way; the
        // page shows that, with why.
        const drawn = await drawnOrUnsupported(async () =>
          drawWith(implementation, id, result, {}, staticContext(), stats),
        );
        if (drawn === undefined) continue;
        // Herceg (or the renderer) draws what it is given, and no key of
        // the empty group or the "Other" slice reaches the page as text.
        const shown = readText(render(drawn.drawing, result, drawn.settings));
        if (writesKey(shown, result)) failures.push(`${name}: a key is written as text`);
        const { rows, shown: marks } = account(drawn.drawing, result);
        for (const mark of marks) {
          if (mark.rows + mark.left !== rows) {
            failures.push(
              `${name}: ${mark.mark} shows ${mark.rows} of ${rows} rows; the issues count ${mark.left}`,
            );
          }
        }
        // What the drawing itself shows, read from what Herceg draws; a
        // fault not mended yet is named in `known.ts`.
        for (const fault of drawingFaults(drawn.drawing, result)) {
          if (!isKnown(id, fault, name)) failures.push(`${name}: ${fault}`);
        }
      }
      expect(failures).toEqual([]);
    });

    it("draws for the web app with the page's colors, in light and dark", async () => {
      const result = testCase.fits();
      const drawn = await draw(result, {}, interactiveContext());
      expect(() => render(drawn.drawing, result, drawn.settings)).not.toThrow();
      if (drawn.drawing.kind === "chart") {
        for (const entry of drawn.drawing.series) expect(entry.color).toMatch(/^light-dark\(/);
      }
    });
  });
}
