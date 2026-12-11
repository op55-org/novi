import {
  NoviError,
  RESULT_VERSION,
  type ResultColumn,
  type ResultSet,
  type TableView,
  type ViewAggregate,
  type ViewGroupValue,
  type ViewWindowAnswer,
} from "@novi/core";
import type { WindowAsk, WindowReader } from "./remote.ts";

/**
 * A stand-in for the server's window routes over rows held in memory
 * (`@novi/viz/fixtures`), for tests of a table that reads on: as strict as
 * the server. A reading's token is refused once the reading expired, and
 * one it never gave is refused alike; a place opens only in the reading
 * and list it was given for; a window skips at most `maxSkip` rows past
 * its place; and an answer may be held back, to come late or out of
 * order, or fail. Its order is the view's sort, then `id` ascending, with
 * missing values last either way and text in UTF-16 code unit order.
 */

type Value = string | number | boolean | null;
export type FixtureRow = Readonly<Record<string, Value>>;

export interface WindowsFixtureOptions {
  columns: readonly ResultColumn[];
  rows: readonly FixtureRow[];
  /** The most rows a window skips past its place; 100,000 as the server's by default. */
  maxSkip?: number;
  /** The most rows one answer holds, as a cut by the server's byte limit makes it; none by default. */
  cut?: number;
  /** How many rows the engine's statistics say the answer holds; null (not known) by default. */
  estimate?: number | null;
}

/** A window asked of the fixture, as it arrived. */
export interface AskedWindow extends WindowAsk {
  /** The reading it belongs to, the fixture's id for it. */
  readingId: string;
  /** Where its place stood (rows before it in its list); 0 from the top. */
  placeAt: number;
}

/** What the fixture does with the next window asked: hold it until released, or fail it. */
type Hold = { kind: "hold"; release: Promise<void> } | { kind: "fail"; error: unknown };

export class WindowsFixture {
  readonly columns: readonly ResultColumn[];
  rows: FixtureRow[];
  readonly asked: AskedWindow[] = [];
  maxSkip: number;
  cut: number | undefined;
  estimate: number | null;
  #readings = new Map<string, { expired: boolean; startedAt: string }>();
  #made = 0;
  #holds: Hold[] = [];

  constructor(options: WindowsFixtureOptions) {
    this.columns = options.columns;
    this.rows = [...options.rows];
    this.maxSkip = options.maxSkip ?? 100_000;
    this.cut = options.cut;
    this.estimate = options.estimate ?? null;
  }

