import type { Json, ResultSet } from "@novi/core";
import { describe, expect, it } from "vitest";
import * as fixtures from "../src/fixtures.ts";
import {
  accepts,
  apartKeys,
  type ColumnControl,
  columnPickers,
  drawWith,
  holdersOf,
  offeredColumns,
  resolveSettings,
  resultStats,
  type StoredSettings,
  shownWhen,
  staleSettings,
  storedColumns,
  type VisualizationImplementation,
} from "../src/index.ts";
import { faultsOf } from "./every.ts";
import { fixtureResults, registry, staticContext } from "./helpers.ts";

/**
 * A picker offers only what its chart takes: for every visualization and
 * every result it fits, each column a picker offers (`offeredColumns`, as
 * the panel reads it), once chosen, is drawn there, and no two pickers
 * apart from each other (`apartKeys`) ever hold one column. What a chart
 * then needs of another picker (rows that share a place to be split, a
 * picker left empty by the choice to be filled) it says in place of the
 * drawing; a picker so left empty offers a column or names the pickers
 * holding what it takes (`holdersOf`), which the panel says under it.
 * What it refuses of the column itself (single times as bars, a radar's
 * two spokes, a funnel's summed steps of a number that does not add up)
 * it is not offered (`every.ts`).
 */

/** What resolved settings hold for a picker, as names. */
function held(settings: unknown, key: string): string[] {
  if (settings === null || typeof settings !== "object") return [];
  return storedColumns((settings as Record<string, Json | undefined>)[key]);
}

/** What resolved settings hold for a key. */
function resolvedOf(settings: unknown, key: string): unknown {
  return settings !== null && typeof settings === "object"
    ? (settings as Record<string, unknown>)[key]
    : undefined;
}

/** Whether a picker shows for these resolved settings, as the panel shows it. */
function shown(
  implementation: VisualizationImplementation,
  control: ColumnControl,
  result: ResultSet,
  stored: StoredSettings,
  settings: unknown,
): boolean {
  return shownWhen(control, {
    panel: implementation.panel,
    columns: result.columns,
    stats: resultStats(result),
    stored,
    resolved: (key) => resolvedOf(settings, key),
  });
}

/** The settings a person makes by choosing `name` with a picker, from `stored` and what it holds now. */
function choosing(
  control: ColumnControl,
  name: string,
  stored: StoredSettings,
  now: readonly string[],
): StoredSettings[] {
  if (control.max === 1) return [{ ...stored, [control.key]: name }];
  const added = now.length < control.max ? [{ ...stored, [control.key]: [...now, name] }] : [];
  return control.min <= 1 ? [...added, { ...stored, [control.key]: [name] }] : added;
}

/** Pairs of pickers apart from each other that hold one column. */
function sharing(implementation: VisualizationImplementation, settings: unknown): string[] {
  return columnPickers(implementation.panel).flatMap((picker) =>
    apartKeys(implementation.panel, picker.key).flatMap((other) =>
      held(settings, picker.key)
        .filter((name) => held(settings, other).includes(name))
        .map((name) => `${picker.key} and ${other} both hold ${name}`),
    ),
  );
}

