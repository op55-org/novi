import { type Json, type ResultSet, valueAt } from "@novi/core";
import { renderToSVG } from "herceg";
import { describe, expect, it } from "vitest";
import * as fixtures from "../src/fixtures.ts";
import {
  type ChartDrawing,
  clickedValues,
  drawPicture,
  drawsAsPicture,
  drawWith,
  english,
  noticeTexts,
  omissionNotices,
  ownValue,
  recordByName,
  type StoredSettings,
  seriesColors,
} from "../src/index.ts";
import { decoded } from "./drawn.ts";
import { handed } from "./handed.ts";
import { draw, itemClick, registry, render, staticContext } from "./helpers.ts";
import { reported } from "./omissions.ts";
import { asSegments } from "./spans.ts";

/**
 * Names every plain object answers to by itself, and the one that sets an
 * object's prototype. A column, a series, or an axis can be called any of
 * them, and is drawn as one of any other name.
 */
const NAMES = ["constructor", "toString", "__proto__", "hasOwnProperty", "valueOf"] as const;

/** One an object finds on its prototype, and the one that sets it: enough for the whole examples. */
const FOUND_AND_SETTING = ["constructor", "__proto__"] as const;

/** What a drawing would write of something found on an object's prototype. */
const FOUND_ON_OBJECTS = /function|native code|\[object/;

/** A record with one entry, whose key can be "__proto__". */
const under = <T>(name: string, value: T): Record<string, T> => Object.fromEntries([[name, value]]);

/** Settings with a column's name written as another, as a value and as a key. */
function renamed(value: Json, from: string, to: string): Json {
  if (typeof value === "string") return value === from ? to : value;
  if (Array.isArray(value)) return value.map((each) => renamed(each, from, to));
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, each]) => [key === from ? to : key, renamed(each, from, to)]),
  );
}

/** An example with one of its columns called `name`, titled the same whatever it is called. */
function withColumn(
  { result, settings = {} }: { result: ResultSet; settings?: StoredSettings },
  index: number,
  name: string,
) {
  const from = result.columns[index]?.name ?? "";
  const kept = renamed(settings as Json, from, name) as StoredSettings;
  return {
    result: {
      ...result,
      columns: result.columns.map((column, at) => (at === index ? { ...column, name } : column)),
    },
    settings: { ...kept, columns: under(name, { title: "Titled" }) } as StoredSettings,
  };
}

/**
 * Everything a drawing shows but its colors, which follow the name they
 * are of, and the ids of an SVG's own parts.
 */
