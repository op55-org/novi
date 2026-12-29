import {
  type ColumnData,
  type ErrorCode,
  isNoviError,
  pivotKeysFit,
  pivotKeysKept,
  pivotShape,
  type ResultColumn,
  type ResultSet,
  TABLE_VIEW_VERSION,
  type TableView,
  VIEW_PIVOT_BLOCK,
  VIEW_PIVOT_ROWS,
  VIEW_WINDOW_MAX_ROWS,
  type ViewAggregate,
  type ViewGroupSort,
  type ViewGroupValue,
  type ViewPivot,
  type ViewReading,
  type ViewWindow,
  type ViewWindowAnswer,
  valueAt,
} from "@novi/core";
import type { SortKey } from "herceg";
import type { FieldRule } from "herceg/fields";
import type { GridColumn } from "herceg/grid/model";
import {
  type GridAggregate,
  type GridFieldKind,
  type GridGroupBy,
  type GridMessages,
  type GridNamedAggregate,
  type GridPivotSort,
  type GridQuery,
  type GridSchema,
  type GridSource,
  GridSourceError,
  type GridSourceErrorCode,
  type GroupPath,
  type PivotRequest,
  type RemoteGridModelOptions,
  type RemoteGridRow,
  type RemotePivotModelOptions,
  type RemoteTotal,
  type RowsRequest,
  type RowsWindow,
  type TotalsAnswer,
  type TotalsRequest,
  validateGridQuery,
  type WindowColumn,
} from "herceg/grid/remote";
import type { RowClick } from "./click.ts";
import type { GridDrawing, PivotDrawing } from "./contracts.ts";
import { carriedAsDigits, clickedNumber, digitsOf } from "./exact.ts";
import { type GridCellAt, QUIET_GROUPS } from "./grid.ts";
import { recordByName } from "./records.ts";
import {
  acrossOf,
  changed,
  checkPivotPage,
  noCells,
  openPivot,
  type PivotAcross,
  type PivotBlock,
  type PivotCells,
  type PivotReading,
  type PivotRows,
  pivotBlock,
  pivotRows,
  takePivotCells,
} from "./remote-pivot.ts";
import { FALSE_LABEL, rawKey, TRUE_LABEL, visibleKey } from "./table.ts";

/**
 * A table that reads on from the database ("Large tables" in the
 * architecture): a source for Herceg's remote grid over windows of the
 * page's answer, which the page reads from the server (`WindowReader`).
 *
 * Herceg asks for rows by their offset in a list (the rows, or a level of
 * groups under an open group); the server reads on from a place it sealed
 * after a window, skipping rows from there. The source keeps each list's
 * places by the offset they stand at, and asks for a window from the
 * nearest place before what Herceg asks, skipping the rows between. A
 * snapshot of Herceg's is a reading of the server's: its token goes with
 * every window of it, and a reading the server says has expired is a
 * snapshot expired, which the grid offers to refresh: the page then reads
 * what the table shows again, as opening it does (`restart`).
 *
 * A number a double cannot hold (`carriedAsDigits`) is a number with its
 * exact digits beside its double (`digits`), in rows, groups' aggregates,
 * and totals, which Herceg writes, copies, and exports exactly. A column
 * the table groups by is the one exception: a group's key carries no
 * digits, so one the answer carries as digits is its digits as text, and
 * keys its groups exactly. Text is sorted and grouped as the database
 * orders and compares it, which the source's schema declares
 * (`tableSchema`). Each list grows as it is read, up to one jump past
 * its furthest place (`maxSkip`). A window its engine cannot reach is
 * refused on its own (`window-refused`), in the reading's words, and
 * asked again as the person reads on to it.
 */

/** What a table's source asks of the server: a window of the page's answer under a view. */
export interface WindowAsk {
  view: TableView;
  window: ViewWindow;
  /** The reading's token from an earlier window of it; null to begin one. */
  reading: string | null;
  /** Skip the cache: every window of a reading begun by Refresh. */
  fresh: boolean;
  /**
   * For a table of SQL: the answer's columns as the server sealed them
   * (`ResultSet.sealedColumns`), which its windows read.
   */
  columns?: string | undefined;
}

/**
 * Reads one window of the page's answer; rejects with the server's
 * `NoviError`, or with an abort when `signal` aborts.
 */
export type WindowReader = (ask: WindowAsk, signal: AbortSignal) => Promise<ViewWindowAnswer>;

/** Where a reading stands, for the line under its table. */
export interface ReadingState {
  reading: ViewReading;
  /** Why the table cannot be read on past where it stopped, in the server's words; absent while it can. */
  stop?: string | undefined;
  /**
   * When the oldest of its windows, totals among them, was computed, where an
   * answer kept from before the reading began gave one.
   */
  oldest?: string | undefined;
}

export interface TableSourceOptions {
  /** The answer's columns, as the result the row limit cut describes them. */
  columns: readonly ResultColumn[];
  read: WindowReader;
  /** Named sole-value aggregates, one for each measure whose values cannot be added (`pivotAggregates`). */
  only?: readonly GridNamedAggregate[] | undefined;
  /** Exact keys are labels even where the first few numbers fit a double. */
  pivotKeys?: readonly string[] | undefined;
  /** The source's name in Herceg's queries; field rules naming a table match it. */
  name?: string | undefined;
  /** How the answer's database finds texts equal (`ResultSet.textEquality`). */
  textEquality?: ResultSet["textEquality"];
  /** Hears each reading as its windows arrive. */
  onReading?: ((state: ReadingState) => void) | undefined;
  /**
   * The order the answer's rows come in, which its question asks for and
   * the headers show: a query sorted so asks for no sort of its own, so
   * the reading is in the question's order, as the answer was.
   */
  sorted?: readonly SortKey[] | undefined;
  /** The columns the table groups by (`GridDrawing.groupBy`), which key its groups exactly. */
  grouped?: readonly string[] | undefined;
  /** The answer's columns sealed (`ResultSet.sealedColumns`), sent with every window. */
  sealedColumns?: string | undefined;
  /**
   * Begins the table again as opening the page does, for a reading begun
   * after one ended (the notice's Refresh, a sort): the page reads what the
   * table shows as it is now and gives the grid the new answer. This source
   * then reads nothing until `freshen` (the answer has the same columns)
   * or until it is let go of (they changed): its windows wait until they
   * are stopped. Without it, that reading skips the cache.
   */
  restart?: (() => void) | undefined;
  /**
   * Whether the first reading skips the cache: the answer it reads on from
   * was read past it (`ResultSet.fromCache` false, as after Refresh), so no
   * window is older than the rows above it.
   */
  fresh?: boolean | undefined;
}

