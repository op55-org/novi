import { type ClickedValue, pivotColumns, type ViewWindowAnswer } from "@novi/core";
import { createPivotGridModel } from "herceg/grid/pivot";
import type { GridPivotSort } from "herceg/grid/remote";
import { describe, expect, it, vi } from "vitest";
import { clickedValues } from "../src/click.ts";
import { type ColumnSpec, makeResult } from "../src/fixtures.ts";
import { pivotCellClick, pivotModelOptions } from "../src/grid.ts";
import {
  pivotAggregates,
  ReadingTooLarge,
  remotePivotModelOptions,
  tableSource,
} from "../src/remote.ts";
import { PivotHeadingMismatch, ReadingPivotModel, remotePivotClick } from "../src/remote-pivot.ts";
import { toHercegTable } from "../src/table.ts";
import { type FixtureRow, WindowsFixture } from "../src/windows-fixture.ts";
import { draw } from "./helpers.ts";

const down = { name: "down", baseType: "string" } as const;
const across = { name: "across", baseType: "string" } as const;
const amount: ColumnSpec = {
  name: "amount",
  baseType: "float",
  kind: "aggregation",
  additive: true,
};
const rate: ColumnSpec = { ...amount, name: "rate", additive: false };
const stamp: ColumnSpec = { ...rate, name: "stamp", baseType: "datetime" };
const rows: FixtureRow[] = [
  { down: "A", across: "East", amount: 3.25, rate: 6, stamp: 0 },
  { down: "A", across: "East", amount: 5.25, rate: 6, stamp: 0 },
  { down: "A", across: "West", amount: null, rate: null, stamp: null },
  { down: "B", across: null, amount: 2, rate: 7, stamp: -62167219200000 },
  { down: null, across: "East", amount: 4, rate: 9, stamp: 60000 },
];

async function models(
  data: FixtureRow[],
  measures: ColumnSpec[],
  keys: ColumnSpec[] = [down, across],
  {
    cut,
    cells,
    ...blocks
  }: { cut?: number; cells?: number; blockSize?: number; cachedBlocks?: number } = {},
) {
  const axes = keys.map((key) => key.name);
  const result = makeResult(
    [...keys, ...measures],
    data.map((row) => [...keys, ...measures].map((c) => row[c.name] ?? null)),
  );
  const { drawing } = await draw("pivot", result, {
    rows: axes[0] ?? null,
    pivot: axes[1] ?? null,
    measures: measures.map((c) => c.name),
    totals: true,
  });
  if (drawing.kind !== "pivot") throw new Error("Expected a pivot");
  const localOptions = pivotModelOptions(drawing, toHercegTable(result));
  const local = createPivotGridModel(localOptions);
  const server = new WindowsFixture({
    columns: result.columns,
    rows: data,
    ...(cut ? { cut } : {}),
    ...(cells ? { cells } : {}),
  });
  const source = tableSource({
    columns: result.columns,
    read: server.read,
    only: pivotAggregates(drawing, result),
    pivotKeys: axes,
  });
  const remote = new ReadingPivotModel({
    ...remotePivotModelOptions(drawing, source),
    settleDelay: 0,
    ...blocks,
  });
  remote.setViewport(1000, 500);
  await vi.waitFor(
    () => {
      if (remote.status.error) throw remote.status.error;
      expect(remote.row(0).kind).toBe("row");
    },
    { interval: 5 },
  );
  const sort = async (key: GridPivotSort) => {
    remote.setQuery({ ...remote.query, pivot: { ...remote.query.pivot, sort: [key] } });
    await vi.waitFor(() => {
      if (remote.status.error) throw remote.status.error;
      expect(remote.row(0).kind).toBe("row");
    });
  };
  const read = (model: typeof local | typeof remote) => ({
    titles: model.columnLayout.map((c) => c.title),
    headings: model.columnLayout.map((c) => c.headings.map((h) => h.title)),
    rows: Array.from({ length: model.rowCount }, (_, row) =>
      model.columnLayout.map((_, i) => model.textAt(row, i)),
    ),
    totals:
      model.totalsRow === null
        ? null
        : model.columnLayout.map((_, i) => model.totalsRow?.textAt(i)),
  });
  return {
    local: read(local),
    remote: read(remote),
    server,
    model: remote,
    drawing,
    source,
    sort,
    clicks(rowIndex: number, i: number) {
      const click = pivotCellClick(localOptions.data, local, {
        rowIndex,
        column: local.columnLayout[i]?.id ?? "",
      });
      const other = remotePivotClick(remote, drawing, {
        rowIndex,
        column: remote.columnLayout[i]?.id ?? "",
      });
      const context = { result, drawing };
      return [
        click ? clickedValues(click, context) : [],
        other ? clickedValues(other, context) : [],
      ];
    },
    close() {
      localOptions.data.dispose();
      remote.dispose();
    },
  };
}

