import type { ResultSet } from "@novi/core";
import {
  bar,
  type ColumnInput,
  type CustomDataOptions,
  custom,
  encodedCategory,
  geometry,
  geoshape,
  heatmap,
  line,
  point,
  radar,
  renderToSVG,
  rule,
  type SchemaOf,
  segment,
  table,
  text,
  time,
  treemap,
  waterfall,
} from "herceg";
import type { FieldRule } from "herceg/fields";
import { describe, expect, it } from "vitest";
import * as fixtures from "../src/fixtures.ts";
import {
  type BuildInput,
  type ChartDrawing,
  type ColumnFilter,
  chartTable,
  type Drawing,
  drawWith,
  type HercegTable,
  resultStats,
  type SettingsPanel,
  type StoredSettings,
  type VisualizationImplementation,
} from "../src/index.ts";
import { revenueByYear } from "../src/visualizations/change/example.ts";
import { type Spec, specOf } from "./accounting.ts";
import { crossBases, crossResults } from "./cross.ts";
import { readDrawing, SYMBOLS } from "./drawn.ts";
import { faultsOf, heldToSuite, settingsToTry, untriedControls } from "./every.ts";
import { registry, staticContext } from "./helpers.ts";
import { SMALL, smallFaults } from "./sizes.ts";

/**
 * The suite's checker (`faultsOf`, as `every.ts` runs it) against charts
 * made to be wrong: each is a built-in visualization changed in one way,
 * and each must fail, for the reason it is wrong. They stay here so a
 * checker that stops seeing a kind of wrong drawing fails too.
 */

type Build = (input: BuildInput<unknown>) => Drawing;

/** A built-in visualization whose drawing is changed by `change`. */
async function changed(
  id: string,
  change: (input: BuildInput<unknown>, build: Build) => Drawing,
): Promise<VisualizationImplementation> {
  const own = (await registry.load(id)) as VisualizationImplementation;
  const build: Build = (input) => own.build(input);
  return { ...own, build: (input) => change(input, build) };
}

/**
 * A mark's options as its builder takes them: its spec without what only a
 * spec holds (its `type`), which a builder refuses as no option of its.
 */
function optionsOf<T = Spec>(spec: Spec): T {
  const { type: _type, ...options } = spec;
  return options as unknown as T;
}

/** The build input over another result: the drawing shows it, the checker reads the first. */
function over(input: BuildInput<unknown>, result: ResultSet): BuildInput<unknown> {
  return { ...input, result, table: chartTable(result) };
}

/** A result with its rows changed, columns kept. */
function withRows(result: ResultSet, rows: (readonly (string | number | null)[])[]): ResultSet {
  return fixtures.makeResult(
    result.columns.map((column) => ({
      name: column.name,
      displayName: column.displayName,
      baseType: column.baseType,
      ...(column.unit ? { unit: column.unit } : {}),
      ...(column.kind ? { kind: column.kind } : {}),
    })),
    rows,
  );
}

const base = (name: string): ResultSet => {
  const found = crossBases().find((entry) => entry.name === name);
  if (!found) throw new Error(`no result named ${name}`);
  return found.result;
};

/** Counts by team: A 3, B 10, C 6. */
const byTeam = () => base("count by team");
/** Counts by month, three months. */
const byMonth = () => base("count by month");

const chart = (drawing: Drawing): ChartDrawing => {
  if (drawing.kind !== "chart") throw new Error("not a chart");
  return drawing;
};

describe("charts made to be wrong", () => {
  it("one that scales its values fails: its bars are not the values' lengths", async () => {
    const result = byTeam();
    const mutant = await changed("bar", (input, build) =>
      build(
        over(
          input,
          withRows(result, [
            ["A", 4.5],
            ["B", 15],
            ["C", 9],
          ]),
        ),
      ),
    );
    // Read every way: by what it hands Herceg, the values written on its
    // bars, its tooltips, and the bars' lengths.
    expect(faultsOf(mutant, "bar", result, {})).toEqual([
      expect.stringContaining("bar hands Herceg 3 rows the result does not hold"),
      "it writes 4.5 on its marks, which is no value of its rows",
      "it writes 15 on its marks, which is no value of its rows",
      "it writes 9 on its marks, which is no value of its rows",
      "3 tooltips say what no row is (“A / Count: 4.5”)",
      "3 clicks on bar stand for other rows than they are drawn from (team A, count 3: its rows are none of the result's)",
      expect.stringContaining("have no bar of their length"),
    ]);
  });

  it("one that draws nothing fails: its rows are neither drawn nor counted", async () => {
    const result = byTeam();
    const mutant = await changed("bar", (input, build) => build(over(input, withRows(result, []))));
    const faults = faultsOf(mutant, "bar", result, {});
    expect(faults).toContain("bar shows 0 of 3 rows; the issues count 0");
  });

  it("one that drops a row fails: the row is neither drawn nor counted", async () => {
    const result = byTeam();
    const mutant = await changed("bar", (input, build) =>
      build(
        over(
          input,
          withRows(result, [
            ["A", 3],
            ["B", 10],
          ]),
        ),
      ),
    );
    const faults = faultsOf(mutant, "bar", result, {});
    expect(faults).toContain("bar shows 2 of 3 rows; the issues count 0");
  });

  it("one that covers a bar with another fails: two bars are drawn over each other", async () => {
    const result = byTeam();
    const mutant = await changed("bar", (input, build) => {
      const drawing = chart(build(input));
      const info = drawing.marks.bar;
      if (!info) throw new Error("no bar mark");
      // The same bars again, over the whole band, declared as a mark of the
      // result's rows.
      return {
        ...drawing,
        options: {
          ...drawing.options,
          marks: [
            ...drawing.options.marks,
            bar(info.table, { id: "again", x: "team", y: "count", dodge: false }),
          ],
        },
        marks: { ...drawing.marks, again: info },
      };
    });
    const faults = faultsOf(mutant, "bar", result, {});
    expect(faults).toContain("two bars are drawn over each other");
  });

  it("one that covers a month's bar with another fails: bars of one place are drawn over each other", async () => {
    const mutant = await changed("bar", (input, build) => {
      const drawing = chart(build(input));
      const spec = specOf(drawing.options.marks[0]);
      const info = drawing.marks.bar;
      if (spec === undefined || info === undefined) throw new Error("no bar mark");
      // The same bars again, at the same months, declared as a mark of the
      // result's rows.
      const again = bar(info.table, {
        ...optionsOf<Parameters<typeof bar>[1]>(spec),
        id: "again",
        dodge: false,
      });
      return {
        ...drawing,
        options: { ...drawing.options, marks: [...drawing.options.marks, again] },
        marks: { ...drawing.marks, again: info },
      };
    });
    expect(faultsOf(mutant, "bar", byMonth(), {})).toContain(
      "two bars of one place are drawn over each other",
    );
  });

  it("one whose crowded bars cover their neighbours fails: only stacks may", async () => {
    const settings = { x: "created_at_hour_of_day", series: "created_at_day_of_week" };
    const result = fixtures.ordersByWeekdayAndHour();
    const mutant = await changed("row", (input, build) => {
      const drawing = chart(build(input));
      const spec = specOf(drawing.options.marks[0]);
      if (spec === undefined) throw new Error("no bar mark");
      // Bars wider than their places' gaps, which Herceg draws as asked.
      const wide = bar(drawing.marks.bar?.table ?? input.table, {
        ...optionsOf<Parameters<typeof bar>[1]>(spec),
        width: { px: 8 },
      });
      return { ...drawing, options: { ...drawing.options, marks: [wide] } };
    });
    expect(faultsOf(mutant, "row", result, settings)).toContain(
      "two bars are drawn over each other",
    );
  });

  it("one that draws the rows in another order fails: the line follows another order", async () => {
    const result = byMonth();
    const months = fixtures.periods({ year: 2026, month: 1 }, 3, "month");
    // The same values, each at another month.
    const mutant = await changed("line", (input, build) =>
      build(
        over(
          input,
          withRows(result, [
            [months[0] ?? null, 10],
            [months[1] ?? null, 6],
            [months[2] ?? null, 3],
          ]),
        ),
      ),
    );
    // Read every way: by what it hands Herceg, by its clicks, by its points, and by the line's order.
    expect(faultsOf(mutant, "line", result, {})).toEqual([
      expect.stringContaining("line hands Herceg 3 rows the result does not hold"),
      expect.stringContaining("3 clicks on line stand for other rows than they are drawn from"),
      expect.stringContaining("3 values have no point on the line"),
      "the line's values follow another order than the rows' along the axis",
    ]);
  });

  it("one that clips its bars unsaid fails: bars pass the plot's edge", async () => {
    const result = byTeam();
    const mutant = await changed("bar", (input, build) => {
      const drawing = chart(build(input));
      return {
        ...drawing,
        options: { ...drawing.options, y: { ...drawing.options.y, domain: [0, 5] } },
      };
    });
    expect(faultsOf(mutant, "bar", result, {})).toContain(
      "2 bars pass the plot's edge, and no issue says so",
    );
  });

  it("one that draws a mark it does not declare fails", async () => {
    const result = byTeam();
    const mutant = await changed("bar", (input, build) => {
      const drawing = chart(build(input));
      return {
        ...drawing,
        options: {
          ...drawing.options,
          marks: [...drawing.options.marks, rule({ id: "extra", y: 4 })],
        },
      };
    });
    expect(faultsOf(mutant, "bar", result, {})).toEqual([
      "a rule mark is drawn that the drawing does not declare",
    ]);
  });

  it("the visualizations as they are pass", async () => {
    for (const [id, result] of [
      ["bar", byTeam()],
      ["line", byMonth()],
    ] as const) {
      const own = (await registry.load(id)) as VisualizationImplementation;
      expect(faultsOf(own, id, result, {}), id).toEqual([]);
    }
  });
});

/** A result with the numbers of its measures doubled, every column as it was described. */
function doubled(result: ResultSet): ResultSet {
  return {
    ...result,
    runId: `${result.runId}-doubled`,
    data: result.data.map((data, index) => {
      const column = result.columns[index];
      if (column?.role !== "measure" || column.encoding !== "f64" || !Array.isArray(data)) {
        return data;
      }
      return (data as (number | null)[]).map((value) => (value === null ? null : value * 2));
    }),
  };
}

/** Counts by team and region: East and West, each team in each. */
const byTeamAndRegion = () => base("count by team and region");