/** A source for Herceg's remote grid over windows of an answer (`tableSource`). */
export interface TableSource extends GridSource {
  /**
   * The next reading begun skips the cache: the page's answer was read
   * again (Refresh) and its table reads on from it where it is. A source
   * that handed a reading to the page (`restart`) reads again.
   */
  freshen(): void;
  /**
   * A pivot's window (`pivot`), its rows, and which of its cells stand for
   * one record. Given the `rows` a window of the same place read before, it
   * reads their cells alone, without ordering the pivot again.
   */
  pivotBlock(request: PivotRequest, signal: AbortSignal, rows?: PivotRows): Promise<PivotBlock>;
  /**
   * How many rows the answer holds by the engine's statistics, as the
   * latest reading's windows say; null where none is known. What the table
   * says of its length: the grid is given no more rows than a jump reaches
   * (`ViewReading.maxSkip`), so its own estimate may be less.
   */
  estimate(): number | null;
}

/**
 * How Herceg holds a result's column in a remote grid: a number carried as
 * digits is a number with its digits, unless it keys groups (`keys`), whose
 * keys carry none: then it is its digits as text.
 */
export function remoteFieldKind(
  column: Pick<ResultColumn, "baseType" | "encoding">,
  keys = false,
): GridFieldKind {
  if (carriedAsDigits(column)) return keys ? "category" : "number";
  if (column.encoding === "f64") return "number";
  if (column.encoding === "epoch-ms") return "time";
  return "category";
}

/** What a category's display takes (`CategoryFieldDisplay`) but its mappings: no number's format, bounds, or steps. */
const CATEGORY_SETTINGS = [
  "match",
  "label",
  "description",
  "missing",
  "several",
  "link",
  "includeMissingCategory",
] as const satisfies readonly (keyof FieldRule)[];

/**
 * A remote grid's field rules, fitted to the kinds its schema gives its
 * fields (`remoteFieldKind`): a number that keys groups is a category
 * there, written as its digits, so its rules keep what a category takes
 * (its title, its missing text, its link, and mappings of text) and leave
 * out a number's format, bounds, colors by step, and mappings of numbers,
 * which Herceg refuses for a category. Every other rule is as given.
 */
export function remoteFieldRules(
  rules: readonly FieldRule[],
  kinds: GridSchema["fields"],
): FieldRule[] {
  return rules.map((rule) => {
    if (typeof rule.match !== "string" || kinds[rule.match] !== "category") return rule;
    const fitted: Record<string, unknown> = {};
    for (const setting of CATEGORY_SETTINGS) {
      if (rule[setting] !== undefined) fitted[setting] = rule[setting];
    }
    const { mappings } = rule;
    if (mappings === false) fitted.mappings = false;
    else if (mappings !== undefined) {
      // A category maps text by value or by pattern, not a number nor a range of them.
      fitted.mappings = mappings
        .filter((mapping) => typeof mapping.value === "string" || typeof mapping.regex === "string")
        .map((mapping) =>
          typeof mapping.value === "string"
            ? { ...mapping, value: visibleKey(mapping.value) }
            : mapping,
        );
    }
    return fitted as FieldRule;
  });
}

/**
 * The schema of a remote grid over an answer's columns: no key, since rows
 * are read by their place. Text is in the database's order, whatever its
 * engine (a collation, or bytes, which are not UTF-16's code units), and
 * equal as the answer says its database finds texts equal
 * (`ResultSet.textEquality`; the database's own where it does not say). It
 * holds no infinities: the server sends a double's as missing values. The
 * columns `grouped` key groups (`remoteFieldKind`). A pivot's axes can
 * bring keys with more digits than the first page predicted.
 */
export function tableSchema(
  columns: readonly Pick<ResultColumn, "name" | "baseType" | "encoding">[],
  name = "answer",
  textEquality: ResultSet["textEquality"] = "source",
  grouped: readonly string[] = [],
  pivotKeys: readonly string[] = [],
): GridSchema {
  const keys = new Set(grouped);
  const fields = recordByName<GridFieldKind>();
  for (const column of columns)
    fields[column.name] =
      pivotKeys.includes(column.name) &&
      (column.baseType === "integer" || column.baseType === "decimal")
        ? "category"
        : remoteFieldKind(column, keys.has(column.name));
  return {
    source: name,
    version: columns.map((column) => `${column.name}:${fields[column.name]}`).join("\u0000"),
    fields,
    key: null,
    textOrder: "source",
    textEquality,
    infinities: false,
    acrossBlockSize: VIEW_PIVOT_BLOCK,
  };
}

/** A refusal of Herceg's, in the words the source gives. */
const refuse = (code: GridSourceErrorCode, message: string) => new GridSourceError(code, message);

/**
 * The view a query of Herceg's asks for, in Novi's contract. A filter is
 * refused: a table is filtered by the page's filters, not in its headers.
 */
export function viewOfQuery(
  query: GridQuery,
  totals?: readonly GridAggregate[],
  columns?: ReadonlyMap<string, ResultColumn>,
): TableView {
  if (query.filter !== undefined) {
    throw refuse("unsupported-query", "This table is filtered by the page's filters.");
  }
  const sort = (query.sort ?? []).map((key) => ({
    column: key.field,
    direction: direction(key),
  }));
  const view: TableView = { version: TABLE_VIEW_VERSION, sort };
  if (query.pivot) {
    const { by, across, aggregate, totals, sort, acrossOrder, maxKeys } = query.pivot;
    if (by.length !== 1 || typeof across !== "string" || typeof by[0] !== "string")
      throw refuse("unsupported-query", "Choose one column down and one across.");
    const both = totals === true;
    const pivot: ViewPivot = {
      by: [{ kind: "value", column: by[0] }],
      across: { kind: "value", column: across },
      aggregates: aggregate.map((each, i) =>
        each.aggregate === undefined
          ? { ...viewAggregate(each), name: `m${i}` }
          : { name: `m${i}`, of: { kind: "column", column: each.aggregate, function: "only" } },
      ),
      totals: {
        row: both || (typeof totals === "object" && totals.row === true),
        columns: both || (typeof totals === "object" && totals.columns === true),
      },
      acrossOrder: acrossOrder === "descending" ? "desc" : "asc",
      maxKeys: maxKeys ?? VIEW_PIVOT_BLOCK,
      sort: (sort ?? []).map((key) => {
        const direction = key.order === "descending" ? "desc" : "asc";
        if ("field" in key) return { by: { kind: "grouping", column: key.field }, direction };
        const alias = "total" in key ? key.total : key.aggregate;
        const name = `m${aggregate.findIndex((a) => (a.as ?? a.aggregate) === alias)}`;
        return {
          direction,
          by:
            "total" in key
              ? { kind: "total", name }
              : { kind: "cell", name, across: groupValue(key.across, columns?.get(across)) },
        };
      }),
    };
    return { ...view, pivot };
  }
  const group = query.group;
  if (group !== undefined) {
    const named = new Set(group.aggregate.map((aggregate) => aggregate.as));
    view.groups = {
      by: groupFields(group.by).map((column) => ({ kind: "value" as const, column })),
      aggregates: group.aggregate.map(viewAggregate),
      sort: (group.sort ?? []).map(
        (key): ViewGroupSort => ({
          by: named.has(key.field)
            ? { kind: "aggregate", name: key.field }
            : { kind: "grouping", column: key.field },
          direction: direction(key),
        }),
      ),
    };
  }
  if (totals !== undefined) view.totals = totals.map(viewAggregate);
  return view;
}