/**
 * A click's values as a pivot read in windows names them: a number of
 * several rows is of every one holding its keys, and its groups, which no
 * window brings, are said only where the keys name one in full.
 */
const unlisted = (values: readonly ClickedValue[]): ClickedValue[] => {
  const full = values.filter((value) => !("of" in value)).length === 2;
  return values.map((value) =>
    "of" in value && value.of !== undefined && !full
      ? { column: value.column, of: [], ...(value.whole ? { whole: true } : {}) }
      : value,
  );
};

describe("the same pivot of the whole answer in the page and in windows", () => {
  for (const measures of [
    [amount],
    [rate],
    [amount, rate, stamp],
    [{ ...amount, baseType: "integer" as const }],
  ]) {
    it(
      "matches headings, cells, missing keys, clicks and totals for " +
        measures.map((c) => `${c.name} ${c.baseType}`).join(", "),
      async () => {
        const pair = await models(rows, measures);
        try {
          expect(pair.remote).toEqual(pair.local);
          for (let r = 0; r < pair.local.rows.length; r++)
            for (let i = 0; i < pair.local.titles.length; i++) {
              const [here = [], there] = pair.clicks(r, i);
              expect(there, `row ${r} column ${i}`).toEqual(unlisted(here));
            }
          expect(pair.server.asked.map((a) => a.window.part)).toEqual([
            "across",
            "totals",
            "pivot",
          ]);
        } finally {
          pair.close();
        }
      },
    );
  }
  it("reads times and yes-or-no keys with the same labels and drill values", async () => {
    const pair = await models(
      [
        { down: -62167219200000, across: false, rate: 0 },
        { down: -62167219200000, across: false, rate: null },
        { down: 0, across: true, rate: 5 },
        { down: null, across: null, rate: 7 },
      ],
      [rate],
      [
        { ...down, baseType: "datetime" },
        { ...across, baseType: "boolean" },
      ],
    );
    try {
      expect(pair.remote).toEqual(pair.local);
      for (const row of [0, 1, 2]) {
        const [here = [], there] = pair.clicks(row, row + 1);
        expect(there).toEqual(unlisted(here));
      }
    } finally {
      pair.close();
    }
  });

  it("shows one value once, says where there are several and never totals a mixed pivot", async () => {
    const pair = await models([...rows, { ...rows[0], rate: 7 }], [amount, rate]);
    try {
      expect(pair.remote.totals).toBeNull();
      expect(pair.remote.rows[0]?.[2]).toBe("Several values");
      expect(pair.remote).toEqual(pair.local);
      // Several values are no one record's, so a click says none: it is of every record of the cell.
      const [here, there] = pair.clicks(0, 2);
      expect(there).toEqual(here);
      expect(there).toHaveLength(3);
      expect(there?.at(-1)).toMatchObject({ column: "rate", whole: true });
      expect(there?.at(-1)).not.toHaveProperty("value");
    } finally {
      pair.close();
    }
  });

  it("holds text, yes and no, none and several in a cell, and drills and sorts by them", async () => {
    const pair = await models(
      [
        { down: "A", across: "East", word: "red", done: true },
        { down: "A", across: "West", word: "red", done: true },
        { down: "A", across: "West", word: "red", done: true },
        { down: "B", across: "East", word: "a\0b", done: false },
        { down: "B", across: "West", word: null, done: null },
        { down: "C", across: "East", word: "red", done: true },
        { down: "C", across: "East", word: "Red", done: false },
        { down: "C", across: "West", word: "", done: null },
        { down: "D", across: null, word: "red", done: false },
      ],
      [
        { ...rate, name: "word", baseType: "string", display: { missing: "No word" } },
        { ...rate, name: "done", baseType: "boolean" },
      ],
    );
    try {
      expect(pair.remote).toEqual(pair.local);
      expect(pair.remote.rows.map((row) => row.slice(1, 3))).toEqual([
        ["red", "Yes"],
        ["a␀b", "No"],
        ["Several values", "Several values"],
        ["", ""],
      ]);
      expect(pair.remote.rows[1]?.[3]).toBe("No word");
      expect(pair.remote.totals).toBeNull();
      for (let r = 0; r < pair.local.rows.length; r++)
        for (let i = 0; i < pair.local.titles.length; i++) {
          const [here, there] = pair.clicks(r, i);
          expect(there, `row ${r} column ${i}`).toEqual(here);
        }
      const { model, sort } = pair;
      for (const aggregate of ["word", "done"])
        for (const order of ["ascending", "descending"] as const) {
          await sort({ across: "East", aggregate, order });
          expect(Array.from({ length: 4 }, (_, i) => model.textAt(i, 0))).toEqual([
            ...(order === "ascending" ? ["B", "A"] : ["A", "B"]),
            "C",
            "D",
          ]);
        }
    } finally {
      pair.close();
    }
  });

  it("opens a cell by what its column says it shows, whatever the names look like", async () => {
    // Each is what an id of the grid's columns can look like.
    const [d, a, m] = ['["total","down"]', '["cell",null,"rate"]', '["down"]'];
    const pair = await models(
      rows.map((row) => ({
        [d]: row.down ?? null,
        [a]: row.across ?? null,
        [m]: row.amount ?? null,
      })),
      [{ ...amount, name: m }],
      [
        { ...down, name: d },
        { ...across, name: a },
      ],
    );
    try {
      expect(pair.remote).toEqual(pair.local);
      for (let r = 0; r < pair.local.rows.length; r++)
        for (let i = 0; i < pair.local.titles.length; i++) {
          const [here = [], there] = pair.clicks(r, i);
          expect(there, `row ${r} column ${i}`).toEqual(unlisted(here));
        }
    } finally {
      pair.close();
    }
  });

  it("writes amounts a double cannot hold beside ones it can", async () => {
    const big = "9007199254740993";
    const pair = await models(
      [
        { down: "A", across: "East", amount: big },
        { down: "A", across: "West", amount: 5 },
        { down: "B", across: "East", amount: 7 },
        { down: "B", across: "West", amount: null },
      ],
      [{ ...amount, baseType: "integer", encoding: "string" }],
    );
    try {
      expect(pair.remote).toEqual(pair.local);
      const [here, there] = pair.clicks(0, 1);
      expect(there).toEqual(here);
      expect(there?.at(-1)).toMatchObject({ value: big });
    } finally {
      pair.close();
    }
  });
});

