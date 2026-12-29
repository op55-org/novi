import {
  NoviError,
  ofPivot,
  PIVOT_KEYS_TOO_LONG,
  pivotColumns,
  pivotCountsWithin,
  pivotGroupsAll,
  pivotKeysFit,
  pivotShape,
  RESULT_VERSION,
  type ResultColumn,
  type ResultSet,
  TABLE_VIEW_VERSION,
  type TableView,
  tableViewSchema,
  VIEW_PIVOT_BLOCK,
  type ViewAggregate,
  type ViewGroupValue,
  type ViewWindowAnswer,
  valueAt,
  viewColumnProblem,
  viewWindowSchema,
} from "@novi/core";
import type { PivotRequest } from "herceg/grid/remote";
import { compareDigits, digitsOf, sumDigits } from "./exact.ts";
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
 *
 * Numbers a double cannot hold are rows' digits (text) in a number column.
 * As the server's results, each answer carries a number column as digits
 * (`encoding: "string"`) where any of its values in that answer is digits,
 * and as doubles otherwise; a sum, minimum, or maximum of such a column is
 * exact, carried the same way, and an average a double.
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
  /**
   * The most cells of a pivot (headings by values) a statement has room for, as an engine's limit
   * on its size bounds them; any number by default.
   */
  cells?: number;
}

/** A window asked of the fixture, as it arrived. */
export interface AskedWindow extends WindowAsk {
  /** The reading it belongs to, the fixture's id for it. */
  readingId: string;
  /** Where its place stood (rows before it in its list); 0 from the top. */
  placeAt: number;
}

/**
 * What a reading reads, as the server binds it: `key` names it (a card
 * under its filters' values), and `keeps` holds its rows. A reading's
 * token opens only for the same key.
 */
export interface FixtureTarget {
  key: string;
  keeps: (row: FixtureRow) => boolean;
}

/**
 * The block of keys across a request asks for, as Herceg's grid does: the
 * first of a snapshot not begun (`across` null), or the one from place
 * `acrossOffset` of the keys its answers listed.
 */
export function blockAcross(
  across: NonNullable<PivotRequest["acrossKeys"]> | null,
  acrossOffset = 0,
): Pick<PivotRequest, "acrossOffset" | "acrossLimit" | "acrossKeys"> {
  return {
    acrossOffset,
    acrossLimit: VIEW_PIVOT_BLOCK,
    acrossKeys: across?.slice(acrossOffset, acrossOffset + VIEW_PIVOT_BLOCK) ?? null,
  };
}

/** Every row, read under no filter. */
const EVERY: FixtureTarget = { key: "", keeps: () => true };

/** What the fixture does with the next window asked: hold it until released, or fail it. */
type Hold = { kind: "hold"; release: Promise<void> } | { kind: "fail"; error: unknown };

/** The one time there is: when its readings begin, and what it reads then is computed. */
const NOW = new Date(Date.UTC(2026, 0, 1)).toISOString();

export class WindowsFixture {
  /** The answer's columns, which a test changes as hiding a field changes them. */
  columns: readonly ResultColumn[];
  rows: FixtureRow[];
  readonly asked: AskedWindow[] = [];
  /** When its answers say they were computed: as its readings begin, unless a test keeps older ones. */
  computedAt = NOW;
  maxSkip: number;
  cut: number | undefined;
  estimate: number | null;
  cells: number | undefined;
  /** When its windows were read, where they are kept from before: until one is asked afresh. */
  kept: string | null = null;
  #readings = new Map<string, { expired: boolean; startedAt: string; target: string }>();
  /** The keys across each reading gave out, and where their list goes on from, as the server seals them. */
  #pivots = new Map<string, { shape: string; keys: Value[]; next: string | null; more: boolean }>();
  #made = 0;
  #holds: Hold[] = [];

