import { NoviError, type ResultColumn } from "@novi/core";
import {
  createRemoteGridModel,
  GridSourceError,
  type RemoteGridModel,
  type RowsRequest,
  type RowsWindow,
  type WindowColumn,
} from "herceg/grid/remote";
import { describe, expect, it } from "vitest";
import { clickedValues } from "../src/click.ts";
import type { Drawing } from "../src/contracts.ts";
import { remoteCellClick, tableSchema, tableSource, viewOfQuery } from "../src/remote.ts";
import { type FixtureRow, WindowsFixture } from "../src/windows-fixture.ts";

/**
 * A table that reads on: Herceg's remote grid asks for rows by offset, and
 * the source asks the server for windows after the places it gave,
 * skipping the rows between, under the reading the snapshot stands for.
 */

const column = (
  name: string,
  baseType: ResultColumn["baseType"],
  encoding: ResultColumn["encoding"],
): ResultColumn => ({
  name,
  displayName: name,
  baseType,
  kind: "raw",
  role: "dimension",
  encoding,
});

const COLUMNS: ResultColumn[] = [
  column("id", "integer", "f64"),
  column("name", "string", "string"),
  column("amount", "float", "f64"),
  column("big", "decimal", "string"),
  column("at", "datetime", "epoch-ms"),
  column("ok", "boolean", "bool"),
];

/** Fifty rows, in groups of ten by amount, with missing values among each column's. */
const ROWS: FixtureRow[] = Array.from({ length: 50 }, (_, index) => {
  const id = index + 1;
  return {
    id,
    name: id % 7 === 0 ? null : `n${id % 4}`,
    amount: id % 11 === 0 ? null : Math.floor(id / 10),
    big: id % 13 === 0 ? null : `9007199254740993.${id}0`,
    at: Date.UTC(2026, 0, 1) + id * 60_000,
    ok: id % 3 === 0 ? null : id % 2 === 0,
  };
});

const QUERY = { version: 1 as const, source: "answer" };

function request(overrides: Partial<RowsRequest> = {}): RowsRequest {
  return {
    query: QUERY,
    revision: 1,
    schemaVersion: tableSchema(COLUMNS).version,
    snapshot: null,
    parent: [],
    offset: 0,
    limit: 10,
    fields: COLUMNS.map((each) => each.name),
    ...overrides,
  };
}

const signal = () => new AbortController().signal;

/** A window's values of one field, as numbers or labels, null for missing. */
function values(window: RowsWindow, field: string): (string | number | null)[] {
  const data: WindowColumn | undefined = window.columns[field];
  if (data === undefined) throw new Error(`No ${field}.`);
  if (data instanceof Float64Array)
    return [...data].map((value) => (Number.isNaN(value) ? null : value));
  return [...data.codes].map((code) => (code < 0 ? null : (data.dictionary[code] ?? null)));
}

/** The fixture's rows in the order a sort by amount descending reads them. */
const byAmount = [...ROWS].sort((a, b) => {
  const x = a.amount as number | null;
  const y = b.amount as number | null;
  if (x === y) return (a.id as number) - (b.id as number);
  if (x === null) return 1;
  if (y === null) return -1;
  return y - x;
});

