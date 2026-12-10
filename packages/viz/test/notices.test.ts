import type { ResultSet } from "@novi/core";
import { describe, expect, it } from "vitest";
import * as fixtures from "../src/fixtures.ts";
import {
  type Drawn,
  drawingToSVG,
  english,
  type Notice,
  noticeTexts,
  resolveSettings,
  resultStats,
  type StoredSettings,
  staleSettings,
} from "../src/index.ts";
import { readDrawing } from "./drawn.ts";
import { draw, registry, staticContext } from "./helpers.ts";
import { NOTICES, type NoticeCase } from "./notices.ts";

/**
 * What a drawing says of itself: every distinct notice is in one table
 * (`notices.ts`) with a state that says it, in a person's words, said
 * beside the drawing, in its description, and in its exports alike.
 */

/** A notice and those it opens to. */
const flat = (notices: readonly Notice[]): Notice[] =>
  notices.flatMap((notice) => [notice, ...(notice.each ?? [])]);

/** What a state says, by its English text, and where. */
async function said(entry: NoticeCase): Promise<{
  beside: string[];
  panel: string[];
  instead: string[];
  drawing: string[];
  drawn?: Drawn;
}> {
  const result = entry.result();
  try {
    const drawn = await draw(entry.type, result, entry.settings);
    const { drawing } = drawn;
    const written: string[] = [];
    if (drawing.kind === "pivot") written.push(...(drawing.apart ?? []).map((one) => one.several));
    if (drawing.kind === "grid") written.push(...(drawing.untotalled ?? []).map((one) => one.name));
    return {
      beside: flat(drawn.notices).map((notice) => notice.source),
      panel: drawn.issues.map((issue) => issue.source ?? issue.message),
      instead: [],
      drawing: written,
      drawn,
    };
  } catch (error) {
    const stale = staleSettings(error) ?? [];
    return {
      beside: [],
      panel: [],
      instead: stale.map((entry) =>
        entry.reason === "gone"
          ? "{setting}: “{column}” is no longer in the results."
          : entry.otherLabel !== undefined
            ? "{setting} and {other} cannot both be {column}."
            : "{setting}: {column} can no longer be used there.",
      ),
      drawing: [],
    };
  }
}

describe("every notice", () => {
  for (const entry of NOTICES) {
    it(`is said where it is said: ${entry.source}`, async () => {
      const own = await said(entry);
      if (entry.where === "drawing") {
        // Words of the drawing's own, written with its values.
        const pattern = new RegExp(`^${entry.source.replace("{column}", ".+")}$`);
        expect(own.drawing.some((text) => pattern.test(text))).toBe(true);
        return;
      }
      expect(own[entry.where]).toContain(entry.source);
      if (entry.where === "panel") expect(own.beside).not.toContain(entry.source);
    });
  }

  it("never names a stored key or shows a stored value", async () => {
    for (const entry of NOTICES) {
      const { drawn } = await said(entry);
      if (drawn === undefined) continue;
      const texts = [...noticeTexts(drawn.notices), ...drawn.issues.map((issue) => issue.message)];
      for (const [key, value] of Object.entries(entry.settings)) {
        for (const text of texts) {
          expect(text, entry.source).not.toContain(`"${key}"`);
          if (typeof value === "string" && !["stacked", "normalized", "log"].includes(value)) {
            expect(text, entry.source).not.toContain(value);
          }
        }
      }
    }
  });
});

