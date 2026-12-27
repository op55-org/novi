import {
  type BaseType,
  pivotColumns as names,
  pivotCountsWithin,
  pivotGroupsAll,
  type ResultSet,
  VIEW_PIVOT_BLOCK,
  type ViewGroupValue,
  type ViewPivot,
  type ViewPivotBlock,
  type ViewWindow,
  type ViewWindowAnswer,
  valueAt,
} from "@novi/core";
import {
  type GridSchema,
  type GridSeveral,
  GridSourceError,
  type PivotRequest,
  type PivotRow,
  type PivotWindow,
  type PivotWindowValue,
  RemotePivotModel,
  type RemotePivotModelOptions,
} from "herceg/grid/remote";
import type { RowClick } from "./click.ts";
import type { PivotDrawing } from "./contracts.ts";
import { clickedNumber, digitsOf, sumDigits } from "./exact.ts";
import type { GridCellAt } from "./grid.ts";
import type { TableSource } from "./remote.ts";
import { FALSE_LABEL, rawKey, TRUE_LABEL, visibleKey } from "./table.ts";

type Key = string | number | null;

/** A result as the database gave it, or that its records hold several values. */
type Result = ViewGroupValue | GridSeveral;
const SEVERAL: GridSeveral = { several: true };

/** A pivot's fixed columns and totals, and the places reached in its rows. */
export interface PivotReading {
  pivot: ViewPivot;
  schema: GridSchema;
  /** Every key across it keeps, as the database gave it, and as the grid holds it. */
  keys: ViewGroupValue[];
  across: Key[];
  /** Records under each heading, and for a totals row its totals. */
  headings: bigint[];
  columnTotals: Result[][] | undefined;
  grandTotal: Result[] | undefined;
  list: { total: number; places: Map<number, string> };
  /** How many rows, keys across, and records there are, those not shown too. */
  count: number;
  acrossCount: number;
  records: bigint;
  measures: Measure[];
}

interface Measure {
  /** Whether a cell is the one value its records hold, which says so where they hold several. */
  only: boolean;
  /** Whether its values are labels of the grid. */
  labels: boolean;
  /**
   * Whether its totals are the same however the database adds them up: whole
   * numbers and decimals. Doubles added in another order can end in others.
   */
  exact: "integer" | "decimal" | undefined;
}

/**
 * Rows of a pivot as they were first read. What the grid holds of them
 * beside their cells is this, whichever block across it asks for next: it
 * takes no block whose rows or totals are others, and doubles added up
 * again need not come out the same.
 */
export interface PivotRows {
  /** Their keys down, as the database gave them, and as the grid holds them. */
  names: ViewGroupValue[];
  keys: Key[];
  members: bigint[];
  /** Their totals over every key across, where there is a totals column. */
  totals: (Result[] | null)[];
}

/** A block of the keys across a grid asks for, and where it stands among them. */
export interface PivotAcross {
  offset: number;
  /** What a window says of it. */
  block: Pick<ViewPivotBlock, "keys" | "past" | "last">;
}

/** A window for the grid, and what the grid has no place for. */
export interface PivotBlock {
  window: PivotWindow;
  /** For each cell, row by row and key by key, 1 where it stands for one record. */
  single: Uint8Array;
  rows: PivotRows;
}

/** The headings overlap or leave records unaccounted for. */
export class PivotHeadingMismatch extends GridSourceError {
  constructor() {
    super("snapshot-expired", "The headings of this pivot changed. Refresh the table.");
  }
}

/** Ends a reading whose rows are not those it counted, or read before. */
export function changed(): never {
  throw new GridSourceError(
    "snapshot-expired",
    "The rows of this pivot changed. Refresh the table.",
  );
}

type Read = ReturnType<typeof readRow>;
function readRow(result: ResultSet) {
  const data = new Map(result.columns.map(({ name }, i) => [name, result.data[i]]));
  return Object.assign((row: number, name: string) => valueAt(data.get(name) ?? changed(), row), {
    has: (name: string) => data.has(name),
  });
}