const direction = (key: SortKey): "asc" | "desc" => (key.order === "descending" ? "desc" : "asc");

function viewAggregate(aggregate: GridAggregate): ViewAggregate {
  const name = aggregateName(aggregate);
  if (aggregate.op === "count" && aggregate.field === undefined) {
    return { name, of: { kind: "rows" } };
  }
  const field = aggregate.field;
  if (field === undefined || aggregate.op === undefined) {
    throw refuse("invalid-query", "An aggregate names no column.");
  }
  const fn = aggregate.op === "mean" ? "avg" : aggregate.op;
  return { name, of: { kind: "column", function: fn, column: field } };
}

/**
 * The columns a query groups by. The database groups a table by its
 * columns' values; a time's calendar buckets and a number's bins are not
 * asked for, and are refused.
 */
function groupFields(by: readonly GridGroupBy[]): string[] {
  return by.map((grouping) => {
    if (typeof grouping !== "string") {
      throw refuse("unsupported-query", "This table groups by its columns' values only.");
    }
    return grouping;
  });
}

/** An aggregate's name in a window. The source computes no aggregate by name, and refuses one. */
function aggregateName(aggregate: GridAggregate): string {
  if (aggregate.aggregate !== undefined) {
    throw refuse("unsupported-query", "This table computes no aggregate by name.");
  }
  return aggregate.as;
}

/** A list of a reading: the places given in it by the offset each stands at, and its end where known. */
interface List {
  places: Map<number, string>;
  total: number | null;
}

/** A reading of the server's, as one of Herceg's snapshots. */
interface Reading {
  token: string | null;
  fresh: boolean;
  lists: Map<string, List>;
  /** The engine's estimate of the answer's rows, as its latest window gave it. */
  estimate: number | null;
  /** The most rows a window may skip past a place. Skip nothing until the first window says. */
  maxSkip: number;
  pivot?: PivotReading;
  /** The last block while the grid takes a shorter length after a stop. */
  tail?: PivotBlock;
  stop?: string;
  /** When the oldest answer kept from before it began was computed (`ReadingState.oldest`). */
  oldest?: string | undefined;
  /** The same of a pivot's headings and totals alone, which it keeps when it is sorted. */
  oldestOpened?: string | undefined;
}

/**
 * How far the bar reaches in any one list of rows or groups. A jump
 * starts from the nearest place before it, so the last place and one
 * jump bound the estimate. Herceg also bounds it by the group's count.
 */
function reachable(list: List, reading: Reading): number {
  let furthest = 0;
  for (const at of list.places.keys()) if (at > furthest) furthest = at;
  const reach = furthest + reading.maxSkip;
  return Math.min(reading.estimate ?? reach, reach);
}

/**
 * What a refusal of the server's does to a table that reads on, by its
 * code, decided here alone:
 * - `ends`: the person may no longer read the table (signed out, access
 *   taken away, the question gone) or what it reads changed. Its reading
 *   ends as an expired one does, and reading the question again shows
 *   what the page now holds; asking for the window again cannot mend it.
 * - `retry`: the database, the network, or the server failed or was busy,
 *   which asking again may mend.
 * - `refused`: the server cannot answer this request, however often asked.
 */
const REFUSALS: Readonly<Record<ErrorCode, "ends" | "retry" | "refused">> = {
  unauthenticated: "ends",
  forbidden: "ends",
  "not-found": "ends",
  conflict: "ends",
  "invalid-request": "refused",
  "invalid-query": "refused",
  "query-too-large": "refused",
  unsupported: "refused",
  "rate-limited": "retry",
  "query-failed": "retry",
  "query-timeout": "retry",
  "query-cancelled": "retry",
  "datasource-unavailable": "retry",
  unavailable: "retry",
  internal: "retry",
};

/**
 * A reading ended by the server's refusal rather than by its age: the
 * person may no longer read the table, or what it reads changed. Herceg
 * takes it as an expired snapshot (rows that take no clicks, and Refresh,
 * which reads the question again); its message is the server's words,
 * which the page says beside the table.
 */
export class ReadingRefused extends GridSourceError {
  constructor(message: string) {
    super("snapshot-expired", message);
    this.name = "ReadingRefused";
  }
}

/**
 * The statement of a window is larger than the engine takes, in the
 * server's words. Asking again is refused again, so a page that has rows
 * of the answer draws those.
 */
export class ReadingTooLarge extends GridSourceError {
  constructor(message: string) {
    super("unsupported-query", message);
    this.name = "ReadingTooLarge";
  }
}

/**
 * An expired reading ends the snapshot. A window its engine cannot reach
 * is refused on its own, in the reading's words, and one whose statement
 * is too large as such. The code decides every other refusal (`REFUSALS`).
 */
function sourceError(error: unknown): unknown {
  if (!isNoviError(error)) return error;
  if (error.details?.reading === "expired") return refuse("snapshot-expired", error.message);
  if (error.details?.reading === "too-far") return refuse("window-refused", error.message);
  if (error.details?.reading === "too-large") return new ReadingTooLarge(error.message);
  switch (REFUSALS[error.code]) {
    case "ends":
      return new ReadingRefused(error.message);
    case "refused":
      return refuse("unsupported-query", error.message);
    default:
      return refuse("unavailable", error.message);
  }
}

/** A window that never comes: it rejects as `signal` aborts. */
function stopped(signal: AbortSignal): Promise<never> {
  return new Promise((_, reject) => {
    const reason = () => signal.reason ?? new DOMException("Aborted", "AbortError");
    if (signal.aborted) reject(reason());
    else signal.addEventListener("abort", () => reject(reason()), { once: true });
  });
}