describe("a setting that could not be used as saved", () => {
  it("is named by its label in the panel, with what is shown instead", async () => {
    const result = fixtures.revenueByCategory();
    const drawn = await draw("bar", result, { sort: "sideways" });
    expect(noticeTexts(drawn.notices)).toEqual([
      "Order could not be used as saved; “As in the results” is shown.",
    ]);
  });

  it("is said with others of its kind as one line, with their count, that opens to each", async () => {
    const result = fixtures.revenueByCategory();
    const drawn = await draw("bar", result, { sort: "sideways", legend: "sideways", yMax: "high" });
    expect(drawn.notices).toHaveLength(1);
    expect(drawn.notices[0]?.text).toBe("3 saved settings could not be used.");
    expect(drawn.notices[0]?.each?.map((each) => each.text)).toEqual([
      "Y axis ends at could not be used as saved; it is automatic.",
      "Legend could not be used as saved; “None” is shown.",
      "Order could not be used as saved; “As in the results” is shown.",
    ]);
  });

  it("is named with its series or column where it is set for each", async () => {
    const drawn = await draw("bar", fixtures.revenueByMonthAndCategory(), {
      x: "created_at_month",
      series: "product__category",
      seriesSettings: { Books: { color: "ochre" } },
      columns: { sum_total: { title: 3 } },
    });
    expect(drawn.notices[0]?.each?.map((each) => each.text)).toEqual([
      "Title of Sum of Total could not be used as saved; “Sum of Total” is shown.",
      "Color of Books could not be used as saved; the automatic color is shown.",
    ]);
  });

  it("says a saved format cannot be used in its own words, not the renderer's", async () => {
    const drawn = await draw("bar", fixtures.revenueByCategory(), {
      columns: { product__category: { display: { format: { style: "percent" } } } },
    });
    expect(noticeTexts(drawn.notices)).toEqual([
      "The saved format cannot be used for Product → Category; its usual format is shown.",
    ]);
  });

  it("names a column that is gone in the panel as in place of the drawing", async () => {
    const result = fixtures.ordersByStatus();
    const saved = { y: ["sum_total"], yTitle: "Revenue" };
    const panel = resolveSettings(
      await registry.load("bar"),
      result.columns,
      resultStats(result),
      saved,
    );
    const refusal = await draw("bar", result, saved).then(
      () => undefined,
      (error: unknown) => error,
    );
    const words = "Y axis: “Revenue” is no longer in the results.";
    expect(panel.issues.map((issue) => issue.message)).toEqual([words]);
    expect(refusal).toMatchObject({ message: words });
  });
});

describe("rows that share a place", () => {
  it("say which of them is shown", async () => {
    const [jan] = fixtures.periods({ year: 2026, month: 1 }, 1, "month");
    const result = fixtures.makeResult(
      [
        { name: "month", displayName: "Month", baseType: "datetime", unit: "month" },
        { name: "team", displayName: "Team", baseType: "string" },
        { name: "count", displayName: "Count", baseType: "integer", kind: "aggregation" },
      ],
      [
        [jan ?? null, "A", 1],
        [jan ?? null, "B", 2],
        [jan ?? null, "A", 3],
      ],
    );
    const drawn = await draw("heatmap", result, { x: "month", y: "team", color: "count" });
    expect(noticeTexts(drawn.notices)).toEqual([
      "1 row has the same Month and Team as a later row; the later one is shown.",
    ]);
  });
});

describe("what changes the reading", () => {
  const cases: {
    name: string;
    type: string;
    result: () => ResultSet;
    settings: StoredSettings;
    words: string;
  }[] = [
    {
      name: "bars asked for on both axes, drawn as a line",
      type: "combo",
      result: fixtures.revenueByMonth,
      settings: { seriesSettings: { count: { display: "bar" } } },
      words: "Bars on both axes would cover each other along times; Count is drawn as a line.",
    },
    {
      name: "a logarithmic axis asked for with bars, drawn linear",
      type: "bar",
      result: fixtures.revenueByCategory,
      settings: { yScale: "log" },
      words: "Bars start at zero, which a logarithmic axis cannot show; the axis is linear.",
    },
  ];
  for (const { name, type, result, settings, words } of cases) {
    it(`is said beside the chart, in its description, and in its export: ${name}`, async () => {
      const shown = result();
      const drawn = await draw(type, shown, settings);
      expect(noticeTexts(drawn.notices)).toEqual([words]);
      const description =
        drawn.drawing.kind === "chart" ? (drawn.drawing.options.description ?? "") : "";
      expect(description).toContain(words);
      const exported = readDrawing(drawingToSVG(drawn, shown, staticContext()));
      expect(exported.description).toContain(words);
    });
  }

  it("is said in the words a translation gives, alike in each place", async () => {
    const shown = fixtures.revenueByCategory();
    const english = englishOf();
    const loud = (source: string, values?: Readonly<Record<string, string | number>>) =>
      english(source, values).toUpperCase();
    const drawn = await draw(
      "bar",
      shown,
      { yScale: "log" },
      { ...staticContext(), translate: loud },
    );
    const words = "BARS START AT ZERO, WHICH A LOGARITHMIC AXIS CANNOT SHOW; THE AXIS IS LINEAR.";
    expect(noticeTexts(drawn.notices)).toEqual([words]);
    expect(readDrawing(drawingToSVG(drawn, shown, staticContext())).description).toContain(words);
  });
});

/** English words, as a translation would give them. */
function englishOf() {
  return english("en-US");
}