function count(value: ViewGroupValue): bigint {
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return BigInt(value);
  if (typeof value === "string" && /^\d+$/.test(value)) return BigInt(value);
  return changed();
}

function length(value: ViewGroupValue): number {
  const read = Number(count(value));
  return Number.isSafeInteger(read) ? read : changed();
}

/** A value as a category of the grid holds it, a number as its digits. */
function labelOf(value: string | number | boolean): string {
  if (typeof value === "boolean") return value ? TRUE_LABEL : FALSE_LABEL;
  return typeof value === "number" ? (digitsOf(value) ?? String(value)) : visibleKey(value);
}

/**
 * A key as the grid takes it. A number of the grid's is its double, so a
 * whole number or a decimal goes as a label of its digits (`tableSchema`).
 */
function keyOf(schema: GridSchema, field: string, value: ViewGroupValue): Key {
  if (value === null) return null;
  if (schema.fields[field] === "category" || typeof value === "boolean") return labelOf(value);
  if (typeof value === "string" && digitsOf(Number(value)) !== digitsOf(value))
    throw new GridSourceError(
      "unsupported-query",
      "These keys have too many digits to tell apart. Choose another grouping.",
    );
  return Number(value);
}

const totalsOf = (measures: readonly Measure[], read: Read, row: number): Result[] =>
  measures.map((_, j) => read(row, names.total(j)));

/** The digits of a value the database adds up exactly, so another reading of it says the same. */
function exactly({ exact }: Measure, value: Result): string | undefined {
  if (typeof value === "string") return exact && digitsOf(value);
  return exact === "integer" && Number.isSafeInteger(value) ? digitsOf(Number(value)) : undefined;
}

/**
 * What values of a measure add up to: null where none is there, which is not
 * zero, and undefined where the sum is not known exactly, as of doubles.
 */
function addedUp(measure: Measure, values: readonly Result[]): string | null | undefined {
  if (!measure.exact) return undefined;
  const digits: string[] = [];
  for (const value of values) {
    if (value === null) continue;
    const each = exactly(measure, value);
    if (each === undefined) return undefined;
    digits.push(each);
  }
  return digits.length ? sumDigits(digits) : null;
}

/**
 * Ends the reading where totals known exactly are not what their parts add
 * up to. Of `some` of the parts, all that is known is that none has a value
 * where the total is missing.
 */
function holdTotals(
  measures: readonly Measure[],
  totals: readonly Result[],
  parts: readonly (readonly Result[] | null)[],
  some = false,
) {
  measures.forEach((measure, j) => {
    const whole = addedUp(measure, [totals[j] ?? null]);
    if (whole === undefined || (some && whole !== null)) return;
    const sum = addedUp(
      measure,
      parts.map((each) => each?.[j] ?? null),
    );
    if (sum !== undefined && sum !== whole) changed();
  });
}

/**
 * Open the two axes of one reading. The keys across come first, each with
 * its records and its totals, from one statement (or one for each part a
 * limit cuts the list into). How many rows, keys and records there are, and
 * the grand totals, come from a second. The pivot changed between the two
 * where its headings do not add up to its records, or its column totals to
 * its grand total, with every heading shown. They are counts of records,
 * never of a measure's values: a record whose measure is missing is still
 * under its heading.
 */