/**
 * A source for Herceg's remote grid over windows of an answer, which
 * `read` asks the server for. See the module's description.
 */
export function tableSource(options: TableSourceOptions): TableSource {
  const schema: GridSchema = {
    ...tableSchema(
      options.columns,
      options.name,
      options.textEquality,
      options.grouped,
      options.pivotKeys,
    ),
    ...(options.only?.length ? { aggregates: options.only } : {}),
  };
  const byName = new Map(options.columns.map((column) => [column.name, column]));
  const readings = new Map<string, Reading>();
  let made = 0;
  let latest: Reading | null = null;
  let freshen = options.fresh === true;
  const sorted = JSON.stringify(
    (options.sorted ?? []).map((key) => ({ column: key.field, direction: direction(key) })),
  );
  /** The view without a sort that is the answer's own: the question's order is read. */
  const ownOrder = (view: TableView): TableView =>
    view.sort.length > 0 && JSON.stringify(view.sort) === sorted ? { ...view, sort: [] } : view;

  // Whether a reading of this source ended; once the page begins the table again (`restart`),
  // nothing more is read here.
  let ended = false;
  let restarted = false;
  /** A failure as the source passes it on, noting a reading's end: the next reading is fresh. */
  const ending = (error: unknown): unknown => {
    if (error instanceof GridSourceError && error.code === "snapshot-expired") {
      ended = true;
      freshen = true;
    }
    return error;
  };
  const begin = (pivot?: ViewPivot): [string, Reading] => {
    if (ended && options.restart !== undefined && !restarted) {
      restarted = true;
      const restart = options.restart;
      // Told after the grid's request is under way, never within it.
      queueMicrotask(restart);
    }
    made += 1;
    let reading: Reading = {
      token: null,
      fresh: freshen,
      lists: new Map(),
      estimate: null,
      maxSkip: 0,
    };
    // A sort invalidates places and cell positions. The server checks the
    // same shape and exact headings against the reading sealed in the token.
    const prior = latest?.pivot;
    if (
      latest &&
      prior &&
      pivot &&
      !freshen &&
      !ended &&
      JSON.stringify(pivotShape(prior.pivot)) === JSON.stringify(pivotShape(pivot))
    ) {
      if (JSON.stringify(prior.pivot.sort) === JSON.stringify(pivot.sort)) {
        // A late stop changes the grid's length. Keep the reading through
        // that change only, never through a Refresh of the answer.
        if (latest.tail) reading = latest;
      } else {
        reading.token = latest.token;
        reading.fresh = latest.fresh;
        reading.maxSkip = latest.maxSkip;
        reading.estimate = latest.estimate;
        reading.oldestOpened = latest.oldestOpened;
        reading.oldest = latest.oldestOpened;
        reading.pivot = {
          ...prior,
          pivot,
          list: { total: prior.count, places: new Map() },
        };
      }
    }
    latest = reading;
    freshen = false;
    const id = `reading-${made}`;
    readings.set(id, reading);
    return [id, reading];
  };
  const opened = (snapshot: string | null, pivot?: ViewPivot): [string, Reading] => {
    if (snapshot === null) return begin(pivot);
    const reading = readings.get(snapshot);
    if (reading === undefined) {
      throw refuse("snapshot-expired", "This table's reading ended. Refresh the table.");
    }
    return [snapshot, reading];
  };

  /** Reads a window, keeping the reading's latest token and telling the page where it stands. */
  const ask = async (
    reading: Reading,
    view: TableView,
    window: ViewWindow,
    signal: AbortSignal,
  ) => {
    if (restarted) return stopped(signal);
    let answer: ViewWindowAnswer;
    try {
      answer = await options.read(
        {
          view,
          window,
          reading: reading.token,
          fresh: reading.fresh,
          ...(options.sealedColumns === undefined ? {} : { columns: options.sealedColumns }),
        },
        signal,
      );
    } catch (error) {
      // An expired reading is noted where the source passes the refusal on (`ending`).
      throw sourceError(error);
    }
    if (signal.aborted) throw signal.reason;
    reading.token = answer.reading.token;
    reading.estimate = answer.reading.estimate;
    reading.maxSkip = answer.reading.maxSkip;
    const stop = answer.stop ?? reading.stop;
    const { fromCache, computedAt } = answer.result;
    // One read now is never older, though another server's clock may say it is; and one kept
    // since the reading began is as new as the line under the table says already.
    if (
      fromCache &&
      Date.parse(computedAt) < Date.parse(reading.oldest ?? answer.reading.startedAt)
    ) {
      reading.oldest = computedAt;
    }
    if (reading === latest)
      options.onReading?.({
        reading: answer.reading,
        ...(stop === undefined ? {} : { stop }),
        ...(reading.oldest === undefined ? {} : { oldest: reading.oldest }),
      });
    return answer;
  };

  /**
   * Where a list ends, read on from a place (`from` rows in, `after`) in
   * the largest windows there are, keeping the places they give. For a
   * window asked past the end of a list whose end was not read yet.
   */
  const endOf = async (
    reading: Reading,
    view: TableView,
    at: {
      part: "rows" | "groups";
      parent: ViewGroupValue[];
      list: List;
      from: number;
      after: string | null;
    },
    signal: AbortSignal,
  ): Promise<number> => {
    let { from, after } = at;
    let skip = 0;
    for (;;) {
      const answer = await ask(
        reading,
        view,
        { part: at.part, parent: at.parent, after, skip, limit: VIEW_WINDOW_MAX_ROWS },
        signal,
      );
      const count = answer.result.rowCount;
      const end = from + skip + count;
      if (!answer.more || answer.stop !== undefined) return end;
      if (count === 0) {
        throw refuse("invalid-response", "The server answered a window with no rows and more.");
      }
      if (answer.next === null) skip += count;
      else {
        at.list.places.set(end, answer.next);
        from = end;
        after = answer.next;
        skip = 0;
      }
    }
  };

  /** The same bounded jumps, cancellations and short windows for every list. */
  const page = async (
    reading: Reading,
    view: TableView,
    list: List,
    request: { offset: number; limit: number },
    what:
      | { part: "rows" | "groups"; parent: ViewGroupValue[] }
      | { part: "pivot"; across: PivotAcross },
    signal: AbortSignal,
  ) => {
    const part = what.part === "pivot" ? { part: what.part, ...what.across.block } : what;
    // From the nearest place at or before the offset asked, skipping the rows between.
    let from = 0;
    for (const at of list.places.keys()) if (at <= request.offset && at > from) from = at;
    let after = from === 0 ? null : (list.places.get(from) ?? null);
    const results: ResultSet[] = [];
    const groups: { rows: number[]; children: number[] } = { rows: [], children: [] };
    let got = 0;
    let total = list.total;
    // A pivot's end was counted by a different statement. Probe it when
    // asked, so an extra row ends the reading even after a jump.
    while (
      got < request.limit &&
      (what.part === "pivot" || total === null || request.offset < total)
    ) {
      // Refresh holds the view but the new reading has no places there yet. Read
      // toward it in bounded jumps, keeping only the places until we arrive.
      const distance = request.offset + got - from;
      const approaching = distance > reading.maxSkip;
      const limit = approaching ? Math.min(request.limit, distance) : request.limit - got;
      let skip = approaching ? Math.min(reading.maxSkip, distance - limit) : distance;
      let answer = await ask(reading, view, { ...part, after, skip, limit }, signal);
      if (approaching && skip > 0 && answer.more && !answer.stop && answer.next === null) {
        // A window that ties with rows skipped gives no place. Read from the place itself.
        skip = 0;
        answer = await ask(reading, view, { ...part, after, skip, limit }, signal);
      }
      const count = answer.result.rowCount;
      if (what.part === "pivot" && reading.pivot)
        checkPivotPage(reading.pivot, what.across, answer, from + skip, after !== null);
      if (!approaching) {
        results.push(answer.result);
        groups.rows.push(...(answer.groups?.rows ?? []));
        groups.children.push(...(answer.groups?.children ?? []));
        got += count;
      }
      const end = from + skip + count;
      if (!answer.more || answer.stop !== undefined) {
        // The list ends here, or cannot be read past here, which the page says. A window that
        // skipped past the end found none: where the list ends is read on from the last place,
        // as scrolling there would read it.
        if (what.part === "pivot") {
          if (answer.stop && answer.more) {
            if (approaching) throw refuse("window-refused", answer.stop);
            list.total = end;
            reading.stop = answer.stop;
          }
          break;
        }
        total =
          count === 0 && skip > 0 && answer.stop === undefined
            ? await endOf(reading, view, { ...what, list, from, after }, signal)
            : end;
        break;
      }
      if (answer.next !== null) {
        list.places.set(end, answer.next);
        from = end;
        after = answer.next;
      } else if (approaching) {
        throw refuse("invalid-response", "The server gave no place to read on from.");
      }
      if (count === 0) {
        throw refuse("invalid-response", "The server answered a window with no rows and more.");
      }
    }
    if (total !== null && list.total === null) list.total = total;

    return { results, groups, got, total };
  };

  /**
   * The cells of rows read before under another block across, by the rows'
   * keys: only those rows are grouped, and nothing is ordered, where the
   * order can cost the whole input. Undefined where the rows cannot be named
   * so: too much text for a request, too many for the engine beside what
   * else its statement holds, or doubles, of which the database need not
   * find the one it gave (a number it stores as a shorter one).
   */
  const cellsOf = async (
    reading: Reading,
    held: PivotReading,
    view: TableView,
    across: PivotAcross,
    rows: PivotRows,
    signal: AbortSignal,
  ): Promise<PivotCells | undefined> => {
    if (byName.get(held.pivot.by[0]?.column ?? "")?.baseType === "float") return undefined;
    const into = noCells(rows, across);
    try {
      for (let from = 0; from < rows.names.length; from += VIEW_PIVOT_ROWS) {
        const named = rows.names.slice(from, from + VIEW_PIVOT_ROWS);
        if (!pivotKeysFit(named)) return undefined;
        let left = named;
        while (left.length) {
          const window: ViewWindow = { part: "cells", ...across.block, rows: left };
          const answer = await ask(reading, view, window, signal);
          const got = takePivotCells(held, across, rows, answer.result, into);
          left = named.filter((_, i) => !into.cells[from + i]);
          // An answer a limit of the run's cut is gone on with. One without a row is of others.
          if (left.length && (!got || !answer.more)) changed();
        }
      }
    } catch (error) {
      if (error instanceof ReadingTooLarge) return undefined;
      throw error;
    }
    return into;
  };

  const readPivot = async (
    request: PivotRequest,
    signal: AbortSignal,
    known?: PivotRows,
  ): Promise<PivotBlock> => {
    let started: string | undefined;
    try {
      if (
        !Number.isSafeInteger(request.offset) ||
        request.offset < 0 ||
        !Number.isSafeInteger(request.limit) ||
        request.limit <= 0
      )
        throw refuse("invalid-query", "Choose a valid window of rows.");
      let query: typeof request.query;
      try {
        query = validateGridQuery(request.query, schema);
      } catch {
        throw refuse("invalid-query", "This pivot cannot be read with these settings.");
      }
      const view = viewOfQuery(query, undefined, byName);
      if (!view.pivot) throw refuse("invalid-query", "Choose a pivot.");
      const [snapshot, reading] = opened(request.snapshot, view.pivot);
      if (request.snapshot === null) started = snapshot;
      if (reading.pivot === undefined) {
        const { pivot } = view;
        reading.pivot = await openPivot(
          pivot,
          schema,
          (column) => byName.get(column)?.baseType,
          (window) => ask(reading, view, window, signal),
        );
        reading.oldestOpened = reading.oldest;
      }
      const held = reading.pivot;
      const across = acrossOf(held, request);
      const block = (rows: PivotRows, cells: PivotCells) =>
        pivotBlock(request, snapshot, held, across, rows, cells);
      if (known) {
        const cells = await cellsOf(reading, held, view, across, known, signal);
        if (cells) return block(known, cells);
      }
      const tail = reading.tail;
      if (
        tail &&
        tail.window.offset === request.offset &&
        tail.window.acrossOffset === request.acrossOffset &&
        request.limit >= tail.window.length
      ) {
        delete reading.tail;
        return { ...tail, window: { ...tail.window, snapshot, revision: request.revision } };
      }
      const remaining = () =>
        Math.min(request.limit, Math.max(0, held.list.total - request.offset));
      const { results, got } = await page(
        reading,
        view,
        held.list,
        reading.stop ? { offset: request.offset, limit: remaining() } : request,
        { part: "pivot", across },
        signal,
      );
      // Another request can have met a stop while this block was in flight.
      if (reading.stop && request.offset >= held.list.total) results.length = 0;
      else if (got !== remaining()) changed();
      const read = pivotRows(held, results);
      // Read again from their place, they are the rows first read or others.
      if (known?.keys.some((key, i) => key !== read.keys[i])) changed();
      const rows = known ?? read;
      const cells = noCells(rows, across);
      for (const result of results) takePivotCells(held, across, rows, result, cells);
      const made = block(rows, cells);
      if (request.snapshot !== null && reading.stop && request.offset + got === held.list.total)
        reading.tail = made;
      return made;
    } catch (error) {
      // The grid can only release a snapshot it received.
      if (started !== undefined) readings.delete(started);
      if (signal.aborted) throw signal.reason;
      // A block past the first is refused on its own: the cells read stay.
      if (error instanceof ReadingTooLarge && request.acrossOffset > 0)
        throw refuse("window-refused", error.message);
      throw ending(error);
    }
  };

  return {
    schema,
    pivotBlock: readPivot,
    pivot: async (request, signal) => (await readPivot(request, signal)).window,
    freshen() {
      freshen = true;
      ended = false;
      restarted = false;
    },
    estimate: () => latest?.estimate ?? null,
    async rows(request: RowsRequest, signal: AbortSignal): Promise<RowsWindow> {
      try {
        const [snapshot, reading] = opened(request.snapshot);
        const view = ownOrder(viewOfQuery(request.query));
        const by = view.groups?.by.map((grouping) => grouping.column) ?? [];
        const part = request.parent.length < by.length ? "groups" : "rows";
        const parent = request.parent.map((value, level) =>
          groupValue(value, byName.get(by[level] ?? "")),
        );
        const key = listKey(part, parent, view);
        let list = reading.lists.get(key);
        if (list === undefined) {
          list = { places: new Map(), total: null };
          reading.lists.set(key, list);
        }

        const { results, groups, got, total } = await page(
          reading,
          view,
          list,
          request,
          { part, parent },
          signal,
        );
        const base = {
          revision: request.revision,
          snapshot,
          parent: request.parent,
          offset: request.offset,
          length: got,
          total,
          ...(total === null ? { estimate: reachable(list, reading) } : {}),
        };
        if (part === "rows") {
          const read = rowColumns(request.fields, results, byName, schema, got);
          return { ...base, kind: "rows", ...read };
        }
        const level = request.parent.length;
        const read = groupColumns(request, by, level, results, byName, schema, got);
        return {
          ...base,
          kind: "groups",
          ...read,
          rowCounts: Float64Array.from(groups.rows),
          childCounts: Float64Array.from(groups.children),
        };
      } catch (error) {
        throw ending(error);
      }
    },
    async totals(request: TotalsRequest, signal: AbortSignal): Promise<TotalsAnswer> {
      try {
        const [snapshot, reading] = opened(request.snapshot);
        const view = ownOrder(viewOfQuery(request.query, request.aggregate));
        const answer = await ask(reading, view, { part: "totals" }, signal);
        const columns = recordByName<Float64Array>();
        const digits = recordByName<(string | null)[]>();
        for (const aggregate of request.aggregate) {
          const name = aggregateName(aggregate);
          const read = numbersOf([answer.result], name);
          columns[name] = read.values.length === 1 ? read.values : Float64Array.of(Number.NaN);
          if (read.digits !== undefined && read.values.length === 1) digits[name] = read.digits;
        }
        return {
          revision: request.revision,
          snapshot,
          columns,
          ...(Object.keys(digits).length > 0 ? { digits } : {}),
        };
      } catch (error) {
        throw ending(error);
      }
    },
    release(snapshot: string) {
      readings.delete(snapshot);
    },
  };
}