describe("the reviewer's charts made to be wrong", () => {
  it("one that draws A's value on B, B's on C, and C's on A fails: a bar is not its row's", async () => {
    const result = byTeam();
    // Each band is named as the next: A's bar stands where the axis says B.
    const mutant = await changed("bar", (input, build) => {
      const drawing = chart(build(input));
      const fields = [
        ...((drawing.options.fields ?? []) as FieldRule[]),
        {
          match: "team",
          mappings: [
            { value: "A", text: "B" },
            { value: "B", text: "C" },
            { value: "C", text: "A" },
          ],
        },
      ];
      return { ...drawing, options: { ...drawing.options, fields } };
    });
    expect(faultsOf(mutant, "bar", result, {})).toEqual(
      expect.arrayContaining([
        "its axis runs B, C, A; the results run A, B, C",
        expect.stringContaining("bars stand where the axis names another row"),
      ]),
    );
  });

  it("one that swaps the names of two series in its legend fails: a name is not its color's", async () => {
    const result = byTeamAndRegion();
    const mutant = await changed("bar", (input, build) => {
      const drawing = chart(build(input));
      const fields = [
        ...((drawing.options.fields ?? []) as FieldRule[]),
        {
          match: "region",
          mappings: [
            { value: "East", text: "West" },
            { value: "West", text: "East" },
          ],
        },
      ];
      return { ...drawing, options: { ...drawing.options, fields } };
    });
    expect(faultsOf(mutant, "bar", result, { x: "team", series: "region" })).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/^its legend names #\w+ “West”; that color's series is “East”$/),
        expect.stringMatching(/^its legend names #\w+ “East”; that color's series is “West”$/),
      ]),
    );
  });

  it("one that draws 100, 200, and 300 for 100.4, 200.4, and 300.4 fails: it hands Herceg other values", async () => {
    const result = withRows(byTeam(), [
      ["A", 100.4],
      ["B", 200.4],
      ["C", 300.4],
    ]);
    const mutant = await changed("bar", (input, build) =>
      build(
        over(
          input,
          withRows(result, [
            ["A", 100],
            ["B", 200],
            ["C", 300],
          ]),
        ),
      ),
    );
    expect(faultsOf(mutant, "bar", result, {})).toEqual([
      expect.stringContaining("bar hands Herceg 3 rows the result does not hold"),
      "3 tooltips say what no row is (“A / Count: 100”)",
      "its text alternative writes no value of its bars as its column does (100.4)",
      "3 clicks on bar stand for other rows than they are drawn from (team A, count 100.4: its rows are none of the result's)",
    ]);
  });

  it("one that doubles every value and says a row is cut off fails: no end cuts one, and its bars are not the values", async () => {
    const result = byTeam();
    const mutant = await changed("bar", (input, build) => {
      const drawing = chart(build(over(input, doubled(result))));
      return {
        ...drawing,
        issues: [
          {
            rows: 1,
            column: "count",
            reason: "cut-off",
            message: "1 row goes past the ends set for the axis and is cut off.",
          },
        ],
      };
    });
    const faults = faultsOf(mutant, "bar", result, {});
    expect(faults).toEqual(
      expect.arrayContaining([
        expect.stringContaining("its issues say 1 row is cut off; its ends cut off 0"),
        expect.stringContaining("have no bar of their length"),
      ]),
    );
  });

  it("one that hides a row whole under the axis' start unsaid fails: its rows are counted by their values", async () => {
    // A start at 4 cuts every bar off at its foot, and A's (3) whole: the
    // plot shows nothing of it, and the rows are counted all the same.
    const result = byTeam();
    const bar = await registry.load("bar");
    expect(faultsOf(bar, "bar", result, { yMin: 4 })).toEqual([]);
    const mutant = await changed("bar", (input, build) => {
      const drawing = chart(build(input));
      return {
        ...drawing,
        issues: (drawing.issues ?? []).filter((issue) => issue.reason !== "cut-off"),
      };
    });
    expect(faultsOf(mutant, "bar", result, { yMin: 4 })).toEqual(
      expect.arrayContaining(["its issues say 0 rows are cut off; its ends cut off 3"]),
    );
  });

  it("one that doubles its values only when the value axis is hidden fails: its bars are read all the same", async () => {
    const result = byTeam();
    const mutant = await changed("bar", (input, build) => {
      const hidden = (input.settings as { showYAxis?: boolean }).showYAxis === false;
      return build(hidden ? over(input, doubled(result)) : input);
    });
    expect(faultsOf(mutant, "bar", result, {})).toEqual([]);
    expect(faultsOf(mutant, "bar", result, { showYAxis: false })).toEqual(
      expect.arrayContaining([expect.stringContaining("have no bar of their length")]),
    );
  });

  const unread: [string, () => ResultSet][] = [
    ["heatmap", fixtures.ordersByWeekdayAndHour],
    ["boxplot", () => fixtures.rawOrders(200)],
    ["violin", () => fixtures.rawOrders(200)],
    ["density", fixtures.ordersByTotalAndDiscountBins],
    ["network", fixtures.itemsBetweenShops],
    ["tree", fixtures.revenueByProduct],
    ["sankey", fixtures.ordersByChannelAndCategory],
    ["radar", fixtures.revenueByCategoryAndYear],
    ["map", fixtures.customersByCity],
  ];
  for (const [id, made] of unread) {
    it(`a ${id} that doubles its values fails: it hands Herceg values the result does not hold`, async () => {
      const result = made();
      const mutant = await changed(id, (input, build) => build(over(input, doubled(result))));
      expect(faultsOf(mutant, id, result, {})).toEqual(
        expect.arrayContaining([
          expect.stringMatching(/hands Herceg \d+ rows the result does not hold/),
        ]),
      );
    });
  }
});

/** A column of names, for the third re-check's charts. */
const named = (name: string) => ({
  name,
  displayName: name.toUpperCase(),
  baseType: "string" as const,
});
/** A sum, for the third re-check's charts. */
const summed = (name: string) => ({
  name,
  displayName: name.toUpperCase(),
  baseType: "float" as const,
  kind: "aggregation" as const,
  additive: true,
});
/** A heatmap's cells: x, y, the value it is colored by, and another. */
const cells = () =>
  fixtures.makeResult(
    [named("x"), named("y"), summed("v"), summed("other")],
    [
      ["A", "P", 1, 90],
      ["B", "P", 2, 80],
      ["A", "Q", 3, 70],
      ["B", "Q", 4, 60],
    ],
  );

/** Revenue and cost by team: A 10 and 90, B 20 and 80, C 30 and 70. */
const revenueAndCost = () =>
  fixtures.makeResult(
    [named("team"), summed("revenue"), summed("cost")],
    [
      ["A", 10, 90],
      ["B", 20, 80],
      ["C", 30, 70],
    ],
  );

describe("the third re-check's charts made to be wrong", () => {
  it("bars that read Cost where the settings choose Revenue fail: a mark reads a column no setting chose", async () => {
    const result = revenueAndCost();
    const mutant = await changed("bar", (input, build) => {
      const drawing = chart(build(input));
      const spec = specOf(drawing.options.marks[0]);
      const info = drawing.marks.bar;
      if (spec === undefined || info === undefined) throw new Error("no bar mark");
      const mark = bar(info.table, {
        ...optionsOf<Parameters<typeof bar>[1]>(spec),
        y: "cost",
      });
      return { ...drawing, options: { ...drawing.options, marks: [mark] } };
    });
    expect(faultsOf(mutant, "bar", result, { x: "team", y: ["revenue"], labels: false })).toEqual([
      "bar reads “COST”, which no setting chose",
      "Y axis chose “REVENUE”, which nothing drawn reads",
      "3 clicks on bar stand for other rows than they are drawn from (team A, revenue 10: it does not name the cost it shows)",
    ]);
  });

  /** The reviewer's bars of Revenue, changed by `change`. */
  const revenueBars = (change: (spec: Parameters<typeof bar>[1]) => Parameters<typeof bar>[1]) =>
    changed("bar", (input, build) => {
      const drawing = chart(build(input));
      const spec = specOf(drawing.options.marks[0]);
      const info = drawing.marks.bar;
      if (spec === undefined || info === undefined) throw new Error("no bar mark");
      const own = change(optionsOf<Parameters<typeof bar>[1]>(spec));
      return { ...drawing, options: { ...drawing.options, marks: [bar(info.table, own)] } };
    });

  it("bars whose every value label says 999 fail: a number written on a mark is no row's value", async () => {
    const mutant = await revenueBars((spec) => ({ ...spec, labels: { content: ["999"] } }));
    expect(
      faultsOf(mutant, "bar", revenueAndCost(), { x: "team", y: ["revenue"], labels: true }),
    ).toEqual([
      "it writes 999 on its marks, which is no value of its rows",
      "it writes 999 on its marks, which is no value of its rows",
      "it writes 999 on its marks, which is no value of its rows",
    ]);
  });

  it("bars whose every tooltip says 999 fail: a tooltip is no row's", async () => {
    const mutant = await revenueBars((spec) => ({ ...spec, tooltip: { content: ["999"] } }));
    expect(
      faultsOf(mutant, "bar", revenueAndCost(), { x: "team", y: ["revenue"], labels: false }),
    ).toEqual(["3 tooltips say what no row is (“A / 999”)"]);
  });

  it("bars whose axis names A, B, and C as X, Y, and Z fail: a name on the axis is no row's", async () => {
    const mutant = await changed("bar", (input, build) => {
      const drawing = chart(build(input));
      const fields = [
        ...((drawing.options.fields ?? []) as FieldRule[]),
        {
          match: "team",
          mappings: [
            { value: "A", text: "X" },
            { value: "B", text: "Y" },
            { value: "C", text: "Z" },
          ],
        },
      ];
      return { ...drawing, options: { ...drawing.options, fields } };
    });
    expect(
      faultsOf(mutant, "bar", revenueAndCost(), { x: "team", y: ["revenue"], labels: false }),
    ).toEqual(
      expect.arrayContaining([
        "its axis writes “X”, which names no TEAM of its rows",
        "its axis writes “Y”, which names no TEAM of its rows",
        "its axis writes “Z”, which names no TEAM of its rows",
      ]),
    );
  });

  it("a line whose categories run A, C, B where the results run A, B, C fails: the axis runs in another order", async () => {
    const mutant = await changed("line", (input, build) => {
      const drawing = chart(build(input));
      return {
        ...drawing,
        options: { ...drawing.options, x: { ...drawing.options.x, domain: ["A", "C", "B"] } },
      };
    });
    expect(faultsOf(mutant, "line", revenueAndCost(), { x: "team", y: ["revenue"] })).toEqual([
      "its axis runs A, C, B; the results run A, B, C",
    ]);
  });

  it("a heatmap whose color scale runs past its values fails: its cells are not their values' colors", async () => {
    const mutant = await changed("heatmap", (input, build) => {
      const drawing = chart(build(input));
      const spec = specOf(drawing.options.marks[0]);
      const info = drawing.marks.heatmap;
      if (spec === undefined || info === undefined) throw new Error("no heatmap mark");
      const mark = heatmap(info.table, {
        ...optionsOf<Parameters<typeof heatmap>[1]>(spec),
        colorDomain: [0, 40],
      });
      return { ...drawing, options: { ...drawing.options, marks: [mark] } };
    });
    expect(faultsOf(mutant, "heatmap", cells(), { x: "x", y: "y", color: "v" })).toEqual([
      "its color scale runs from 0 to 40 for values from 1 to 4",
      "3 cells are not drawn in the color their value takes on the scale",
    ]);
  });

  it("a heatmap colored by another column than its settings choose fails: a mark reads a column no setting chose", async () => {
    const result = cells();
    const mutant = await changed("heatmap", (input, build) => {
      const drawing = chart(build(input));
      const spec = specOf(drawing.options.marks[0]);
      const info = drawing.marks.heatmap;
      if (spec === undefined || info === undefined) throw new Error("no heatmap mark");
      const mark = heatmap(info.table, {
        ...optionsOf<Parameters<typeof heatmap>[1]>(spec),
        color: "other",
      });
      return { ...drawing, options: { ...drawing.options, marks: [mark] } };
    });
    expect(faultsOf(mutant, "heatmap", result, { x: "x", y: "y", color: "v" })).toEqual(
      expect.arrayContaining([
        "heatmap reads “OTHER”, which no setting chose",
        "Color by chose “V”, which nothing drawn reads",
      ]),
    );
  });

  it("a heatmap that declares one table and hands Herceg another fails: what Herceg was given is read", async () => {
    const result = cells();
    const tenfold = fixtures.makeResult(result.columns, [
      ["A", "P", 10, 90],
      ["B", "P", 20, 80],
      ["A", "Q", 30, 70],
      ["B", "Q", 40, 60],
    ]);
    const mutant = await changed("heatmap", (input, build) => {
      const drawing = chart(build(input));
      const spec = specOf(drawing.options.marks[0]);
      if (spec === undefined) throw new Error("no heatmap mark");
      // The declared table stays the result's; the mark draws another.
      const mark = heatmap(chartTable(tenfold), optionsOf<Parameters<typeof heatmap>[1]>(spec));
      return { ...drawing, options: { ...drawing.options, marks: [mark] } };
    });
    expect(faultsOf(mutant, "heatmap", result, { x: "x", y: "y", color: "v" })).toEqual(
      expect.arrayContaining([
        "heatmap declares one table and hands Herceg another",
        expect.stringContaining("heatmap hands Herceg 4 rows the result does not hold"),
      ]),
    );
  });
});

