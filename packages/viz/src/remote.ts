import {
  type ColumnData,
  isNoviError,
  type ResultColumn,
  type ResultSet,
  TABLE_VIEW_VERSION,
  type TableView,
  VIEW_WINDOW_MAX_ROWS,
  type ViewAggregate,
  type ViewGroupSort,
  type ViewGroupValue,
  type ViewReading,
  type ViewWindow,
  type ViewWindowAnswer,
  valueAt,
} from "@novi/core";
import type { SortKey } from "herceg";
import type { GridColumn } from "herceg/grid/model";
import {
  type GridAggregate,
  type GridFieldKind,
  type GridGroupBy,
  type GridQuery,
  type GridSchema,
  type GridSource,
  GridSourceError,
  type GridSourceErrorCode,
  type GroupPath,
  type RemoteGridModelOptions,
  type RemoteGridRow,
  type RemoteTotal,
  type RowsRequest,
  type RowsWindow,
  type TotalsAnswer,
  type TotalsRequest,
  type WindowColumn,
} from "herceg/grid/remote";
import type { RowClick } from "./click.ts";
import type { GridDrawing } from "./contracts.ts";
import { canonicalDigits, carriedAsDigits } from "./exact.ts";
import type { GridCellAt } from "./grid.ts";
import { FALSE_LABEL, TRUE_LABEL } from "./table.ts";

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
 * snapshot expired, which the grid offers to refresh.
 *
 * What the remote grid shows differs from the local table in two ways: a
 * number that may not fit a double (whole numbers past 2^53, exact
 * decimals) is text with its digits, and takes no total, until Herceg can
 * do otherwise; and text is sorted and grouped as the database orders and
 * compares it, which the source's schema declares (`tableSchema`).
 */

/** What a table's source asks of the server: a window of the page's answer under a view. */
export interface WindowAsk {
  view: TableView;
  window: ViewWindow;
  /** The reading's token from an earlier window of it; null to begin one. */
  reading: string | null;
  /** Skip the cache: every window of a reading begun by Refresh. */
  fresh: boolean;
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
}

export interface TableSourceOptions {
  /** The answer's columns, as the result the row limit cut describes them. */
  columns: readonly ResultColumn[];
  read: WindowReader;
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
}

/** A source for Herceg's remote grid over windows of an answer (`tableSource`). */
export interface TableSource extends GridSource {
  /** Every reading begun from now on skips the cache: what Refresh reads. */
  freshen(): void;
}

/** How Herceg holds a result's column in a remote grid. */
export function remoteFieldKind(
  column: Pick<ResultColumn, "baseType" | "encoding">,
): GridFieldKind {
  if (carriedAsDigits(column)) return "category";
  if (column.encoding === "f64") return "number";
  if (column.encoding === "epoch-ms") return "time";
  return "category";
}

/**
 * The schema of a remote grid over an answer's columns: no key, since rows
 * are read by their place. Text is in the database's order, whatever its
 * engine (a collation, or bytes, which are not UTF-16's code units), and
 * equal as the answer says its database finds texts equal
 * (`ResultSet.textEquality`; the database's own where it does not say). It
 * holds no infinities: the server sends a double's as missing values.
 */
export function tableSchema(
  columns: readonly Pick<ResultColumn, "name" | "baseType" | "encoding">[],
  name = "answer",
  textEquality: ResultSet["textEquality"] = "source",
): GridSchema {
  const fields: Record<string, GridFieldKind> = {};
  for (const column of columns) fields[column.name] = remoteFieldKind(column);
  return {
    source: name,
    version: columns.map((column) => `${column.name}:${fields[column.name]}`).join("\u0000"),
    fields,
    key: null,
    textOrder: "source",
    textEquality,
    infinities: false,
  };
}

/** A refusal of Herceg's, in the words the source gives. */
const refuse = (code: GridSourceErrorCode, message: string) => new GridSourceError(code, message);

/**
 * The view a query of Herceg's asks for, in Novi's contract. A filter is
 * refused: a table is filtered by the page's filters, not in its headers.
 */