/** A list of a reading, as its places are kept by. */
const listKey = (part: "rows" | "groups", parent: readonly ViewGroupValue[], view: TableView) =>
  JSON.stringify([part, parent, view.sort, view.groups ?? null]);

/** A value of a group's path as the server takes it: a grouping's value as its result writes it. */
function groupValue(
  value: GroupPath[number],
  column: Pick<ResultColumn, "baseType" | "encoding"> | undefined,
): ViewGroupValue {
  if (value === null) return null;
  if (typeof value === "object") {
    throw refuse("invalid-query", "A group of an infinite number cannot be opened.");
  }
  if (column?.encoding === "bool" && typeof value === "string") {
    if (value === TRUE_LABEL) return true;
    if (value === FALSE_LABEL) return false;
  }
  return rawKey(value);
}

/**
 * The values of one column across the windows read for a request, in
 * order. A window without the column is of an answer that changed since
 * the table was read (a field hidden, a question saved again): the reading
 * is out of date, never drawn as missing values.
 */
function valuesOf(
  results: readonly ResultSet[],
  name: string,
): { column: ResultColumn | undefined; values: (string | number | boolean | null)[] } {
  const values: (string | number | boolean | null)[] = [];
  let found: ResultColumn | undefined;
  for (const result of results) {
    const index = result.columns.findIndex((column) => column.name === name);
    const column = result.columns[index];
    if (column === undefined) throw refuse("snapshot-expired", COLUMNS_CHANGED);
    found ??= column;
    const data: ColumnData = result.data[index] ?? [];
    for (let row = 0; row < result.rowCount; row++) values.push(valueAt(data, row));
  }
  return { column: found, values };
}