export async function openPivot(
  pivot: ViewPivot,
  schema: GridSchema,
  typeOf: (column: string) => BaseType | undefined,
  ask: (window: ViewWindow) => Promise<ViewWindowAnswer>,
): Promise<PivotReading> {
  const measures = pivot.aggregates.map(({ of }): Measure => {
    const column = of.kind === "column" ? of.column : "";
    const type = typeOf(column);
    return {
      only: of.kind === "column" && of.function === "only",
      labels: schema.aggregates?.some((a) => a.name === column && a.kind === "category") === true,
      exact:
        of.kind === "column" && of.function === "sum" && (type === "integer" || type === "decimal")
          ? type
          : undefined,
    };
  });
  const keys: ViewGroupValue[] = [];
  const headings: bigint[] = [];
  const columnTotals: Result[][] = [];
  let after: string | null = null;
  let more = false;
  do {
    const answer: ViewWindowAnswer = await ask({
      part: "across",
      limit: pivot.maxKeys - keys.length,
      after,
      skip: 0,
    });
    const { result } = answer;
    const read = readRow(result);
    for (let i = 0; i < result.rowCount; i++) {
      keys.push(read(i, names.key));
      headings.push(count(read(i, names.members)));
      if (pivot.totals.row) columnTotals.push(totalsOf(measures, read, i));
    }
    more = answer.more;
    if (!more || keys.length === pivot.maxKeys) break;
    if (!answer.next || !result.rowCount || answer.stop) {
      // A key the list cannot go on from is the last it keeps, as one at the bound is.
      if (keys.length) break;
      throw new GridSourceError(
        "unsupported-query",
        answer.stop ?? "These columns cannot be read. Filter the table.",
      );
    }
    after = answer.next;
  } while (more);
  // Two keys can collapse to one label even when their counts would
  // happen to add up. Never use that label twice as a cell parameter.
  const across = keys.map((key) => keyOf(schema, pivot.across.column, key));
  if (new Set(across).size !== keys.length) throw new PivotHeadingMismatch();
  const read = readRow((await ask({ part: "totals" })).result);
  const total = length(read(0, names.rows));
  const acrossCount = length(read(0, names.across));
  const records = count(read(0, names.records));
  if (more !== acrossCount > keys.length || keys.length > acrossCount) changed();
  // Every heading, shown or left out, holds a record at least.
  const omitted = BigInt(acrossCount - keys.length);
  const shown = headings.reduce((sum, each) => sum + each, 0n);
  if (headings.includes(0n) || shown + omitted > records || (omitted === 0n && shown !== records))
    throw new PivotHeadingMismatch();
  const grandTotal =
    pivot.totals.row && pivot.totals.columns ? totalsOf(measures, read, 0) : undefined;
  if (grandTotal && !omitted) holdTotals(measures, grandTotal, columnTotals);
  return {
    pivot,
    schema,
    keys,
    across,
    headings,
    columnTotals: pivot.totals.row ? columnTotals : undefined,
    grandTotal,
    list: { total, places: new Map() },
    count: total,
    acrossCount,
    records,
    measures,
  };
}

/** The block of keys across a request asks for, with the key before it and whether any follows. */
export function acrossOf(
  held: PivotReading,
  { acrossOffset, acrossLimit }: Pick<PivotRequest, "acrossOffset" | "acrossLimit">,
): PivotAcross {
  const { keys } = held;
  if (
    acrossLimit !== VIEW_PIVOT_BLOCK ||
    acrossOffset % VIEW_PIVOT_BLOCK !== 0 ||
    acrossOffset < 0 ||
    (acrossOffset > 0 && acrossOffset >= keys.length)
  )
    throw new GridSourceError("invalid-query", "Choose a block of this pivot's columns.");
  const block: PivotAcross["block"] = {
    keys: keys.slice(acrossOffset, acrossOffset + VIEW_PIVOT_BLOCK),
  };
  if (acrossOffset > 0) block.past = keys[acrossOffset - 1];
  if (acrossOffset + block.keys.length === held.acrossCount) block.last = true;
  return { offset: acrossOffset, block };
}

/** What was read of a pivot's records: of how many rows, how many, and how many under each heading of a block. */
interface Tally {
  rows: number;
  records: bigint;
  under: bigint[];
}

/**
 * Holds what was read of some rows to everything the opening counted, in one
 * rule: the records it leaves are those of the rows it is not of. Each of
 * those holds a record at least, and the records it leaves of its headings
 * are among theirs. So what is of every row there is leaves none, under any
 * heading.
 */