describe("Herceg's own account of what it left out", () => {
  it("a line whose issues blame Count for the row it leaves out for its Month fails by both the picture and Herceg's report", async () => {
    const result = crossResults().find(
      (entry) => entry.name === "count by month, month missing in a row",
    )?.result;
    if (result === undefined) throw new Error("no such result");
    const own = (await registry.load("line")) as VisualizationImplementation;
    expect(faultsOf(own, "line", result, {})).toEqual([]);
    // The row with no month handed to Herceg, and counted, in the same
    // words, as a row of the column the line measures.
    const mutant = await changed("line", (input, build) => {
      const drawing = chart(build(input));
      const spec = specOf(drawing.options.marks[0]);
      const info = drawing.marks.line;
      if (spec === undefined || info === undefined) throw new Error("no line mark");
      const every = line(input.table, optionsOf<Parameters<typeof line>[1]>(spec));
      return {
        ...drawing,
        options: { ...drawing.options, marks: [every, ...drawing.options.marks.slice(1)] },
        marks: { ...drawing.marks, line: { ...info, table: input.table } },
        issues: (drawing.issues ?? []).map((issue) =>
          issue.column === "month" ? { ...issue, column: "count" } : issue,
        ),
      };
    });
    expect(faultsOf(mutant, "line", result, {})).toEqual([
      'its picture says "1 row not shown (missing Month).", which its drawing does not',
      "Herceg leaves 1 rows of line out for their month (1 rows missing-value); its issues count 0",
    ]);
  });
});