describe("what a cell the grid holds says and opens", () => {
  /** 100 blocks of two rows: a record without a value, one with one, and two that agree, in turn. */
  const data = Array.from({ length: 200 }, (_, i) => ({
    down: String(i).padStart(3, "0"),
    across: "East",
    rate: i % 3 === 0 ? null : i,
  })).flatMap((row, i) => (i % 3 === 2 ? [row, { ...row }] : [row]));
  const open = () =>
    models(data, [{ ...rate, display: { missing: "No rate" } }], undefined, {
      blockSize: 2,
      cachedBlocks: 2,
    });
  type Pair = Awaited<ReturnType<typeof open>>;
  const show = async ({ model }: Pair, row: number) => {
    model.scrollTo({ top: row * model.rowHeight });
    await vi.waitFor(() => {
      if (model.status.error) throw model.status.error;
      expect(model.row(row).kind).toBe("row");
    });
  };
  const toTheEnd = async (pair: Pair) => {
    for (let row = 0; row < 200; row += 6) await show(pair, row);
    await show(pair, 199);
  };
  const first = ["No rate", "1", "2"];
  const texts = ({ model }: Pair, at: number) =>
    Array.from({ length: 3 }, (_, i) => model.textAt(at + i, 1));

  it("keeps them while the row is focused, however many blocks are read meanwhile", async () => {
    const pair = await open();
    const { model, server } = pair;
    try {
      model.focusCell(0, model.columnLayout[1]?.id ?? "");
      const [here, before] = pair.clicks(0, 1);
      expect(before).toEqual(here);
      expect(before?.at(-1)).toMatchObject({ value: null });
      await toTheEnd(pair);
      const asked = server.asked.filter((a) => a.window.part === "pivot").length;
      expect(asked).toBeGreaterThan(40);
      // The grid let every block between go, and held the focused one.
      expect(model.row(100).kind).toBe("placeholder");
      expect(model.row(0).kind).toBe("row");
      expect(model.textAt(0, 1)).toBe("No rate");
      expect(model.single(0, "East")).toBe(true);
      expect(pair.clicks(0, 1)[1]).toEqual(before);
    } finally {
      pair.close();
    }
  });

  it("opens nothing on a row the grid let go, and the same as before once it is read again", async () => {
    const pair = await open();
    const { model, drawing } = pair;
    try {
      const before = [0, 1, 2].map((row) => pair.clicks(row, 1)[1]);
      // The last is of two records, so it says no value of one.
      expect(before.map((click) => click?.map((one) => "value" in one))).toEqual([
        [true, true, true],
        [true, true, true],
        [true, true, false],
      ]);
      await toTheEnd(pair);
      const at = { rowIndex: 0, column: model.columnLayout[1]?.id ?? "" };
      expect(model.row(0).kind).toBe("placeholder");
      expect(model.single(0, "East")).toBeUndefined();
      expect(remotePivotClick(model, drawing, at)).toBeUndefined();
      await show(pair, 0);
      await vi.waitFor(() => expect(texts(pair, 0)).toEqual(first));
      expect([0, 1, 2].map((row) => pair.clicks(row, 1)[1])).toEqual(before);
    } finally {
      pair.close();
    }
  });

  it("goes with the rows into another order", async () => {
    const pair = await open();
    const { model } = pair;
    try {
      await pair.sort({ field: "down", order: "descending" });
      await vi.waitFor(() => expect(texts(pair, 0)).toEqual(["199", "No rate", "197"]));
      expect([0, 1, 2].map((row) => model.single(row, "East"))).toEqual([true, true, false]);
    } finally {
      pair.close();
    }
  });
});