function holdRecords(held: PivotReading, { offset }: PivotAcross, read: Tally) {
  const others = BigInt(held.count - read.rows);
  const rest = held.records - read.records;
  if (rest < others || (!others && rest)) changed();
  let left = 0n;
  for (const [i, each] of read.under.entries()) {
    const more = (held.headings[offset + i] ?? 0n) - each;
    if (more < 0n) changed();
    left += more;
  }
  if (left > rest) throw new PivotHeadingMismatch();
}

/**
 * The records of an answer's rows, by row and in all, each row's held to
 * what its block of keys across has to account for: the records past the
 * key before the block and up to its last, as the same statement counts
 * them. So a heading that came, went, or was replaced is found by the block
 * it stands in, whichever others are read, and whether or not keys are left
 * out past the last.
 */
function accounted({ block }: PivotAcross, result: ResultSet): { members: bigint[]; tally: Tally } {
  const read = readRow(result);
  const tally: Tally = { rows: result.rowCount, records: 0n, under: block.keys.map(() => 0n) };
  const members: bigint[] = [];
  for (let row = 0; row < result.rowCount; row++) {
    const records = count(read(row, names.members));
    let shown = 0n;
    for (let i = 0; i < tally.under.length; i++) {
      const cell = count(read(row, names.count(i)));
      shown += cell;
      tally.under[i] = (tally.under[i] ?? 0n) + cell;
    }
    if (!records) changed();
    const due = !pivotCountsWithin(block)
      ? records
      : read.has(names.within)
        ? count(read(row, names.within))
        : undefined;
    if (shown > records || (due !== undefined && shown !== due)) throw new PivotHeadingMismatch();
    tally.records += records;
    members.push(records);
  }
  return { members, tally };
}

/**
 * Verify each window of rows, including those crossed in a jump and those
 * past the counted end. A page that groups the whole answer counts it
 * again, and the records under its headings, which are the opening's. A
 * page read from a place by the key down narrows its input, so it carries
 * no count of the whole answer: what it holds is held to the opening's
 * counts (`holdRecords`).
 */
export function checkPivotPage(
  held: PivotReading,
  across: PivotAcross,
  answer: ViewWindowAnswer,
  start: number,
  continued: boolean,
) {
  const { result, more } = answer;
  const end = start + result.rowCount;
  const expectedMore = end < held.count;
  if ((result.rowCount > 0 && end > held.count) || more !== expectedMore) changed();
  const read = readRow(result);
  if (
    result.rowCount &&
    pivotGroupsAll(held.pivot, continued) &&
    (count(read(0, names.rows)) !== BigInt(held.count) ||
      count(read(0, names.records)) !== held.records)
  )
    changed();
  if (read.has(names.shown) && result.rowCount) {
    const { keys } = across.block;
    const counted = held.headings
      .slice(across.offset, across.offset + keys.length)
      .reduce((sum, each) => sum + each, 0n);
    if (count(read(0, names.shown)) !== counted) throw new PivotHeadingMismatch();
  }
  holdRecords(held, across, accounted(across, result).tally);
}

/** The rows of a page as they are read for the first time. */
export function pivotRows(held: PivotReading, results: readonly ResultSet[]): PivotRows {
  const { pivot, schema, measures } = held;
  const down = pivot.by[0]?.column ?? changed();
  const rows: PivotRows = { names: [], keys: [], members: [], totals: [] };
  for (const result of results) {
    const read = readRow(result);
    for (let row = 0; row < result.rowCount; row++) {
      const name = read(row, names.key);
      rows.names.push(name);
      rows.keys.push(keyOf(schema, down, name));
      rows.members.push(count(read(row, names.members)));
      rows.totals.push(pivot.totals.columns ? totalsOf(measures, read, row) : null);
    }
  }
  return rows;
}