export function viewOfQuery(query: GridQuery, totals?: readonly GridAggregate[]): TableView {
  if (query.filter !== undefined) {
    throw refuse("unsupported-query", "This table is filtered by the page's filters.");
  }
  const sort = (query.sort ?? []).map((key) => ({
    column: key.field,
    direction: direction(key),
  }));
  const view: TableView = { version: TABLE_VIEW_VERSION, sort };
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
}

/** The server's refusal of a window as Herceg's: an expired reading is an expired snapshot. */
function sourceError(error: unknown): unknown {
  if (!isNoviError(error)) return error;
  if (error.details?.reading === "expired") return refuse("snapshot-expired", error.message);
  if (error.code === "invalid-request" || error.code === "unsupported") {
    return refuse("unsupported-query", error.message);
  }
  return refuse("unavailable", error.message);
}

/**
 * A source for Herceg's remote grid over windows of an answer, which
 * `read` asks the server for. See the module's description.
 */
export function tableSource(options: TableSourceOptions): TableSource {
  const schema = tableSchema(options.columns, options.name, options.textEquality);
  const byName = new Map(options.columns.map((column) => [column.name, column]));
  const readings = new Map<string, Reading>();
  let made = 0;
  let freshen = false;
  const sorted = JSON.stringify(
    (options.sorted ?? []).map((key) => ({ column: key.field, direction: direction(key) })),
  );
  /** The view without a sort that is the answer's own: the question's order is read. */
  const ownOrder = (view: TableView): TableView =>
    view.sort.length > 0 && JSON.stringify(view.sort) === sorted ? { ...view, sort: [] } : view;

  const begin = (): [string, Reading] => {
    made += 1;
    const reading: Reading = { token: null, fresh: freshen, lists: new Map() };
    freshen = false;
    const id = `reading-${made}`;
    readings.set(id, reading);
    return [id, reading];
  };
  const opened = (snapshot: string | null): [string, Reading] => {
    if (snapshot === null) return begin();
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
    let answer: ViewWindowAnswer;
    try {
      answer = await options.read(
        { view, window, reading: reading.token, fresh: reading.fresh },
        signal,
      );
    } catch (error) {
      throw sourceError(error);
    }
    reading.token = answer.reading.token;
    options.onReading?.({
      reading: answer.reading,
      ...(answer.stop === undefined ? {} : { stop: answer.stop }),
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

  return {
    schema,
    freshen() {
      freshen = true;
    },
    async rows(request: RowsRequest, signal: AbortSignal): Promise<RowsWindow> {
      const [snapshot, reading] = opened(request.snapshot);
      const view = ownOrder(viewOfQuery(request.query));
      const by = view.groups?.by.map((grouping) => grouping.column) ?? [];
      const part = request.parent.length < by.length ? "groups" : "rows";
      const parent = request.parent.map((value, level) =>
        groupValue(value, byName.get(by[level] ?? "")),
      );
      const key = JSON.stringify([part, parent, view.sort, view.groups ?? null]);
      let list = reading.lists.get(key);
      if (list === undefined) {
        list = { places: new Map(), total: null };
        reading.lists.set(key, list);
      }

      // From the nearest place at or before the offset asked, skipping the rows between.
      let from = 0;
      for (const at of list.places.keys()) if (at <= request.offset && at > from) from = at;
      let after = from === 0 ? null : (list.places.get(from) ?? null);
      let skip = request.offset - from;
      const results: ResultSet[] = [];
      const groups: { rows: number[]; children: number[] } = { rows: [], children: [] };
      let got = 0;
      let total = list.total;
      // Past an end already read, there is nothing to ask.
      while (got < request.limit && !(total !== null && request.offset >= total)) {
        const answer = await ask(
          reading,
          view,
          { part, parent, after, skip, limit: request.limit - got },
          signal,
        );
        const count = answer.result.rowCount;
        results.push(answer.result);
        groups.rows.push(...(answer.groups?.rows ?? []));
        groups.children.push(...(answer.groups?.children ?? []));
        got += count;
        const end = from + skip + count;
        if (!answer.more || answer.stop !== undefined) {
          // The list ends here, or cannot be read past here, which the page says. A window that
          // skipped past the end found none: where the list ends is read on from the last place,
          // as scrolling there would read it.
          total =
            count === 0 && skip > 0 && answer.stop === undefined
              ? await endOf(reading, view, { part, parent, list, from, after }, signal)
              : end;
          break;
        }
        if (answer.next === null) {
          // The window's rows all tie with those skipped: the next goes on from the same place.
          skip += count;
        } else {
          list.places.set(end, answer.next);
          from = end;
          after = answer.next;
          skip = 0;
        }
        if (count === 0) {
          throw refuse("invalid-response", "The server answered a window with no rows and more.");
        }
      }
      if (total !== null && list.total === null) list.total = total;
      const base = {
        revision: request.revision,
        snapshot,
        parent: request.parent,
        offset: request.offset,
        length: got,
        total: total ?? null,
      };
      if (part === "rows") {
        return { ...base, kind: "rows", columns: rowColumns(request.fields, results, byName, got) };
      }
      const level = request.parent.length;
      return {
        ...base,
        kind: "groups",
        columns: groupColumns(request, by, level, results, byName, got),
        rowCounts: Float64Array.from(groups.rows),
        childCounts: Float64Array.from(groups.children),
      };
    },
    async totals(request: TotalsRequest, signal: AbortSignal): Promise<TotalsAnswer> {
      const [snapshot, reading] = opened(request.snapshot);
      const view = ownOrder(viewOfQuery(request.query, request.aggregate));
      const answer = await ask(reading, view, { part: "totals" }, signal);
      const columns: Record<string, Float64Array> = {};
      for (const aggregate of request.aggregate) {
        const name = aggregateName(aggregate);
        const index = answer.result.columns.findIndex((column) => column.name === name);
        const value = index < 0 ? null : valueAt(answer.result.data[index] ?? [], 0);
        columns[name] = Float64Array.of(typeof value === "number" ? value : Number.NaN);
      }
      return { revision: request.revision, snapshot, columns };
    },
    release(snapshot: string) {
      readings.delete(snapshot);
    },
  };
}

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
  return value;
}

/** The values of one column across the windows read for a request, in order. */
function valuesOf(
  results: readonly ResultSet[],
  name: string,
): { column: ResultColumn | undefined; values: (string | number | boolean | null)[] } {
  const values: (string | number | boolean | null)[] = [];
  let found: ResultColumn | undefined;
  for (const result of results) {
    const index = result.columns.findIndex((column) => column.name === name);
    const column = result.columns[index];
    if (column !== undefined) found ??= column;
    const data: ColumnData = (index < 0 ? undefined : result.data[index]) ?? [];
    for (let row = 0; row < result.rowCount; row++)
      values.push(index < 0 ? null : valueAt(data, row));
  }
  return { column: found, values };
}

/** A column of a window as Herceg holds a field of `kind`. */
function windowColumn(
  kind: GridFieldKind,
  values: readonly (string | number | boolean | null)[],
  digits: boolean,
): WindowColumn {
  if (kind !== "category") {
    return Float64Array.from(values, (value) => (typeof value === "number" ? value : Number.NaN));
  }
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
            ? (canonicalDigits(String(value)) ?? String(value))
            : String(value);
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

function rowColumns(
  fields: readonly string[],
  results: readonly ResultSet[],
  byName: ReadonlyMap<string, ResultColumn>,
  length: number,
): Record<string, WindowColumn> {
  const columns: Record<string, WindowColumn> = {};
  for (const field of fields) {
    const described = byName.get(field);
    if (described === undefined)
      throw refuse("invalid-query", `This table has no column ${field}.`);
    const { values } = valuesOf(results, field);
    if (values.length !== length)
      throw refuse("invalid-response", "A window's columns differ in length.");
    columns[field] = windowColumn(remoteFieldKind(described), values, carriedAsDigits(described));
  }
  return columns;
}

/**
 * The columns of a window of groups: each grouping field down to the
 * level (those above it the open group's, the same in every row), and
 * the aggregates by name, as numbers (a minimum or maximum of a time is
 * its epoch milliseconds).
 */
function groupColumns(
  request: RowsRequest,
  by: readonly string[],
  level: number,
  results: readonly ResultSet[],
  byName: ReadonlyMap<string, ResultColumn>,
  length: number,
): Record<string, WindowColumn> {
  const columns: Record<string, WindowColumn> = {};
  for (let at = 0; at <= level; at++) {
    const field = by[at] ?? "";
    const described = byName.get(field);
    if (described === undefined)
      throw refuse("invalid-query", `This table has no column ${field}.`);
    const kind = remoteFieldKind(described);
    const digits = carriedAsDigits(described);
    if (at < level) {
      const value = groupValue(request.parent[at] ?? null, described);
      columns[field] = windowColumn(
        kind,
        Array.from({ length }, () => value),
        digits,
      );
    } else {
      columns[field] = windowColumn(kind, valuesOf(results, field).values, digits);
    }
  }
  for (const aggregate of request.query.group?.aggregate ?? []) {
    const name = aggregateName(aggregate);
    columns[name] = windowColumn("number", valuesOf(results, name).values, false);
  }
  return columns;
}

/**
 * The options of a Herceg remote grid model for a table drawing over a
 * source of its answer, as `gridModelOptions` gives a local grid's: its
 * columns, fields, zone, locale, and totals label; its totals as the
 * database computes them over every row, of the columns that add up and
 * whose values are numbers a double holds. A remote grid holds only the
 * rows in view, so its columns draw no bars, which need every row's
 * values. Rows are asked for in blocks of `blockSize`. Where the drawing
 * groups its rows, the query groups them in the database, each group with
 * the totals' aggregates of its rows.
 */
export function remoteGridModelOptions(
  drawing: GridDrawing,
  source: GridSource,
  options: { sort?: readonly SortKey[] | undefined; blockSize: number },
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
    fields: drawing.fields,
    timeZone: drawing.timeZone,
    locale: drawing.locale,
    totals: totals.length > 0 ? totals : null,
    totalsLabel: {
      column: drawing.columns
        .filter((description) => !description.measure)
        .map((description) => description.column),
    },
    blockSize: options.blockSize,
    sortMode: "manual",
  };
}

/** What a click reads of a remote grid's model. */
interface ClickedGrid {
  readonly rowCount: number;
  readonly query: { readonly group?: { readonly by: readonly GridGroupBy[] } | undefined };
  row(rowIndex: number): RemoteGridRow;
  rowValues(rowIndex: number): (field: string) => number | string | null;
}

/**
 * A click on a cell of a table that reads on, as a `RowClick`: a record's
 * values as the window that brought it gave them, read now, while the
 * click is heard, so a window or an answer arriving before its menu opens
 * changes nothing of it; a group's row, the values of its groupings. The
 * values read are the cell's and, in a summary, its row's groupings', as
 * `clickedValues` names them. Undefined for a row still loading or that
 * failed to, for one no longer in the grid, and where the rows were read
 * without a value the click needs.
 */
export function remoteCellClick(
  model: ClickedGrid,
  at: GridCellAt,
  columns: readonly Pick<ResultColumn, "name" | "kind">[],
): RowClick | undefined {
  if (at.rowIndex < 0 || at.rowIndex >= model.rowCount) return undefined;
  const row = model.row(at.rowIndex);
  const values: Record<string, string | number | null> = {};
  if (row.kind === "group") {
    const by = model.query.group?.by ?? [];
    for (const [level, value] of row.key.entries()) {
      // A table groups by its columns' values only (`groupFields`).
      const field = by[level];
      if (typeof field === "string") values[field] = value;
    }
    return { kind: "row", values };
  }
  if (row.kind !== "row") return undefined;
  const summary = columns.some((column) => column.kind === "aggregation");
  const needed = columns.filter(
    (column) => column.name === at.column || (summary && column.kind === "breakout"),
  );
  const read = model.rowValues(at.rowIndex);
  try {
    for (const column of needed) values[column.name] = read(column.name);
  } catch {
    // The rows hold no such field: the click cannot say what it stands for.
    return undefined;
  }
  return { kind: "row", values, column: at.column };
}