  constructor(options: WindowsFixtureOptions) {
    this.columns = options.columns;
    this.rows = [...options.rows];
    this.maxSkip = options.maxSkip ?? 100_000;
    this.cut = options.cut;
    this.estimate = options.estimate ?? null;
    this.cells = options.cells;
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

  /** The fixture as the page's window reader, of every row. */
  readonly read: WindowReader = (ask, signal) => this.readerFor(EVERY)(ask, signal);

  /**
   * The fixture as the window reader of `target`: the rows it keeps, in
   * readings bound to it, as a server reads a card under its filters' values.
   */
  readerFor(target: FixtureTarget): WindowReader {
    return async (ask, signal) => {
      const hold = this.#holds.shift();
      if (hold?.kind === "fail") throw hold.error;
      if (hold?.kind === "hold") await hold.release;
      if (signal.aborted) throw signal.reason ?? new DOMException("Aborted", "AbortError");
      const answer = this.answer(ask, target);
      if (this.kept === null || ask.fresh) return answer;
      return { ...answer, result: { ...answer.result, computedAt: this.kept, fromCache: true } };
    };
  }

  answer(ask: WindowAsk, target: FixtureTarget = EVERY): ViewWindowAnswer {
    const readingId = this.#open(ask.reading, target.key);
    const reading = this.#readings.get(readingId);
    const token = `token:${readingId}:${this.asked.length}`;
    const window = ask.window;
    const end = {
      startedAt: reading?.startedAt ?? "",
      estimate: this.estimate,
      maxSkip: this.maxSkip,
    };
    if (ofPivot(window) || ask.view.pivot)
      return this.#pivot(ask, target, readingId, { token, ...end });
    if (window.part === "totals") {
      this.asked.push({ ...ask, readingId, placeAt: 0 });
      const rows = this.#listed(ask.view, [], target);
      const totals = ask.view.totals ?? [];
      return {
        result: this.#result(
          [this.#number("__rows"), ...totals.map((total) => this.#aggregated(total))],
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
        `These rows are more than ${this.maxSkip.toLocaleString("en-US")} rows past the last ones read. Scroll to them from the rows above, sort the other way, or filter the table.`,
        { details: { reading: "too-far" } },
      );
    }
    this.asked.push({ ...ask, readingId, placeAt });
    const start = placeAt + window.skip;
    const take = Math.min(window.limit, this.cut ?? window.limit);
    const place = (at: number) => `place|${readingId}|${at}|${list}`;
    if (window.part === "rows") {
      const rows = this.#listed(ask.view, window.parent, target);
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
    const groups = this.#groups(ask.view, window.parent, target);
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
        [described, ...aggregates.map((each) => this.#aggregated(each))],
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

  /** A pivot's reads, over the fixture's whole answer under the same filters. */
  #pivot(
    ask: WindowAsk,
    target: FixtureTarget,
    readingId: string,
    reading: ViewWindowAnswer["reading"],
  ): ViewWindowAnswer {
    const { view, window } = ask;
    const pivot = view.pivot;
    const bad = () =>
      new NoviError(
        "invalid-request",
        "This window does not belong to this pivot. Refresh the table.",
      );
    if (
      !pivot ||
      "parent" in window ||
      !tableViewSchema.safeParse(view).success ||
      !viewWindowSchema.safeParse(window).success
    )
      throw bad();
    const problem = viewColumnProblem(view, this.columns);
    if (problem !== null) throw new NoviError("invalid-request", problem);
    const down = pivot.by[0]?.column ?? "";
    const across = pivot.across.column;
    const columns = new Map(this.columns.map((c) => [c.name, c]));
    const held = this.#pivots.get(readingId);
    const shape = JSON.stringify(pivotShape(pivot));
    const block = window.part === "pivot" || window.part === "cells" ? window : null;
    const keys = block?.keys ?? [];
    if (window.part === "across") {
      if (window.skip !== 0 || window.limit !== pivot.maxKeys - (held?.keys.length ?? 0))
        throw bad();
      if (held ? held.next !== window.after || window.after === null : window.after !== null)
        throw bad();
    } else if (held?.next !== null) throw bad();
    if (held && held.shape !== shape) throw bad();
    if (block && held) {
      // The block is one the reading gave out, after the key before it, and the last where it says so.
      const starts = Array.from(
        { length: Math.max(1, Math.ceil(held.keys.length / VIEW_PIVOT_BLOCK)) },
        (_, i) => i * VIEW_PIVOT_BLOCK,
      );
      const same = (from: number) =>
        JSON.stringify([
          held.keys.slice(from, from + VIEW_PIVOT_BLOCK),
          from > 0 ? [held.keys[from - 1]] : [],
          from + VIEW_PIVOT_BLOCK >= held.keys.length && !held.more,
        ]) ===
        JSON.stringify([keys, block.past === undefined ? [] : [block.past], block.last === true]);
      if (!starts.some(same)) throw bad();
    }
    const rows = this.rows.filter(target.keeps);
    const grouped = new Map<Value, FixtureRow[]>();
    for (const row of rows) {
      const key = row[down] ?? null;
      const group = grouped.get(key);
      if (group) group.push(row);
      else grouped.set(key, [row]);
    }
    const labels = [...new Set(rows.map((row) => row[across] ?? null))].sort((a, b) =>
      compare(a, b, pivot.acrossOrder, columns.get(across)),
    );
    const cells = (rows: FixtureRow[], key: Value) =>
      rows.filter((row) => (row[across] ?? null) === key);
    const members = (rows: FixtureRow[], i: number) =>
      i < 0 ? rows : cells(rows, keys[i] ?? null);
    const summary = window.part === "totals";
    const heading = window.part === "across";
    const keyName = heading ? across : down;
    const keyColumn = columns.get(keyName);
    if (!keyColumn) throw bad();
    const list = JSON.stringify([readingId, pivot, window.part]);
    const place = (at: number) => JSON.stringify([at, list]);
    const after = "after" in window ? window.after : null;
    const skip = "skip" in window ? window.skip : 0;
    const placeAt = after === null ? 0 : Number(JSON.parse(after)[0]);
    if (after !== null && place(placeAt) !== after) throw bad();
    if (skip > this.maxSkip) throw bad();
    if (keys.length * pivot.aggregates.length > (this.cells ?? Number.POSITIVE_INFINITY)) {
      const message =
        "This pivot is too large for the database. Choose fewer values or filter the column across to show fewer headings.";
      throw new NoviError("invalid-query", message, {
        details: {
          diagnostics: [{ path: "", code: "too-large", message, severity: "error" }],
          reading: "too-large",
        },
      });
    }
    this.asked.push({ ...ask, readingId, placeAt });
    const start = placeAt + skip;
    // A number is the same whichever way an answer carried it.
    const sameKey = (key: Value) =>
      NUMBER_TYPES.has(columns.get(down)?.baseType ?? "") ? (digitsOf(key) ?? key) : key;
    const named = window.part === "cells" ? new Set(window.rows.map(sameKey)) : null;
    const asked = "limit" in window ? window.limit : (named?.size ?? 1);
    const limit = Math.min(asked, this.cut ?? asked);
    const whole = window.part === "pivot" && pivotGroupsAll(pivot, after !== null);
    const names: ResultColumn[] = summary
      ? [
          this.#number(pivotColumns.rows),
          this.#number(pivotColumns.across),
          this.#number(pivotColumns.records),
        ]
      : [{ ...keyColumn, name: pivotColumns.key }];
    if (!summary) names.push(this.#number(pivotColumns.members));
    if (whole) names.push(this.#number(pivotColumns.rows), this.#number(pivotColumns.records));
    const counts = whole && block !== null && keys.length > 0;
    if (counts) names.push(this.#number(pivotColumns.shown));
    // Yes and no have no order the server compares them by.
    const accounts =
      block !== null && pivotCountsWithin(block) && columns.get(across)?.baseType !== "boolean";
    if (accounts) names.push(this.#number(pivotColumns.within));
    const { row: totalsRow, columns: totalColumns } = pivot.totals;
    const totalled = summary ? totalsRow && totalColumns : heading ? totalsRow : totalColumns;
    const indexes = [...keys.keys(), ...(totalled ? [-1] : [])];
    for (const i of indexes) {
      if (i >= 0) names.push(this.#number(pivotColumns.count(i)));
      for (const [j, each] of pivot.aggregates.entries()) {
        names.push({
          ...this.#aggregated(each),
          name: i < 0 ? pivotColumns.total(j) : pivotColumns.cell(i, j),
        });
        if (i >= 0 && each.of.kind === "column" && each.of.function === "only")
          names.push({
            ...this.#number(pivotColumns.several(i, j)),
            baseType: "boolean",
            encoding: "bool",
          });
      }
    }
    const cell = (each: ViewAggregate, group: FixtureRow[]) => {
      const of = each.of;
      const type = of.kind === "column" ? columns.get(of.column)?.baseType : undefined;
      const value = aggregate(each, group, NUMBER_TYPES.has(type ?? ""));
      const several =
        of.kind === "column" &&
        of.function === "only" &&
        value === null &&
        group.some((row) => row[of.column] != null);
      return {
        value,
        several,
        rank: group.length === 0 ? 3 : value !== null ? 0 : several ? 1 : 2,
      };
    };
    const sorted = () =>
      [...grouped].sort(([a, left], [b, right]) => {
        for (const { by, direction } of pivot.sort) {
          if (by.kind === "grouping") return compare(a, b, direction, columns.get(down));
          const measure = pivot.aggregates.find((m) => m.name === by.name);
          if (!measure) throw bad();
          const value = (rows: FixtureRow[]) =>
            cell(measure, by.kind === "total" ? rows : cells(rows, by.across));
          const x = value(left),
            y = value(right);
          const order =
            x.rank - y.rank || compare(x.value, y.value, direction, this.#aggregated(measure));
          if (order) return order;
        }
        return compare(a, b, "asc", columns.get(down));
      });
    const end = keys.at(-1);
    const order = (a: Value, b: Value) => compare(a, b, pivot.acrossOrder, columns.get(across));
    const within = (value: Value) =>
      (block?.past === undefined || order(value, block.past) > 0) &&
      (block?.last === true || end === undefined || order(value, end) <= 0);
    const draw = (key: Value, groupRows: FixtureRow[]) => [
      ...(summary ? [grouped.size, labels.length, rows.length] : [key, groupRows.length]),
      ...(whole ? [grouped.size, rows.length] : []),
      ...(counts ? [keys.reduce<number>((sum, key) => sum + cells(rows, key).length, 0)] : []),
      ...(accounts ? [groupRows.filter((row) => within(row[across] ?? null)).length] : []),
      ...indexes.flatMap((i) => {
        const group = members(groupRows, i);
        return [
          ...(i >= 0 ? [group.length] : []),
          ...pivot.aggregates.flatMap((each) => {
            const { value, several } = cell(each, group);
            return i >= 0 && each.of.kind === "column" && each.of.function === "only"
              ? [value, several]
              : [value];
          }),
        ];
      }),
    ];
    const listed: [Value, FixtureRow[]][] = summary
      ? [[null, rows]]
      : heading
        ? labels.map((key) => [key, cells(rows, key)])
        : named
          ? [...grouped].filter(([key]) => named.has(sameKey(key)))
          : sorted();
    const kept = listed.slice(start, start + limit).map(([key, group]) => draw(key, group));
    const more = start + limit < listed.length;
    // The last heading within the bound has no place after it, even where more are left out.
    const count = (held?.keys.length ?? 0) + (heading ? kept.length : 0);
    const full = named !== null || (heading && count === pivot.maxKeys);
    const next = more && !full ? place(start + limit) : null;
    const result = this.#result(names, kept, more);
    if (heading) {
      // As the answer carries them, which is how they come back.
      const read = [...(held?.keys ?? []), ...kept.map((_, i) => valueAt(result.data[0] ?? [], i))];
      for (let from = 0; from < read.length; from += VIEW_PIVOT_BLOCK)
        if (!pivotKeysFit(read.slice(from, from + VIEW_PIVOT_BLOCK)))
          throw new NoviError("invalid-query", PIVOT_KEYS_TOO_LONG, {
            details: { reading: "too-large" },
          });
      this.#pivots.set(readingId, { shape, keys: read, next, more });
    }
    return { reading, result, next, more };
  }

  #open(token: string | null, target: string): string {
    if (token === null) {
      this.#made += 1;
      const id = `r${this.#made}`;
      this.#readings.set(id, {
        expired: false,
        startedAt: NOW,
        target,
      });
      return id;
    }
    const [kind, id] = token.split(":");
    const reading = id === undefined ? undefined : this.#readings.get(id);
    // A token of another target does not open, and is refused as one that expired.
    if (
      kind !== "token" ||
      id === undefined ||
      reading === undefined ||
      reading.expired ||
      reading.target !== target
    ) {
      throw new NoviError(
        "conflict",
        "The data this table reads changed since it was read. Refresh the table to read it again.",
        { details: { reading: "expired" } },
      );
    }
    return id;
  }

  /**
   * A download of the rows `target` keeps in the order `sort` asks, as the
   * server lists them for a table that reads on (in the order its windows
   * read, the id breaking ties), as CSV: a heading of the columns' names,
   * then a line per row.
   */
  file(sort: TableView["sort"] = [], target: FixtureTarget = EVERY): string {
    const names = this.columns.map((column) => column.name);
    const rows = this.#listed({ version: TABLE_VIEW_VERSION, sort: [...sort] }, [], target);
    const cell = (value: FixtureRow[string]) => {
      const text = value === null || value === undefined ? "" : String(value);
      return /[",\n\r]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
    };
    return [names, ...rows.map((row) => names.map((name) => row[name]))]
      .map((line) => line.map((value) => cell(value ?? null)).join(","))
      .join("\r\n");
  }

  /** The rows `target` keeps of the open group `parent`, in the view's order. */
  #listed(view: TableView, parent: readonly ViewGroupValue[], target: FixtureTarget): FixtureRow[] {
    const by = view.groups?.by ?? [];
    const rows = this.rows.filter(
      (row) =>
        target.keeps(row) &&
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
    target: FixtureTarget,
  ): { value: Value; rows: FixtureRow[]; children: number }[] {
    const groups = view.groups;
    if (groups === undefined) throw new NoviError("invalid-request", "This view has no groups.");
    const level = parent.length;
    const column = groups.by[level]?.column ?? "";
    const below = groups.by[level + 1]?.column;
    const found = new Map<Value, FixtureRow[]>();
    for (const row of this.#listed(view, parent, target)) {
      const value = row[column] ?? null;
      const group = found.get(value);
      if (group === undefined) found.set(value, [row]);
      else group.push(row);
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

  /**
   * The column of an aggregate: a sum, minimum, maximum, or sole value of a
   * number column is of its type, and the sole text or yes or no its own.
   */
  #aggregated(of: ViewAggregate): ResultColumn {
    const number = this.#number(of.name);
    if (of.of.kind !== "column") return number;
    const { function: fn, column: name } = of.of;
    const column = this.columns.find((each) => each.name === name);
    if (column === undefined || !["sum", "min", "max", "only"].includes(fn)) return number;
    if (NUMBER_TYPES.has(column.baseType)) return { ...number, baseType: column.baseType };
    if (fn !== "only") return number;
    if (column.baseType === "string") return { ...number, baseType: "string", encoding: "string" };
    if (column.baseType === "boolean") return { ...number, baseType: "boolean", encoding: "bool" };
    return number;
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
    // A number column is digits in this answer where any of its values here is, else doubles.
    const exact = columns.map(
      (column, index) =>
        NUMBER_TYPES.has(column.baseType) && rows.some((row) => typeof row[index] === "string"),
    );
    return {
      version: RESULT_VERSION,
      runId: `run-${this.asked.length}`,
      timeZone: "UTC",
      columns: columns.map((column, index) =>
        NUMBER_TYPES.has(column.baseType)
          ? { ...column, encoding: exact[index] ? "string" : "f64" }
          : column,
      ),
      // Each column's values are of its one kind, as a result's are.
      data: columns.map((_, index) =>
        rows.map((row) => {
          const value = row[index] ?? null;
          return exact[index] && value !== null ? (digitsOf(value) ?? null) : value;
        }),
      ) as ResultSet["data"],
      rowCount: rows.length,
      truncated,
      durationMs: 1,
      computedAt: this.computedAt,
      fromCache: this.computedAt !== NOW,
    };
  }
}

/** Missing values last either way; numbers and booleans by value; text by its code points. */
function compare(a: Value, b: Value, direction: "asc" | "desc", column?: ResultColumn): number {
  if (a === b) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  if (column && NUMBER_TYPES.has(column.baseType)) {
    const x = digitsOf(a);
    const y = digitsOf(b);
    if (x !== undefined && y !== undefined)
      return direction === "asc" ? compareDigits(x, y) : compareDigits(y, x);
  }
  const order =
    typeof a === "string" && typeof b === "string" ? compareText(a, b) : a < b ? -1 : a > b ? 1 : 0;
  return direction === "asc" ? order : -order;
}

/**
 * Text in the order of its code points, which is the order of its UTF-8 an engine sorts by.
 * `<` compares UTF-16, where a character past U+FFFF is before the last of those under it.
 */
function compareText(a: string, b: string): number {
  let at = 0;
  while (at < a.length && a[at] === b[at]) at++;
  return (a.codePointAt(at) ?? -1) - (b.codePointAt(at) ?? -1);
}

const NUMBER_TYPES: ReadonlySet<string> = new Set(["integer", "float", "decimal"]);

function aggregate(of: ViewAggregate, rows: readonly FixtureRow[], numeric = false): Value {
  if (of.of.kind === "rows") return rows.length;
  const column = of.of.column;
  if (of.of.function === "only") {
    // Numbers are one value however their digits are written, text only where it is the same text.
    const values = rows.map((row) => row[column] ?? null).filter((value) => value !== null);
    const kinds = new Set(values.map((value) => (numeric ? digitsOf(value) : undefined) ?? value));
    return kinds.size === 1 ? (values[0] ?? null) : null;
  }
  // Where any value is digits, a sum, minimum, or maximum is exact, of every value's digits.
  const texts = rows
    .map((row) => row[column] ?? null)
    .filter((value) => typeof value === "string" || typeof value === "number")
    .map((value) => digitsOf(value))
    .filter((text): text is string => text !== undefined);
  if (rows.some((row) => typeof row[column] === "string") && texts.length > 0) {
    switch (of.of.function) {
      case "sum":
        return sumDigits(texts);
      case "min":
        return [...texts].sort(compareDigits)[0] ?? null;
      case "max":
        return [...texts].sort(compareDigits).at(-1) ?? null;
      default:
        break;
    }
  }
  const values = texts.map(Number);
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