describe("points of every symbol", () => {
  /** A scatter whose points are drawn as `symbol`, over `drawn`'s rows where given. */
  const drawnAs = (symbol: string, drawn?: ResultSet) =>
    changed("scatter", (input, build) => {
      const drawing = chart(build(drawn === undefined ? input : over(input, drawn)));
      const spec = specOf(drawing.options.marks[0]);
      const info = drawing.marks.points;
      if (spec === undefined || info === undefined) throw new Error("no point mark");
      const own = { ...optionsOf<Parameters<typeof point>[1]>(spec), symbol };
      return {
        ...drawing,
        options: {
          ...drawing.options,
          marks: [point(info.table, own) as (typeof drawing.options.marks)[number]],
        },
      };
    });

  it("reads points drawn as diamonds: as drawn they pass, and doubled they fail", async () => {
    const result = fixtures.twoCountsByTeamAndRegion();
    expect(faultsOf(await drawnAs("diamond"), "scatter", result, {})).toEqual([]);
    const twice = await drawnAs("diamond", doubled(result));
    // Its four diamonds are read where the rows' numbers are not.
    expect(faultsOf(twice, "scatter", result, {})).toEqual(
      expect.arrayContaining(["4 points are drawn for 1 rows"]),
    );
  });

  it("knows every symbol Herceg draws, and reads a shape it does not know as unread, never as no point", () => {
    const rows = table({ px: [1, 2, 3], py: [10, 20, 30] });
    for (const symbol of SYMBOLS) {
      const svg = renderToSVG({
        width: 300,
        height: 200,
        marks: [point(rows, { x: "px", y: "py", symbol, radius: 5 })],
      });
      expect(
        readDrawing(svg).glyphs.map((glyph) => glyph.symbol),
        symbol,
      ).toEqual([symbol, symbol, symbol]);
    }
    // A heptagon in a plot: no symbol of Herceg's.
    const heptagon = Array.from({ length: 7 }, (_, index) => {
      const angle = (index / 7) * 2 * Math.PI;
      return `${(50 + 6 * Math.sin(angle)).toFixed(1)} ${(50 - 6 * Math.cos(angle)).toFixed(1)}`;
    });
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"><defs><clipPath id="c"><rect x="0" y="0" width="100" height="100"/></clipPath></defs><g clip-path="url(#c)"><path d="M${heptagon.join("L")}Z" fill="#3266d6"/></g></svg>`;
    expect(readDrawing(svg).glyphs.map((glyph) => glyph.symbol)).toEqual([undefined]);
  });
});

describe("a panel made to be untried", () => {
  it("one with a control no setting tried sets fails: every control, each series' among them, is tried", async () => {
    const own = (await registry.load("bar")) as VisualizationImplementation;
    const result = byTeamAndRegion();
    const stats = resultStats(result);
    const first = drawWith(own, "bar", result, { x: "team", series: "region" }, staticContext());
    const tried = settingsToTry(own, "bar", result, stats, first);
    expect(untriedControls(own.panel, tried)).toEqual([]);
    // A number of its own, and a toggle set for each series, that the suite has no setting for.
    const panel: SettingsPanel = {
      sections: [
        ...own.panel.sections.map((section) => ({
          ...section,
          controls: section.controls.map((control) =>
            control.kind === "per-series"
              ? {
                  ...control,
                  controls: [
                    ...control.controls,
                    { kind: "number" as const, key: "width", label: "Width" },
                  ],
                }
              : control,
          ),
        })),
        {
          title: "More",
          controls: [{ kind: "number", key: "untried", label: "Untried" }],
        },
      ],
    };
    expect(untriedControls(panel, tried)).toEqual(["seriesSettings.width", "untried"]);
  });
});

describe("controls made to change nothing", () => {
  const unmoved = (faults: readonly { fault: string }[]) =>
    faults.map(({ fault }) => fault).filter((fault) => fault.endsWith("is moved by no setting"));

  it("a table that keeps its columns in the result's order fails: its order is moved by no setting", async () => {
    const result = fixtures.ordersByStatus();
    const own = await registry.load("table");
    expect(
      unmoved(heldToSuite(own, "table", [{ name: "orders", result }], () => true).faults),
    ).not.toContain("“order” is moved by no setting");
    const mutant = await changed("table", (input, build) =>
      build({
        ...input,
        settings: {
          ...(input.settings as Record<string, unknown>),
          order: input.result.columns.map((column) => column.name),
        },
      }),
    );
    expect(
      unmoved(heldToSuite(mutant, "table", [{ name: "orders", result }], () => true).faults),
    ).toContain("“order” is moved by no setting");
  });

  it("a table that offers a title it draws nowhere fails: its title is moved by no setting", async () => {
    const result = fixtures.ordersByStatus();
    const own = await registry.load("table");
    const faults = (implementation: VisualizationImplementation) =>
      unmoved(
        heldToSuite(implementation, "table", [{ name: "orders", result }], () => true).faults,
      );
    expect(faults(own)).not.toContain("“title” is moved by no setting");
    const mutant: VisualizationImplementation = {
      ...own,
      panel: {
        sections: [
          ...own.panel.sections,
          { title: "Title", controls: [{ kind: "text", key: "title", label: "Title" }] },
        ],
      },
    };
    expect(faults(mutant)).toContain("“title” is moved by no setting");
  });

  // A picker that offers a column its chart refuses there: each of the
  // declarations taken off its picker, the suite chooses the column and
  // the chart refuses it.
  const offering = (panel: SettingsPanel, key: string, filter: ColumnFilter): SettingsPanel => ({
    sections: panel.sections.map((section) => ({
      ...section,
      controls: section.controls.map((control) =>
        control.kind === "column" && control.key === key
          ? { ...control, accepts: filter }
          : control,
      ),
    })),
  });
  const refusals = (implementation: VisualizationImplementation, id: string, result: ResultSet) =>
    heldToSuite(implementation, id, [{ name: "result", result }], () => true).faults.map(
      ({ fault }) => fault,
    );
  const stepsAndVisitors = () =>
    fixtures.makeResult(
      [
        { name: "step", displayName: "Step", baseType: "string" },
        {
          name: "count",
          displayName: "Count",
          baseType: "integer",
          kind: "aggregation",
          additive: true,
        },
        {
          name: "visitors",
          displayName: "Distinct values of Visitor",
          baseType: "integer",
          kind: "aggregation",
          additive: false,
        },
      ],
      [
        ["Visited", 120, 80],
        ["Visited", 60, 50],
        ["Added to cart", 40, 30],
        ["Paid", 20, 15],
      ],
    );
  it.each([
    {
      name: "bars along single times",
      id: "bar",
      key: "x",
      filter: { role: "dimension" } satisfies ColumnFilter,
      result: () => fixtures.rawOrders(40),
      refused: /^Needs times grouped by a unit/,
    },
    {
      name: "a grouping along which rows share places",
      id: "row",
      key: "x",
      filter: { role: "dimension", grouped: true } satisfies ColumnFilter,
      result: () => fixtures.rawOrders(40),
      // Split by each row's own key, its bars are drawn over one another.
      refused: /bars are drawn/,
    },
    {
      name: "a radar of two spokes",
      id: "radar",
      key: "spokes",
      filter: { role: "dimension", families: ["string", "boolean"] } satisfies ColumnFilter,
      result: () =>
        fixtures.makeResult(
          [
            { name: "team", displayName: "Team", baseType: "string" },
            { name: "side", displayName: "Side", baseType: "string" },
            {
              name: "count",
              displayName: "Count",
              baseType: "integer",
              kind: "aggregation",
              additive: true,
            },
          ],
          [
            ["A", "Home", 3],
            ["B", "Away", 5],
            ["C", "Home", 4],
            ["D", "Away", 6],
          ],
        ),
      refused: /^A radar needs at least three spokes/,
    },
    {
      name: "a funnel summing steps of a number that does not add up",
      id: "funnel",
      key: "value",
      filter: { role: "measure", families: ["number"] } satisfies ColumnFilter,
      result: stepsAndVisitors,
      refused: /^Needs one row for each step/,
    },
  ])(
    "a picker offering $name fails: the chart refuses or misdraws what it offered",
    async (each) => {
      const own = await registry.load(each.id);
      const result = each.result();
      expect(refusals(own, each.id, result).filter((fault) => each.refused.test(fault))).toEqual(
        [],
      );
      const mutant: VisualizationImplementation = {
        ...own,
        panel: offering(own.panel, each.key, each.filter),
      };
      expect(refusals(mutant, each.id, result).some((fault) => each.refused.test(fault))).toBe(
        true,
      );
    },
    // Each draws every choice its picker offers, twice: seconds of work on a busy machine.
    30_000,
  );

  it("a combined chart whose line writes its values over its bars' fails: the words meet", async () => {
    // Revenue in bars and a target just above it in a line, whose values
    // stand where the bars' values do.
    const revenue = [48_210, 51_200, 47_800, 53_900, 55_100, 58_200];
    const result = fixtures.makeResult(
      [
        { name: "month", displayName: "Month", baseType: "datetime", unit: "month" },
        { name: "revenue", displayName: "Revenue", baseType: "integer", kind: "aggregation" },
        { name: "target", displayName: "Target", baseType: "integer", kind: "aggregation" },
      ],
      revenue.map((value, index) => [Date.UTC(2025, index, 1), value, value + 400]),
    );
    const size = { width: 480, height: 280 };
    const context = { ...staticContext(), ...size };
    const settings = {
      labels: true,
      seriesSettings: { target: { display: "line" } },
    };
    const drawing = chart(
      drawWith(await registry.load("combo"), "combo", result, settings, context).drawing,
    );
    expect(smallFaults("combo", drawing, result, settings, size)).toEqual([]);
    const marks = drawing.options.marks.map((mark) =>
      specOf(mark)?.id === "values-target"
        ? text(chartTable(result), {
            id: "values-target",
            x: "month",
            y: { field: "target", offset: -10 },
            label: { field: "target", overlap: "show" },
          })
        : mark,
    );
    const written: ChartDrawing = { ...drawing, options: { ...drawing.options, marks } };
    expect(smallFaults("combo", written, result, settings, size)).toContainEqual(
      expect.stringMatching(/^“[\d,]+” is written over “[\d,]+”$/),
    );
  });

  it("bars that write their values whatever is set fail: Show values is moved by no setting", async () => {
    const result = byTeam();
    const own = await registry.load("bar");
    expect(
      unmoved(heldToSuite(own, "bar", [{ name: "teams", result }], () => true).faults),
    ).not.toContain("“labels” is moved by no setting");
    const mutant = await changed("bar", (input, build) =>
      build({
        ...input,
        settings: { ...(input.settings as Record<string, unknown>), labels: true },
      }),
    );
    expect(
      unmoved(heldToSuite(mutant, "bar", [{ name: "teams", result }], () => true).faults),
    ).toContain("“labels” is moved by no setting");
  });
});

describe("drawings the reader once misread", () => {
  it("reads a ring of one whole slice as one slice, its hole as none", async () => {
    const found = crossResults().find(
      (one) => one.name === "count and total by team, total negative and zero",
    );
    if (found === undefined) throw new Error("no such result");
    const own = await registry.load("pie");
    const drawing = chart(
      drawWith(own, "pie", found.result, { value: "total" }, staticContext()).drawing,
    );
    const svg = renderToSVG({ ...drawing.options, width: 640, height: 360 });
    expect(readDrawing(svg).sectors).toHaveLength(1);
    expect(faultsOf(own, "pie", found.result, { value: "total" })).toEqual([]);
  });

  it("reads a notice its export wraps over two lines as said", async () => {
    const result = fixtures.makeResult([summed("count")], [[25]]);
    const settings = { min: 0, max: 100, bands: [{ to: 100, color: "ochre" }] };
    expect(faultsOf(await registry.load("gauge"), "gauge", result, settings)).toEqual([]);
  });

  it("reads bars along a number axis up the plot, as the axis runs", async () => {
    const settings = { x: "created_at_hour_of_day", series: "created_at_day_of_week" };
    const result = fixtures.ordersByWeekdayAndHour();
    expect(faultsOf(await registry.load("row"), "row", result, settings)).toEqual([]);
  });
});

describe("a gap made to be counted", () => {
  const result = () =>
    fixtures.makeResult(
      [named("team"), summed("count")],
      [
        ["A", 3],
        ["B", null],
        ["C", 6],
      ],
    );
  for (const id of ["bar", "line", "radar"]) {
    it(`${id} that lets Herceg count a measure's missing value fails: Herceg says what Novi does not`, async () => {
      const own = await registry.load(id);
      expect(faultsOf(own, id, result(), {})).toEqual([]);
      const mutant = await changed(id, (input, build) => {
        const drawing = chart(build(input));
        const fields = ((drawing.options.fields ?? []) as FieldRule[]).filter(
          (rule) => rule.expectMissing !== true,
        );
        return { ...drawing, options: { ...drawing.options, fields } };
      });
      expect(faultsOf(mutant, id, result(), {})).toContainEqual(
        expect.stringMatching(/^Herceg says 1 rows of \S+ with no count are not drawn/),
      );
    });
  }
});

describe("clicks made to be wrong", () => {
  it("bars whose clicks stand for nothing fail: a drawn mark's click must stand for its rows", async () => {
    const mutant = await changed("bar", (input, build) => {
      const drawing = chart(build(input));
      const info = drawing.marks.bar;
      if (info === undefined) throw new Error("no bar mark");
      return { ...drawing, marks: { ...drawing.marks, bar: { ...info, click: () => [] } } };
    });
    expect(faultsOf(mutant, "bar", byTeam(), {})).toEqual(["3 clicks on bar stand for nothing"]);
  });

  it("bars whose clicks all name team A fail: a click stands for its own rows", async () => {
    const mutant = await changed("bar", (input, build) => {
      const drawing = chart(build(input));
      const info = drawing.marks.bar;
      if (info === undefined) throw new Error("no bar mark");
      return {
        ...drawing,
        marks: {
          ...drawing.marks,
          bar: { ...info, click: () => [{ column: "team", value: "A" }] },
        },
      };
    });
    // A's names no count; B's and C's name another team.
    expect(faultsOf(mutant, "bar", byTeam(), {})).toEqual([
      expect.stringMatching(/^3 clicks on bar stand for other rows than they are drawn from/),
    ]);
  });

  it("points that stand for their groupings of names alone fail: a point stands for its row", async () => {
    const result = fixtures.ordersByTotalBins();
    const own = await registry.load("scatter");
    const clicks = (faults: readonly string[]) =>
      faults.filter((fault) => /clicks on points/.test(fault));
    expect(clicks(faultsOf(own, "scatter", result, {}))).toEqual([]);
    // Its points named by the groupings of names the result has: none here.
    const mutant = await changed("scatter", (input, build) => {
      const drawing = chart(build(input));
      const info = drawing.marks.points;
      if (info === undefined) throw new Error("no points");
      const names = input.result.columns
        .filter((column) => column.kind === "breakout" && column.baseType === "string")
        .map((column) => column.name);
      return { ...drawing, marks: { points: { ...info, dimensions: names, click: () => [] } } };
    });
    expect(clicks(faultsOf(mutant, "scatter", result, {}))).toEqual([
      expect.stringMatching(/^\d+ clicks on points stand for nothing$/),
    ]);
  });
});

/** Two sums by team and region: what pairs, stacks, and reduced places are drawn of. */
const pairs = () =>
  fixtures.makeResult(
    [named("team"), named("region"), summed("revenue"), summed("cost")],
    [
      ["A", "East", 10, 4],
      ["A", "West", 20, 6],
      ["B", "East", 30, 8],
      ["B", "West", 40, 2],
    ],
  );

/** One sum by team, two rows for team A: a place of several rows. */
const twice = () =>
  fixtures.makeResult(
    [named("team"), summed("count")],
    [
      ["A", 3],
      ["A", 5],
      ["B", 10],
      ["C", 6],
    ],
  );

describe("the new kinds of drawing made to be wrong", () => {
  const split = { x: "team", y: ["revenue", "cost"], series: "region" };
  /** Bars of pairs, their first mark's spec changed by `change`. */
  const pairsChanged = (change: (spec: Record<string, unknown>) => Record<string, unknown>) =>
    changed("bar", (input, build) => {
      const drawing = chart(build(input));
      const [first, ...rest] = drawing.options.marks;
      const spec = specOf(first);
      const info = drawing.marks.bar;
      if (spec === undefined || info === undefined) throw new Error("no bar mark");
      const mark = bar(info.table, change(optionsOf(spec)) as unknown as Parameters<typeof bar>[1]);
      return { ...drawing, options: { ...drawing.options, marks: [mark, ...rest] } };
    });

  it("pairs as they are pass, side by side and in stacks of their own", async () => {
    const own = await registry.load("bar");
    expect(faultsOf(own, "bar", pairs(), split)).toEqual([]);
    expect(faultsOf(own, "bar", pairs(), { ...split, stack: "stacked" })).toEqual([]);
  });

  it("pairs drawn over each other fail: bars cover each other", async () => {
    const mutant = await pairsChanged((spec) => ({ ...spec, dodge: false }));
    expect(faultsOf(mutant, "bar", pairs(), split)).toEqual(["two bars are drawn over each other"]);
  });

  it("pairs stacked in one stack where each measure has its own fail: their bars stand elsewhere", async () => {
    const mutant = await pairsChanged((spec) => ({ ...spec, stack: true }));
    expect(faultsOf(mutant, "bar", pairs(), { ...split, stack: "stacked" })).toEqual([
      "4 of 8 bars stand where the axis names another row",
    ]);
  });

  it("a heatmap that averages a cell's rows of a sum fails: Herceg is asked for their mean", async () => {
    const result = fixtures.makeResult(
      [named("x"), named("y"), summed("v")],
      [
        ["A", "P", 1],
        ["A", "P", 3],
        ["B", "P", 2],
        ["A", "Q", 3],
        ["B", "Q", 4],
      ],
    );
    const settings = { x: "x", y: "y", color: "v" };
    const own = await registry.load("heatmap");
    expect(faultsOf(own, "heatmap", result, settings)).toEqual([]);
    const mutant = await changed("heatmap", (input, build) => {
      const drawing = chart(build(input));
      const spec = specOf(drawing.options.marks[0]);
      const info = drawing.marks.heatmap;
      if (spec === undefined || info === undefined) throw new Error("no heatmap mark");
      const mark = heatmap(info.table, {
        ...optionsOf<Parameters<typeof heatmap>[1]>(spec),
        reduce: "mean",
      });
      return { ...drawing, options: { ...drawing.options, marks: [mark] } };
    });
    expect(faultsOf(mutant, "heatmap", result, settings)).toEqual(
      expect.arrayContaining([
        "heatmap draws places of several rows of v as their mean, not their sum",
        expect.stringContaining("not drawn in the color their value takes on the scale"),
      ]),
    );
  });

  it("a radar showing a spoke's last month in place of their sum fails", async () => {
    const settings = { spokes: "team", value: "count" };
    const own = await registry.load("radar");
    expect(faultsOf(own, "radar", twice(), settings)).toEqual([]);
    const mutant = await changed("radar", (input, build) => {
      const drawing = chart(build(input));
      const spec = specOf(drawing.options.marks[0]);
      const info = drawing.marks.radar;
      if (spec === undefined || info === undefined) throw new Error("no radar mark");
      const { reduce: _, ...rest } = optionsOf(spec);
      // Give the mark the months individually, without either reduction.
      const mark = radar(input.table, rest as unknown as Parameters<typeof radar>[1]);
      return {
        ...drawing,
        marks: { radar: { ...info, table: input.table, members: undefined } },
        options: { ...drawing.options, marks: [mark] },
      };
    });
    expect(faultsOf(mutant, "radar", twice(), settings)).toContain(
      "radar draws places of several rows of count as their last, not their sum",
    );
  });

  it("a pivot that adds up a measure that does not fails: a cell of several values says so", async () => {
    const result = fixtures.makeResult(
      [named("team"), named("region"), { ...summed("average"), additive: false }],
      [
        ["A", "East", 10],
        ["A", "East", 20],
        ["B", "West", 30],
      ],
    );
    const settings = { rows: "team", pivot: "region", measures: ["average"] };
    const own = await registry.load("pivot");
    expect(faultsOf(own, "pivot", result, settings)).toEqual([]);
    const mutant = await changed("pivot", (input, build) => {
      const drawing = build(input);
      if (drawing.kind !== "pivot") throw new Error("not a pivot");
      return { ...drawing, apart: [] };
    });
    expect(faultsOf(mutant, "pivot", result, settings).length).toBeGreaterThan(0);
  });
});

describe("a tooltip made to be wrong", () => {
  it("a waterfall that writes its values as its axis shortens them fails: its text alternative says them short", async () => {
    const result = fixtures.makeResult(
      [
        { name: "step", displayName: "Step", baseType: "string" },
        {
          name: "amount",
          displayName: "Amount",
          baseType: "decimal",
          kind: "aggregation",
          additive: true,
        },
      ],
      [
        ["Revenue", 48_210.46],
        ["Costs", -21_640.2],
        ["Refunds", -2_150.75],
      ],
    );
    expect(
      faultsOf(await registry.load("waterfall"), "waterfall", result, {}).filter((fault) =>
        fault.includes("short"),
      ),
    ).toEqual([]);
    const mutant = await changed("waterfall", (input, build) => {
      const drawing = chart(build(input));
      const y = drawing.options.y ?? {};
      const format = "format" in y ? y.format : undefined;
      if (format === undefined) throw new Error("The waterfall's axis writes its ticks in full.");
      return { ...drawing, options: { ...drawing.options, y: { ...y, tooltipFormat: format } } };
    });
    // Herceg titles no waterfall: its text alternative says what a tooltip would.
    expect(faultsOf(mutant, "waterfall", result, {})).toContainEqual(
      expect.stringMatching(/^its text alternative writes a value short \(.+\), as its axis does$/),
    );
  });

  it("one that writes a value as its axis shortens it fails: its tooltips and its text alternative name no row's value", async () => {
    const result = fixtures.checkoutFunnel();
    expect(faultsOf(await registry.load("bar"), "bar", result, {})).toEqual([]);
    const mutant = await changed("bar", (input, build) => {
      const drawing = chart(build(input));
      // Values inspected as the axis writes its ticks: "48.2K" for 48,210.
      const y = drawing.options.y;
      const format = typeof y === "object" && y !== null && "format" in y ? y.format : undefined;
      if (format === undefined) throw new Error("The bar's value axis writes ticks in full.");
      return {
        ...drawing,
        options: { ...drawing.options, y: { ...drawing.options.y, tooltipFormat: format } },
      };
    });
    const faults = faultsOf(mutant, "bar", result, {});
    expect(faults).toContainEqual(
      expect.stringMatching(/^\d+ tooltips say what no row is \(“.*: -?[\d.,]+[KMBT]”\)$/),
    );
    // Herceg's text alternative writes values as tooltips do.
    expect(faults).toContainEqual(
      expect.stringMatching(/^its text alternative writes no value of its bars as its column does/),
    );
  });

  it.each(["pie", "funnel", "heatmap"])(
    "a %s whose tooltips round its values fails: they name no part's value",
    async (type) => {
      const result =
        type === "heatmap"
          ? fixtures.revenueAndCostByMonthAndRegion()
          : fixtures.revenueByCategory();
      expect(faultsOf(await registry.load(type), type, result, {})).toEqual([]);
      const mutant = await changed(type, (input, build) => {
        const drawing = chart(build(input));
        const fields = [
          ...((drawing.options.fields ?? []) as FieldRule[]),
          { match: "sum_total", format: { maximumFractionDigits: 0 } },
        ];
        return { ...drawing, options: { ...drawing.options, fields } };
      });
      expect(faultsOf(mutant, type, result, {})).toContainEqual(
        expect.stringMatching(/^\d+ tooltips say what no row is/),
      );
    },
  );
});

describe("a waterfall made to be wrong", () => {
  it("one that walks its steps in another order than the result's fails: its bodies stand at totals of no row's", async () => {
    const { profitBridge } = await import("../src/visualizations/waterfall/example.ts");
    const result = profitBridge();
    const settings = { labels: "total" };
    expect(faultsOf(await registry.load("waterfall"), "waterfall", result, settings)).toEqual([]);
    const mutant = await changed("waterfall", (input, build) => {
      const drawing = chart(build(input));
      const x = drawing.options.x;
      if (x === undefined || !("domain" in x) || !Array.isArray(x.domain)) {
        throw new Error("no steps in order");
      }
      const steps = x.domain.map(String);
      // The last step first, the added total kept last.
      const reordered = [steps.at(-2) ?? "", ...steps.slice(0, -2), steps.at(-1) ?? ""];
      return { ...drawing, options: { ...drawing.options, x: { ...x, domain: reordered } } };
    });
    expect(faultsOf(mutant, "waterfall", result, settings)).toContainEqual(
      expect.stringMatching(/steps do not reach from the total before them/),
    );
  });
});

describe("tooltips made to say what no row says", () => {
  it("a treemap whose titles write a number of no row's fails: its titles are read for their numbers", async () => {
    const { revenueByCategoryAndProduct } = fixtures as unknown as Record<string, () => ResultSet>;
    const made =
      (await registry.get("treemap")?.example?.())?.result ?? revenueByCategoryAndProduct?.();
    if (made === undefined) throw new Error("no treemap to draw");
    const result = made;
    expect(faultsOf(await registry.load("treemap"), "treemap", result, {})).toEqual([]);
    const mutant = await changed("treemap", (input, build) => {
      const drawing = chart(build(input));
      const own = specOf(drawing.options.marks[0]);
      const info = drawing.marks.treemap;
      if (own === undefined || info === undefined) throw new Error("no treemap mark");
      const mark = treemap(info.table, {
        ...optionsOf<Parameters<typeof treemap>[1]>(own),
        tooltip: { content: [{ series: true }, " 999,999"] },
      });
      return { ...drawing, options: { ...drawing.options, marks: [mark] } };
    });
    expect(faultsOf(mutant, "treemap", result, {})).toContainEqual(
      expect.stringMatching(/^\d+ tooltips write what no row says/),
    );
  });
});

describe("values written on marks made to read otherwise than their tooltips", () => {
  /** Two series stacked to 100% at one place, values on: shares of a third and two thirds. */
  const shares = () =>
    fixtures.makeResult(
      [
        { name: "x", displayName: "X", baseType: "string" },
        { name: "series", displayName: "Series", baseType: "string" },
        {
          name: "amount",
          displayName: "Amount",
          baseType: "float",
          kind: "aggregation",
          additive: true,
        },
      ],
      [
        ["A", "First", 6954.61],
        ["A", "Second", 13743.64],
      ],
    );

  it("a stack to 100% whose bars write their shares as fractions fails", async () => {
    const result = shares();
    const settings = { x: "x", series: "series", y: ["amount"], stack: "normalized", labels: true };
    expect(faultsOf(await registry.load("bar"), "bar", result, settings)).toEqual([]);
    const mutant = await changed("bar", (input, build) => {
      const drawing = chart(build(input));
      const marks = drawing.options.marks.map((mark) => {
        const own = specOf(mark);
        const info = drawing.marks.bar;
        return own?.type === "bar" && info !== undefined
          ? bar(info.table, {
              ...optionsOf<Parameters<typeof bar>[1]>(own),
              // A format of the bars' own, in place of the shares Herceg writes on a filled stack.
              labels: { format: { maximumFractionDigits: 3 } },
            })
          : mark;
      });
      return { ...drawing, options: { ...drawing.options, marks } };
    });
    expect(faultsOf(mutant, "bar", result, settings)).toContainEqual(
      "it writes 0.336 on its marks where its tooltip writes 33.6%",
    );
  });

  it("a waterfall whose values Herceg writes in a format of its own fails", async () => {
    // The shop's month in euros, as its column writes it.
    const result = fixtures.makeResult(
      [
        { name: "line", displayName: "Line", baseType: "string" },
        {
          name: "amount",
          displayName: "Amount",
          baseType: "float",
          kind: "aggregation",
          additive: true,
          display: { format: { style: "currency", currency: "EUR" } },
        },
      ],
      [
        ["Revenue", 48_210],
        ["Cost of goods", -21_640],
        ["Other income", 1_260],
      ],
    );
    const settings = { labels: "both" };
    expect(faultsOf(await registry.load("waterfall"), "waterfall", result, settings)).toEqual([]);
    const mutant = await changed("waterfall", (input, build) => {
      const drawing = chart(build(input));
      const info = drawing.marks.waterfall;
      const own = specOf(drawing.options.marks[0]);
      if (info === undefined || own === undefined) throw new Error("no waterfall mark");
      const marks = [
        waterfall(info.table, {
          ...optionsOf<Parameters<typeof waterfall>[1]>(own),
          labels: { value: "both" },
        }),
      ];
      return { ...drawing, options: { ...drawing.options, marks }, annotations: [] };
    });
    expect(faultsOf(mutant, "waterfall", result, settings)).toContainEqual(
      expect.stringMatching(
        /^it writes \+48,210 on its marks where its tooltip writes \+€48,210\.00$/,
      ),
    );
  });
});

describe("a waterfall whose steps start at zero", () => {
  it("fails: its steps do not reach from the total before them", async () => {
    const { profitBridge } = await import("../src/visualizations/waterfall/example.ts");
    const result = profitBridge();
    const mutant = await changed("waterfall", (input, build) => {
      const drawing = chart(build(input));
      const spec = specOf(drawing.options.marks[0]);
      const info = drawing.marks.waterfall;
      if (spec === undefined || info === undefined) throw new Error("no waterfall mark");
      const measure = String(spec.measure);
      // Every step a reset: each drawn from zero to its own amount; the
      // table's other fields (its steps' words) as they are.
      const columns: Record<string, ColumnInput> = {};
      for (const name of info.table.fields().filter((field) => field !== measure)) {
        columns[name] =
          info.table.kind(name) === "category"
            ? encodedCategory(Int32Array.from(info.table.categories(name).codes), [
                ...info.table.categories(name).dictionary,
              ])
            : Float64Array.from(info.table.numbers(name));
      }
      const { codes } = info.table.categories(measure);
      columns[measure] = encodedCategory(
        Int32Array.from(codes, () => 0),
        ["absolute"],
      );
      const rows = table(columns);
      const mark = waterfall(rows, {
        ...optionsOf<Parameters<typeof waterfall>[1]>(spec),
      });
      return {
        ...drawing,
        options: { ...drawing.options, marks: [mark] },
        marks: { waterfall: { ...info, table: rows } },
      };
    });
    expect(faultsOf(mutant, "waterfall", result, { closing: "none" })).toContainEqual(
      expect.stringMatching(/steps do not reach from the total before them/),
    );
  });
});

describe("pairs whose written names are one", () => {
  // Sum by “total, North” and “Sum, total” by North are both written “sum, total, North”.
  const result = () =>
    fixtures.makeResult(
      [named("team"), named("region"), summed("sum"), summed("sum, total")],
      [
        ["A", "total, North", 1, 2],
        ["A", "North", 3, 4],
        ["B", "total, North", 5, 6],
        ["B", "North", 7, 8],
      ],
    );
  const settings = { x: "team", y: ["sum", "sum, total"], series: "region" };

  it("pass: the color scale names each pair by its parts", async () => {
    expect(faultsOf(await registry.load("bar"), "bar", result(), settings)).toEqual([]);
  });

  it("fail where the scale names them by their written names, which color no pair", async () => {
    const mutant = await changed("bar", (input, build) => {
      const drawing = chart(build(input));
      const scale = drawing.options.scales?.color;
      if (scale === undefined || !("map" in scale) || !Array.isArray(scale.map)) {
        throw new Error("no scale of pairs");
      }
      const written = (value: unknown) =>
        typeof value === "object" && value !== null && "field" in value && "value" in value
          ? `${String(value.field)}, ${String(value.value)}`
          : String(value);
      const map: Record<string, string> = {};
      for (const [value, color] of scale.map) map[written(value)] = String(color);
      const color = { type: "ordinal" as const, domain: Object.keys(map), map };
      return { ...drawing, options: { ...drawing.options, scales: { color } } };
    });
    expect(faultsOf(mutant, "bar", result(), settings)).toContain(
      "4 pairs of bar are not in its color scale by their parts",
    );
  });
});

describe("charts made to be wrong when small", () => {
  it("a scatter that asks for a tick at every whole number fails in the smallest card: its numbers meet", async () => {
    // Quantities from 101 to 113 against their totals: at a tick each, the
    // axis writes thirteen numbers of three digits across 200 pixels.
    const result = fixtures.makeResult(
      [
        { name: "quantity", displayName: "Quantity", baseType: "integer", kind: "aggregation" },
        { name: "total", displayName: "Total", baseType: "integer", kind: "aggregation" },
      ],
      Array.from({ length: 13 }, (_, index) => [101 + index, (index * 7) % 13]),
    );
    const size = SMALL[SMALL.length - 1] ?? { width: 240, height: 160 };
    const context = { ...staticContext(), width: size.width, height: size.height };
    const own = await registry.load("scatter");
    const drawing = chart(drawWith(own, "scatter", result, {}, context).drawing);
    expect(smallFaults("scatter", drawing, result, {}, size)).toEqual([]);
    const x = drawing.options.x ?? {};
    const crowded: ChartDrawing = {
      ...drawing,
      options: { ...drawing.options, x: { ...x, ticks: { every: 1 } } },
    };
    expect(smallFaults("scatter", crowded, result, {}, size)).toContainEqual(
      expect.stringMatching(/^“\d+” is written over “\d+”$/),
    );
  });

  it("a scatter's axis of whole numbers ticks at whole numbers only", async () => {
    const result = fixtures.makeResult(
      [
        { name: "quantity", displayName: "Quantity", baseType: "integer", kind: "aggregation" },
        { name: "total", displayName: "Total", baseType: "integer", kind: "aggregation" },
      ],
      [
        [1, 3],
        [2, 5],
        [5, 4],
      ],
    );
    const drawing = chart(
      drawWith(await registry.load("scatter"), "scatter", result, {}, staticContext()).drawing,
    );
    const svg = renderToSVG({ ...drawing.options, width: 640, height: 360 });
    const numbers = readDrawing(svg).labels.map((label) => label.text);
    expect(numbers.filter((text) => /^\d+$/.test(text)).length).toBeGreaterThan(2);
    expect(numbers.filter((text) => /\.\d/.test(text))).toEqual([]);
  });

  it("a line that drops its legend on a phone fails: its series are named nowhere", async () => {
    const result = byTeamAndRegion();
    const size = SMALL[0];
    const context = { ...staticContext(), width: size.width, height: size.height };
    const own = await registry.load("line");
    const settings = { x: "team", series: "region" };
    const drawing = chart(drawWith(own, "line", result, settings, context).drawing);
    expect(smallFaults("line", drawing, result, settings, size)).toEqual([]);
    const dropped = { ...drawing, options: { ...drawing.options, legend: false } };
    expect(smallFaults("line", dropped, result, settings, size)).toEqual([
      expect.stringMatching(
        /^2 of 2 series are named nowhere \(East\), and nothing says so, where a legend would take \d+ of \d+ pixels$/,
      ),
    ]);
  });

  it("a row chart whose goal's name keeps off none of its values in the smallest card fails: the words meet", async () => {
    const result = fixtures.revenueByCategory();
    const size = SMALL[SMALL.length - 1] ?? { width: 240, height: 160 };
    const context = { ...staticContext(), width: size.width, height: size.height };
    const settings = { goal: 265537.5 };
    const drawing = chart(
      drawWith(await registry.load("row"), "row", result, settings, context).drawing,
    );
    expect(smallFaults("row", drawing, result, settings, size)).toEqual([]);
    const marks = drawing.options.marks.map((mark) =>
      specOf(mark)?.id === "goal"
        ? rule({
            id: "goal",
            x: settings.goal,
            dash: "--",
            pick: false,
            label: { text: "Goal", place: { attachment: "start" } },
          })
        : mark,
    );
    const named: ChartDrawing = { ...drawing, options: { ...drawing.options, marks } };
    expect(smallFaults("row", named, result, settings, size)).toContainEqual(
      expect.stringMatching(/is written over “Goal”$/),
    );
  });

  it("a row chart that keeps a legend of eight pairs in the smallest card fails: it takes the plot's room", async () => {
    const result = fixtures.revenueByCategoryAndStatus();
    const size = SMALL[SMALL.length - 1] ?? { width: 240, height: 160 };
    const context = { ...staticContext(), width: size.width, height: size.height };
    const own = await registry.load("row");
    const drawing = chart(drawWith(own, "row", result, {}, context).drawing);
    expect(drawing.series.length).toBe(8);
    expect(smallFaults("row", drawing, result, {}, size)).toEqual([]);
    const kept: ChartDrawing = {
      ...drawing,
      options: { ...drawing.options, legend: { place: { side: "top" } } },
    };
    expect(smallFaults("row", kept, result, {}, size)).toContainEqual(
      expect.stringMatching(/^its legend takes \d+ of 160 pixels$/),
    );
  });
});

describe("value axes of whole numbers made to tick between them", () => {
  const count = (name: string) =>
    ({
      name,
      displayName: name,
      baseType: "integer",
      kind: "aggregation",
      additive: true,
    }) as const;
  const byTeam = fixtures.makeResult(
    [{ name: "team", displayName: "Team", baseType: "string" }, count("count")],
    [
      ["A", 1],
      ["B", 2],
      ["C", 1],
    ],
  );
  const steps = fixtures.makeResult(
    [{ name: "step", displayName: "Step", baseType: "string" }, count("amount")],
    [
      ["Opened", 1],
      ["Won", 1],
      ["Lost", -1],
    ],
  );
  const quantities = fixtures.makeResult(
    [
      {
        name: "quantity",
        displayName: "Quantity",
        baseType: "integer",
        kind: "raw",
        role: "measure",
      },
      { name: "items", displayName: "Items", baseType: "integer", kind: "raw", role: "measure" },
    ],
    [1, 2, 2, 3, 4, 5, 5, 5].map((quantity, index) => [quantity, (index % 3) + 1]),
  );
  // Counts of one and two by team: a plot this wide would tick them by
  // fifths. (A whole-number column of rows is written whole, and Herceg
  // ticks it so; a count has no format of its own.)
  const pairs = fixtures.makeResult(
    [{ name: "team", displayName: "Team", baseType: "string" }, count("orders"), count("items")],
    [
      ["A", 1, 1],
      ["B", 2, 1],
      ["C", 1, 2],
      ["D", 2, 2],
    ],
  );
  const prices = fixtures.makeResult(
    [
      { name: "day", displayName: "Day", baseType: "date" },
      { name: "open", displayName: "Open", baseType: "integer", kind: "aggregation" },
      { name: "high", displayName: "High", baseType: "integer", kind: "aggregation" },
      { name: "low", displayName: "Low", baseType: "integer", kind: "aggregation" },
      { name: "close", displayName: "Close", baseType: "integer", kind: "aggregation" },
    ],
    [
      [Date.UTC(2025, 0, 6), 2, 3, 1, 2],
      [Date.UTC(2025, 0, 7), 2, 3, 2, 3],
      [Date.UTC(2025, 0, 8), 3, 3, 1, 1],
    ],
  );
  const cases: { id: string; result: ResultSet; settings: StoredSettings; axis: "x" | "y" }[] = [
    { id: "bar", result: byTeam, settings: {}, axis: "y" },
    { id: "row", result: byTeam, settings: {}, axis: "x" },
    { id: "line", result: byTeam, settings: {}, axis: "y" },
    { id: "area", result: byTeam, settings: {}, axis: "y" },
    { id: "combo", result: byTeam, settings: {}, axis: "y" },
    { id: "waterfall", result: steps, settings: {}, axis: "y" },
    { id: "histogram", result: quantities, settings: { x: "quantity" }, axis: "y" },
    { id: "boxplot", result: pairs, settings: { x: "team", y: "items" }, axis: "y" },
    { id: "violin", result: pairs, settings: { x: "team", y: "items" }, axis: "y" },
    { id: "scatter", result: pairs, settings: { x: "orders", y: "items" }, axis: "x" },
    { id: "candlestick", result: prices, settings: {}, axis: "y" },
  ];
  for (const { id, result, settings, axis } of cases) {
    it(`${id} that asks its axis of whole numbers for eight ticks fails: some stand between them`, async () => {
      const own = await registry.load(id);
      const whole = (faults: string[]) =>
        faults.filter((fault) => / axis of whole numbers /.test(fault));
      expect(whole(faultsOf(own, id, result, settings))).toEqual([]);
      const mutant = await changed(id, (input, build) => {
        const drawing = chart(build(input));
        const own = (drawing.options[axis] ?? {}) as Record<string, unknown>;
        return {
          ...drawing,
          options: { ...drawing.options, [axis]: { ...own, ticks: { count: 8 } } },
        };
      });
      expect(whole(faultsOf(mutant, id, result, settings))).toEqual([
        expect.stringMatching(/axis of whole numbers ticks between them/),
      ]);
    });
  }
});

describe("two value axes made to be named wrong", () => {
  it("a combined chart that names its right axis and not its left fails: each holds one measure", async () => {
    // Revenue in bars and orders, a hundredth as large, in a line on the right.
    const result = fixtures.makeResult(
      [
        { name: "month", displayName: "Month", baseType: "datetime", unit: "month" },
        { name: "revenue", displayName: "Revenue", baseType: "float", kind: "aggregation" },
        { name: "orders", displayName: "Orders", baseType: "integer", kind: "aggregation" },
      ],
      [48_210, 51_200, 47_800].map((value, index) => [
        Date.UTC(2025, index, 1),
        value,
        Math.round(value / 100),
      ]),
    );
    const settings = {};
    expect(faultsOf(await registry.load("combo"), "combo", result, settings)).toEqual([]);
    const mutant = await changed("combo", (input, build) => {
      const drawing = chart(build(input));
      const { title: _, ...left } = drawing.options.y ?? {};
      return { ...drawing, options: { ...drawing.options, y: left } };
    });
    expect(faultsOf(mutant, "combo", result, settings)).toContainEqual(
      expect.stringMatching(/^its left axis holds .+ alone and is not named by it$/),
    );
  });
});

describe("a calendar laid out in other days than its result's", () => {
  const chartOptions = (own: Partial<ChartDrawing["options"]>) =>
    changed("calendar", (input, build) => {
      const drawing = chart(build(input));
      return { ...drawing, options: { ...drawing.options, ...own } };
    });

  it("passes as it is, and fails where its weeks start on another day", async () => {
    const { ordersByDay } = await import("../src/visualizations/calendar/example.ts");
    const result = ordersByDay();
    expect(faultsOf(await registry.load("calendar"), "calendar", result, {})).toEqual([]);
    const faults = faultsOf(await chartOptions({ weekStart: "sun" }), "calendar", result, {});
    expect(faults).toContain("its axis writes “Sun” over the cells of Mon");
    expect(faults).toContainEqual(expect.stringMatching(/cells stand where no row's places are/));
  });

  it("fails where its days are another zone's", async () => {
    const { ordersByDay } = await import("../src/visualizations/calendar/example.ts");
    const mutant = await chartOptions({ timeZone: "America/New_York" });
    expect(faultsOf(mutant, "calendar", ordersByDay(), {})).toContainEqual(
      expect.stringMatching(/tooltips say what no row is/),
    );
  });
});

describe("a timeline whose bars are not its rows' spans", () => {
  const result = () => base("tasks from a start to an end");
  const settings = {
    start: "started_at",
    end: "ended_at",
    lane: "team",
    color: "state",
    label: "task",
  };

  type BarOptions = CustomDataOptions<SchemaOf<Record<string, ColumnInput>>>;

  /** The bars' columns and options, and where each is drawn from and to, in pixels, and in what color. */
  interface Bars {
    columns: Record<string, ColumnInput>;
    options: BarOptions;
    rows: HercegTable;
    from: (at: number) => number;
    to: (at: number) => number;
    color: (own: string) => string;
    headed: boolean;
  }

  /** Where a bar ends as a timeline draws it: long enough to be seen, and a pixel short of the next on its line. */
  const seen = (left: number, right: number, starts: readonly number[]) => {
    const next = Math.min(...starts.filter((start) => start > left && start >= right));
    const long = Math.max(right, left + 3);
    return next - 1 > left ? Math.min(long, next - 1) : long;
  };

  /** A timeline whose bars are drawn again, each from its start to its end but for what is changed. */
  const barsChanged = (change: (bars: Bars) => Partial<Bars>) =>
    changed("timeline", (input, build) => {
      const drawing = chart(build(input));
      const info = drawing.marks.bars;
      const at = drawing.options.marks.findIndex((mark) => specOf(mark)?.id === "bars");
      const spec = specOf(drawing.options.marks[at]);
      if (spec === undefined || info === undefined) throw new Error("no bars");
      const columns: Record<string, ColumnInput> = {};
      for (const name of info.table.fields()) {
        if (info.table.kind(name) === "category") {
          const { codes, dictionary } = info.table.categories(name);
          columns[name] = encodedCategory(Int32Array.from(codes), [...dictionary]);
        } else columns[name] = time(Float64Array.from(info.table.numbers(name)));
      }
      const as: Bars = {
        columns,
        options: optionsOf<BarOptions>(spec),
        rows: info.table,
        from: (x) => x,
        to: (x) => x,
        color: (own) => own,
        headed: false,
      };
      const bars = { ...as, ...change(as) };
      const own = table(bars.columns);
      const [starts, ends] = [own.numbers("started_at"), own.numbers("ended_at")];
      const mark = custom(own, {
        ...bars.options,
        draw({ series, x, y, item, rect, path }) {
          const onLine = new Map<number, number[]>();
          for (const one of series)
            for (let place = 0; place < one.length; place++) {
              const row = one.rowAt(place);
              const line = y(one.y[row] ?? 0);
              onLine.set(line, [...(onLine.get(line) ?? []), x(starts[row] ?? 0)]);
            }
          for (const one of series) {
            const fill = bars.color(one.color);
            for (let place = 0; place < one.length; place++) {
              const row = one.rowAt(place);
              const middle = y(one.y[row] ?? 0);
              const start = x(starts[row] ?? 0);
              const end = seen(start, x(ends[row] ?? 0), onLine.get(middle) ?? []);
              const [left, right] = [bars.from(start), bars.to(end)];
              item(one, row, () => {
                rect(left, middle - 8, right - left, 16, { fill });
                if (!bars.headed) return;
                path(`M${right} ${middle - 8}l8 8l-8 8Z`, { fill });
              });
            }
          }
        },
      } as BarOptions);
      return {
        ...drawing,
        options: {
          ...drawing.options,
          marks: drawing.options.marks.map((one, index) => (index === at ? mark : one)),
        },
        marks: { bars: { ...info, table: own } },
      };
    });

  it("passes as it is, and drawn again as it is", async () => {
    expect(faultsOf(await registry.load("timeline"), "timeline", result(), settings)).toEqual([]);
    expect(faultsOf(await barsChanged(() => ({})), "timeline", result(), settings)).toEqual([]);
  });

  it("fails where every bar stands on one line: they cover each other", async () => {
    const mutant = await barsChanged(({ columns, options, rows }) => {
      const line = String(options.y);
      const { codes, dictionary } = rows.categories(line);
      const first = encodedCategory(
        Int32Array.from(codes, () => codes[0] ?? 0),
        [...dictionary],
      );
      return { columns: { ...columns, [line]: first } };
    });
    expect(faultsOf(mutant, "timeline", result(), settings)).toEqual([
      expect.stringMatching(/bars are drawn over another on their line/),
    ]);
  });

  it("fails where its bars go on past their end, or start before their start", async () => {
    for (const change of [{ to: (x: number) => x + 4 }, { from: (x: number) => x - 4 }]) {
      const mutant = await barsChanged(() => change);
      expect(faultsOf(mutant, "timeline", result(), settings)).toContainEqual(
        expect.stringMatching(/rows have no bar from their start to their end/),
      );
    }
  });

  it("fails where a bar that ended is drawn with a head, as one still open", async () => {
    const mutant = await barsChanged(() => ({ headed: true, to: (x) => x - 8 }));
    expect(faultsOf(mutant, "timeline", result(), settings)).toContainEqual(
      expect.stringMatching(/rows have no bar from their start to their end/),
    );
  });

  it("fails where its fields say its bars start at their end", async () => {
    const mutant = await barsChanged(({ options }) => ({
      options: { ...options, x: ["ended_at", (options.x as readonly string[])[1] ?? ""] } as never,
    }));
    expect(faultsOf(mutant, "timeline", result(), settings)).toContainEqual(
      "Starts chose “Started at”, which nothing drawn reads",
    );
  });

  it("fails where its bars are drawn in another color than their series'", async () => {
    const mutant = await barsChanged(() => ({ color: () => "#123456" }));
    expect(faultsOf(mutant, "timeline", result(), settings)).toEqual([
      expect.stringMatching(/rows' bars are drawn in another color than their series'/),
    ]);
  });

  it("fails where a bar starts an hour late: Herceg is handed other times", async () => {
    const mutant = await barsChanged(({ columns, rows }) => {
      const late = Float64Array.from(rows.numbers("started_at"), (at) => at + 3_600_000);
      return { columns: { ...columns, started_at: time(late) } };
    });
    expect(faultsOf(mutant, "timeline", result(), settings)).toContainEqual(
      expect.stringContaining("bars hands Herceg 6 rows the result does not hold"),
    );
  });
});

describe("a map whose regions are not their countries'", () => {
  const result = () => base("count by country code, over the world");

  /** A map of countries whose regions are made again, of their table and their options. */
  const regionsChanged = (
    change: (
      rows: HercegTable,
      options: Parameters<typeof geoshape>[1],
    ) => ReturnType<typeof geoshape>,
  ) =>
    changed("countries", (input, build) => {
      const drawing = chart(build(input));
      const [ground, regions] = drawing.options.marks;
      const spec = specOf(regions);
      const info = drawing.marks.regions;
      if (ground === undefined || spec === undefined || info === undefined) {
        throw new Error("no regions");
      }
      const mark = change(info.table, optionsOf<Parameters<typeof geoshape>[1]>(spec));
      const { table: own } = mark as unknown as { table: HercegTable };
      return {
        ...drawing,
        options: { ...drawing.options, marks: [ground, mark] },
        marks: { regions: { ...info, table: own } },
      };
    });

  it("passes as it is", async () => {
    expect(faultsOf(await registry.load("countries"), "countries", result(), {})).toEqual([]);
  });

  it("fails where each country's shape is the next one's: it stands where another does", async () => {
    const mutant = await regionsChanged((rows, options) => {
      const shape = String(options?.geometry);
      const { codes, set } = rows.geometries(shape);
      const next = Int32Array.from(codes, (_, row) => codes[(row + 1) % codes.length] ?? -1);
      const { codes: names, dictionary } = rows.categories("country");
      const columns: Record<string, ColumnInput> = {
        country: encodedCategory(Int32Array.from(names), [...dictionary]),
        count: Float64Array.from(rows.numbers("count")),
        [shape]: geometry(set, next),
      };
      return geoshape(table(columns), options);
    });
    expect(faultsOf(mutant, "countries", result(), {})).toContainEqual(
      expect.stringMatching(/regions stand where another country does/),
    );
  });

  it("fails where its color scale runs past its values: a region is not its value's color", async () => {
    const mutant = await regionsChanged((rows, options) =>
      geoshape(rows, { ...options, colorDomain: [0, 80] }),
    );
    expect(faultsOf(mutant, "countries", result(), {})).toContainEqual(
      expect.stringMatching(/regions are not drawn in the color their value takes on the scale/),
    );
  });
});

describe("arrows that do not go from the number before to the number after", () => {
  /** Arrows made again, of their table's columns and their options. */
  const arrowsChanged = (
    change: (
      columns: Record<string, ColumnInput>,
      options: Parameters<typeof segment>[1],
    ) => ReturnType<typeof segment>,
  ) =>
    changed("change", (input, build) => {
      const drawing = chart(build(input));
      const spec = specOf(drawing.options.marks[0]);
      const info = drawing.marks.arrows;
      if (spec === undefined || info === undefined) throw new Error("no arrows");
      const columns: Record<string, ColumnInput> = {};
      for (const name of info.table.fields()) {
        if (info.table.kind(name) === "category") {
          const { codes, dictionary } = info.table.categories(name);
          columns[name] = encodedCategory(Int32Array.from(codes), [...dictionary]);
        } else columns[name] = Float64Array.from(info.table.numbers(name));
      }
      const mark = change(columns, optionsOf<Parameters<typeof segment>[1]>(spec));
      const { table: own } = mark as unknown as { table: HercegTable };
      return {
        ...drawing,
        options: { ...drawing.options, marks: [mark] },
        marks: { arrows: { ...info, table: own } },
      };
    });

  it("passes as it is, in each order", async () => {
    const own = await registry.load("change");
    for (const sort of ["data", "descending", "ascending"]) {
      expect(faultsOf(own, "change", revenueByYear(), { sort }), sort).toEqual([]);
    }
  });

  it("fails where they go from the number after to the one before: their tooltips say otherwise", async () => {
    const mutant = await arrowsChanged((columns, options) =>
      segment(table(columns), { ...options, x: ["this_year", "last_year"] }),
    );
    expect(faultsOf(mutant, "change", revenueByYear(), {})).toEqual([
      "7 arrows are not drawn between the numbers they name",
      "7 arrows are too short to show the way they point",
    ]);
  });

  it("fails where a change too small to see is drawn between its own ends", async () => {
    const result = fixtures.makeResult(
      [
        { name: "team", baseType: "string" },
        ...["before", "after"].map((name) => ({
          name,
          baseType: "integer" as const,
          kind: "aggregation" as const,
        })),
      ],
      [
        ["A", 4000, 4001],
        ["B", 0, 9000],
      ],
    );
    expect(faultsOf(await registry.load("change"), "change", result, {})).toEqual([]);
    const mutant = await arrowsChanged((columns, options) =>
      segment(table(columns), { ...options, x: ["before", "after"] }),
    );
    expect(faultsOf(mutant, "change", result, {})).toEqual([
      "1 arrows are too short to show the way they point",
    ]);
  });

  it("fails where an arrow is drawn further than its head takes to be seen", async () => {
    const mutant = await arrowsChanged((columns, options) => {
      const [, to = ""] = options.x as unknown as string[];
      const past = Float64Array.from(columns[to] as Float64Array, (value) => value * 1.4);
      const lengthened: Record<string, ColumnInput> = { ...columns, past };
      return segment(table(lengthened), { ...options, x: ["last_year", "past"] });
    });
    expect(faultsOf(mutant, "change", revenueByYear(), {})).toContainEqual(
      expect.stringMatching(/^\d+ arrows are not drawn between the numbers they name$/),
    );
  });

  it("fails where they have no heads: nothing says which way they go", async () => {
    const mutant = await arrowsChanged((columns, options) =>
      segment(table(columns), { ...options, caps: { from: "dot" } }),
    );
    expect(faultsOf(mutant, "change", revenueByYear(), {})).toEqual([
      "7 rows have no arrowhead where they end",
    ]);
  });

  it("fails where rises and falls are one series: their color says nothing", async () => {
    const mutant = await arrowsChanged((columns, options) => {
      const direction = String((options as { series?: unknown }).series);
      const one = encodedCategory(new Int32Array(8), ["rise"]);
      return segment(table({ ...columns, [direction]: one }), options);
    });
    expect(faultsOf(mutant, "change", revenueByYear(), {})).toEqual([
      "arrows that point one way are not one series, apart from the others",
    ]);
  });

  it("fails where an arrow between two rows is another name's: it is not between its rows", async () => {
    const mutant = await changed("change", (input, build) => {
      const drawing = chart(build(input));
      const info = drawing.marks.arrows;
      if (info?.members === undefined) throw new Error("no pairs");
      const [first = [], ...others] = info.members;
      return { ...drawing, marks: { arrows: { ...info, members: [...others, first] } } };
    });
    const result = base("count by team and region");
    expect(faultsOf(await registry.load("change"), "change", result, {})).toEqual([]);
    expect(faultsOf(mutant, "change", result, {})).toContainEqual(
      expect.stringMatching(/not drawn between two rows of one number/),
    );
  });

  it("fails where a swap turns the names of the two ends and not the arrows", async () => {
    const mutant = await changed("change", (input, build) => {
      const drawing = chart(build(input));
      const fields = (drawing.options.fields ?? []) as FieldRule[];
      const [from, to] = (specOf(drawing.options.marks[0])?.x ?? []) as string[];
      return {
        ...drawing,
        options: {
          ...drawing.options,
          fields: fields.map((rule) =>
            rule.match === from
              ? { ...rule, match: to ?? "" }
              : rule.match === to
                ? { ...rule, match: from ?? "" }
                : rule,
          ),
        },
      };
    });
    expect(faultsOf(mutant, "change", base("count by team and region"), {})).toEqual([
      expect.stringMatching(/^3 tooltips say what no row is/),
    ]);
  });

  it("fails where the names run in another order than the results do", async () => {
    const mutant = await changed("change", (input, build) => {
      const drawing = chart(build(input));
      const { y } = drawing.options;
      const domain = y !== undefined && "domain" in y && Array.isArray(y.domain) ? y.domain : [];
      return {
        ...drawing,
        options: { ...drawing.options, y: { domain: domain.map(String).reverse() } },
      };
    });
    expect(faultsOf(mutant, "change", revenueByYear(), {})).toEqual([
      expect.stringMatching(/^its axis runs Beauty, Sports, .*; the results run Electronics, /),
    ]);
  });
});