// Each permitted difference has its own example. The remaining text and
// counts, including totals over keys left out, must agree without exceptions.
describe("what a remote pivot can show", () => {
  it("shows NUL on both axes and keeps it in the drill", async () => {
    const key = "a\0b";
    const pair = await models(
      ["a", key, "a␀b"].map((value) => ({ down: value, across: value, amount: 1 })),
      [amount],
    );
    try {
      for (const grid of [pair.local, pair.remote]) {
        expect(grid.rows[1]?.[0]).toBe("a␀b");
        expect(grid.titles[2]).toBe("a␀b");
        expect(grid.titles[3]).not.toBe("a␀b");
      }
      for (const clicked of pair.clicks(1, 2))
        expect(clicked?.map((v) => ("value" in v ? v.value : null))).toEqual([key, key, 1]);
    } finally {
      pair.close();
    }
  });
  it("orders both axes by key instead of first appearance", async () => {
    const pair = await models(
      [
        { down: "Z", across: "Z", amount: 1 },
        { down: "A", across: "A", amount: 2 },
      ],
      [amount],
    );
    try {
      expect(pair.local.titles).toEqual(["Down", "Z", "A", "Total"]);
      expect(pair.remote.titles).toEqual(["Down", "A", "Z", "Total"]);
      expect(pair.local.rows.map((r) => r[0])).toEqual(["Z", "A"]);
      expect(pair.remote.rows.map((r) => r[0])).toEqual(["A", "Z"]);
      expect(pair.remote.totals?.at(-1)).toBe(pair.local.totals?.at(-1));
    } finally {
      pair.close();
    }
  });
  it("orders text by its code points, as the databases do, on both axes and in the cells", async () => {
    // UTF-16 writes the last with a unit below the one before it.
    const texts = ["a", "\u{e000}", "\u{10000}"];
    const pair = await models(
      [
        ...[...texts].reverse().map((text) => ({ down: text, across: text, word: null })),
        ...[...texts].reverse().map((text) => ({ down: text, across: "Z", word: text })),
      ],
      [{ ...rate, name: "word", baseType: "string" }],
    );
    try {
      const keys = () =>
        texts.map((_, i) => {
          const row = pair.model.row(i);
          return row.kind === "row" ? row.key[0] : null;
        });
      expect(pair.remote.titles).toEqual(["Down", "Z", ...texts]);
      expect(keys()).toEqual(texts);
      await pair.sort({ across: "Z", aggregate: "word", order: "descending" });
      expect(keys()).toEqual([...texts].reverse());
    } finally {
      pair.close();
    }
  });
  it("tells a statement too large for the database from every other end, and reads one that fits", async () => {
    const flags = Array.from({ length: 6 }, (_, i) => ({
      ...rate,
      name: `flag${i}`,
      baseType: "boolean" as const,
    }));
    const data = ["East", "West"].map((across, n) => ({
      down: "A",
      across,
      ...Object.fromEntries(flags.map(({ name }, i) => [name, n > i])),
    }));
    await expect(models(data, flags, undefined, { cells: 11 })).rejects.toBeInstanceOf(
      ReadingTooLarge,
    );
    const pair = await models(data, flags, undefined, { cells: 12 });
    try {
      expect(pair.remote).toEqual(pair.local);
    } finally {
      pair.close();
    }
  });
  it("reads on with as many values as a view takes, and stays the rows it holds past them", async () => {
    const drawingOf = async (count: number) => {
      const flags = Array.from({ length: count }, (_, i) => ({
        ...rate,
        name: `flag${i}`,
        baseType: "boolean" as const,
      }));
      const result = makeResult([down, across, ...flags], [["A", "B", ...flags.map(() => true)]], {
        truncated: true,
      });
      result.readsOn = true;
      const { drawing } = await draw("pivot", result, { rows: "down", pivot: "across" });
      if (drawing.kind !== "pivot") throw new Error("Expected a pivot");
      return drawing;
    };
    expect((await drawingOf(6)).reading?.allowed).toBe(true);
    const seven = await drawingOf(7);
    expect(seven.measures).toHaveLength(7);
    expect(seven.reading?.allowed).toEqual({
      code: "invalid",
      message: "Choose 6 values or fewer to read the rest.",
    });
  });
  it("shows the first 64 keys and totals all 65, even on a row with none of the first 64", async () => {
    const pair = await models(
      Array.from({ length: 65 }, (_, i) => ({
        down: i === 64 ? "B" : "A",
        across: String(i).padStart(2, "0"),
        amount: i + 1,
      })),
      [amount],
    );
    try {
      expect(pair.local.titles).toHaveLength(67);
      expect(pair.model.notice).toMatch(/64 of 65/);
      expect(pair.model.notice).toMatch(/Totals include/);
      const omit = (cols: readonly unknown[]) => cols.filter((_, i) => i !== 65);
      expect(pair.remote.titles).toEqual(omit(pair.local.titles));
      expect(pair.remote.rows).toEqual(pair.local.rows.map(omit));
      expect(pair.remote.totals).toEqual(omit(pair.local.totals ?? []));
    } finally {
      pair.close();
    }
  });
  it("uses unformatted digits to distinguish exact numeric keys and clicks each as itself", async () => {
    const big = "9007199254740993";
    const pair = await models(
      [
        { down: "12345", across: "A", amount: big },
        { down: big, across: "A", amount: big },
      ],
      [{ ...amount, baseType: "integer", encoding: "string" }],
      [
        {
          ...down,
          baseType: "integer",
          encoding: "string",
          display: { format: { number: ".0f", prefix: "ID " } },
        },
        across,
      ],
    );
    try {
      expect(pair.local.rows.map((r) => r[0])).toEqual(["ID 12345", "ID 9007199254740993"]);
      expect(pair.remote.rows.map((r) => r[0])).toEqual(["12345", big]);
      expect(pair.remote.rows.map((r) => r.slice(1))).toEqual(
        pair.local.rows.map((r) => r.slice(1)),
      );
      expect(pair.remote.totals).toEqual(pair.local.totals);
      for (const row of [0, 1])
        for (const column of [0, 1, 2]) {
          const [here = [], there] = pair.clicks(row, column);
          expect(there).toEqual(unlisted(here));
        }
      expect(pair.clicks(1, 1)[1]?.map((v) => ("value" in v ? v.value : null))).toEqual([
        big,
        "A",
        big,
      ]);
    } finally {
      pair.close();
    }
  });
  it("drills by both axes when neighbouring digits share a nearest double", async () => {
    const values = ["9007199254740992", "9007199254740993"];
    const pair = await models(
      values.map((value) => ({ down: value, across: value, amount: 2 })),
      [amount],
      [down, across].map((key) => ({ ...key, baseType: "integer", encoding: "string" })),
    );
    try {
      for (const [i, key] of values.entries()) {
        for (const clicked of pair.clicks(i, i + 1))
          expect(clicked?.map((v) => ("value" in v ? v.value : null))).toEqual([key, key, 2]);
      }
    } finally {
      pair.close();
    }
  });
  it("keeps numbers past 2^53 apart on both axes, in the order of numbers, and opens each exactly", async () => {
    const values = ["-3", "9", "10", "9007199254740992", "9007199254740993"];
    const pair = await models(
      values.map((value, i) => ({ down: value, across: value, amount: i + 1 })).reverse(),
      [amount],
      [
        { ...down, baseType: "integer", encoding: "string" },
        { ...across, baseType: "integer", encoding: "string" },
      ],
    );
    const { model, drawing } = pair;
    try {
      expect(pair.remote.titles.slice(1, -1)).toEqual(values);
      for (const order of ["ascending", "descending"] as const) {
        await pair.sort({ field: "down", order });
        const sorted = order === "ascending" ? values : values.toReversed();
        expect(values.map((_, row) => model.textAt(row, 0))).toEqual(sorted);
        for (const [row, key] of sorted.entries()) {
          const column = model.columnLayout[values.indexOf(key) + 1]?.id ?? "";
          expect(remotePivotClick(model, drawing, { rowIndex: row, column })).toEqual({
            kind: "row",
            values: { down: key, across: key, amount: values.indexOf(key) + 1 },
            column: "amount",
            every: true,
          });
        }
      }
    } finally {
      pair.close();
    }
  });
  it.each(["string", "boolean"] as const)(
    "reads on with %s measures as with numbers",
    async (baseType) => {
      const result = makeResult(
        [down, across, { ...rate, baseType }],
        [["A", "B", baseType === "boolean" ? true : "red"]],
        { truncated: true },
      );
      result.readsOn = true;
      const { drawing } = await draw("pivot", result, {
        rows: "down",
        pivot: "across",
        measures: ["rate"],
      });
      if (drawing.kind !== "pivot") throw new Error("Expected a pivot");
      expect(drawing.reading).toEqual({ allowed: true, notice: "Keys are in database order." });
      const opts = pivotModelOptions(drawing, toHercegTable(result));
      try {
        expect(createPivotGridModel(opts).textAt(0, 1)).toBe(
          baseType === "boolean" ? "Yes" : "red",
        );
      } finally {
        opts.data.dispose();
      }
    },
  );
});