const shown = (text: string) =>
  text.replaceAll(/herceg-svg-\d+/g, "svg").replaceAll(/#[0-9a-f]{6}\b/gi, "#");

describe("a column with a name every object answers to", () => {
  for (const definition of registry.list()) {
    it(`${definition.id} is drawn as it is under any other name`, async () => {
      const implementation = await registry.load(definition.id);
      const example = await definition.example?.();
      if (example === undefined) throw new Error("It brings no example.");
      for (const index of example.result.columns.keys()) {
        for (const name of FOUND_AND_SETTING) {
          const drawnAs = (called: string) => {
            const { result, settings } = withColumn(example, index, called);
            const context = staticContext();
            const drawn = drawWith(implementation, definition.id, result, settings, context);
            const picture = drawsAsPicture(drawn.drawing)
              ? drawPicture(implementation, definition.id, result, settings, {
                  title: "Sample",
                  theme: "light",
                  locale: "en-US",
                })
              : null;
            return [
              render(drawn.drawing, result, drawn.settings),
              picture?.svg ?? "",
              picture?.description ?? "",
              ...noticeTexts(drawn.notices),
            ].map(shown);
          };
          // As wide as the name, so nothing is laid out otherwise.
          const plain = "q".repeat(name.length);
          const got = drawnAs(name).map((text) => text.replaceAll(name, plain));
          expect(got, `${name} for column ${index + 1}`).toEqual(drawnAs(plain));
        }
      }
    });
  }
});

/** The columns of every table a drawing hands Herceg, a network's of its things among them. */
const columnsHanded = (drawing: ChartDrawing) =>
  drawing.options.marks.flatMap((mark) => {
    const own = handed(mark);
    const nodes = own?.spec.nodes as { fields?: () => readonly string[] } | undefined;
    return [...(own?.table.fields() ?? []), ...(nodes?.fields?.() ?? [])];
  });

/** What a chart is tried on to have it add columns: its own example, and these for what no example needs. */
const ADDING = [
  ...(await Promise.all(
    registry.list().map(async (definition) => {
      const example = await definition.example?.();
      if (example === undefined) throw new Error(`${definition.id} brings no example.`);
      return { id: definition.id, of: "its example", ...example };
    }),
  )),
  {
    id: "network",
    of: "links with no amount",
    result: fixtures.makeResult(
      [
        { name: "from", baseType: "string", kind: "breakout" },
        { name: "to", baseType: "string", kind: "breakout" },
      ],
      [
        ["North", "South"],
        ["South", "West"],
      ],
    ),
  },
  {
    id: "pie",
    of: "amounts no double holds",
    result: fixtures.makeResult(
      [
        { name: "region", baseType: "string", kind: "breakout" },
        {
          name: "sales",
          baseType: "decimal",
          encoding: "string",
          kind: "aggregation",
          additive: true,
        },
      ],
      [
        ["North", "9007199254740993"],
        ["South", "9007199254740995"],
      ],
    ),
  },
];

describe("a column with the name of one a drawing adds to its table", async () => {
  for (const { id, of, ...example } of ADDING) {
    const implementation = await registry.load(id);
    const drawnAs = (index: number, name: string) => {
      const { result, settings } = withColumn(example, index, name);
      const { drawing } = drawWith(implementation, id, result, settings, staticContext());
      return { result, drawing };
    };
    /** The columns a drawing adds, one of the result's being called "plain". */
    const addedTo = (index: number): string[] => {
      const { result, drawing } = drawnAs(index, "plain");
      if (drawing.kind !== "chart") return [];
      const held = new Set(result.columns.map((column) => column.name));
      return [...new Set(columnsHanded(drawing))].filter((name) => !held.has(name));
    };
    const tried = [...example.result.columns.keys()].flatMap((index) =>
      addedTo(index).map((name) => ({ index, name })),
    );
    // Most charts add none, and have nothing to try.
    if (tried.length === 0) continue;
    it(`${id}, of ${of}, is drawn as it is under any other name`, () => {
      for (const { index, name } of tried) {
        const [plain, got] = [drawnAs(index, "plain"), drawnAs(index, name)];
        expect(
          shown(render(got.drawing, got.result)),
          `${JSON.stringify(name)} for column ${index + 1}`,
        ).toBe(shown(render(plain.drawing, plain.result)));
      }
    });
  }
});

/** An example with the first value of one of its columns of names written as another. */
function withValue({ result }: { result: ResultSet }, index: number, name: string): ResultSet {
  const data = result.data[index];
  if (data === undefined) throw new Error("no column");
  const texts = Array.from({ length: result.rowCount }, (_, row) => valueAt(data, row));
  const first = texts.find((text) => typeof text === "string");
  const written = texts.map((text) => (text === first ? name : text)) as string[];
  return {
    ...result,
    columns: result.columns.map((column, at) =>
      at === index ? { ...column, encoding: "string" } : column,
    ),
    data: result.data.map((column, at) => (at === index ? written : column)),
  };
}

/** What each item of a drawing stands for when it is clicked, in the order they are drawn. */
function clicks(drawing: ChartDrawing, result: ResultSet): unknown[] {
  const { listed } = reported(drawing, { width: 640, height: 360 });
  return (listed?.items ?? []).map((item) => {
    const mark = drawing.marks[item.markId ?? ""];
    if (mark === undefined || item.rowTable === "nodes") return [];
    const positions = [...item.rows];
    const [row] = positions;
    return clickedValues(
      itemClick(mark.table, {
        markId: item.markId ?? "",
        groups: [],
        positions,
        ...(positions.length === 1 && row !== undefined ? { row } : {}),
      }),
      { result, drawing },
    );
  });
}

describe("a value with a name every object answers to", () => {
  for (const definition of registry.list()) {
    it(`${definition.id} draws it and is clicked as with any other name`, async () => {
      const implementation = await registry.load(definition.id);
      const example = await definition.example?.();
      if (example === undefined) throw new Error("It brings no example.");
      for (const [index, column] of example.result.columns.entries()) {
        if (column.baseType !== "string") continue;
        for (const name of FOUND_AND_SETTING) {
          const drawnAs = (called: string) => {
            const result = withValue(example, index, called);
            const context = staticContext();
            const settings = {
              ...example.settings,
              // Written the same whatever it is, so nothing is laid out otherwise.
              columns: under(column.name, {
                display: { mappings: [{ value: called, text: "Titled" }] },
              }),
              seriesSettings: under(called, { title: "Titled" }),
            };
            const drawn = drawWith(implementation, definition.id, result, settings, context);
            // Its words: marks are listed by their colors, which follow the name.
            const words = render(drawn.drawing, result, drawn.settings).matchAll(/>([^<]+)</g);
            return [
              ...[...words].map(([, text = ""]) => text).sort(),
              ...noticeTexts(drawn.notices),
              JSON.stringify(drawn.drawing.kind === "chart" ? clicks(drawn.drawing, result) : []),
            ];
          };
          const plain = "q".repeat(name.length);
          const got = drawnAs(name).map((text) => text.replaceAll(name, plain));
          expect(got, `${name} in column ${index + 1}`).toEqual(drawnAs(plain));
        }
      }
    });
  }
});

describe("a pivot too wide for its grid, shown as a table", () => {
  it.each(NAMES)("draws a column called %s as wide as any other", async (name) => {
    const widths = async (called: string) => {
      const result = fixtures.makeResult(
        [
          { name: called, displayName: "Team", baseType: "string" },
          { name: "region", displayName: "Region", baseType: "string" },
          { name: "count", displayName: "Count", baseType: "integer", kind: "aggregation" },
        ],
        Array.from({ length: 1100 }, (_, index) => ["A", `R${index}`, 1]),
      );
      const { drawing } = await draw("pivot", result, { rows: called, pivot: "region" });
      if (drawing.kind !== "grid") throw new Error("Not a table");
      render(drawing, result);
      return drawing.columns.map(({ width }) => width);
    };
    expect(await widths(name)).toEqual(await widths("team"));
  });
});

/** Sales of five teams with these names, by month: each month a row for each. */
function teams() {
  const months = [0, 1, 2].map((month) => Date.UTC(2025, month, 1));
  return fixtures.makeResult(
    [
      { name: "month", displayName: "Month", baseType: "datetime", unit: "month" },
      { name: "team", displayName: "Team", baseType: "string" },
      {
        name: "sales",
        displayName: "Sales",
        baseType: "float",
        kind: "aggregation",
        additive: true,
      },
    ],
    months.flatMap((month, at) => NAMES.map((name, index) => [month, name, 10 + index * 5 + at])),
  );
}

/** Rows of these names, three of each: the name, the one after it, and an amount. */
function pairs() {
  return fixtures.makeResult(
    [
      { name: "team", displayName: "Team", baseType: "string", kind: "raw" },
      { name: "next", displayName: "Next", baseType: "string", kind: "raw" },
      { name: "hours", displayName: "Hours", baseType: "float", kind: "raw", role: "measure" },
    ],
    NAMES.flatMap((name, index) =>
      [1, 2, 3].map((hours) => [name, NAMES[(index + 1) % NAMES.length] ?? "", index + hours]),
    ),
  );
}

describe("a series with a name every object answers to", () => {
  it.each([
    ["line", {}],
    ["bar", {}],
    ["area", {}],
    ["row", { x: "month", series: "team" }],
    ["pie", { dimension: "team" }],
    ["pivot", {}],
    ["table", {}],
    ["violin", { x: "team", y: "hours" }, pairs],
    ["network", { source: "team", target: "next" }, pairs],
    ["tree", { path: ["team", "next"] }, pairs],
  ] as [string, StoredSettings, (() => ResultSet)?][])(
    "%s names it",
    async (type, settings, rows = teams) => {
      const result = rows();
      const drawn = await draw(type, result, settings);
      const texts = [decoded(render(drawn.drawing, result, drawn.settings))];
      if (drawsAsPicture(drawn.drawing)) {
        const options = { title: "Sample", theme: "light", locale: "en-US" } as const;
        const picture = drawPicture(await registry.load(type), type, result, settings, options);
        texts.push(decoded(picture.svg));
      }
      for (const text of texts) {
        expect(text).not.toMatch(FOUND_ON_OBJECTS);
        for (const name of NAMES) expect(text).toContain(name);
      }
    },
  );

  it.each(
    NAMES.flatMap((name) => [
      ["line", name, teams, {}],
      ["tree", name, pairs, { path: ["team", "next"] }],
    ]) as [string, string, () => ResultSet, StoredSettings][],
  )(
    "in a %s, %s takes the color and the title set for it, and no other does",
    async (type, name, rows, settings) => {
      const drawn = await draw(type, rows(), {
        ...settings,
        seriesSettings: under(name, { color: "#7a3fb2", title: "Renamed" }),
      });
      const drawing = drawn.drawing as ChartDrawing;
      const own = drawing.series.find((series) => series.key === name);
      expect(own).toMatchObject({ label: "Renamed", color: "#7a3fb2" });
      const others = drawing.series.filter((series) => series.key !== name);
      expect(others.map((series) => series.label)).toEqual(NAMES.filter((each) => each !== name));
      for (const other of others) expect(other.color).toMatch(/^#[0-9a-f]{6}$/i);
    },
  );

  it("has a color of the palette where none is chosen", () => {
    const colors = seriesColors([...NAMES], "light", {});
    expect(Object.keys(colors).sort()).toEqual([...NAMES].sort());
    for (const color of Object.values(colors)) expect(color).toMatch(/^#[0-9a-f]{6}$/i);
  });
});

describe("a group and a value with a name every object answers to", () => {
  const text = (name: string, displayName: string) =>
    ({ name, displayName, baseType: "string", kind: "breakout" }) as const;
  const time = (name: string, displayName: string) =>
    ({ name, displayName, baseType: "datetime", kind: "breakout" }) as const;
  const SALES = {
    name: "sales",
    displayName: "Sales",
    baseType: "integer",
    kind: "aggregation",
    additive: true,
  } as const;
  const [first = "", second = ""] = NAMES;
  const day = (date: number) => Date.UTC(2026, 0, date);
  /** What a drawing writes, its tooltips as titles where Herceg gives a mark any. */
  const written = async (type: string, result: ResultSet, settings: StoredSettings) => {
    const { drawing, notices } = await draw(type, result, settings);
    if (drawing.kind !== "chart") throw new Error("not a chart");
    const { options } = drawing;
    const told = { ...drawing, options: { ...options, marks: options.marks.map(asSegments) } };
    const texts = [decoded(render(told, result)), ...noticeTexts(notices)].join("\n");
    expect(texts).not.toMatch(FOUND_ON_OBJECTS);
    return { drawing, texts, notices: noticeTexts(notices) };
  };
  /** What a click on a row of a chart's mark stands for. */
  const clicked = (drawing: ChartDrawing, result: ResultSet, markId: string, row: number) => {
    const table = drawing.marks[markId]?.table;
    if (table === undefined) throw new Error(`no ${markId}`);
    return clickedValues(itemClick(table, { markId, row, groups: [] }), { result, drawing });
  };

  it("are a timeline's lanes, its colors, and the names on its bars", async () => {
    const result = fixtures.makeResult(
      [
        text("lane", "Lane"),
        text("state", "State"),
        text("task", "Task"),
        time("start", "Start"),
        time("end", "End"),
      ],
      NAMES.map((name, index) => [
        name,
        NAMES[(index + 1) % NAMES.length] ?? "",
        NAMES[(index + 2) % NAMES.length] ?? "",
        day(1),
        day(9),
      ]),
    );
    const settings = { lane: "lane", color: "state", label: "task" };
    const { drawing, texts } = await written("timeline", result, {
      ...settings,
      seriesSettings: under(second, { color: "#7a3fb2" }),
    });
    expect(drawing.series.map(({ key }) => key).sort()).toEqual([...NAMES].sort());
    for (const { key, color } of drawing.series) {
      expect(color).toMatch(/^#[0-9a-f]{6}$/i);
      expect(color === "#7a3fb2", key).toBe(key === second);
    }
    for (const name of NAMES) expect(texts).toContain(`${name}, Start: `);
    expect(clicked(drawing, result, "bars", 0)).toContainEqual({ column: "lane", value: first });
  });

  it("are a before and after's names, and the two values it goes between", async () => {
    const result = fixtures.makeResult(
      [text("team", "Team"), text("side", "Side"), SALES],
      NAMES.flatMap((name, index) => [
        [name, first, index],
        [name, second, index * 2],
      ]),
    );
    const { drawing, texts } = await written("change", result, { name: "team", split: "side" });
    expect(texts).toContain(`Sales: ${first} to ${second}`);
    for (const [index, name] of NAMES.entries()) {
      expect(texts).toContain(`${name}, ${first}: ${index}, ${second}: ${index * 2}, Change: `);
    }
    expect(clicked(drawing, result, "arrows", 0)[0]).toEqual({ column: "team", value: first });
  });

  it("are no country, and counted", async () => {
    const result = fixtures.makeResult(
      [text("country", "Country"), SALES],
      [["Spain", 1], ...NAMES.map((name, index) => [name, index])],
    );
    const { notices } = await written("countries", result, {});
    expect(notices).toEqual([
      `${NAMES.length} rows have a Country that is not on the map and are not shown.`,
    ]);
  });

  it("are the groups a calendar's day adds up, each said by a click", async () => {
    const result = fixtures.makeResult(
      [time("at", "At"), text("team", "Team"), SALES],
      NAMES.map((name, index) => [day(3), name, index + 1]),
    );
    const { drawing } = await written("calendar", result, { color: "sales" });
    const [, sales] = clicked(drawing, result, "days", 0);
    expect(sales).toEqual({
      column: "sales",
      of: NAMES.map((value) => [
        { column: "at", value: day(3) },
        { column: "team", value },
      ]),
      whole: true,
    });
  });
});

describe("an axis with a name every object answers to", () => {
  /** Three measures, one of them on an axis of its own called `title`. */
  const result = fixtures.makeResult(
    [
      { name: "team", displayName: "Team", baseType: "string" },
      { name: "revenue", displayName: "Revenue", baseType: "float", kind: "aggregation" },
      { name: "orders", displayName: "Orders", baseType: "integer", kind: "aggregation" },
      { name: "rate", displayName: "Rate", baseType: "float", kind: "aggregation" },
    ],
    [
      ["A", 700000, 420, 0.12],
      ["B", 900000, 380, 0.3],
    ],
  );
  const stored = (title: string): StoredSettings => ({
    seriesSettings: { orders: { axis: "right" }, rate: { axis: "own", title } },
  });

  it.each(["bar", "area", "row"])(
    "is not read off what every object has where measures share one: %s",
    async (type) => {
      // As if "orders" were such a name, and what every object answers with had an axis.
      const answer = { value: { axis: "right" }, configurable: true, writable: true };
      Object.defineProperty(Object.prototype, "orders", answer);
      try {
        const { drawing } = await draw(type, result, { y: ["revenue", "orders"] });
        expect((drawing as ChartDrawing).options.yRight).toBeUndefined();
      } finally {
        Reflect.deleteProperty(Object.prototype, "orders");
      }
    },
  );

  it.each(NAMES)("%s is drawn, and said by its name where it does not fit", async (name) => {
    const wide = (await draw("line", result, stored(name))).drawing as ChartDrawing;
    expect(decoded(render(wide, result))).toContain(`axis ${name}`);
    // Too narrow for any axis: the two sides are said in Herceg's words for them.
    const size = { width: 100, height: 200 };
    const narrow = (await draw("line", result, stored(name), { ...staticContext(), ...size }))
      .drawing as ChartDrawing;
    const { reports } = renderToSVG({ ...narrow.options, ...size }, { report: true });
    const report = reports[0];
    if (!report) throw new Error("No report");
    expect(omissionNotices(report, narrow, result, english()).map((n) => n.text)).toEqual([
      `The ${name} axis does not fit. Its values are still shown.`,
      "The right axis does not fit. Its values are still shown.",
      "The left axis does not fit. Its values are still shown.",
    ]);
    const picture = drawPicture(await registry.load("line"), "line", result, stored(name), {
      title: "Sample",
      theme: "light",
      locale: "en-US",
      ...size,
    });
    expect(picture.notices.map((notice) => notice.text)).toContain(
      `The ${name} axis does not fit. Its values are still shown.`,
    );
  });
});

describe("a record by name", () => {
  it.each(NAMES)("holds %s only once it is put there", (name) => {
    const record = recordByName<number>();
    expect(record[name]).toBeUndefined();
    record[name] = 1;
    expect(record[name]).toBe(1);
    expect(Object.entries(record)).toEqual([[name, 1]]);
    expect(Object.entries(recordByName(Object.entries(record)))).toEqual([[name, 1]]);
  });

  it.each(NAMES)("reads %s of a plain object only where the object holds it", (name) => {
    expect(ownValue<unknown>({}, name)).toBeUndefined();
    expect(ownValue<unknown>(undefined, name)).toBeUndefined();
    expect(ownValue(under(name, 1), name)).toBe(1);
  });
});