type Cells = ((Result[] | null)[] | undefined)[];

/** The cells of rows under one block across, and which of them stand for one record. */
export interface PivotCells {
  cells: Cells;
  single: Uint8Array;
  tally: Tally;
}

/** The place for the cells of `rows` under `across`, before any is read. */
export function noCells(rows: PivotRows, { block }: PivotAcross): PivotCells {
  return {
    cells: rows.keys.map(() => undefined),
    single: new Uint8Array(rows.keys.length * block.keys.length),
    tally: { rows: 0, records: 0n, under: block.keys.map(() => 0n) },
  };
}

/**
 * The cells an answer holds of `rows`, put where their rows stand, and how
 * many rows it had them of. The answer comes in no order of its own, or
 * from a place, in the pivot's. A combination no record has is no cell at
 * all, one whose records have no value is a cell with none, and one whose
 * records disagree says so.
 *
 * Two blocks side by side are of one state of the data or the reading ends:
 * a row holds as many records as when it was first read, and totals that
 * add up exactly are what they were. An answer without a row, or with
 * another, is of other rows.
 */
export function takePivotCells(
  held: PivotReading,
  across: PivotAcross,
  rows: PivotRows,
  result: ResultSet,
  into: PivotCells,
): number {
  const { pivot, schema, measures } = held;
  const down = pivot.by[0]?.column ?? changed();
  const width = across.block.keys.length;
  const places = new Map(rows.keys.map((key, i) => [key, i]));
  const { members, tally } = accounted(across, result);
  const read = readRow(result);
  for (let row = 0; row < result.rowCount; row++) {
    const at = places.get(keyOf(schema, down, read(row, names.key))) ?? changed();
    if (into.cells[at] || members[row] !== rows.members[at]) changed();
    const totals = rows.totals[at];
    if (totals) holdTotals(measures, totalsOf(measures, read, row), [totals]);
    into.cells[at] = across.block.keys.map((_, i) => {
      const records = count(read(row, names.count(i)));
      if (records === 1n) into.single[at * width + i] = 1;
      if (!records) return null;
      return measures.map(({ only }, j) =>
        only && read(row, names.several(i, j)) === true ? SEVERAL : read(row, names.cell(i, j)),
      );
    });
  }
  into.tally = {
    rows: into.tally.rows + tally.rows,
    records: into.tally.records + tally.records,
    under: into.tally.under.map((each, i) => each + (tally.under[i] ?? 0n)),
  };
  holdRecords(held, across, into.tally);
  return result.rowCount;
}

/**
 * Holds the totals to the amounts read: a heading's to its cells, and the
 * grand total, which is of keys left out too, to the rows' own. They add up
 * to it once every record counted there was read. A row's total is held to
 * nothing here: the statement that read it read its cells.
 */
function holdAmounts(
  held: PivotReading,
  { offset }: PivotAcross,
  rows: PivotRows,
  { cells, tally }: PivotCells,
) {
  const { measures, columnTotals, grandTotal, headings, records } = held;
  if (grandTotal) holdTotals(measures, grandTotal, rows.totals, tally.records !== records);
  if (columnTotals)
    tally.under.forEach((each, i) => {
      holdTotals(
        measures,
        columnTotals[offset + i] ?? [],
        cells.map((own) => own?.[i] ?? null),
        each !== headings[offset + i],
      );
    });
}

/**
 * Rows for the grid with their cells under a block across, and what every
 * window of the reading repeats: every heading, the totals of the block's,
 * and the grand total, as the opening read them, held to the cells.
 *
 * A value the database gave as digits goes with them, and one it gave as a
 * double without: the grid writes either as the number it is, a value at a
 * time. What a window repeats is what was first read of it, digits too.
 */