it("tells several values from custom missing text, a value and an absent cell", async () => {
  const pair = await models(
    [
      { down: "A", across: "East", rate: null },
      { down: "B", across: "West", rate: 1 },
      { down: "C", across: "East", rate: 6 },
      { down: "C", across: "East", rate: 7 },
      { down: "D", across: "East", rate: 8 },
      { down: "E", across: "East", rate: 2 },
    ],
    [{ ...rate, display: { missing: "No rate" } }],
    [down, across],
    { cut: 2 },
  );
  try {
    expect(pair.remote.rows.map((row) => row[1])).toEqual([
      "No rate",
      "",
      "Several values",
      "8",
      "2",
    ]);
    expect(pair.remote).toEqual(pair.local);
    const { model, sort } = pair;
    for (const order of ["ascending", "descending"] as const) {
      await sort({ across: "East", aggregate: "rate", order });
      expect(Array.from({ length: 5 }, (_, i) => model.textAt(i, 0))).toEqual([
        ...(order === "ascending" ? ["E", "D"] : ["D", "E"]),
        "C",
        "A",
        "B",
      ]);
      expect(model.textAt(2, 1)).toBe("Several values");
      expect(model.textAt(3, 1)).toBe("No rate");
    }
  } finally {
    pair.close();
  }
});