  /** Every reading so far ends: windows of them are refused as the server refuses an expired reading. */
  expireAll(): void {
    for (const reading of this.#readings.values()) reading.expired = true;
  }

  /** Holds the next window asked until `release` is called. */
  hold(): () => void {
    let release: () => void = () => undefined;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.#holds.push({ kind: "hold", release: released });
    return release;
  }

  /** Fails the next window asked with `error`. */
  fail(error: unknown): void {
    this.#holds.push({ kind: "fail", error });
  }

  /** The fixture as the page's window reader. */
  readonly read: WindowReader = async (ask, signal) => {
    const hold = this.#holds.shift();
    if (hold?.kind === "fail") throw hold.error;
    if (hold?.kind === "hold") await hold.release;
    if (signal.aborted) throw signal.reason ?? new DOMException("Aborted", "AbortError");
    return this.answer(ask);
  };

  answer(ask: WindowAsk): ViewWindowAnswer {
    const readingId = this.#open(ask.reading);
    const reading = this.#readings.get(readingId);
    const token = `token:${readingId}:${this.asked.length}`;
    const window = ask.window;
    const end = { startedAt: reading?.startedAt ?? "", estimate: this.estimate };
    if (window.part === "totals") {
      this.asked.push({ ...ask, readingId, placeAt: 0 });
      const rows = this.#listed(ask.view, []);
      const totals = ask.view.totals ?? [];
      return {
        result: this.#result(
          [this.#number("__rows"), ...totals.map((total) => this.#number(total.name))],
          [[rows.length, ...totals.map((total) => aggregate(total, rows))]],
        ),
        reading: { token, ...end },
        more: false,
        next: null,
      };
    }
    const list = `${window.part}:${JSON.stringify([window.parent, ask.view.sort, ask.view.groups ?? null])}`;
    let placeAt = 0;
    if (window.after !== null) {
      const [kind, of, at, ...rest] = window.after.split("|");
      if (kind !== "place" || of !== readingId || rest.join("|") !== list || ask.reading === null) {
        throw new NoviError(
          "invalid-request",
          "This table cannot go on from there: its sort, groups, or reading changed. Refresh the table.",
        );
      }
      placeAt = Number(at);
    }
    if (window.skip > this.maxSkip) {
      throw new NoviError(
        "invalid-request",
        `This table can jump at most ${this.maxSkip.toLocaleString("en-US")} rows past the last rows it read. Scroll down to these rows, sort the other way, or filter the table.`,
        { details: { reading: "too-far" } },
      );
    }
    this.asked.push({ ...ask, readingId, placeAt });
    const start = placeAt + window.skip;
    const take = Math.min(window.limit, this.cut ?? window.limit);
    const place = (at: number) => `place|${readingId}|${at}|${list}`;
    if (window.part === "rows") {
      const rows = this.#listed(ask.view, window.parent);
      const kept = rows.slice(start, start + take);
      const more = start + take < rows.length;
      return {
        result: this.#result(
          this.columns,
          kept.map((row) => this.columns.map((column) => row[column.name] ?? null)),
          more,
        ),
        reading: { token, ...end },
        more,
        next: more ? place(start + kept.length) : null,
      };
    }
    const groups = this.#groups(ask.view, window.parent);
    const kept = groups.slice(start, start + take);
    const more = start + take < groups.length;
    const grouping = ask.view.groups?.by[window.parent.length]?.column ?? "";
    const described = this.columns.find((column) => column.name === grouping);
    if (described === undefined) {
      throw new NoviError("invalid-request", `This table has no column ${grouping}.`);
    }
    const aggregates = ask.view.groups?.aggregates ?? [];
    return {
      result: this.#result(
        [described, ...aggregates.map((each) => this.#number(each.name))],
        kept.map((group) => [
          group.value,
          ...aggregates.map((each) => aggregate(each, group.rows)),
        ]),
        more,
      ),
      reading: { token, ...end },
      more,
      next: more ? place(start + kept.length) : null,
      groups: {
        rows: kept.map((group) => group.rows.length),
        children: kept.map((group) => group.children),
      },
    };
  }

  #open(token: string | null): string {
    if (token === null) {
      this.#made += 1;
      const id = `r${this.#made}`;
      this.#readings.set(id, {
        expired: false,
        startedAt: new Date(Date.UTC(2026, 0, 1)).toISOString(),
      });
      return id;
    }
    const [kind, id] = token.split(":");
    const reading = id === undefined ? undefined : this.#readings.get(id);
    if (kind !== "token" || id === undefined || reading === undefined || reading.expired) {
      throw new NoviError(
        "conflict",
        "The data this table reads changed since it was read. Refresh the table to read it again.",
        { details: { reading: "expired" } },
      );
    }
    return id;
  }

  /** The rows of the open group `parent`, in the view's order. */
  #listed(view: TableView, parent: readonly ViewGroupValue[]): FixtureRow[] {
    const by = view.groups?.by ?? [];
    const rows = this.rows.filter((row) =>
      parent.every((value, level) => (row[by[level]?.column ?? ""] ?? null) === value),
    );
    const keys = [...view.sort, { column: "id", direction: "asc" as const }];
    return rows.sort((a, b) => {
      for (const key of keys) {
        const order = compare(a[key.column] ?? null, b[key.column] ?? null, key.direction);
        if (order !== 0) return order;
      }
      return 0;
    });
  }

  /** The groups of the level under `parent`, in the view's order of groups. */
  #groups(
    view: TableView,
    parent: readonly ViewGroupValue[],
  ): { value: Value; rows: FixtureRow[]; children: number }[] {
    const groups = view.groups;
    if (groups === undefined) throw new NoviError("invalid-request", "This view has no groups.");
    const level = parent.length;
    const column = groups.by[level]?.column ?? "";
    const below = groups.by[level + 1]?.column;
    const found = new Map<Value, FixtureRow[]>();
    for (const row of this.#listed(view, parent)) {
      const value = row[column] ?? null;
      found.set(value, [...(found.get(value) ?? []), row]);
    }
    const listed = [...found].map(([value, rows]) => ({
      value,
      rows,
      children:
        below === undefined ? rows.length : new Set(rows.map((row) => row[below] ?? null)).size,
    }));
    return listed.sort((a, b) => {
      for (const key of groups.sort) {
        const of = (group: { value: Value; rows: FixtureRow[] }) =>
          key.by.kind === "grouping"
            ? group.value
            : aggregate(
                groups.aggregates.find(
                  (each) => each.name === (key.by as { name: string }).name,
                ) ?? {
                  name: "",
                  of: { kind: "rows" },
                },
                group.rows,
              );
        const order = compare(of(a), of(b), key.direction);
        if (order !== 0) return order;
      }
      return compare(a.value, b.value, "asc");
    });
  }

  #number(name: string): ResultColumn {
    return {
      name,
      displayName: name,
      baseType: "float",
      kind: "aggregation",
      role: "measure",
      encoding: "f64",
    };
  }

  #result(
    columns: readonly ResultColumn[],
    rows: readonly (readonly Value[])[],
    truncated = false,
  ): ResultSet {
    return {
      version: RESULT_VERSION,
      runId: `run-${this.asked.length}`,
      timeZone: "UTC",
      columns: [...columns],
      // Each column's values are of its one kind, as a result's are.
      data: columns.map((_, index) => rows.map((row) => row[index] ?? null)) as ResultSet["data"],
      rowCount: rows.length,
      truncated,
      durationMs: 1,
      computedAt: new Date(Date.UTC(2026, 0, 1)).toISOString(),
      fromCache: false,
    };
  }
}

/** Missing values last either way; numbers and booleans by value; text by UTF-16 code units. */
function compare(a: Value, b: Value, direction: "asc" | "desc"): number {
  if (a === b) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  const order = a < b ? -1 : a > b ? 1 : 0;
  return direction === "asc" ? order : -order;
}

function aggregate(of: ViewAggregate, rows: readonly FixtureRow[]): number | null {
  if (of.of.kind === "rows") return rows.length;
  const column = of.of.column;
  const values = rows
    .map((row) => row[column] ?? null)
    .filter((value): value is number => typeof value === "number");
  switch (of.of.function) {
    case "count":
      return rows.filter((row) => (row[column] ?? null) !== null).length;
    case "sum":
      return values.length === 0 ? null : values.reduce((sum, value) => sum + value, 0);
    case "avg":
      return values.length === 0
        ? null
        : values.reduce((sum, value) => sum + value, 0) / values.length;
    case "min":
      return values.length === 0 ? null : Math.min(...values);
    case "max":
      return values.length === 0 ? null : Math.max(...values);
  }
}