export function pivotBlock(
  request: PivotRequest,
  snapshot: string,
  held: PivotReading,
  read: PivotAcross,
  rows: PivotRows,
  own: PivotCells,
): PivotBlock {
  holdAmounts(held, read, rows, own);
  const { cells, single } = own;
  const { offset, block } = read;
  const { measures, across, acrossCount, grandTotal } = held;
  const columnTotals = held.columnTotals?.slice(offset, offset + block.keys.length);
  const values = (vector: Result[]): PivotWindowValue[] =>
    vector.map((value, j) => {
      if (value === null || typeof value === "object") return value;
      if (measures[j]?.labels) return labelOf(value);
      const number = Number(value);
      return Number.isFinite(number) ? number : null;
    });
  /** The digits of a vector, or null where it has none. */
  const digits = (vector: Result[] | null): (string | null)[] | null => {
    const read = vector?.map((value, j) =>
      typeof value === "string" && !measures[j]?.labels && Number.isFinite(Number(value))
        ? (digitsOf(value) ?? null)
        : null,
    );
    return read?.some((each) => each !== null) ? read : null;
  };
  /** The digits of several vectors, or none where none of them has any. */
  const listed = (vectors: (Result[] | null)[]) => {
    const read = vectors.map(digits);
    return read.some((each) => each !== null) ? read : undefined;
  };
  const window: PivotWindow = {
    kind: "pivot",
    revision: request.revision,
    snapshot,
    offset: request.offset,
    length: rows.keys.length,
    total: held.list.total,
    across,
    acrossCount,
    truncated: acrossCount > across.length,
    acrossOffset: offset,
    rows: rows.keys.map((key, i): PivotRow => {
      const own = cells[i] ?? changed();
      const total = rows.totals[i];
      return {
        key: [key],
        cells: own.map((cell) => cell && values(cell)),
        cellDigits: listed(own),
        ...(total ? { rowTotals: values(total), rowTotalsDigits: digits(total) } : {}),
      };
    }),
    ...(columnTotals
      ? { columnTotals: columnTotals.map(values), columnTotalsDigits: listed(columnTotals) }
      : {}),
    ...(grandTotal ? { grandTotal: values(grandTotal), grandTotalDigits: digits(grandTotal) } : {}),
  };
  return { window, single, rows };
}

/**
 * A click on a cell of a pivot read from the database, as a `RowClick`.
 * What the cell shows is what its column says of itself (`pivot`), never a
 * column's id, place or heading. A cell of one record drills by its
 * measure; one of several records and a total by their groupings, as
 * numbers of every record holding them.
 */
export function remotePivotClick(
  model: ReadingPivotModel,
  drawing: Pick<PivotDrawing, "rows" | "pivot">,
  at: GridCellAt,
): RowClick | undefined {
  if (at.rowIndex < 0 || at.rowIndex >= model.rowCount) return undefined;
  const row = model.row(at.rowIndex);
  const shows = model.columns.find(({ id }) => id === at.column)?.pivot;
  if (row.kind !== "row" || !shows) return undefined;
  const values: Record<string, Key> = { [drawing.rows]: rawKey(row.key[0] ?? null) };
  if (shows.part === "total") return { kind: "row", values, column: shows.aggregate, every: true };
  if (shows.part !== "cell") return { kind: "row", values };
  const { aggregate: measure, across } = shows;
  const cell = model.cellAt(at.rowIndex, at.column);
  const single = model.single(at.rowIndex, across.value);
  // No record has the combination, or the grid holds the row no more.
  if (cell.value === undefined || single === undefined) return undefined;
  const keys = { ...values, [drawing.pivot]: rawKey(across.value) };
  if (!single) return { kind: "row", values: keys, column: measure, every: true };
  const value =
    typeof cell.value === "number" ? clickedNumber(cell.value, cell.digits) : rawKey(cell.value);
  return { kind: "row", values: { ...keys, [measure]: value }, column: measure, every: true };
}