it("begins once more where amounts first need digits after the totals went without", async () => {
  const big = "9007199254740993";
  const { columns } = makeResult([down, across, { ...amount, baseType: "integer" }], []);
  const server = new WindowsFixture({
    columns,
    rows: [
      { down: "A", across: "East", amount: 1 },
      { down: "B", across: "East", amount: big },
      { down: "C", across: "East", amount: `-${big}` },
    ],
  });
  const source = tableSource({
    columns,
    read: async (ask) => {
      const answer = server.answer(ask);
      // Whole numbers a double holds travel as numbers, a column at a time.
      answer.result.columns.forEach((column, i) => {
        const data = answer.result.data[i];
        if (column.baseType !== "integer" || column.encoding !== "string" || !Array.isArray(data))
          return;
        const numbers = data.map((value) => (value === null ? null : Number(value)));
        if (!numbers.every((value) => value === null || Number.isSafeInteger(value))) return;
        column.encoding = "f64";
        answer.result.data[i] = numbers;
      });
      return answer;
    },
  });
  const model = new ReadingPivotModel({
    source,
    blockSize: 1,
    settleDelay: 0,
    query: {
      pivot: {
        by: ["down"],
        across: "across",
        aggregate: [{ op: "sum", field: "amount", as: "amount" }],
        totals: true,
      },
    },
  });
  try {
    model.setViewport(800, 500);
    await vi.waitFor(() => expect(model.status.error).toMatchObject({ code: "snapshot-expired" }));
    source.freshen();
    model.refresh();
    const digits = (text: string | undefined) => text?.replace(/\D/g, "");
    await vi.waitFor(() => {
      if (model.status.error) throw model.status.error;
      expect([0, 1, 2].map((row) => digits(model.textAt(row, 1)))).toEqual([
        "1",
        "9007199254740993",
        "9007199254740993",
      ]);
    });
    expect(digits(model.totalsRow?.textAt(1))).toBe("1");
    expect(server.asked.filter((a) => a.window.part === "totals")).toHaveLength(2);
  } finally {
    model.dispose();
  }
});

/** A pivot's source over the fixture, a row at a time, telling `answered` of each answer before it is read. */
function reading(
  data: FixtureRow[],
  answered?: (answer: ViewWindowAnswer, part: string) => void,
  maxKeys = 64,
) {
  const { columns } = makeResult([down, across, amount], []);
  const server = new WindowsFixture({ columns, rows: data });
  const source = tableSource({
    columns,
    read: async (ask) => {
      const answer = server.answer(ask);
      answered?.(answer, ask.window.part);
      return answer;
    },
  });
  const page = async (
    snapshot: string | null,
    offset: number,
    sort: readonly GridPivotSort[] = [],
  ) => {
    if (!source.pivot) throw new Error("No pivot");
    return source.pivot(
      {
        snapshot,
        offset,
        limit: 1,
        revision: 1,
        schemaVersion: source.schema.version,
        query: {
          version: 1,
          source: "answer",
          pivot: {
            by: ["down"],
            across: "across",
            aggregate: [{ op: "sum", field: "amount", as: "amount" }],
            totals: true,
            maxKeys,
            sort,
          },
        },
      },
      new AbortController().signal,
    );
  };
  return { page, server, source };
}
const initial = [
  { down: "A", across: "East", amount: 1 },
  { down: "B", across: "East", amount: 2 },
];
it.each([
  ["a partial row under a new heading", 1, { down: "B", across: "West", amount: 4 }],
  ["an extra last group", 1, { down: "C", across: "East", amount: 4 }],
  ["a group past the counted end", 2, { down: "C", across: "East", amount: 4 }],
  ["a repeated first page with more records", 0, { down: "A", across: "East", amount: 4 }],
] as const)("expires on %s", async (_, offset, added) => {
  const { page, server } = reading(initial);
  const first = await page(null, 0);
  server.rows.push(added);
  await expect(page(first.snapshot, offset)).rejects.toMatchObject({ code: "snapshot-expired" });
});