describe("a table's source", () => {
  it("reads the rows asked for by offset, from the nearest place before them, skipping the rest", async () => {
    const server = new WindowsFixture({ columns: COLUMNS, rows: ROWS });
    const source = tableSource({ columns: COLUMNS, read: server.read });
    const query = { ...QUERY, sort: [{ field: "amount", order: "descending" as const }] };
    const first = await source.rows(request({ query, limit: 7 }), signal());
    expect(first.snapshot).toBeTruthy();
    expect(first.total).toBeNull();
    expect(values(first, "id")).toEqual(byAmount.slice(0, 7).map((row) => row.id));
    const snapshot = first.snapshot;
    const second = await source.rows(request({ query, snapshot, offset: 7, limit: 7 }), signal());
    expect(values(second, "id")).toEqual(byAmount.slice(7, 14).map((row) => row.id));
    // A jump past rows not read: from the last place, skipping what lies between.
    const jump = await source.rows(request({ query, snapshot, offset: 30, limit: 7 }), signal());
    expect(values(jump, "id")).toEqual(byAmount.slice(30, 37).map((row) => row.id));
    // Back to rows before the jump: from the place nearest before them.
    const back = await source.rows(request({ query, snapshot, offset: 20, limit: 7 }), signal());
    expect(values(back, "id")).toEqual(byAmount.slice(20, 27).map((row) => row.id));
    const last = await source.rows(request({ query, snapshot, offset: 46, limit: 7 }), signal());
    expect(last.length).toBe(4);
    expect(last.total).toBe(50);
    expect(
      server.asked.map((ask) => [ask.placeAt, ask.window.part === "totals" ? 0 : ask.window.skip]),
    ).toEqual([
      [0, 0],
      [7, 0],
      [14, 16],
      [14, 6],
      [37, 9],
    ]);
    // One reading throughout: its token went with every window after the first.
    expect(new Set(server.asked.map((ask) => ask.readingId))).toEqual(new Set(["r1"]));
    expect(server.asked.slice(1).every((ask) => ask.reading !== null)).toBe(true);
    expect(server.asked.every((ask) => ask.view.sort[0]?.direction === "desc")).toBe(true);
  });

  it("fills a window the server cut short at its byte limit, and says the total only at the end", async () => {
    const server = new WindowsFixture({ columns: COLUMNS, rows: ROWS, cut: 3 });
    const source = tableSource({ columns: COLUMNS, read: server.read });
    const first = await source.rows(request({ limit: 10 }), signal());
    expect(first.length).toBe(10);
    expect(first.total).toBeNull();
    expect(values(first, "id")).toEqual(ROWS.slice(0, 10).map((row) => row.id));
    expect(server.asked.map((ask) => ask.placeAt)).toEqual([0, 3, 6, 9]);
    const rest = await source.rows(
      request({ snapshot: first.snapshot, offset: 10, limit: 100 }),
      signal(),
    );
    expect(rest.length).toBe(40);
    expect(rest.total).toBe(50);
  });

  it("holds each kind of value as Herceg does: numbers, times, labels, and exact numbers as their digits", async () => {
    const server = new WindowsFixture({ columns: COLUMNS, rows: ROWS });
    const source = tableSource({ columns: COLUMNS, read: server.read });
    expect(source.schema).toMatchObject({
      key: null,
      fields: {
        id: "number",
        name: "category",
        amount: "number",
        big: "category",
        at: "time",
        ok: "category",
      },
    });
    const window = await source.rows(request({ limit: 14 }), signal());
    expect(values(window, "big").slice(11, 14)).toEqual([
      "9007199254740993.12",
      null,
      "9007199254740993.14",
    ]);
    expect(values(window, "ok").slice(0, 4)).toEqual(["false", "true", null, "true"]);
    expect(values(window, "at")[0]).toBe(Date.UTC(2026, 0, 1) + 60_000);
    expect(values(window, "name")[6]).toBeNull();
  });

  it("gives Herceg's words for the server's refusals: an expired reading, a jump too far, a filter", async () => {
    const server = new WindowsFixture({ columns: COLUMNS, rows: ROWS, maxSkip: 10 });
    const source = tableSource({ columns: COLUMNS, read: server.read });
    const first = await source.rows(request({ limit: 5 }), signal());
    const refused = (promise: Promise<unknown>) =>
      promise.then(
        () => {
          throw new Error("Answered.");
        },
        (error: unknown) => error,
      );
    const far = await refused(
      source.rows(request({ snapshot: first.snapshot, offset: 30 }), signal()),
    );
    expect(far).toBeInstanceOf(GridSourceError);
    expect(far).toMatchObject({
      code: "unsupported-query",
      message: expect.stringMatching(/can jump at most 10 rows/),
    });
    server.expireAll();
    const expired = await refused(
      source.rows(request({ snapshot: first.snapshot, offset: 5 }), signal()),
    );
    expect(expired).toMatchObject({ code: "snapshot-expired" });
    const filtered = await refused(
      source.rows(
        request({ query: { ...QUERY, filter: ["==", ["field", "name"], "n1"] } }),
        signal(),
      ),
    );
    expect(filtered).toMatchObject({ code: "unsupported-query" });
    // A snapshot the grid let go of is not read again.
    source.release?.(first.snapshot);
    const released = await refused(
      source.rows(request({ snapshot: first.snapshot, offset: 5 }), signal()),
    );
    expect(released).toMatchObject({ code: "snapshot-expired" });
    // Any other failure is the source being unavailable, in the server's words.
    server.fail(new NoviError("rate-limited", "You already have 4 queries running."));
    const busy = await refused(source.rows(request(), signal()));
    expect(busy).toMatchObject({
      code: "unavailable",
      message: "You already have 4 queries running.",
    });
  });

  it("asks every window of a reading begun after Refresh past the cache, and no other", async () => {
    const server = new WindowsFixture({ columns: COLUMNS, rows: ROWS });
    const source = tableSource({ columns: COLUMNS, read: server.read });
    const before = await source.rows(request({ limit: 5 }), signal());
    source.freshen();
    const after = await source.rows(request({ limit: 5 }), signal());
    await source.rows(request({ snapshot: after.snapshot, offset: 5, limit: 5 }), signal());
    await source.rows(request({ snapshot: before.snapshot, offset: 5, limit: 5 }), signal());
    await source.rows(request({ limit: 5 }), signal());
    expect(server.asked.map((ask) => ask.fresh)).toEqual([false, true, true, false, false]);
  });

  it("reads groups level by level, a group's rows by its path, and totals over every row", async () => {
    const server = new WindowsFixture({ columns: COLUMNS, rows: ROWS });
    const states: string[] = [];
    const source = tableSource({
      columns: COLUMNS,
      read: server.read,
      onReading: (state) => states.push(state.reading.startedAt),
    });
    const query = {
      ...QUERY,
      group: {
        by: ["ok", "name"],
        aggregate: [
          { op: "count" as const, as: "rows" },
          { op: "sum" as const, field: "amount", as: "total" },
        ],
      },
    };
    const top = await source.rows(
      request({ query, limit: 2, fields: ["ok", "rows", "total"] }),
      signal(),
    );
    expect(top.kind).toBe("groups");
    expect(values(top, "ok")).toEqual(["false", "true"]);
    const falses = ROWS.filter((row) => row.ok === false);
    expect(values(top, "rows")[0]).toBe(falses.length);
    if (top.kind !== "groups") throw new Error("Not groups.");
    expect([...top.rowCounts]).toEqual([
      falses.length,
      ROWS.filter((row) => row.ok === true).length,
    ]);
    expect(top.total).toBeNull();
    const more = await source.rows(
      request({
        query,
        snapshot: top.snapshot,
        offset: 2,
        limit: 2,
        fields: ["ok", "rows", "total"],
      }),
      signal(),
    );
    expect(values(more, "ok")).toEqual([null]);
    expect(more.total).toBe(3);
    // The groups of `true` by name, then the rows of one: the label "true" is the value true to the server.
    const names = await source.rows(
      request({
        query,
        snapshot: top.snapshot,
        parent: ["true"],
        limit: 10,
        fields: ["ok", "name", "rows", "total"],
      }),
      signal(),
    );
    expect(values(names, "ok").every((value) => value === "true")).toBe(true);
    const n2 = await source.rows(
      request({ query, snapshot: top.snapshot, parent: ["true", "n2"], limit: 50, fields: ["id"] }),
      signal(),
    );
    expect(values(n2, "id")).toEqual(
      ROWS.filter((row) => row.ok === true && row.name === "n2").map((row) => row.id),
    );
    expect(server.asked.at(-1)?.window).toMatchObject({ part: "rows", parent: [true, "n2"] });
    const totals = await source.totals?.(
      {
        query: QUERY,
        revision: 1,
        schemaVersion: source.schema.version,
        snapshot: top.snapshot,
        aggregate: [{ op: "sum", field: "amount", as: "amount" }],
      },
      signal(),
    );
    const sum = ROWS.reduce((all, row) => all + ((row.amount as number | null) ?? 0), 0);
    expect(totals?.columns.amount?.[0]).toBe(sum);
    expect(states.length).toBe(server.asked.length);
  });

  it("says where a list ends when asked past it, read on from the last place or known already", async () => {
    const server = new WindowsFixture({ columns: COLUMNS, rows: ROWS });
    const source = tableSource({ columns: COLUMNS, read: server.read });
    const first = await source.rows(request({ limit: 10 }), signal());
    // Past the end, not read yet: the window skipped past it finds nothing, and the rows from
    // the last place are read on to where they end.
    const past = await source.rows(
      request({ snapshot: first.snapshot, offset: 70, limit: 5 }),
      signal(),
    );
    expect(past.length).toBe(0);
    expect(past.total).toBe(50);
    const asked = server.asked.length;
    // Past the end once it is known: nothing is asked.
    const again = await source.rows(
      request({ snapshot: first.snapshot, offset: 60, limit: 5 }),
      signal(),
    );
    expect(again).toMatchObject({ length: 0, total: 50 });
    expect(server.asked.length).toBe(asked);
    // Rows inside it still read, from the places that reading on gave.
    const inside = await source.rows(
      request({ snapshot: first.snapshot, offset: 45, limit: 10 }),
      signal(),
    );
    expect(values(inside, "id")).toEqual(ROWS.slice(45).map((row) => row.id));
    expect(inside.total).toBe(50);
  });

  it("asks for no sort of its own where the headers show the question's order", async () => {
    const server = new WindowsFixture({ columns: COLUMNS, rows: ROWS });
    const sorted = [{ field: "amount", order: "descending" as const }];
    const source = tableSource({ columns: COLUMNS, read: server.read, sorted });
    await source.rows(request({ query: { ...QUERY, sort: sorted } }), signal());
    await source.rows(request({ query: { ...QUERY, sort: [{ field: "amount" }] } }), signal());
    expect(server.asked.map((ask) => ask.view.sort)).toEqual([
      [],
      [{ column: "amount", direction: "asc" }],
    ]);
  });

  it("declares the database's text order and equality, and no infinities", () => {
    // Equality is the database's own unless the answer says its text is equal only when identical.
    expect(tableSchema(COLUMNS)).toMatchObject({
      textOrder: "source",
      textEquality: "source",
      infinities: false,
    });
    expect(tableSchema(COLUMNS, "answer", "identical").textEquality).toBe("identical");
    const source = tableSource({
      columns: COLUMNS,
      read: async () => {
        throw new Error("Nothing is read.");
      },
      textEquality: "identical",
    });
    expect(source.schema.textEquality).toBe("identical");
  });

  it("refuses a time's buckets, a number's bins, and an aggregate by name", () => {
    const refused = (query: Parameters<typeof viewOfQuery>[0]) => {
      try {
        viewOfQuery(query);
      } catch (error) {
        return error instanceof GridSourceError ? error.code : String(error);
      }
      return "answered";
    };
    expect(
      refused({ ...QUERY, group: { by: [{ field: "at", unit: "day" }], aggregate: [] } }),
    ).toBe("unsupported-query");
    expect(
      refused({ ...QUERY, group: { by: [{ field: "amount", bin: { step: 5 } }], aggregate: [] } }),
    ).toBe("unsupported-query");
    expect(
      refused({ ...QUERY, group: { by: ["name"], aggregate: [{ aggregate: "customers" }] } }),
    ).toBe("unsupported-query");
  });

  it("writes a query's sort, groups, and totals as a view", () => {
    expect(
      viewOfQuery(
        {
          ...QUERY,
          sort: [{ field: "amount", order: "descending" }, { field: "name" }],
          group: {
            by: ["ok"],
            aggregate: [
              { op: "mean", field: "amount", as: "avg" },
              { op: "count", field: "big", as: "bigs" },
            ],
            sort: [{ field: "avg", order: "descending" }, { field: "ok" }],
          },
        },
        [{ op: "max", field: "at", as: "last" }],
      ),
    ).toEqual({
      version: 1,
      sort: [
        { column: "amount", direction: "desc" },
        { column: "name", direction: "asc" },
      ],
      groups: {
        by: [{ kind: "value", column: "ok" }],
        aggregates: [
          { name: "avg", of: { kind: "column", function: "avg", column: "amount" } },
          { name: "bigs", of: { kind: "column", function: "count", column: "big" } },
        ],
        sort: [
          { by: { kind: "aggregate", name: "avg" }, direction: "desc" },
          { by: { kind: "grouping", column: "ok" }, direction: "asc" },
        ],
      },
      totals: [{ name: "last", of: { kind: "column", function: "max", column: "at" } }],
    });
  });
});

