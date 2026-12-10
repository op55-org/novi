import { valueAt } from "@novi/core";
import { describe, expect, it } from "vitest";
import * as fixtures from "../src/fixtures.ts";
import {
  builtinVisualizations,
  type CommonSettings,
  clickedValues,
  createVisualizationRegistry,
  drawingToSVG,
  drawsAsImage,
  drawWith,
  type ElementInput,
  type ElementRenderer,
  family,
  fit,
  IssueList,
  isNumber,
  misfit,
  type Need,
  readCommon,
  resultStats,
  rowsMeeting,
  SettingsReader,
  shapeOf,
  titleSection,
  type VisualizationDefinition,
  type VisualizationImplementation,
} from "../src/index.ts";
import { describeVisualization, GONE, namesOnly } from "./conformance.ts";
import { crossResults } from "./cross.ts";
import { describeEveryVisualization } from "./every.ts";
import { staticContext } from "./helpers.ts";

/**
 * A visualization added from outside the package, written here with only
 * what `@novi/viz` exports: a ranked list that draws itself (no Herceg),
 * in a group of its own. Registering it changes nothing else.
 */

interface RankedSettings extends CommonSettings {
  label: string | null;
  value: string | null;
}

/** Writes text into SVG as text. */
const escapeText = (text: string) => text.replace(/[&<>"]/g, (char) => `&#${char.charCodeAt(0)};`);

/** What a row needs to be in the list: a number of zero or more, a bar's length. */
const NEEDS: Need = "zero-or-more";

/**
 * The rows of the list: each name, its value, and the value's share of the
 * largest. A row whose value is not what `NEEDS` says is left out here and
 * counted in `build`.
 */
function rows(input: ElementInput<RankedSettings>) {
  const { result, settings } = input;
  const labels = result.data[result.columns.findIndex((c) => c.name === settings.label)];
  const values = result.data[result.columns.findIndex((c) => c.name === settings.value)];
  if (labels === undefined || values === undefined) return [];
  const out: { row: number; label: string; value: number }[] = [];
  for (let row = 0; row < result.rowCount; row++) {
    const value = valueAt(values, row);
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0) continue;
    out.push({ row, label: String(valueAt(labels, row) ?? "(empty)"), value });
  }
  out.sort((a, b) => b.value - a.value);
  const largest = Math.max(...out.map((entry) => entry.value), 0);
  return out.map((entry) => ({ ...entry, share: largest > 0 ? entry.value / largest : 0 }));
}

const renderer: ElementRenderer<RankedSettings> = {
  mount() {
    throw new Error("Not mounted in Node: the web app's test mounts it.");
  },
  toSVG(input) {
    const height = 24;
    // The title and description set for it head the list: what the panel
    // offers, it draws.
    const heading = [input.settings.title, input.settings.description].filter(
      (text) => text !== "",
    );
    const top = heading.length * height;
    const words = heading.map(
      (text, index) =>
        `<text x="0" y="${index * height + 16}" fill="${input.colors.text}">${escapeText(text)}</text>`,
    );
    const bars = rows(input).map(
      (entry, index) =>
        `<rect x="0" y="${top + index * height}" width="${Math.round(entry.share * input.width)}" height="${height - 6}" fill="${input.colors.accent}"/>` +
        `<text x="4" y="${top + index * height + 13}" fill="${input.colors.text}">${escapeText(entry.label)}</text>`,
    );
    return `<svg xmlns="http://www.w3.org/2000/svg" width="${input.width}" height="${input.height}">${words.join("")}${bars.join("")}</svg>`;
  },
};

const implementation: VisualizationImplementation<RankedSettings> = {
  panel: {
    sections: [
      {
        title: "Data",
        controls: [
          {
            kind: "column",
            key: "label",
            label: "Names",
            accepts: { families: ["string"] },
            min: 1,
            max: 1,
          },
          {
            kind: "column",
            key: "value",
            label: "Ranked by",
            accepts: { families: ["number"] },
            min: 1,
            max: 1,
          },
        ],
      },
      titleSection(),
    ],
  },
  resolve(columns, stats, stored) {
    const reader = new SettingsReader(columns, stored);
    const shape = shapeOf(columns, stats);
    const settings: RankedSettings = {
      ...readCommon(reader),
      label: reader.column(
        "label",
        (column) => family(column) === "string",
        () => shape.names[0]?.name ?? null,
      ),
      value: reader.column("value", isNumber, () => shape.measures[0]?.name ?? null),
    };
    return { settings, issues: reader.issues };
  },
  build(input) {
    // The rows `rows` leaves out, counted: the page says how many and why.
    const issues = new IssueList(input);
    const value = input.settings.value;
    if (value !== null) rowsMeeting(input.table, [{ column: value, need: NEEDS }], issues);
    return { kind: "element", renderer, truncated: input.result.truncated, issues: issues.issues };
  },
};

const ranked: VisualizationDefinition = {
  id: "ranked-list",
  name: "Ranked list",
  icon: [["path", { d: "M4 6h16M4 12h10M4 18h6" }]],
  group: { id: "experiments", label: "Experiments" },
  skeleton: "rows",
  suitability(columns, stats) {
    const shape = shapeOf(columns, stats);
    if (shape.names.length === 0 || shape.measures.length === 0) {
      return misfit("Needs a grouping of names and a number to rank them by.");
    }
    return fit(0.2);
  },
  load: async () => implementation as VisualizationImplementation,
};

describeVisualization(ranked, {
  fits: fixtures.revenueByCategory,
  misfits: { result: namesOnly, reason: /grouping of names and a number/ },
  stored: { label: "product__category", title: "Best sellers" },
  resolvesTo: { label: "product__category", value: "sum_total", title: "Best sellers" },
  gone: { value: GONE },
});

const registry = createVisualizationRegistry([...builtinVisualizations(), ranked]);

// Held to what every built-in visualization is held to, with no test of its
// own. It draws itself, so the suite cannot read its marks: its own tests do.
describeEveryVisualization(registry, {
  only: ["ranked-list"],
  unread: { "ranked-list": "It draws itself; the tests below read what it draws." },
});

describe("a visualization from outside the package", () => {
  const result = fixtures.revenueByCategory();
  const stats = resultStats(result);

  it("is listed with its group after the built-in ones, and ranked among them", () => {
    expect(registry.groups().map((group) => group.id)).toEqual([
      "tables",
      "numbers",
      "time-and-comparison",
      "part-of-whole",
      "distribution-and-relation",
      "flow-and-other",
      "experiments",
    ]);
    const ranking = registry.ranked(result.columns, stats);
    expect(ranking.find((entry) => entry.definition.id === "ranked-list")?.suitability).toEqual({
      fits: true,
      score: 0.2,
    });
    const misfits = registry.ranked(namesOnly().columns, resultStats(namesOnly()));
    expect(misfits.find((entry) => entry.definition.id === "ranked-list")?.suitability).toEqual({
      fits: false,
      reason: "Needs a grouping of names and a number to rank them by.",
    });
  });

  it("draws itself, and as an image for exports where its renderer writes SVG", async () => {
    const drawn = drawWith(
      await registry.load("ranked-list"),
      "ranked-list",
      result,
      {},
      staticContext(),
    );
    expect(drawn.drawing.kind).toBe("element");
    expect(drawsAsImage(drawn.drawing)).toBe(true);
    const svg = drawingToSVG(drawn, result, staticContext());
    expect(svg).toMatch(/^<svg/);
    expect(svg).toContain(">Kitchen</text>");
    // Without a renderer that writes SVG, an export says it cannot.
    const pageOnly = {
      ...drawn,
      drawing: { ...drawn.drawing, renderer: { mount: renderer.mount } },
    };
    expect(drawsAsImage(pageOnly.drawing)).toBe(false);
    expect(() => drawingToSVG(pageOnly, result, staticContext())).toThrow(/drawn in a page/);
  });

  it("draws a bar for each number of zero or more, and counts the other rows", async () => {
    const implementation = await registry.load("ranked-list");
    const failures: string[] = [];
    for (const { name, result: each } of crossResults()) {
      if (!ranked.suitability(each.columns, resultStats(each)).fits) continue;
      const drawn = drawWith(implementation, "ranked-list", each, {}, staticContext());
      const column = (drawn.settings as RankedSettings).value;
      const data = each.data[each.columns.findIndex((entry) => entry.name === column)];
      let drawable = 0;
      for (let row = 0; data && row < each.rowCount; row++) {
        const value = valueAt(data, row);
        if (typeof value === "number" && Number.isFinite(value) && value >= 0) drawable++;
      }
      const left = (drawn.drawing.issues ?? []).reduce((sum, issue) => sum + issue.rows, 0);
      const widths = [
        ...drawingToSVG(drawn, each, staticContext()).matchAll(/<rect[^>]* width="(-?[\d.]+)"/g),
      ];
      if (widths.length !== drawable || left !== each.rowCount - drawable) {
        failures.push(`${name}: ${widths.length} bars of ${drawable}, and ${left} counted`);
      }
    }
    expect(failures).toEqual([]);
  });

  it("reports clicks as the values its renderer gives, of columns the result has", async () => {
    const drawn = drawWith(
      await registry.load("ranked-list"),
      "ranked-list",
      result,
      {},
      staticContext(),
    );
    const values = clickedValues(
      {
        kind: "element",
        values: [
          { column: "product__category", value: "Books" },
          { column: GONE, value: 1 },
        ],
      },
      { result, drawing: drawn.drawing },
    );
    expect(values).toEqual([{ column: "product__category", value: "Books" }]);
  });
});