describe("the records a pivot's opening counted", () => {
  const record = (down: string, across: string | null, amount: number | null = 1) => ({
    down,
    across,
    amount,
  });
  /** The first page, the data changed to `then` between the headings and the totals. */
  const opened = (first: FixtureRow[], then: FixtureRow[], maxKeys?: number) => {
    const { page, server } = reading(
      first,
      (_, part) => {
        if (part === "across") server.rows = then;
      },
      maxKeys,
    );
    return { first: page(null, 0), server };
  };
  it.each([
    [
      "a heading is replaced, the headings, groups and records the same in number",
      [record("A", "East"), record("B", "West", 2)],
      [record("A", "East"), record("B", "North", 2)],
      undefined,
    ],
    [
      "a heading is gone, though others are left out",
      [record("A", "East"), record("B", "West"), record("C", "Yak"), record("D", "Zed")],
      [record("A", "Xu"), record("B", "West"), record("C", "Yak"), record("D", "Zed")],
      2,
    ],
  ])("refuses a totals row where %s", async (_, before, after, maxKeys) => {
    const { first, server } = opened(before, after, maxKeys);
    await expect(first).rejects.toBeInstanceOf(PivotHeadingMismatch);
    // The contradiction is the totals' own. No page of rows is asked.
    expect(server.asked.map((a) => a.window.part)).toEqual(["across", "totals"]);
  });
  it("refuses a totals row that counts more records under the headings than there are", async () => {
    const { page } = reading(initial, (answer, part) => {
      const at = answer.result.columns.findIndex((c) => c.name === pivotColumns.count(0));
      if (part === "totals") answer.result.data[at] = [3];
    });
    await expect(page(null, 0)).rejects.toBeInstanceOf(PivotHeadingMismatch);
  });
  it.each([
    ["headings past the bound", [record("A", "East"), record("A", "West"), record("B", "Zed")], 2],
    ["a missing heading", [record("A", null), record("A", "West")], undefined],
    ["no value at all", [record("A", "East", null), record("B", "West", null)], undefined],
    ["a heading without a value", [record("A", "East"), record("B", "West", null)], undefined],
  ])("draws a totals row over %s", async (_, rows, maxKeys) => {
    const first = await opened(rows, rows, maxKeys).first;
    const total = (records: FixtureRow[]) => {
      const values = records.flatMap((row) => (typeof row.amount === "number" ? row.amount : []));
      return [values.length ? values.reduce((a, b) => a + b, 0) : null];
    };
    expect(first.columnTotals).toEqual(
      first.across.map((key) => total(rows.filter((row) => row.across === key))),
    );
    expect(first.grandTotal).toEqual(total(rows));
  });

  it.each([
    [
      // Under East there is room for it: C's record is counted there too.
      "more records than the other groups leave room for",
      [record("A", "East"), record("B", "East", 2), record("C", "East")],
      [record("A", "East"), record("B", "East", 2), record("B", "East", 2), record("C", "East")],
    ],
    [
      "more records under a heading than it had in all",
      [record("A", "East"), record("B", "West"), ...Array(5).fill(record("C", "East"))],
      [
        record("A", "East"),
        record("B", "West"),
        record("B", "West"),
        ...Array(5).fill(record("C", "East")),
      ],
    ],
    [
      "a record under a heading the reading does not have",
      [record("A", "East"), record("B", "West")],
      [record("A", "East"), record("B", "North")],
    ],
    ["an end that comes short", [record("A", "East"), record("B", "East")], [record("A", "East")]],
    [
      "an end that comes long",
      [record("A", "East"), record("B", "East")],
      [record("A", "East"), record("B", "East"), record("C", "East")],
    ],
  ])("ends the reading on a continued page that shows %s", async (_, before, after) => {
    const { page, server } = reading(before);
    const first = await page(null, 0);
    server.rows = after;
    await expect(page(first.snapshot, 1)).rejects.toMatchObject({ code: "snapshot-expired" });
    // Read from the place after the first page, so without a count of the whole answer.
    expect(server.asked.at(-1)).toMatchObject({ placeAt: 1, window: { part: "pivot", skip: 0 } });
  });
  it("reads a continued page on where only a measure changed", async () => {
    const { page, server } = reading([record("A", "East"), record("B", "West", 2)]);
    const first = await page(null, 0);
    server.rows = [record("A", "East"), record("B", "West", 50)];
    const next = await page(first.snapshot, 1);
    expect(next.rows[0]?.cells).toEqual([null, [50]]);
    expect(next.grandTotal).toEqual([3]);
  });
});

it("ends a reading before using two headings returned as the same key", async () => {
  const { columns } = makeResult([down, across, amount], []);
  const server = new WindowsFixture({
    columns,
    rows: [
      { down: "A", across: "a", amount: 1 },
      { down: "A", across: "a\0b", amount: 2 },
    ],
  });
  const source = tableSource({
    columns,
    read: async (ask) => {
      const answer = server.answer(ask);
      if (ask.window.part === "across") answer.result.data[0] = ["a", "a"];
      return answer;
    },
  });
  await expect(
    source.pivot?.(
      {
        snapshot: null,
        offset: 0,
        limit: 1,
        revision: 1,
        schemaVersion: source.schema.version,
        query: {
          version: 1,
          source: "answer",
          pivot: {
            by: ["down"],
            across: "across",
            aggregate: [{ op: "sum", field: "amount", as: "amount" }],
            totals: true,
          },
        },
      },
      new AbortController().signal,
    ),
  ).rejects.toMatchObject({ code: "snapshot-expired" });
  expect(server.asked.map((a) => a.window.part)).toEqual(["across"]);
});