/** Rows the grid holds, for as long as it does, and the cells of theirs it holds. */
interface HeldRows {
  revision: number;
  /** The rows as the first request for any of their blocks across reads them. */
  read: Promise<PivotRows>;
  /** That request, whose end is not the others' where the grid dropped it. */
  reader: AbortSignal;
  /** Whether the grid was seen to hold them. Ones handed over arrive a moment later. */
  loaded: boolean;
  /** By the place of the block across. */
  blocks: Map<number, HeldCells>;
}

/** Which cells of a block stand for one record. */
interface HeldCells {
  signal: AbortSignal;
  loaded: boolean;
  across: readonly unknown[];
  /** One of its columns, once the grid has them: what the grid holds of the block is what it holds of this. */
  column?: string;
  single: Uint8Array;
}

/** How many statements a pivot has under way at a time. */
const STATEMENTS = 2;

/**
 * How many blocks the grid may ask for at a time. More than the statements:
 * a request that waits for its rows to come into view, or for another to
 * read them, keeps none from those that do not.
 */
const REQUESTS = 24;

/** `promise`, or the end of `signal` where that comes first. */
function until<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const end = () => reject(signal.reason);
    signal.addEventListener("abort", end, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", end));
  });
}

/** The grid's model of a pivot read from the database. */
export class ReadingPivotModel extends RemotePivotModel {
  #waiting = 0;
  #running = 0;
  readonly #queue: (() => void)[] = [];
  readonly #held = new Map<number, HeldRows>();
  constructor(options: RemotePivotModelOptions & { source: TableSource }) {
    const table = options.source;
    super({
      ...options,
      maxRequests: REQUESTS,
      source: {
        ...table,
        pivot: async (request, signal) => {
          const { window } = await this.#read(table, request, signal);
          // A grid revision has one fixed length. The source retains the
          // terminal block through this handoff, including a short block.
          if (
            !signal.aborted &&
            request.snapshot !== null &&
            window.total < (this.status.total ?? 0)
          )
            this.refresh();
          return window;
        },
      },
    });
    this.subscribe(() => this.#prune());
  }

  override get status() {
    const status = super.status;
    return { ...status, loading: Math.max(0, status.loading - this.#waiting) };
  }

  /**
   * Whether a loaded cell stands for one record, which a click on it
   * opens. Undefined where the grid does not hold the row, or the heading.
   */
  single(rowIndex: number, across: string | number | null): boolean | undefined {
    const place = rowIndex % this.blockSize;
    for (const block of this.#held.get(rowIndex - place)?.blocks.values() ?? []) {
      const key = block.across.indexOf(across);
      const flag = key < 0 ? undefined : block.single[place * block.across.length + key];
      if (flag !== undefined) return flag === 1;
    }
    return undefined;
  }

  /**
   * A block of rows under a block across. The first request for the rows
   * reads them in their order, with its cells. Every other, in time or in
   * the grid's columns, reads its cells alone of those same rows, and waits
   * for them where they are still being read.
   */
  async #read(table: TableSource, request: PivotRequest, signal: AbortSignal): Promise<PivotBlock> {
    const { offset, revision, snapshot } = request;
    const first = request.query.pivot.sort?.[0];
    let seen = snapshot === null || !first || "field" in first;
    for (;;) {
      if (signal.aborted) throw signal.reason;
      const held = this.#held.get(offset);
      if (held?.revision === revision) {
        let rows: PivotRows;
        try {
          rows = await until(held.read, signal);
        } catch (error) {
          // Let go of by the grid, and not refused: another reads them.
          if (!signal.aborted && held.reader.aborted) continue;
          throw error;
        }
        return this.#hold(held, request, signal, await this.#turn(table, request, signal, rows));
      }
      if (!seen) {
        await this.#inView(request, signal);
        seen = true;
        continue;
      }
      const reading = this.#turn(table, request, signal);
      const made: HeldRows = {
        revision,
        read: reading.then(({ rows }) => rows),
        reader: signal,
        loaded: false,
        blocks: new Map(),
      };
      this.#held.set(offset, made);
      made.read.catch(() => {
        if (this.#held.get(offset) === made) this.#held.delete(offset);
      });
      return this.#hold(made, request, signal, await reading);
    }
  }

  /** Keeps what the grid has no place for of a block handed to it. */
  #hold(
    held: HeldRows,
    { offset, revision }: PivotRequest,
    signal: AbortSignal,
    block: PivotBlock,
  ): PivotBlock {
    const { across, acrossOffset } = block.window;
    if (signal.aborted || (this.#held.get(offset)?.revision ?? 0) > revision) return block;
    this.#held.set(offset, held);
    held.blocks.set(acrossOffset, {
      signal,
      loaded: false,
      across: across.slice(acrossOffset, acrossOffset + VIEW_PIVOT_BLOCK),
      single: block.single,
    });
    return block;
  }

  /** Asks the source once one of the statements a pivot has at a time ends. */
  async #turn(
    table: TableSource,
    request: PivotRequest,
    signal: AbortSignal,
    rows?: PivotRows,
  ): Promise<PivotBlock> {
    if (this.#running < STATEMENTS) this.#running++;
    else {
      let go = () => {};
      const turn = new Promise<void>((resolve) => {
        go = resolve;
      });
      this.#queue.push(go);
      try {
        await until(turn, signal);
      } catch (error) {
        const at = this.#queue.indexOf(go);
        // Dropped as its turn came, it hands the turn on.
        if (at < 0) this.#next();
        else this.#queue.splice(at, 1);
        throw error;
      }
    }
    try {
      return await table.pivotBlock(request, signal, rows);
    } finally {
      this.#next();
    }
  }

  #next() {
    const go = this.#queue.shift();
    if (go) go();
    else this.#running--;
  }

  // The grid keeps blocks by how far they are from the cells in view, and
  // those in view, focused or mounted whatever their distance. So one of
  // these goes when the grid lets its block go, never by an order of its
  // own. There are as many as the grid's blocks (`cachedBlocks`, 16,
  // besides those) and its requests under way, at a byte a cell.
  #prune() {
    for (const [offset, held] of this.#held) {
      const row = offset < this.rowCount ? this.row(offset) : null;
      if (row?.kind !== "row") {
        const dropped = [...held.blocks.values()].every(({ signal }) => signal.aborted);
        if (
          held.loaded ||
          (dropped && held.reader.aborted) ||
          (row !== null && row.state !== "loading")
        )
          this.#held.delete(offset);
        continue;
      }
      held.loaded = true;
      for (const [place, block] of held.blocks) {
        block.column ??= this.columns.find(
          ({ pivot }) => pivot.part === "cell" && pivot.across.value === block.across[0],
        )?.id;
        const state = block.column && this.cellAt(offset, block.column).state;
        if (state && !["loading", "failed", "refused"].includes(state)) block.loaded = true;
        else if (block.loaded || block.signal.aborted) held.blocks.delete(place);
      }
    }
  }

  // The grid asks one block of rows ahead. Wait to order the whole input
  // until that block is visible or focused. A jump or a new query drops the
  // wait.
  #inView({ offset, limit }: PivotRequest, signal: AbortSignal) {
    return new Promise<void>((resolve, reject) => {
      this.#waiting++;
      const finish = () => {
        this.#waiting--;
        unsubscribe();
        signal.removeEventListener("abort", check);
      };
      const check = () => {
        if (signal.aborted) {
          finish();
          reject(signal.reason);
          return;
        }
        const { rowStart, rowEnd } = this.visibleRange({ rows: 0, columns: 0 });
        const focus = this.focus?.rowIndex ?? -1;
        if (
          (rowStart < offset + limit && rowEnd > offset) ||
          (focus >= offset && focus < offset + limit)
        ) {
          finish();
          resolve();
        }
      };
      const unsubscribe = this.subscribe(check);
      signal.addEventListener("abort", check);
      check();
    });
  }
}