/** Why a window without a column the table shows is refused (`valuesOf`). */
const COLUMNS_CHANGED = "This table's columns changed since it was read. Refresh the table.";

/**
 * The doubles of a number column across the windows read for a request,
 * with its exact digits where a window carries the column as digits
 * (`carriedAsDigits`): then every value's, null where it is missing, each
 * the value's own digits (`digitsOf`) beside its nearest double. A value
 * past a double's range has no double to stand at, and is missing, as a
 * drawing takes it.
 */
function numbersOf(
  results: readonly ResultSet[],
  name: string,
): { values: Float64Array; digits?: (string | null)[] | undefined } {
  const exact = results.some((result) =>
    result.columns.some((column) => column.name === name && carriedAsDigits(column)),
  );
  const { values } = valuesOf(results, name);
  if (!exact) {
    return {
      values: Float64Array.from(values, (value) =>
        typeof value === "number" ? value : Number.NaN,
      ),
    };
  }
  const digits: (string | null)[] = [];
  const doubles = Float64Array.from(values, (value) => {
    const text = digitsOf(value);
    const double = text === undefined ? Number.NaN : Number(text);
    digits.push(Number.isFinite(double) ? (text ?? null) : null);
    return Number.isFinite(double) ? double : Number.NaN;
  });
  return { values: doubles, digits };
}