it("keeps a returned pivot page when the next place is too long", async () => {
  const reason = "The key is too long. Filter the table.";
  const { page } = reading(
    [{ ...initial[0], down: "A".repeat(4000), across: "East", amount: 1 }, initial[1] ?? {}],
    (answer, part) => {
      if (part === "pivot" && answer.more) {
        answer.stop = reason;
        answer.next = null;
      }
    },
  );
  const first = await page(null, 0);
  expect(first.rows[0]?.key[0]).toBe("A".repeat(4000));
  expect(first.total).toBe(1);
});
it("keeps the sealed headings for each sort but asks again after Refresh", async () => {
  const { page, server, source } = reading(initial);
  const first = await page(null, 0);
  source.release?.(first.snapshot);
  for (const key of [
    { field: "down" },
    { across: "East", aggregate: "amount" },
    { total: "amount" },
  ]) {
    const next = await page(null, 0, [{ ...key, order: "descending" }]);
    expect(next.rows[0]?.key[0]).toBe("B");
    source.release?.(next.snapshot);
  }
  expect(server.asked.map((a) => a.window.part)).toEqual([
    "across",
    "totals",
    "pivot",
    "pivot",
    "pivot",
    "pivot",
  ]);
  expect(new Set(server.asked.map((a) => a.readingId)).size).toBe(1);
  source.freshen();
  await page(null, 0);
  expect(server.asked.slice(-3).map((a) => a.window.part)).toEqual(["across", "totals", "pivot"]);
});
it("asks for a sorted block only when it comes into view", async () => {
  const pair = await models(
    Array.from({ length: 1300 }, (_, i) => ({
      down: String(i).padStart(4, "0"),
      across: "East",
      amount: i,
    })),
    [amount],
  );
  try {
    const { model, server } = pair;
    for (const key of [{ across: "East", aggregate: "amount" }, { total: "amount" }]) {
      const start = server.asked.length;
      model.setQuery({
        ...model.query,
        pivot: { ...model.query.pivot, sort: [{ ...key, order: "descending" }] },
      });
      await vi.waitFor(() => expect(model.textAt(0, 0)).toBe("1299"));
      const pages = () => server.asked.slice(start).filter((a) => a.window.part === "pivot");
      expect(pages()).toHaveLength(1);
      expect(model.status.loading).toBe(0);
      model.focusCell(560, model.columnLayout[0]?.id ?? "");
      await vi.waitFor(() => expect(model.textAt(560, 0)).toBe("0739"));
      expect(pages()).toHaveLength(2);
      model.focusCell(0, model.columnLayout[0]?.id ?? "");
    }
  } finally {
    pair.close();
  }
});

it("keeps a short page that stops inside a later block, with the same totals and reason", async () => {
  const { columns } = makeResult([down, across, amount], []);
  const server = new WindowsFixture({
    columns,
    cut: 1,
    rows: ["A", "B", "C", "D", "E"].map((down) => ({ down, across: "East", amount: 1 })),
  });
  const reason = "These keys are too long. Filter the table.";
  let stop: string | undefined;
  let terminal = 0;
  const source = tableSource({
    columns,
    onReading: (state) => {
      stop = state.stop;
    },
    read: async (ask) => {
      const answer = server.answer(ask);
      if (server.asked.length > 15) throw new Error("The stop must not open a fresh reading.");
      if (
        ask.window.part === "pivot" &&
        ask.window.skip === 0 &&
        server.asked.at(-1)?.placeAt === 2
      ) {
        terminal++;
        return { ...answer, next: null, stop: reason };
      }
      return answer;
    },
  });
  const model = new ReadingPivotModel({
    source,
    blockSize: 2,
    settleDelay: 0,
    query: {
      pivot: {
        by: ["down"],
        across: "across",
        aggregate: [{ op: "sum", field: "amount", as: "amount" }],
        totals: true,
      },
    },
  });
  try {
    model.setViewport(800, 500);
    await vi.waitFor(() => {
      if (model.status.error) throw model.status.error;
      expect(model.textAt(2, 0)).toBe("C");
    });
    expect(model.textAt(0, 0)).toBe("A");
    expect(model.rowCount).toBe(3);
    expect(model.totalsRow?.textAt(1)).toBe("5");
    expect(terminal).toBe(1);
    expect(stop).toBe(reason);
    expect(server.asked.filter((a) => a.window.part === "totals")).toHaveLength(1);
  } finally {
    model.dispose();
  }
});
