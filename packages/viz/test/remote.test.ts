import { NoviError, type ResultColumn } from "@novi/core";
import {
  createRemoteGridModel,
  exportGrid,
  GridSourceError,
  type RemoteGridModel,
  type RowsRequest,
  type RowsWindow,
  type WindowColumn,
} from "herceg/grid/remote";
import { describe, expect, it, vi } from "vitest";
import { clickedValues } from "../src/click.ts";
import type { Drawing } from "../src/contracts.ts";
import { canonicalDigits } from "../src/exact.ts";
import { makeResult } from "../src/fixtures.ts";
import {
  ReadingRefused,
  ReadingTooLarge,
  remoteCellClick,
  remoteGridModelOptions,
  type TableSource,
  tableSchema,
  tableSource,
  viewOfQuery,
} from "../src/remote.ts";
import { EMPTY, MARK } from "../src/table.ts";
import { type FixtureRow, WindowsFixture } from "../src/windows-fixture.ts";
import { draw, interactiveContext } from "./helpers.ts";

/** The first value of a column of numbers; a column of category labels has none. */
const firstNumber = (column: unknown) => (column instanceof Float64Array ? column[0] : undefined);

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

/** What a request was refused with; it must not answer. */
const refused = (promise: Promise<unknown>) =>
  promise.then(
    () => {
      throw new Error("Answered.");
    },
    (error: unknown) => error,
  );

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
      server.asked.map((ask) => [ask.placeAt, "skip" in ask.window ? ask.window.skip : 0]),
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

  it("reaches a retained offset even when a skipped window gives no place", async () => {
    const server = new WindowsFixture({ columns: COLUMNS, rows: ROWS, maxSkip: 10, cut: 1 });
    const source = tableSource({
      columns: COLUMNS,
      async read(ask, signal) {
        const answer = await server.read(ask, signal);
        // A single row after a skip does not tell where the run of equal keys began.
        return ask.window.part === "rows" && ask.window.skip > 0
          ? { ...answer, next: null }
          : answer;
      },
    });
    const window = await source.rows(request({ offset: 13, limit: 3 }), signal());
    expect(values(window, "id")).toEqual([14, 15, 16]);
    expect(server.asked.some(({ window }) => window.part === "rows" && window.skip > 0)).toBe(true);
  });

  it("holds each kind of value as Herceg does: numbers, times, labels, and exact numbers with their digits", async () => {
    const server = new WindowsFixture({ columns: COLUMNS, rows: ROWS });
    const source = tableSource({ columns: COLUMNS, read: server.read });
    expect(source.schema).toMatchObject({
      key: null,
      fields: {
        id: "number",
        name: "category",
        amount: "number",
        big: "number",
        at: "time",
        ok: "category",
      },
    });
    const window = await source.rows(request({ limit: 14 }), signal());
    // Each value's nearest double, and its digits beside it, null exactly where it is missing.
    expect(window.digits?.big?.slice(11, 14)).toEqual([
      "9007199254740993.12",
      null,
      "9007199254740993.14",
    ]);
    expect(values(window, "big").slice(11, 14)).toEqual([
      Number("9007199254740993.12"),
      null,
      Number("9007199254740993.14"),
    ]);
    expect(window.digits?.id).toBeUndefined();
    // A group's key carries no digits: a column the table groups by keys them exactly, as text.
    expect(tableSchema(COLUMNS, "answer", "source", ["big"]).fields.big).toBe("category");
    const keyed = tableSource({ columns: COLUMNS, read: server.read, grouped: ["big"] });
    const groups = await keyed.rows(
      request({
        query: { ...QUERY, group: { by: ["big"], aggregate: [] } },
        limit: 3,
        fields: ["big"],
      }),
      signal(),
    );
    // Each group's key is its digits as the server listed it, written one way.
    const listed = [...new Set(ROWS.map((row) => row.big))]
      .filter((value): value is string => typeof value === "string")
      .sort()
      .slice(0, 3);
    expect(values(groups, "big")).toEqual(listed.map((value) => canonicalDigits(value)));
    expect(values(groups, "big")[0]).toBe("9007199254740993.1");
    expect(values(window, "ok").slice(0, 4)).toEqual(["false", "true", null, "true"]);
    expect(values(window, "at")[0]).toBe(Date.UTC(2026, 0, 1) + 60_000);
    expect(values(window, "name")[6]).toBeNull();
  });

  it("passes on the server's refusals: an expired reading, an unreachable window, a filter", async () => {
    const server = new WindowsFixture({ columns: COLUMNS, rows: ROWS, maxSkip: 10 });
    const source = tableSource({ columns: COLUMNS, read: server.read });
    const first = await source.rows(request({ limit: 5 }), signal());

    const message = "The data source cannot reach these rows from the last ones read.";
    server.fail(new NoviError("invalid-request", message, { details: { reading: "too-far" } }));
    const far = await refused(
      source.rows(request({ snapshot: first.snapshot, offset: 12 }), signal()),
    );
    expect(far).toBeInstanceOf(GridSourceError);
    expect(far).toMatchObject({ code: "window-refused", message });
    server.expireAll();
    const expired = await refused(
      source.rows(request({ snapshot: first.snapshot, offset: 5 }), signal()),
    );
    expect(expired).toMatchObject({ code: "snapshot-expired" });
    // The data changed: the reading Refresh begins reads past the cache.
    await source.rows(request({ limit: 5 }), signal());
    expect(server.asked.at(-1)?.fresh).toBe(true);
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
    // A statement too large is told from another the server cannot answer.
    const large = "This pivot is too large for the database.";
    server.fail(new NoviError("invalid-query", large, { details: { reading: "too-large" } }));
    const unfit = await refused(source.rows(request(), signal()));
    expect(unfit).toBeInstanceOf(ReadingTooLarge);
    expect(unfit).toMatchObject({ code: "unsupported-query", message: large });
    server.fail(new NoviError("invalid-query", "No column total."));
    expect(await refused(source.rows(request(), signal()))).not.toBeInstanceOf(ReadingTooLarge);
    // What asking again may mend is the source being unavailable, in the server's words.
    server.fail(new NoviError("rate-limited", "You already have 4 queries running."));
    const busy = await refused(source.rows(request(), signal()));
    expect(busy).toMatchObject({
      code: "unavailable",
      message: "You already have 4 queries running.",
    });
  });

  it("ends a reading the person may no longer read, and offers Retry only for what it may mend", async () => {
    const outcome = async (error: NoviError) => {
      const server = new WindowsFixture({ columns: COLUMNS, rows: ROWS });
      const source = tableSource({ columns: COLUMNS, read: server.read });
      const first = await source.rows(request({ limit: 5 }), signal());
      server.fail(error);
      const found = await refused(
        source.rows(request({ snapshot: first.snapshot, offset: 5 }), signal()),
      );
      if (!(found instanceof GridSourceError)) throw new Error("Not a refusal of Herceg's.");
      return { code: found.code, ended: found instanceof ReadingRefused, said: found.message };
    };
    const cases: [NoviError, { code: string; ended: boolean }][] = [
      [
        new NoviError("forbidden", "You do not have access to this question."),
        { code: "snapshot-expired", ended: true },
      ],
      [
        new NoviError("not-found", "There is no such question."),
        { code: "snapshot-expired", ended: true },
      ],
      [
        new NoviError("unauthenticated", "Sign in to continue."),
        { code: "snapshot-expired", ended: true },
      ],
      [
        new NoviError("conflict", "This question is in the trash."),
        { code: "snapshot-expired", ended: true },
      ],
      [
        new NoviError("invalid-query", "No column total."),
        { code: "unsupported-query", ended: false },
      ],
      [new NoviError("query-too-large", "Too large."), { code: "unsupported-query", ended: false }],
      [
        new NoviError("datasource-unavailable", "Unreachable."),
        { code: "unavailable", ended: false },
      ],
      [new NoviError("query-timeout", "Too long."), { code: "unavailable", ended: false }],
      [new NoviError("internal", "Something failed."), { code: "unavailable", ended: false }],
    ];
    for (const [error, expected] of cases) {
      expect(await outcome(error)).toEqual({ ...expected, said: error.message });
    }
  });

  it("is read under a target by a fixture as strict as the server: its rows only, its readings bound to it", async () => {
    const server = new WindowsFixture({ columns: COLUMNS, rows: ROWS });
    const odd = { key: "odd", keeps: (row: FixtureRow) => Number(row.id) % 2 === 1 };
    const source = tableSource({ columns: COLUMNS, read: server.readerFor(odd) });
    const first = await source.rows(request({ limit: 5 }), signal());
    expect(values(first, "id")).toEqual([1, 3, 5, 7, 9]);
    // A token of the odd rows' reading does not open for every row: refused as expired.
    const token = server.asked[0]?.readingId;
    expect(token).toBeDefined();
    const every = tableSource({ columns: COLUMNS, read: server.read });
    const begun = await every.rows(request({ limit: 5 }), signal());
    expect(values(begun, "id")).toEqual([1, 2, 3, 4, 5]);
    const odds = await source.rows(
      request({ snapshot: first.snapshot, offset: 5, limit: 5 }),
      signal(),
    );
    expect(values(odds, "id")).toEqual([11, 13, 15, 17, 19]);
    expect(() =>
      server.answer({
        view: { version: 1, sort: [] },
        window: { part: "rows", parent: [], after: null, skip: 0, limit: 5 },
        reading: `token:${token}:0`,
        fresh: false,
      }),
    ).toThrow(expect.objectContaining({ code: "conflict", details: { reading: "expired" } }));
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

  it("asks the first reading past the cache where its answer was read past it", async () => {
    const server = new WindowsFixture({ columns: COLUMNS, rows: ROWS });
    const source = tableSource({ columns: COLUMNS, read: server.read, fresh: true });
    const first = await source.rows(request({ limit: 5 }), signal());
    await source.rows(request({ snapshot: first.snapshot, offset: 5, limit: 5 }), signal());
    await source.rows(request({ limit: 5 }), signal());
    expect(server.asked.map((ask) => ask.fresh)).toEqual([true, true, false]);
  });

  it("refuses a window without a column the table shows as a reading out of date, never as missing values", async () => {
    const server = new WindowsFixture({ columns: COLUMNS, rows: ROWS });
    // The answer lost a column since (a field hidden): its windows after the first have the others.
    const reading = tableSource({
      columns: COLUMNS,
      read: async (ask, abort) => {
        const answer = await server.read(ask, abort);
        if (ask.reading === null) return answer;
        const kept = answer.result.columns.map((each) => each.name !== "name");
        return {
          ...answer,
          result: {
            ...answer.result,
            columns: answer.result.columns.filter((_, index) => kept[index]),
            data: answer.result.data.filter((_, index) => kept[index]),
          },
        };
      },
    });
    const opened = await reading.rows(request({ limit: 5 }), signal());
    const lacking = await refused(
      reading.rows(request({ snapshot: opened.snapshot, offset: 5, limit: 5 }), signal()),
    );
    expect(lacking).toMatchObject({
      code: "snapshot-expired",
      message: "This table's columns changed since it was read. Refresh the table.",
    });
  });

  it("hands a reading begun after one ended to the page, which reads the table again, and asks nothing more", async () => {
    const server = new WindowsFixture({ columns: COLUMNS, rows: ROWS });
    let restarts = 0;
    const source = tableSource({
      columns: COLUMNS,
      read: server.read,
      restart: () => {
        restarts += 1;
      },
    });
    const first = await source.rows(request({ limit: 5 }), signal());
    server.expireAll();
    const expired = await refused(
      source.rows(request({ snapshot: first.snapshot, offset: 5 }), signal()),
    );
    expect(expired).toMatchObject({ code: "snapshot-expired" });
    const asked = server.asked.length;
    // The notice's Refresh begins a reading: the page is told, once, and nothing is asked.
    const stop = new AbortController();
    const waiting = refused(source.rows(request({ limit: 5 }), stop.signal));
    const again = refused(source.rows(request({ limit: 5 }), stop.signal));
    await Promise.resolve();
    expect(restarts).toBe(1);
    stop.abort();
    expect(await waiting).toBeDefined();
    expect(await again).toBeDefined();
    expect(server.asked.length).toBe(asked);
  });

  it("says when the oldest of what it read was computed, where a kept answer is older than it", async () => {
    const server = new WindowsFixture({ columns: COLUMNS, rows: ROWS });
    const states: (string | undefined)[] = [];
    // The totals were computed before the reading began, and are kept. The rows are read now, by a
    // server whose clock is behind that of the one the reading began on.
    const kept = "2000-01-01T00:00:00.000Z";
    const behind = "2025-12-31T23:59:58.000Z";
    const source = tableSource({
      columns: COLUMNS,
      read: async (ask, signal) => {
        const answer = await server.read(ask, signal);
        const fromCache = ask.window.part === "totals";
        const computedAt = fromCache ? kept : behind;
        return { ...answer, result: { ...answer.result, computedAt, fromCache } };
      },
      onReading: (state) => states.push(state.oldest),
    });
    const { snapshot } = await source.rows(request({ limit: 5 }), signal());
    expect(states).toEqual([undefined]);
    const aggregate = [{ op: "sum" as const, field: "amount", as: "total" }];
    await source.totals?.(
      { schemaVersion: source.schema.version, revision: 1, query: QUERY, snapshot, aggregate },
      signal(),
    );
    await source.rows(request({ snapshot, offset: 5, limit: 5 }), signal());
    expect(states).toEqual([undefined, kept, kept]);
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
    expect(firstNumber(totals?.columns.amount)).toBe(sum);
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

/** The source each model of `gridOver` reads. */
const sources = new WeakMap<RemoteGridModel, TableSource>();
function sourceOf(model: RemoteGridModel): TableSource {
  const source = sources.get(model);
  if (source === undefined) throw new Error("A model of no source.");
  return source;
}

/** A remote grid over the fixture's rows, showing `fields`, in view. */
function gridOver(
  server: WindowsFixture,
  columns: readonly ResultColumn[],
  fields = columns.map((each) => each.name),
  options: Partial<Parameters<typeof createRemoteGridModel>[0]> = {},
): RemoteGridModel {
  const source = tableSource({ columns, read: server.read });
  const model = createRemoteGridModel({
    source,
    columns: fields.map((field) => ({ field })),
    blockSize: 10,
    settleDelay: 0,
    ...options,
  });
  sources.set(model, source);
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

/** Keys past 2^53 among small ones: ids 1 to 10 are thousands, the rest 2^53 + 1 and up; every ninth missing. */
const KEYS: ResultColumn[] = [
  column("id", "integer", "f64"),
  column("key", "integer", "f64"),
  column("team", "string", "string"),
];
const PAST = 2n ** 53n;
const KEY_ROWS: FixtureRow[] = Array.from({ length: 30 }, (_, index) => {
  const id = index + 1;
  return {
    id,
    key: id % 9 === 0 ? null : id <= 10 ? id * 1000 : (PAST + BigInt(id)).toString(),
    team: id % 2 === 0 ? "even" : "odd",
  };
});
/** The exact sum of the keys of `rows`, as digits. */
const keySum = (rows: readonly FixtureRow[]) =>
  rows.reduce((sum, row) => (row.key === null ? sum : sum + BigInt(row.key ?? 0)), 0n).toString();

describe("exact numbers read on", () => {
  it("carry their digits beside their doubles in every window that holds one, every value's", async () => {
    const server = new WindowsFixture({ columns: KEYS, rows: KEY_ROWS });
    const source = tableSource({ columns: KEYS, read: server.read });
    expect(source.schema.fields).toMatchObject({ key: "number" });
    const fields = ["id", "key"];
    // Thousands: doubles hold them, and no digits come.
    const first = await source.rows(request({ fields, limit: 8 }), signal());
    expect(first.digits).toBeUndefined();
    expect(values(first, "key")).toEqual([1000, 2000, 3000, 4000, 5000, 6000, 7000, 8000]);
    // A window mixing both: every value's digits, null exactly where the value is missing.
    const mixed = await source.rows(
      request({ fields, snapshot: first.snapshot, offset: 8, limit: 6 }),
      signal(),
    );
    expect(mixed.digits?.key).toEqual([
      null,
      "10000",
      (PAST + 11n).toString(),
      (PAST + 12n).toString(),
      (PAST + 13n).toString(),
      (PAST + 14n).toString(),
    ]);
    const doubles = values(mixed, "key");
    mixed.digits?.key?.forEach((digits, row) => {
      expect(digits === null ? null : Number(digits)).toBe(doubles[row]);
    });
    // 2^53 + 11 and 2^53 + 12 are one double: only the digits tell them apart.
    expect(doubles[2]).toBe(doubles[3]);
  });

  it("carry their digits in groups' totals and in the totals row", async () => {
    const server = new WindowsFixture({ columns: KEYS, rows: KEY_ROWS });
    const source = tableSource({ columns: KEYS, read: server.read });
    const query = {
      ...QUERY,
      group: { by: ["team"], aggregate: [{ op: "sum" as const, field: "key", as: "keys" }] },
    };
    const groups = await source.rows(request({ query, fields: ["team", "keys"] }), signal());
    expect(values(groups, "team")).toEqual(["even", "odd"]);
    const team = (name: string) => KEY_ROWS.filter((row) => row.team === name);
    expect(groups.digits).toEqual({ keys: [keySum(team("even")), keySum(team("odd"))] });
    // A group's key carries none: its grouping is text, and its digits are its aggregates'.
    expect(groups.digits?.team).toBeUndefined();
    const totals = await source.totals?.(
      {
        query: QUERY,
        revision: 1,
        schemaVersion: source.schema.version,
        snapshot: groups.snapshot,
        aggregate: [{ op: "sum", field: "key", as: "key" }],
      },
      signal(),
    );
    expect(totals?.digits).toEqual({ key: [keySum(KEY_ROWS)] });
    expect(firstNumber(totals?.columns.key)).toBe(Number(keySum(KEY_ROWS)));
  });

  it("are written, totalled, exported, and clicked as their digits, not their doubles", async () => {
    const server = new WindowsFixture({ columns: KEYS, rows: KEY_ROWS });
    const model = gridOver(server, KEYS, ["id", "key"], {
      totals: [{ op: "sum", field: "key", as: "key" }],
    });
    model.setColumns([{ field: "id" }, { field: "key", aggregate: "key" }]);
    await until(() => loaded(model, 29)() && model.totalsRow?.state === "loaded");
    const plain = (text: string) => text.replace(/[^\d-]/g, "");
    // The cells: 2^53 + 12 as itself, not as the double it shares with 2^53 + 11.
    expect(plain(model.textAt(11, 1))).toBe((PAST + 12n).toString());
    expect(plain(model.textAt(10, 1))).toBe((PAST + 11n).toString());
    expect(plain(model.totalsRow?.textAt(1) ?? "")).toBe(keySum(KEY_ROWS));
    // What is exported (and copied, which writes the same text) is what the cells show; raw, the digits.
    const text = await (await exportGrid(model, { values: "text", headers: false })).text();
    const raw = await (await exportGrid(model, { values: "raw", headers: false })).text();
    const keysOf = (csv: string) =>
      csv
        .trim()
        .split(/\r?\n/)
        .map((line) => line.split(",").slice(1).join(",").replaceAll('"', ""));
    const shown = Array.from({ length: 30 }, (_, row) => model.textAt(row, 1));
    expect(keysOf(text).slice(0, 30)).toEqual(shown);
    expect(keysOf(raw).slice(0, 30)).toEqual(
      KEY_ROWS.map((row) => (row.key === null ? "" : String(row.key))),
    );
    // A click stands for the row's own digits.
    const clicked = (rowIndex: number) =>
      remoteCellClick(model, { rowIndex, column: "key" }, KEYS)?.values.key;
    expect(clicked(10)).toBe((PAST + 11n).toString());
    expect(clicked(11)).toBe((PAST + 12n).toString());
    expect(clicked(1)).toBe(2000);
    model.dispose();
  });

  it("in a group, a click stands for the row's own digits", async () => {
    const server = new WindowsFixture({ columns: KEYS, rows: KEY_ROWS });
    const model = gridOver(server, KEYS, ["team", "id", "key"]);
    model.setQuery({ ...model.query, group: { by: ["team"], aggregate: [] } });
    await until(() => model.rowCount === 2 && model.row(0).kind === "group");
    const even = model.row(0);
    if (even.kind !== "group") throw new Error("Not a group.");
    model.setExpanded(even.key, true);
    await until(loaded(model, 8));
    // The even team's eighth row is id 16: 2^53 + 16, which shares its double with 2^53 + 15.
    expect(remoteCellClick(model, { rowIndex: 8, column: "key" }, KEYS)?.values.key).toBe(
      (PAST + 16n).toString(),
    );
    model.dispose();
  });

  it("key groups exactly where the table groups by them, and refuse to key them by doubles", async () => {
    const server = new WindowsFixture({ columns: KEYS, rows: KEY_ROWS });
    const query = { ...QUERY, group: { by: ["key"], aggregate: [] } };
    // Known to be digits: the column keys its groups by them, as text.
    const known = KEYS.map((each) =>
      each.name === "key" ? { ...each, encoding: "string" as const } : each,
    );
    const keyed = tableSource({ columns: known, read: server.read, grouped: ["key"] });
    const groups = await keyed.rows(request({ query, fields: ["key"], limit: 40 }), signal());
    expect(values(groups, "key")).toContain((PAST + 12n).toString());
    // Not known to be: a window that brings keys a double cannot hold is refused, not misnamed.
    const unknown = tableSource({ columns: KEYS, read: server.read });
    await expect(
      unknown.rows(request({ query, fields: ["key"], limit: 40 }), signal()),
    ).rejects.toMatchObject({ code: "unsupported-query" });
  });
});

describe("a table drawn from an answer, read on", () => {
  it("writes each row's own value, not what the answer's own values were written as", async () => {
    // Neighbours past 2^53 share doubles; texts that begin as Novi's own keys are held as others in a chart's table.
    const texts = [EMPTY, `${MARK}x`, `${MARK}${MARK}x`, "plain", "(empty)"];
    const columns = [
      column("id", "integer", "f64"),
      column("key", "integer", "string"),
      column("label", "string", "string"),
    ];
    const rows: FixtureRow[] = texts.map((label, index) => ({
      id: index + 1,
      key: (PAST + 1n + BigInt(index)).toString(),
      label,
    }));
    const answer = {
      ...makeResult(
        columns,
        rows.map((row) => [row.id ?? null, row.key ?? null, row.label ?? null]),
        { truncated: true },
      ),
      readsOn: true as const,
    };
    const drawn = await draw("table", answer, {}, interactiveContext());
    if (drawn.drawing.kind !== "grid") throw new Error("A table is a grid.");
    const server = new WindowsFixture({ columns, rows });
    const source = tableSource({ columns, read: server.read });
    const model = createRemoteGridModel({
      ...remoteGridModelOptions(drawn.drawing, source, { blockSize: 10 }),
      settleDelay: 0,
    });
    model.setViewport(800, 400);
    await until(loaded(model, rows.length - 1));
    const shown = rows.map((_, row) => [
      model.textAt(row, 1).replace(/[^\d]/g, ""),
      model.textAt(row, 2),
    ]);
    expect(shown).toEqual(rows.map((row) => [row.key, row.label]));
    // What is copied and downloaded is what the cells show.
    const text = await (await exportGrid(model, { values: "text", headers: false })).text();
    expect(
      text
        .trim()
        .split(/\r?\n/)
        .map((line) => line.split(",")[1]?.replace(/[^\d]/g, "")),
    ).toEqual(rows.map((row) => row.key));
    model.dispose();
  });
});

describe("a table drawn from an answer, grouped by a whole number past 2^53", () => {
  it("draws each group as its digits, its own group, in the order the database lists them", async () => {
    // Neighbours past 2^53 share doubles: as numbers, two groups would read as one.
    const columns = [column("id", "integer", "f64"), column("key", "integer", "string")];
    const rows: FixtureRow[] = Array.from({ length: 9 }, (_, index) => ({
      id: index + 1,
      key: (PAST + 1n + BigInt(index % 3)).toString(),
    }));
    const answer = {
      ...makeResult(
        columns,
        rows.map((row) => [row.id ?? null, row.key ?? null]),
        { truncated: true },
      ),
      readsOn: true as const,
    };
    const drawn = await draw("table", answer, { groupBy: ["key"] }, interactiveContext());
    if (drawn.drawing.kind !== "grid") throw new Error("A table is a grid.");
    const server = new WindowsFixture({ columns, rows });
    const source = tableSource({ columns, read: server.read, grouped: ["key"] });
    expect(source.schema.fields.key).toBe("category");
    // The rules it is given fit the kind its schema gives the column, or Herceg refuses them.
    const model = createRemoteGridModel({
      ...remoteGridModelOptions(drawn.drawing, source, { blockSize: 10 }),
      settleDelay: 0,
    });
    model.setViewport(800, 400);
    await until(() => model.rowCount === 3 && model.row(2).kind === "group");
    const keys = [0, 1, 2].map((row) => {
      const group = model.row(row);
      return group.kind === "group" ? group.key[0] : undefined;
    });
    expect(keys).toEqual([1n, 2n, 3n].map((step) => (PAST + step).toString()));
    model.dispose();
  });
});

describe("a table scrolled fast", () => {
  it("has two windows asked for at once and no more", async () => {
    const columns = [column("id", "integer", "f64")];
    const rows = Array.from({ length: 5000 }, (_, index) => ({ id: index + 1 }));
    const answer = {
      ...makeResult(
        columns,
        rows.slice(0, 50).map((row) => [row.id]),
        { truncated: true },
      ),
      readsOn: true as const,
    };
    const drawn = await draw("table", answer, {}, interactiveContext());
    if (drawn.drawing.kind !== "grid") throw new Error("A table is a grid.");
    const server = new WindowsFixture({ columns, rows });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] });
    try {
      const flying = new Set<AbortSignal>();
      let [asked, most] = [0, 0];
      const source = tableSource({
        columns,
        read: async (ask, signal) => {
          asked += 1;
          most = Math.max(most, flying.add(signal).size);
          // The server stops the statement of one nobody waits for any more.
          signal.addEventListener("abort", () => flying.delete(signal));
          await new Promise((resolve) => setTimeout(resolve, 100));
          flying.delete(signal);
          return server.read(ask, signal);
        },
      });
      const model = createRemoteGridModel(
        remoteGridModelOptions(drawn.drawing, source, { blockSize: 20 }),
      );
      model.setViewport(800, 400);
      await vi.advanceTimersByTimeAsync(1000);
      const opened = asked;
      // Faster than two windows at a time bring rows.
      for (let frame = 1; frame <= 120; frame++) {
        model.scrollTo({ top: frame * 400 });
        await vi.advanceTimersByTimeAsync(16);
      }
      expect(asked).toBeGreaterThan(opened + 10);
      expect(most).toBe(2);
      model.dispose();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("a reading's length", () => {
  it("estimates every list within reach until its last window gives the total", async () => {
    const server = new WindowsFixture({ columns: KEYS, rows: KEY_ROWS, estimate: 300 });
    const source = tableSource({ columns: KEYS, read: server.read });
    const first = await source.rows(request({ fields: ["id"], limit: 10 }), signal());
    expect(first).toMatchObject({ total: null, estimate: 300 });
    const last = await source.rows(
      request({ fields: ["id"], snapshot: first.snapshot, offset: 10, limit: 40 }),
      signal(),
    );
    expect(last.total).toBe(30);
    expect(last.estimate).toBeUndefined();
    // No statistics from the server: a jump from the last place, for rows and groups alike.
    const none = new WindowsFixture({ columns: KEYS, rows: KEY_ROWS });
    const unknown = tableSource({ columns: KEYS, read: none.read });
    const rows = await unknown.rows(request({ fields: ["id"], limit: 10 }), signal());
    expect(rows).toMatchObject({ total: null, estimate: 10 + none.maxSkip });
    expect(unknown.estimate()).toBeNull();
    const query = { ...QUERY, group: { by: ["team"], aggregate: [] } };
    const groups = await unknown.rows(request({ query, fields: ["team"], limit: 1 }), signal());
    expect(groups).toMatchObject({ total: null, estimate: 1 + none.maxSkip });
  });

  it("stands for no more rows than a jump reaches, which every row of it is read from", async () => {
    const rows = Array.from({ length: 3_000 }, (_, index) => ({
      id: index + 1,
      key: index,
      team: "t",
    }));
    const server = new WindowsFixture({ columns: KEYS, rows, estimate: 3_000, maxSkip: 200 });
    const model = gridOver(server, KEYS, ["id"]);
    const source = sourceOf(model);
    /** The furthest place the source was given: the end of the furthest window read. */
    const furthest = () =>
      Math.max(
        ...server.asked.map((ask) =>
          "skip" in ask.window ? ask.placeAt + ask.window.skip + ask.window.limit : 0,
        ),
      );
    /** The list stands for the rows a jump reaches past the furthest place, and none of it was refused. */
    const reachable = () => {
      expect(model.status.refused).toBeNull();
      expect(model.rowCount).toBe(Math.min(3_000, furthest() + 200));
      expect(model.status.estimate).toBe(model.rowCount);
    };
    const reads = async (row: number) => {
      model.scrollTo({ top: row * model.rowHeight });
      await until(loaded(model, row));
      reachable();
    };
    await until(loaded(model, 0));
    // The table's own estimate stays the source's, for the page to say.
    expect(source.estimate()).toBe(3_000);
    reachable();
    expect(model.rowCount).toBeLessThan(3_000);

    // Jumps down to the end of the list: each reads, and the list grows by the jump.
    const gaps: [number, number][] = [];
    while (model.rowCount < 3_000) {
      const before = furthest();
      const end = model.rowCount - 1;
      await reads(end);
      gaps.push([before, end]);
    }
    expect(gaps.length).toBeGreaterThan(5);
    // Back up to the top, and into the middle of each gap a jump left: every row is read.
    await reads(0);
    for (const [from, to] of gaps) await reads(Math.floor((from + to) / 2));
    model.dispose();
  });

  it("refuses a window the source cannot reach on its own, its rows not loaded", async () => {
    const rows = Array.from({ length: 300 }, (_, index) => ({
      id: index + 1,
      key: index,
      team: "t",
    }));
    const server = new WindowsFixture({ columns: KEYS, rows, estimate: 300 });
    const model = gridOver(server, KEYS, ["id"]);
    await until(loaded(model, 0));
    // Nothing more is asked until the person scrolls.
    let asked = -1;
    await until(() => {
      const settled = server.asked.length === asked;
      asked = server.asked.length;
      return settled;
    });
    // The database cannot skip so far (the server's `outOfReach`).
    server.fail(
      new NoviError(
        "invalid-request",
        "The data source cannot reach these rows from the last ones read. Scroll to them from the rows above, sort the other way, or filter the table.",
        { details: { reading: "too-far" } },
      ),
    );
    model.scrollTo({ top: 200 * model.rowHeight });
    await until(() => model.status.refused !== null);
    expect(model.status.refused?.message).toMatch(/cannot reach these rows/);
    const at = Math.ceil(model.top / model.rowHeight);
    expect(model.row(at)).toMatchObject({ kind: "placeholder", state: "refused" });
    // Not a failure: nothing offers to try again.
    expect(model.status.failed).toBe(0);
    expect(model.status.error).toBeNull();
    model.dispose();
  });
});

describe("a group's list", () => {
  const count = 200_123;
  const team = (length: number, maxSkip = 100_000) =>
    new WindowsFixture({
      columns: KEYS,
      rows: Array.from({ length }, (_, i) => ({ id: i + 1, team: "A", key: 1 })),
      maxSkip,
    });

  /** Wait for the rows in view and the block ahead. A refusal ends the wait too. */
  const settled = async (model: RemoteGridModel) => {
    await until(() => {
      const { loading, refused, error } = model.status;
      if (refused !== null || error !== null) return true;
      const { rowEnd } = model.visibleRange({ rows: 0, columns: 0 });
      return loading === 0 && rowEnd > 0 && model.row(rowEnd - 1).kind !== "placeholder";
    });
    expect(model.status.refused).toBeNull();
    expect(model.status.error).toBeNull();
  };

  const open = async (server: WindowsFixture) => {
    const model = gridOver(server, KEYS, ["id"], {
      query: { group: { by: ["team"], aggregate: [] } },
      blockSize: 512,
    });
    await until(() => model.row(0).kind === "group");
    expect(model.row(0)).toMatchObject({ rows: server.rows.length });
    model.setExpanded(["A"], true);
    await settled(model);
    expect(model.row(1).kind).toBe("row");
    return model;
  };

  it.each(["scrollbar", "Control End"])("reads 200,123 rows to the end by %s", async (how) => {
    const server = team(count);
    const model = await open(server);
    const end = model.rowCount - 1;
    expect(end).toBeGreaterThan(server.maxSkip);
    expect(end).toBeLessThan(count);
    expect(model.estimatedRowCount).toBe(end + 1);
    expect(model.exactRowCount).toBeNull();
    const jump = async (to: number) => {
      if (how === "scrollbar") model.scrollTo({ top: model.contentHeight });
      else model.moveFocus("last");
      await settled(model);
      expect(model.rowValues(to)("id")).toBe(to);
      if (how === "Control End") expect(model.focus?.rowIndex).toBe(to);
    };
    await jump(end);
    expect(model.rowCount).toBe(count + 1);
    await jump(count);
    expect(model.exactRowCount).toBe(count + 1);
    expect(model.estimatedRowCount).toBeNull();
    expect(server.asked.some(({ window }) => window.part === "rows" && window.skip > 90_000)).toBe(
      true,
    );
    model.dispose();
  });

  it("reads the groups inside a group three levels deep, then the last group's rows", async () => {
    const server = team(350, 100);
    const model = gridOver(server, KEYS, ["id"], {
      query: { group: { by: ["team", "key", "id"], aggregate: [] } },
      blockSize: 32,
    });
    await until(() => model.row(0).kind === "group");
    model.setExpanded(["A"], true);
    await settled(model);
    model.setExpanded(["A", 1], true);
    await settled(model);
    expect(model.estimatedRowCount).toBeLessThan(352);
    for (let step = 0; step < 4 && model.exactRowCount === null; step++) {
      model.moveFocus("last");
      await settled(model);
    }
    expect(model.exactRowCount).toBe(352);
    expect(model.row(351)).toMatchObject({ kind: "group", key: ["A", 1, 350] });
    model.setExpanded(["A", 1, 350], true);
    model.moveFocus("last");
    await settled(model);
    expect(model.rowValues(352)("id")).toBe(350);
    model.dispose();
  });

  it("never shows rows past the group's count when the estimate exceeds it", async () => {
    const server = team(2_100);
    server.estimate = 10_000;
    const model = await open(server);
    expect(model.estimatedRowCount).toBe(2_101);
    model.moveFocus("last");
    await settled(model);
    expect(model.exactRowCount).toBe(2_101);
    expect(model.rowValues(2_100)("id")).toBe(2_100);
    model.dispose();
  });

  it("keeps an estimated list and the row in view through Refresh, with fresh places", async () => {
    const server = team(8_000, 1_000);
    const model = await open(server);
    model.scrollTo({ top: model.contentHeight });
    await settled(model);
    const row = model.visibleRange({ rows: 0, columns: 0 }).rowStart;
    expect(row).toBeGreaterThan(server.maxSkip);
    const length = model.estimatedRowCount;
    expect(length).toBeGreaterThan(row);
    const before = server.asked.length;
    server.expireAll();
    const release = server.hold();
    model.refresh();
    expect(model.estimatedRowCount).toBe(length);
    release();
    await settled(model);
    expect(server.asked.slice(before).some(({ window }) => window.part === "rows")).toBe(true);
    expect(model.visibleRange({ rows: 0, columns: 0 }).rowStart).toBe(row);
    expect(model.rowValues(row)("id")).toBe(row);
    expect(model.estimatedRowCount).toBeGreaterThan(row);
    model.dispose();
  });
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
    // A number its double is: the double.
    expect(remoteCellClick(model, { rowIndex: 9, column: "id" }, COLUMNS)?.values.id).toBe(10);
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

  it("a group's click stands for its text as the answer holds it, not as the grid writes it", async () => {
    const texts = [column("id", "integer", "f64"), column("name", "string", "string")];
    // A null character, and the two pictures the grid writes one with.
    const names = ["a\0b", "a␀b", "a␛b", "a␛␀b"];
    const server = new WindowsFixture({
      columns: texts,
      rows: names.map((name, index) => ({ id: index + 1, name })),
    });
    const model = gridOver(server, texts, ["name", "id"]);
    model.setQuery({ ...model.query, group: { by: ["name"], aggregate: [] } });
    const rows = () => [...Array(model.rowCount).keys()];
    await until(
      () => model.rowCount === names.length && rows().every((at) => model.row(at).kind === "group"),
    );
    // The grid tells the four apart by what it writes, none of it a null character.
    const written = rows().map((at) => {
      const row = model.row(at);
      return row.kind === "group" ? row.key[0] : undefined;
    });
    expect(new Set(written).size).toBe(names.length);
    expect(written.some((key) => typeof key !== "string" || key.includes("\0"))).toBe(false);
    const clicked = rows().map(
      (rowIndex) => remoteCellClick(model, { rowIndex, column: "name" }, texts)?.values.name,
    );
    expect(new Set(clicked)).toEqual(new Set(names));
    // A record of a group opened is clicked as the same text.
    const first = model.row(0);
    if (first.kind !== "group") throw new Error("Not a group.");
    model.setExpanded(first.key, true);
    await until(loaded(model, 1));
    expect(remoteCellClick(model, { rowIndex: 1, column: "name" }, texts)?.values.name).toBe(
      clicked[0],
    );
    model.dispose();
  });
});