/** A column of a window that is text to Herceg: its values as their labels, in a dictionary. */
function textColumn(
  values: readonly (string | number | boolean | null)[],
  digits: boolean,
): WindowColumn {
  const dictionary: string[] = [];
  const index = new Map<string, number>();
  const codes = Int32Array.from(values, (value) => {
    const label =
      typeof value === "boolean"
        ? value
          ? TRUE_LABEL
          : FALSE_LABEL
        : value === null
          ? null
          : digits
            ? (digitsOf(value) ?? String(value))
            : visibleKey(String(value));
    if (label === null) return -1;
    let code = index.get(label);
    if (code === undefined) {
      code = dictionary.length;
      dictionary.push(label);
      index.set(label, code);
    }
    return code;
  });
  return { codes, dictionary };
}

/** What a window gives Herceg of its fields: their columns, and the digits of those that have them. */
interface WindowFields {
  columns: Record<string, WindowColumn>;
  digits?: Record<string, (string | null)[]> | undefined;
}

/** Adds a field's column to a window's, with its digits where it has them. */
function put(
  into: { columns: Record<string, WindowColumn>; digits: Record<string, (string | null)[]> },
  field: string,
  read: { values: WindowColumn; digits?: (string | null)[] | undefined },
): void {
  into.columns[field] = read.values;
  if (read.digits !== undefined) into.digits[field] = read.digits;
}

const fieldsOf = (into: {
  columns: Record<string, WindowColumn>;
  digits: Record<string, (string | null)[]>;
}): WindowFields => (Object.keys(into.digits).length > 0 ? into : { columns: into.columns });

/** A field's values as Herceg holds its kind: numbers with their digits, instants, or text. */
function fieldColumn(
  kind: GridFieldKind,
  results: readonly ResultSet[],
  field: string,
  described: ResultColumn,
): { values: WindowColumn; digits?: (string | null)[] | undefined } {
  if (kind === "number") return numbersOf(results, field);
  const { values } = valuesOf(results, field);
  if (kind === "time") {
    return {
      values: Float64Array.from(values, (value) =>
        typeof value === "number" ? value : Number.NaN,
      ),
    };
  }
  return { values: textColumn(values, carriedAsDigits(described)) };
}

function rowColumns(
  fields: readonly string[],
  results: readonly ResultSet[],
  byName: ReadonlyMap<string, ResultColumn>,
  schema: GridSchema,
  length: number,
): WindowFields {
  const into = { columns: recordByName<WindowColumn>(), digits: recordByName<(string | null)[]>() };
  for (const field of fields) {
    const described = byName.get(field);
    if (described === undefined)
      throw refuse("invalid-query", `This table has no column ${field}.`);
    const read = fieldColumn(kindOf(schema, field), results, field, described);
    if (lengthOf(read.values) !== length)
      throw refuse("invalid-response", "A window's columns differ in length.");
    put(into, field, read);
  }
  return fieldsOf(into);
}

/** How many values a window's column holds. */
const lengthOf = (column: WindowColumn): number =>
  "codes" in column ? column.codes.length : column.length;

/** A field's kind as the source's schema declares it. */
const kindOf = (schema: GridSchema, field: string): GridFieldKind =>
  (schema.fields as Record<string, GridFieldKind>)[field] ?? "category";

/**
 * The columns of a window of groups: each grouping field down to the
 * level (those above it the open group's, the same in every row), and
 * the aggregates by name, as numbers with their digits where they have
 * them (a minimum or maximum of a time is its epoch milliseconds). A
 * group's key carries no digits, so a number grouping whose value a double
 * cannot hold refuses the window: the key would name another group.
 */
function groupColumns(
  request: RowsRequest,
  by: readonly string[],
  level: number,
  results: readonly ResultSet[],
  byName: ReadonlyMap<string, ResultColumn>,
  schema: GridSchema,
  length: number,
): WindowFields {
  const into = { columns: recordByName<WindowColumn>(), digits: recordByName<(string | null)[]>() };
  for (let at = 0; at <= level; at++) {
    const field = by[at] ?? "";
    const described = byName.get(field);
    if (described === undefined)
      throw refuse("invalid-query", `This table has no column ${field}.`);
    const kind = kindOf(schema, field);
    if (at < level) {
      const value = groupValue(request.parent[at] ?? null, described);
      const repeated = Array.from({ length }, () => value);
      put(into, field, {
        values:
          kind === "category"
            ? textColumn(repeated, carriedAsDigits(described))
            : Float64Array.from(repeated, (each) => (typeof each === "number" ? each : Number.NaN)),
      });
      continue;
    }
    const read = fieldColumn(kind, results, field, described);
    if (read.digits?.some((digits, row) => digits !== null && !keyedBy(digits, read.values, row))) {
      throw refuse(
        "unsupported-query",
        `This table cannot be grouped by ${described.displayName} here: some of its values are too long to tell apart. Group it by another column.`,
      );
    }
    put(into, field, { values: read.values });
  }
  for (const aggregate of request.query.group?.aggregate ?? []) {
    const name = aggregateName(aggregate);
    put(into, name, numbersOf(results, name));
  }
  return fieldsOf(into);
}

/** Whether a number grouping's double at `row` is its digits exactly, so its key names its group. */
function keyedBy(digits: string, values: WindowColumn, row: number): boolean {
  if (!(values instanceof Float64Array)) return true;
  return digitsOf(values[row]) === digits;
}

/**
 * The windows a table asks for at once, however fast it is scrolled. Each is
 * a statement: one of the few a person may have running, which the other
 * cards of the page wait for too, and one of those its source runs.
 */
const WINDOWS_AT_ONCE = 2;

/**
 * The options of a Herceg remote grid model for a table drawing over a
 * source of its answer, as `gridModelOptions` gives a local grid's: its
 * columns, fields, zone, locale, totals label, and the words it writes
 * itself (`messages`); its totals as the database computes them over every
 * row, of the columns that add up and are numbers (with their digits where
 * a double cannot hold them). A remote grid holds only the
 * rows in view, so its columns draw no bars, which need every row's
 * values. Rows are asked for in blocks of `blockSize`. Where the drawing
 * groups its rows, the query groups them in the database, each group with
 * the totals' aggregates of its rows.
 */
