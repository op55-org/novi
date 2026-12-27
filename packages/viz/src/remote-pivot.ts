import {
  pivotColumns as names,
  pivotGroupsAll,
  type ResultSet,
  type ViewGroupValue,
  type ViewPivot,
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
import { clickedNumber, digitsOf } from "./exact.ts";
import type { GridCellAt } from "./grid.ts";
import type { TableSource } from "./remote.ts";
import { FALSE_LABEL, rawKey, TRUE_LABEL, visibleKey } from "./table.ts";

type Key = string | number | null;

/** A pivot's fixed columns and totals, and the places reached in its rows. */
export interface PivotReading {
  pivot: ViewPivot;
  schema: GridSchema;
  keys: ViewGroupValue[];
  across: Key[];
  list: { total: number; places: Map<number, string> };
  totals: ResultSet;
  /** Records under each heading, where the reading has a totals row to say so. */
  headings: bigint[] | undefined;
  count: number;
  records: bigint;
  /** The measures whose amounts go with their digits, which the source remembers past a reading. */
  exact: Set<string>;
  /** Those of them its first window's totals went with, which every other window repeats. */
  digits: string | undefined;
}

/** A window for the grid, and what the grid has no place for. */
export interface PivotBlock {
  window: PivotWindow;
  /** For each cell, row by row and key by key, 1 where it stands for one record. */
  single: Uint8Array;
}

/** The headings overlap or leave records unaccounted for. */
export class PivotHeadingMismatch extends GridSourceError {
  constructor() {
    super("snapshot-expired", "The headings of this pivot changed. Refresh the table.");
  }
}

function changed(): never {
  throw new GridSourceError(
    "snapshot-expired",
    "The rows of this pivot changed. Refresh the table.",
  );
}

function readRow(result: ResultSet) {
  const data = new Map(result.columns.map(({ name }, i) => [name, result.data[i]]));
  return (row: number, name: string) => valueAt(data.get(name) ?? changed(), row);
}

function count(value: ViewGroupValue): bigint {
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return BigInt(value);
  if (typeof value === "string" && /^\d+$/.test(value)) return BigInt(value);
  return changed();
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

/**
 * Open the two axes of one reading, fetching its counts and requested
 * totals once. The keys across come from a statement before the totals,
 * so one can be gone, or another come, in between. A totals row then
 * holds records under no heading shown. The statement that makes the row
 * also counts the records under each heading, and its counts must add up.
 * They are counts of records, never of a measure's values. A record whose
 * measure is missing is still under its heading.
 */
export async function openPivot(
  pivot: ViewPivot,
  schema: GridSchema,
  exact: Set<string>,
  ask: (window: ViewWindow) => Promise<ViewWindowAnswer>,
): Promise<PivotReading> {
  const keys: ViewGroupValue[] = [];
  let after: string | null = null;
  let more = false;
  do {
    const answer: ViewWindowAnswer = await ask({
      part: "across",
      keys: [...keys],
      limit: pivot.maxKeys - keys.length,
      after,
      skip: 0,
    });
    const read = readRow(answer.result);
    for (let i = 0; i < answer.result.rowCount; i++) keys.push(read(i, names.key));
    more = answer.more;
    if (!more || keys.length === pivot.maxKeys) break;
    if (!answer.next || !answer.result.rowCount || answer.stop)
      throw new GridSourceError(
        "unsupported-query",
        answer.stop ?? "These columns cannot be read. Filter the table.",
      );
    after = answer.next;
  } while (more);
  // Two keys can collapse to one label even when their counts would
  // happen to add up. Never use that label twice as a cell parameter.
  const across = keys.map((key) => keyOf(schema, pivot.across.column, key));
  if (new Set(across).size !== keys.length) throw new PivotHeadingMismatch();
  const totals = (await ask({ part: "totals", keys })).result;
  const read = readRow(totals);
  const total = Number(count(read(0, names.rows)));
  const acrossCount = Number(count(read(0, names.across)));
  const truncated = acrossCount > keys.length;
  if (
    !Number.isSafeInteger(total) ||
    !Number.isSafeInteger(acrossCount) ||
    more !== truncated ||
    keys.length > acrossCount
  )
    changed();
  const records = count(read(0, names.records));
  const headings = pivot.totals.row
    ? keys.map((_, i) => count(read(0, names.count(i))))
    : undefined;
  if (headings) {
    // Every heading, shown or left out, holds a record at least.
    const omitted = BigInt(acrossCount - keys.length);
    const shown = headings.reduce((sum, each) => sum + each, 0n);
    if (headings.includes(0n) || shown + omitted > records || (omitted === 0n && shown !== records))
      throw new PivotHeadingMismatch();
  }
  return {
    pivot,
    schema,
    keys,
    across,
    totals,
    headings,
    list: { total, places: new Map() },
    count: total,
    records,
    exact,
    digits: undefined,
  };
}

/**
 * Verify each window, including those crossed in a jump and those past the
 * counted end. A page read from a place by the key down narrows its input,
 * so it carries no count of the whole answer. What it holds is still
 * bounded by the opening's counts, each group it does not hold having a
 * record at least and each heading no more than its own.
 *
 * This finds a page that cannot be of the answer that was counted. It does
 * not find every change. A record added is not seen while the groups off
 * the page leave room for it, nor one added as another is removed, nor a
 * measure that changed under the same keys.
 */
export function checkPivotPage(
  held: PivotReading,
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
  const all = Number(readRow(held.totals)(0, names.across)) === held.keys.length;
  const under = held.keys.map(() => 0n);
  let records = 0n;
  for (let row = 0; row < result.rowCount; row++) {
    const members = count(read(row, names.members));
    let shown = 0n;
    for (let i = 0; i < under.length; i++) {
      const cell = count(read(row, names.count(i)));
      shown += cell;
      under[i] = (under[i] ?? 0n) + cell;
    }
    if (!members) changed();
    if (shown > members || (all && shown !== members)) throw new PivotHeadingMismatch();
    records += members;
  }
  if (records + BigInt(held.count - result.rowCount) > held.records) changed();
  if (held.headings?.some((most, i) => (under[i] ?? 0n) > most)) changed();
}

/** A result as the database gave it, or that its records hold several values. */
type Result = ViewGroupValue | GridSeveral;
const SEVERAL: GridSeveral = { several: true };

/**
 * A page for the grid. A combination no record has is no cell at all. One
 * whose records have no value is a cell with none, and one whose records
 * disagree says so.
 */
export function pivotBlock(
  request: PivotRequest,
  snapshot: string,
  held: PivotReading,
  results: ResultSet[],
): PivotBlock {
  const { pivot, schema, across, totals, list, exact } = held;
  const down = pivot.by[0]?.column ?? changed();
  const measures = pivot.aggregates.map(({ of }) => {
    const column = of.kind === "column" ? of.column : "";
    return {
      column,
      only: of.kind === "column" && of.function === "only",
      labels: schema.aggregates?.some((a) => a.name === column && a.kind === "category") === true,
    };
  });
  type Read = ReturnType<typeof readRow>;
  const cellOf = (read: Read, row: number, key: number): Result[] =>
    measures.map(({ only }, j) =>
      only && read(row, names.several(key, j)) === true ? SEVERAL : read(row, names.cell(key, j)),
    );
  const totalOf = (read: Read, row: number): Result[] =>
    measures.map((_, j) => read(row, names.total(j)));

  const rows: { key: Key; cells: (Result[] | null)[]; total: Result[] | null }[] = [];
  const single = new Uint8Array(
    results.reduce((size, result) => size + result.rowCount, 0) * across.length,
  );
  for (const result of results) {
    const read = readRow(result);
    for (let row = 0; row < result.rowCount; row++) {
      const cells = across.map((_, i) => {
        const records = count(read(row, names.count(i)));
        if (records === 1n) single[rows.length * across.length + i] = 1;
        return records ? cellOf(read, row, i) : null;
      });
      rows.push({
        key: keyOf(schema, down, read(row, names.key)),
        cells,
        total: pivot.totals.columns ? totalOf(read, row) : null,
      });
    }
  }
  const summary = readRow(totals);
  const columnTotals = pivot.totals.row ? across.map((_, i) => cellOf(summary, 0, i)) : null;
  const grandTotal = columnTotals && pivot.totals.columns ? totalOf(summary, 0) : null;

  // The grid takes an aggregate's digits for every value of an answer or
  // for none, where the database gives them a column at a time. The totals
  // repeat in every window, digits too. Amounts that first need digits
  // after the totals went without begin another reading, which has them
  // from its first window.
  const vectors = [
    ...rows.flatMap(({ cells, total }) => [...cells, total]),
    ...(columnTotals ?? []),
    grandTotal,
  ];
  measures.forEach(({ column, labels }, j) => {
    if (!labels && vectors.some((vector) => typeof vector?.[j] === "string")) exact.add(column);
  });
  if (columnTotals) {
    const carried = JSON.stringify(measures.map(({ column }) => exact.has(column)));
    held.digits ??= carried;
    if (held.digits !== carried) changed();
  }
  const values = (vector: Result[]): PivotWindowValue[] =>
    vector.map((value, j) => {
      if (value === null || typeof value === "object") return value;
      if (measures[j]?.labels) return labelOf(value);
      const number = Number(value);
      return Number.isFinite(number) ? number : null;
    });
  const digits = (vector: Result[]) =>
    vector.map((value, j) =>
      value !== null &&
      typeof value !== "object" &&
      exact.has(measures[j]?.column ?? "") &&
      Number.isFinite(Number(value))
        ? (digitsOf(value) ?? null)
        : null,
    );
  const some = measures.some(({ column }) => exact.has(column));

  const acrossCount = Number(summary(0, names.across));
  const window: PivotWindow = {
    kind: "pivot",
    revision: request.revision,
    snapshot,
    offset: request.offset,
    length: rows.length,
    total: list.total,
    across,
    acrossCount,
    truncated: acrossCount > across.length,
    acrossOffset: request.acrossOffset,
    rows: rows.map(
      ({ key, cells, total }): PivotRow => ({
        key: [key],
        cells: cells.map((cell) => cell && values(cell)),
        ...(some ? { cellDigits: cells.map((cell) => cell && digits(cell)) } : {}),
        ...(total ? { rowTotals: values(total) } : {}),
        ...(total && some ? { rowTotalsDigits: digits(total) } : {}),
      }),
    ),
    ...(columnTotals ? { columnTotals: columnTotals.map(values) } : {}),
    ...(columnTotals && some ? { columnTotalsDigits: columnTotals.map(digits) } : {}),
    ...(grandTotal ? { grandTotal: values(grandTotal) } : {}),
    ...(grandTotal && some ? { grandTotalDigits: digits(grandTotal) } : {}),
  };
  return { window, single };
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

/** Which cells of a block stand for one record, for as long as the grid holds the block. */
interface HeldBlock {
  revision: number;
  signal: AbortSignal;
  /** Whether the grid was seen to hold it. One handed over arrives a moment later. */
  loaded: boolean;
  across: readonly unknown[];
  single: Uint8Array;
}

/** The grid's model of a pivot read from the database. */
export class ReadingPivotModel extends RemotePivotModel {
  #waiting = 0;
  readonly #blocks = new Map<number, HeldBlock>();
  constructor(options: RemotePivotModelOptions & { source: TableSource }) {
    const table = options.source;
    super({
      ...options,
      source: {
        ...table,
        pivot: async (request, signal) => {
          const first = request.query.pivot.sort?.[0];
          if (request.snapshot !== null && first && !("field" in first))
            await this.#inView(request, signal);
          const { window, single } = await table.pivotBlock(request, signal);
          if (signal.aborted) return window;
          const held = this.#blocks.get(request.offset);
          if (!held || held.revision <= request.revision)
            this.#blocks.set(request.offset, {
              revision: request.revision,
              signal,
              loaded: false,
              across: window.across,
              single,
            });
          // A grid revision has one fixed length. The source retains the
          // terminal block through this handoff, including a short block.
          if (request.snapshot !== null && window.total < (this.status.total ?? 0)) this.refresh();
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
    const block = this.#blocks.get(rowIndex - place);
    const key = block?.across.indexOf(across) ?? -1;
    const flag = key < 0 ? undefined : block?.single[place * block.across.length + key];
    return flag === undefined ? undefined : flag === 1;
  }

  // The grid keeps blocks by how far they are from the rows in view, and
  // those in view, focused or mounted whatever their distance. So one of
  // these goes when the grid lets its block go, never by an order of its
  // own. There are as many as the grid's blocks (`cachedBlocks`, 16,
  // besides those) and its requests under way, at a byte a cell.
  #prune() {
    for (const [offset, block] of this.#blocks) {
      const row = offset < this.rowCount ? this.row(offset) : null;
      if (row?.kind === "row") block.loaded = true;
      else if (block.loaded || block.signal.aborted || (row && row.state !== "loading"))
        this.#blocks.delete(offset);
    }
  }

  // The grid asks one block ahead. Wait to regroup the whole input until
  // that block is visible or focused. A jump or a new query drops the wait.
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