describe("a picker offers only what its chart takes", () => {
  for (const definition of registry.list()) {
    it(`${definition.id}: each column offered is drawn where it was chosen`, async () => {
      const implementation = await definition.load();
      const faults: string[] = [];
      for (const { name: fixture, result } of fixtureResults()) {
        const stats = resultStats(result);
        if (!definition.suitability(result.columns, stats).fits) continue;
        // From no settings, and from each variation that chooses a column.
        const keys = new Set(columnPickers(implementation.panel).map((picker) => picker.key));
        const starts: StoredSettings[] = [
          {},
          ...(implementation.variations?.(result.columns, stats) ?? []).filter((variation) =>
            Object.keys(variation).some((key) => keys.has(key)),
          ),
        ];
        for (const start of starts) {
          const before = resolveSettings(implementation, result.columns, stats, start);
          for (const pair of sharing(implementation, before.settings)) {
            faults.push(`${fixture} ${JSON.stringify(start)}: ${pair}`);
          }
          for (const picker of columnPickers(implementation.panel)) {
            if (!shown(implementation, picker, result, start, before.settings)) continue;
            const now = held(before.settings, picker.key);
            for (const column of offeredColumns(picker, {
              panel: implementation.panel,
              columns: result.columns,
              stats,
              stored: start,
              resolved: (key) => resolvedOf(before.settings, key),
            })) {
              if (now.includes(column.name)) continue;
              for (const stored of choosing(picker, column.name, start, now)) {
                const after = resolveSettings(implementation, result.columns, stats, stored);
                const where = `${fixture} ${JSON.stringify(stored)}`;
                const refused = after.issues.filter((issue) => issue.key === picker.key);
                if (refused.length > 0) {
                  faults.push(`${where}: ${refused.map((issue) => issue.message).join(" ")}`);
                  continue;
                }
                if (!held(after.settings, picker.key).includes(column.name)) {
                  faults.push(`${where}: ${picker.key} draws ${held(after.settings, picker.key)}`);
                }
                for (const pair of sharing(implementation, after.settings)) {
                  faults.push(`${where}: ${pair}`);
                }
                // A picker the choice left empty says in place what to
                // choose (`holdersOf`): a column of its own, or another
                // column for a picker holding what it takes.
                const state = {
                  panel: implementation.panel,
                  columns: result.columns,
                  stats,
                  stored,
                  resolved: (key: string) => resolvedOf(after.settings, key),
                };
                const idle: string[] = [];
                for (const other of columnPickers(implementation.panel)) {
                  if (other.min === 0 || held(after.settings, other.key).length > 0) continue;
                  // One that takes nothing of this result asks nothing, and the chart draws without it.
                  if (!shown(implementation, other, result, stored, after.settings)) {
                    idle.push(other.key);
                    continue;
                  }
                  if (offeredColumns(other, state).length > 0) continue;
                  if (holdersOf(other, state).length > 0) continue;
                  faults.push(`${where}: ${other.key} holds nothing and has nothing to say`);
                }
                // What a chart needs of another picker it says in its place;
                // a column it would not take there is refused as stale, and
                // one that shows no picker for it cannot be needed.
                try {
                  drawWith(implementation, definition.id, result, stored, staticContext(), stats);
                } catch (error) {
                  if (staleSettings(error) !== undefined || idle.length > 0) {
                    faults.push(
                      `${where}: ${error instanceof Error ? error.message : String(error)}`,
                    );
                  }
                }
              }
            }
          }
        }
      }
      expect(faults).toEqual([]);
    }, 60_000);
  }
});

describe("pickers that may not share a column", () => {
  // Each pair of the panel, with a result of columns both take: what one
  // stores, the other does not offer, either way round.
  const pairs = [
    { type: "bar", a: "x", b: "series", result: fixtures.revenueByCategoryAndStatus },
    { type: "pivot", a: "rows", b: "pivot", result: fixtures.revenueByCategoryAndStatus },
    { type: "heatmap", a: "x", b: "y", result: fixtures.ordersByWeekdayAndHour },
    { type: "sankey", a: "source", b: "target", result: fixtures.revenueByCategoryAndStatus },
    { type: "network", a: "source", b: "target", result: fixtures.revenueByCategoryAndStatus },
    { type: "radar", a: "spokes", b: "series", result: fixtures.revenueByCategoryAndStatus },
    { type: "scatter", a: "x", b: "size", result: fixtures.customersByCity },
    { type: "scatter", a: "y", b: "size", result: fixtures.customersByCity },
    { type: "map", a: "latitude", b: "longitude", result: fixtures.customersByCity },
    { type: "map", a: "longitude", b: "size", result: fixtures.customersByCity },
    { type: "histogram", a: "x", b: "value", result: fixtures.rawOrders },
    { type: "density", a: "x", b: "y", result: fixtures.rawOrders },
    { type: "density", a: "y", b: "value", result: fixtures.rawOrders },
  ] as const;
  for (const { type, a, b, result: make } of pairs) {
    it(`${type}: ${a} and ${b} offer no column the other holds`, async () => {
      const { panel } = await registry.load(type);
      const result = make();
      const pickers = columnPickers(panel);
      const first = pickers.find((picker) => picker.key === a);
      const second = pickers.find((picker) => picker.key === b);
      if (first === undefined || second === undefined) throw new Error("no such picker");
      // A column both take.
      const offered = (control: ColumnControl, stored: StoredSettings) =>
        offeredColumns(control, {
          panel,
          columns: result.columns,
          stats: resultStats(result),
          stored,
          resolved: (key) => stored[key],
        }).map((column) => column.name);
      const both = offered(first, {}).filter((name) => offered(second, {}).includes(name));
      const name = both[0];
      if (name === undefined) throw new Error("no column both take");
      const value = (control: ColumnControl) => (control.max === 1 ? name : [name]);
      expect(offered(second, { [a]: value(first) })).not.toContain(name);
      expect(offered(first, { [b]: value(second) })).not.toContain(name);
    });
  }
});