export function remoteGridModelOptions(
  drawing: GridDrawing,
  source: GridSource,
  options: {
    sort?: readonly SortKey[] | undefined;
    blockSize: number;
    messages?: GridMessages | undefined;
  },
): RemoteGridModelOptions {
  const kinds = source.schema.fields as Record<string, GridFieldKind>;
  const totals: RemoteTotal[] = [];
  for (const [column, op] of Object.entries(drawing.totals ?? {})) {
    if (kinds[column] !== "number") continue;
    totals.push({ op, field: column, as: column });
  }
  const totalled = new Set(totals.map((total) => total.as));
  const untotalled = new Map(
    (drawing.untotalled ?? []).map(({ column, name }) => [column, name] as const),
  );
  const columns: GridColumn[] = drawing.columns.map((description) => {
    const noTotalName = untotalled.get(description.column);
    return {
      field: description.column,
      hidden: description.hidden,
      ...(description.title !== undefined ? { title: description.title } : {}),
      ...(description.width !== undefined ? { width: description.width } : {}),
      ...(description.colored ? { encode: { fill: { field: description.column } } } : {}),
      ...(totalled.has(description.column) ? { aggregate: description.column } : {}),
      ...(noTotalName !== undefined ? { noTotalName } : {}),
    };
  });
  const sort = options.sort ?? [];
  const groupBy = drawing.groupBy ?? [];
  const group = groupBy.length > 0 ? { group: { by: [...groupBy], aggregate: totals } } : {};
  return {
    source,
    columns,
    ...(sort.length > 0 || groupBy.length > 0
      ? { query: { ...(sort.length > 0 ? { sort } : {}), ...group } }
      : {}),
    fields: remoteFieldRules(drawing.sourceFields ?? drawing.fields, kinds),
    timeZone: drawing.timeZone,
    locale: drawing.locale,
    totals: totals.length > 0 ? totals : null,
    totalsLabel: {
      column: drawing.columns
        .filter((description) => !description.measure)
        .map((description) => description.column),
    },
    blockSize: options.blockSize,
    maxRequests: WINDOWS_AT_ONCE,
    sortMode: "manual",
    selection: QUIET_GROUPS,
    ...(options.messages === undefined ? {} : { messages: options.messages }),
  };
}

/** What a click reads of a remote grid's model. */
interface ClickedGrid {
  readonly rowCount: number;
  readonly query: GridQuery;
  row(rowIndex: number): RemoteGridRow;
  rowValues(rowIndex: number): (field: string) => number | string | null;
  rowDigits(rowIndex: number): (field: string) => string | null | undefined;
}

/**
 * A click on a cell of a table that reads on, as a `RowClick`: a record's
 * values as the window that brought it gave them, read now, while the
 * click is heard, so a window or an answer arriving before its menu opens
 * changes nothing of it; a group's row, the values of its groupings, and
 * which of its totals was clicked. The
 * values read are the cell's and, in a summary, its row's groupings', as
 * `clickedValues` names them. A number its double is not (or a whole
 * number past 2^53, which travels as its digits) stands for its digits, as
 * the window gave them with the row (Herceg's `rowDigits`). Undefined for
 * a row still loading or that failed to, for one no longer in the grid,
 * and where the rows were read without a value the click needs.
 */
export function remoteCellClick(
  model: ClickedGrid,
  at: GridCellAt,
  columns: readonly Pick<ResultColumn, "name" | "kind">[],
): RowClick | undefined {
  if (at.rowIndex < 0 || at.rowIndex >= model.rowCount) return undefined;
  const row = model.row(at.rowIndex);
  const values = recordByName<string | number | null>();
  if (row.kind === "group") {
    const by = model.query.group?.by ?? [];
    for (const [level, value] of row.key.entries()) {
      // A table groups by its columns' values only (`groupFields`). The key
      // is the text the grid writes (`visibleKey`); the click stands for
      // the value the answer holds.
      const field = by[level];
      if (typeof field === "string") values[field] = rawKey(value);
    }
    // Its totals are of every row the answer has of the group.
    const total = columns.find(({ name }) => name === at.column)?.kind === "aggregation";
    return { kind: "row", values, ...(total ? { column: at.column, every: true } : {}) };
  }
  if (row.kind !== "row") return undefined;
  const summary = columns.some((column) => column.kind === "aggregation");
  const needed = columns.filter(
    (column) => column.name === at.column || (summary && column.kind === "breakout"),
  );
  const read = model.rowValues(at.rowIndex);
  const exact = model.rowDigits(at.rowIndex);
  try {
    for (const column of needed) {
      const value = read(column.name);
      values[column.name] =
        typeof value === "number" ? clickedNumber(value, exact(column.name)) : rawKey(value);
    }
  } catch {
    // The rows hold no such field: the click cannot say what it stands for.
    return undefined;
  }
  return { kind: "row", values, column: at.column };
}

/**
 * The measures the source computes by name, whose values cannot be added.
 * Each is of its column's own kind. A text is a label, and so is yes or no,
 * which the grid has no kind for. The model's field rules write them, as
 * they write the same column of the bounded pivot.
 */
export function pivotAggregates(
  drawing: PivotDrawing,
  result: Pick<ResultSet, "columns">,
): GridNamedAggregate[] {
  return (drawing.apart ?? []).flatMap(({ column: name }) => {
    const column = result.columns.find((each) => each.name === name);
    return column ? [{ name, kind: remoteFieldKind(column) }] : [];
  });
}

/** The same groupings, measures, labels, widths and formats as the bounded drawing. */
export function remotePivotModelOptions(
  drawing: PivotDrawing,
  source: TableSource,
  options: {
    sort?: readonly GridPivotSort[] | undefined;
    messages?: GridMessages | undefined;
  } = {},
): RemotePivotModelOptions & { source: TableSource } {
  const apart = new Set(drawing.apart?.map((each) => each.column));
  return {
    source,
    query: {
      pivot: {
        by: [drawing.rows],
        across: drawing.pivot,
        maxKeys: pivotKeysKept(drawing.measures.length, drawing.totals && !apart.size),
        aggregate: drawing.measures.map(({ column }) =>
          apart.has(column) ? { aggregate: column } : { op: "sum", field: column, as: column },
        ),
        totals: drawing.totals && !apart.size,
        ...(options.sort?.length ? { sort: options.sort } : {}),
      },
    },
    fields: [
      ...remoteFieldRules(drawing.sourceFields ?? drawing.fields, source.schema.fields),
      ...(drawing.apart ?? []).map(({ column, several }) => ({ match: column, several })),
    ],
    rowColumns: {
      [drawing.rows]: drawing.rowsWidth === undefined ? {} : { width: drawing.rowsWidth },
    },
    aggregates: Object.fromEntries(
      drawing.measures.map(({ column, title, width }) => [
        column,
        { title, ...(width ? { width } : {}) },
      ]),
    ),
    timeZone: drawing.timeZone,
    locale: drawing.locale,
    blockSize: 512,
    messages: options.messages,
  };
}
