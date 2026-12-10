import type { TimeUnit } from "@novi/core";
import { describe, expect, it } from "vitest";
import * as fixtures from "../src/fixtures.ts";
import { readDrawing } from "./drawn.ts";
import { draw, render } from "./helpers.ts";

/**
 * A time axis names a lone bucket so it reads by itself, as the bucket's
 * column writes it in a tooltip or a table (`timeAxisFormat`): a month with
 * its year, a day as its date, a year as the year. Herceg left to itself
 * writes "2026" under a lone January and "Mar" under a lone March.
 */

const cases: { unit: TimeUnit; at: number; reads: string; not: string[] }[] = [
  { unit: "month", at: Date.UTC(2026, 0, 1), reads: "Jan 2026", not: ["2026", "Jan"] },
  { unit: "month", at: Date.UTC(2026, 2, 1), reads: "Mar 2026", not: ["2026", "Mar"] },
  { unit: "day", at: Date.UTC(2026, 2, 5), reads: "Mar 5, 2026", not: ["Mar 5", "5"] },
  { unit: "year", at: Date.UTC(2026, 0, 1), reads: "2026", not: [] },
];

describe("a time axis of one bucket", () => {
  for (const type of ["bar", "row"]) {
    for (const { unit, at, reads, not } of cases) {
      it(`${type}: one row by ${unit} at ${new Date(at).toISOString().slice(0, 10)} reads "${reads}"`, async () => {
        const result = fixtures.makeResult(
          [
            { name: "at", displayName: "At", baseType: "datetime", unit },
            {
              name: "count",
              displayName: "Count",
              baseType: "integer",
              kind: "aggregation",
              additive: true,
            },
          ],
          [[at, 4]],
        );
        const drawn = await draw(type, result);
        const labels = readDrawing(render(drawn.drawing, result)).labels.map((label) => label.text);
        expect(labels).toContain(reads);
        for (const bare of not) expect(labels).not.toContain(bare);
      });
    }
  }
});