describe("a combined chart along single times", () => {
  /** Orders at single times, each time once, or some twice. */
  const atTimes = (repeat: boolean) =>
    fixtures.makeResult(
      [
        { name: "at", displayName: "At", baseType: "datetime", kind: "raw" },
        { name: "total", displayName: "Total", baseType: "float", kind: "raw", role: "measure" },
        { name: "items", displayName: "Items", baseType: "integer", kind: "raw", role: "measure" },
      ],
      [0, 1, 2, 3, 4, 5].map((index) => [
        Date.UTC(2025, 2, 10, 9, repeat ? Math.floor(index / 2) : index),
        100 + index,
        1 + (index % 3),
      ]),
    );
  const offeredX = async (result: ResultSet) => {
    const { panel } = await registry.load("combo");
    const x = columnPickers(panel).find((picker) => picker.key === "x");
    if (x === undefined) throw new Error("no x picker");
    return offeredColumns(x, {
      panel,
      columns: result.columns,
      stats: resultStats(result),
      stored: {},
      resolved: () => undefined,
    }).map((column) => column.name);
  };

  it("offers times where each is one row's place, and draws them as lines", async () => {
    const result = atTimes(false);
    expect(await offeredX(result)).toContain("at");
    const combo = await registry.load("combo");
    const drawn = drawWith(combo, "combo", result, { x: "at" }, staticContext());
    expect(drawn.settings).toMatchObject({
      seriesSettings: { total: { display: "line" }, items: { display: "line" } },
    });
    expect(faultsOf(combo, "combo", result, { x: "at" })).toEqual([]);
  });

  it("offers no times two rows share: alone along the axis, a place holds one row", async () => {
    expect(await offeredX(atTimes(true))).not.toContain("at");
  });
});

describe("a picker of times down to a unit", () => {
  const day = { families: ["temporal"], coarsest: "day" } as const;
  const time = { role: "dimension", family: "temporal" } as const;

  it("offers that unit, finer ones, and single times", () => {
    for (const unit of [undefined, "minute", "hour", "day"] as const) {
      expect(accepts(day, { ...time, unit }), String(unit)).toBe(true);
    }
  });

  it("offers no coarser one: a month's one time stands on no day", () => {
    for (const unit of ["week", "month", "quarter", "year"] as const) {
      expect(accepts(day, { ...time, unit }), unit).toBe(false);
    }
  });
});

describe("a picker of a chart that draws two numbers of one grouping, or one number of two", () => {
  const TEAM = { name: "team", displayName: "Team", baseType: "string" } as const;
  const YEAR = { name: "year", displayName: "Year", baseType: "string" } as const;
  const number = (name: string) =>
    ({ name, displayName: name, baseType: "integer", kind: "aggregation" }) as const;
  /** The columns each picker of the chart offers over a result, by its key. */
  const offers = async (result: ResultSet) => {
    const implementation = await registry.load("change");
    const stats = resultStats(result);
    const { settings } = resolveSettings(implementation, result.columns, stats, {});
    return Object.fromEntries(
      columnPickers(implementation.panel).map((picker) => [
        picker.key,
        offeredColumns(picker, {
          panel: implementation.panel,
          columns: result.columns,
          stats,
          stored: {},
          resolved: (key) => resolvedOf(settings, key),
        }).map((column) => column.name),
      ]),
    );
  };

  it("offers the two numbers of one grouping, and nothing to split by", async () => {
    const result = fixtures.makeResult([TEAM, number("a"), number("b")], [["A", 1, 2]]);
    expect(await offers(result)).toEqual({
      name: ["team"],
      from: ["a", "b"],
      to: ["a", "b"],
      value: [],
      split: [],
    });
  });

  it("offers the number of two groupings, and only the one of two values to split by", async () => {
    const result = fixtures.makeResult(
      [TEAM, YEAR, number("a"), number("b")],
      [
        ["A", "2025", 1, 2],
        ["A", "2026", 1, 2],
        ["B", "2025", 1, 2],
        ["C", "2025", 1, 2],
      ],
    );
    expect(await offers(result)).toEqual({
      name: ["team"],
      from: [],
      to: [],
      value: ["a", "b"],
      split: ["year"],
    });
  });

  it("offers either grouping where both hold two values", async () => {
    const result = fixtures.makeResult(
      [TEAM, YEAR, number("a")],
      [
        ["A", "2025", 1],
        ["A", "2026", 1],
        ["B", "2025", 1],
      ],
    );
    expect(await offers(result)).toMatchObject({ name: ["team", "year"], split: ["team", "year"] });
  });
});