/** Waits for a model to come to `done`, as its source answers. */
async function until(done: () => boolean): Promise<void> {
  for (let turn = 0; turn < 500 && !done(); turn++) {
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  expect(done()).toBe(true);
}

/** A remote grid over the fixture's rows, showing `fields`, in view. */
function gridOver(
  server: WindowsFixture,
  columns: readonly ResultColumn[],
  fields = columns.map((each) => each.name),
): RemoteGridModel {
  const source = tableSource({ columns, read: server.read });
  const model = createRemoteGridModel({
    source,
    columns: fields.map((field) => ({ field })),
    blockSize: 10,
    settleDelay: 0,
  });
  model.setViewport(800, 400);
  return model;
}

const loaded = (model: RemoteGridModel, rowIndex: number) => () =>
  model.rowCount > rowIndex && model.row(rowIndex).kind === "row";

/** What a click names, as the page reads it against the answer's columns. */
const named = (click: ReturnType<typeof remoteCellClick>, columns: readonly ResultColumn[]) =>
  click === undefined
    ? undefined
    : clickedValues(click, {
        result: { columns: [...columns], data: [], rowCount: 0, timeZone: "UTC" },
        drawing: { kind: "grid" } as Drawing,
      });

describe("a click on a row read on", () => {
  it("stands for the row's values as its window gave them: digits as digits, labels as values", async () => {
    const server = new WindowsFixture({ columns: COLUMNS, rows: ROWS });
    const model = gridOver(server, COLUMNS);
    await until(loaded(model, 9));
    // The tenth row is id 10: its exact number, its time, and true.
    const row = ROWS[9] ?? {};
    expect(named(remoteCellClick(model, { rowIndex: 9, column: "big" }, COLUMNS), COLUMNS)).toEqual(
      [{ column: "big", value: "9007199254740993.1" }],
    );
    expect(named(remoteCellClick(model, { rowIndex: 9, column: "ok" }, COLUMNS), COLUMNS)).toEqual([
      { column: "ok", value: true },
    ]);
    expect(named(remoteCellClick(model, { rowIndex: 9, column: "at" }, COLUMNS), COLUMNS)).toEqual([
      { column: "at", value: row.at },
    ]);
    model.dispose();
  });

  it("keeps what it was about when rows read later replace the row clicked", async () => {
    const server = new WindowsFixture({ columns: COLUMNS, rows: ROWS });
    const model = gridOver(server, COLUMNS);
    await until(loaded(model, 0));
    const click = remoteCellClick(model, { rowIndex: 0, column: "id" }, COLUMNS);
    // The rows change where they live, and the table reads them again.
    server.rows = ROWS.map((each) => ({ ...each, id: Number(each.id) + 1_000 }));
    model.refresh();
    await until(() => loaded(model, 0)() && model.rowValues(0)("id") === 1_001);
    expect(named(click, COLUMNS)).toEqual([{ column: "id", value: 1 }]);
    expect(named(remoteCellClick(model, { rowIndex: 0, column: "id" }, COLUMNS), COLUMNS)).toEqual([
      { column: "id", value: 1_001 },
    ]);
    model.dispose();
  });

  it("names nothing for a row still loading", async () => {
    const server = new WindowsFixture({ columns: COLUMNS, rows: ROWS });
    const release = server.hold();
    const model = gridOver(server, COLUMNS);
    await until(() => model.rowCount > 0);
    expect(model.row(0).kind).toBe("placeholder");
    expect(remoteCellClick(model, { rowIndex: 0, column: "id" }, COLUMNS)).toBeUndefined();
    release();
    model.dispose();
  });

  it("stands for a group's value on its row, and for a summary's cell with its row's groupings", async () => {
    const summary: ResultColumn[] = [
      { ...column("name", "string", "string"), kind: "breakout" },
      { ...column("amount", "float", "f64"), kind: "aggregation", role: "measure" },
    ];
    const server = new WindowsFixture({ columns: summary, rows: ROWS });
    const model = gridOver(server, summary);
    await until(loaded(model, 0));
    const first = ROWS[0] ?? {};
    expect(
      named(remoteCellClick(model, { rowIndex: 0, column: "amount" }, summary), summary),
    ).toEqual([
      { column: "name", value: first.name },
      { column: "amount", value: first.amount },
    ]);
    model.setQuery({ group: { by: ["name"], aggregate: [{ op: "count", as: "rows" }] } });
    await until(() => model.rowCount > 0 && model.row(0).kind === "group");
    const group = model.row(0);
    if (group.kind !== "group") throw new Error("Not a group.");
    expect(
      named(remoteCellClick(model, { rowIndex: 0, column: "name" }, summary), summary),
    ).toEqual([{ column: "name", value: group.key[0] }]);
    model.dispose();
    // Rows read without a grouping the click needs say nothing they cannot.
    const narrow = gridOver(server, summary, ["amount"]);
    await until(loaded(narrow, 0));
    expect(remoteCellClick(narrow, { rowIndex: 0, column: "amount" }, summary)).toBeUndefined();
    narrow.dispose();
  });
});
