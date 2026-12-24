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
  type GridNamedAggregate,
  type GridSchema,
  GridSourceError,
  type PivotRequest,
  type PivotRow,
  type PivotWindow,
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
  /** Low two bits are membership capped at two. One bit per measure marks disagreement. */
  counts: Map<number, Uint8Array>;
  count: number;
  records: bigint;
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

/** Labels identify exact numbers. No double is substituted for an identifier. */
function keyOf(schema: GridSchema, field: string, value: ViewGroupValue): Key {
  if (value === null) return null;
  if (typeof value === "boolean") return value ? TRUE_LABEL : FALSE_LABEL;
  if (schema.fields[field] === "category") return visibleKey(String(value));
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
    if (
      headings.includes(0n) ||
      shown + omitted > records ||
      (omitted === 0n && shown !== records)
    )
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
    counts: new Map(),
    count: total,
    records,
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

/** The flags for a loaded cell. An evicted block cannot establish a single record. */
export function pivotFlags(held: PivotReading | undefined, row: number, key: Key) {
  if (!held) return;
  const index = held.across.indexOf(key);
  if (index < 0) return;
  for (const [offset, page] of held.counts) {
    const at = (row - offset) * held.keys.length + index;
    if (at >= 0 && at < page.length) return page[at];
  }
}

/** A page for Herceg. An absent combination and a present row without a value are different. */
export function pivotPage(
  request: PivotRequest,
  snapshot: string,
  held: PivotReading,
  results: ResultSet[],
): PivotWindow {
  const { pivot, schema, across, totals, list } = held;
  const down = pivot.by[0]?.column ?? changed();
  const vector = (read: ReturnType<typeof readRow>, row: number, key?: number) => {
    const values = pivot.aggregates.map((_, i) =>
      read(row, key === undefined ? names.total(i) : names.cell(key, i)),
    );
    const numbers = values.map((value) =>
      value === null || !Number.isFinite(Number(value)) ? null : Number(value),
    );
    const digits = values.map((value, i) =>
      typeof value === "string" && numbers[i] !== null ? (digitsOf(value) ?? null) : null,
    );
    return { values: numbers, digits };
  };
  const acrossCount = Number(readRow(totals)(0, names.across));
  const rows: PivotRow[] = [];
  const counts = new Uint8Array(
    results.reduce((size, result) => size + result.rowCount, 0) * across.length,
  );
  for (const result of results) {
    const read = readRow(result);
    for (let row = 0; row < result.rowCount; row++) {
      const key = keyOf(schema, down, read(row, names.key));
      const cells = across.map((_, i) => {
        const n = Number(read(row, names.count(i)));
        let flags = Math.min(2, n);
        for (const [j, { of }] of pivot.aggregates.entries()) {
          if (
            of.kind === "column" &&
            of.function === "only" &&
            read(row, names.several(i, j)) === true
          )
            flags |= 1 << (j + 2);
        }
        counts[rows.length * across.length + i] = flags;
        return n ? vector(read, row, i) : null;
      });
      const total = pivot.totals.columns ? vector(read, row) : undefined;
      rows.push({
        key: [key],
        cells: cells.map((cell) => cell?.values ?? null),
        cellDigits: cells.map((cell) => cell?.digits ?? null),
        ...(total ? { rowTotals: total.values, rowTotalsDigits: total.digits } : {}),
      });
    }
  }
  // At most 32 blocks of one byte per cell, separate from the grid's
  // loaded values. A click without its count cannot claim a single row.
  held.counts.delete(request.offset);
  held.counts.set(request.offset, counts);
  if (held.counts.size > 32) held.counts.delete(held.counts.keys().next().value ?? 0);
  const read = readRow(totals);

  const columns = pivot.totals.row ? across.map((_, i) => vector(read, 0, i)) : undefined;
  const grand = columns && pivot.totals.columns ? vector(read, 0) : undefined;
  return {
    kind: "pivot",
    revision: request.revision,
    snapshot,
    offset: request.offset,
    length: rows.length,
    total: list.total,
    across,
    acrossCount,
    truncated: acrossCount > across.length,
    rows,
    ...(columns
      ? {
          columnTotals: columns.map((cell) => cell.values),
          columnTotalsDigits: columns.map((cell) => cell.digits),
        }
      : {}),
    ...(grand ? { grandTotal: grand.values, grandTotalDigits: grand.digits } : {}),
  };
}

/** The measures the source computes by name, with their own displays. */
export function pivotAggregates(
  drawing: PivotDrawing,
  result: Pick<ResultSet, "columns">,
): GridNamedAggregate[] {
  return (drawing.apart ?? []).map(({ column }) => {
    const display: Record<string, unknown> = {};
    for (const { match, ...rule } of drawing.sourceFields ?? drawing.fields)
      if (match === column) Object.assign(display, rule);
    return {
      name: column,
      kind:
        result.columns.find((c) => c.name === column)?.encoding === "epoch-ms" ? "time" : "number",
      display,
    };
  });
}

/**
 * The vendored grid exposes a generated column's target only in its id.
 * Read the raw value from it, never a column position or formatted label.
 * A single record drills by its measure, a shared cell by its groupings.
 */
export function remotePivotClick(
  model: RemotePivotModel,
  source: TableSource,
  drawing: PivotDrawing,
  at: GridCellAt,
): RowClick | undefined {
  if (at.rowIndex < 0 || at.rowIndex >= model.rowCount) return undefined;
  const row = model.row(at.rowIndex);
  if (row.kind !== "row") return undefined;
  const values: Record<string, Key> = { [drawing.rows]: rawKey(row.key[0] ?? null) };
  if (!at.column.startsWith("[")) return { kind: "row", values };
  const id = targetOf(at.column);
  if (!id) return undefined;
  if (id[0] === "by" || id[0] === "total") return { kind: "row", values };
  const across: unknown = id[2];
  const measure: unknown = id.at(-1);
  if (
    id[0] !== "across" ||
    typeof measure !== "string" ||
    (across !== null && typeof across !== "number" && typeof across !== "string")
  )
    return undefined;
  const cell = model.cellAt(at.rowIndex, model.columnIndex(at.column));
  if (cell.value === undefined) return undefined;
  const keys = { ...values, [drawing.pivot]: rawKey(across) };
  const single = source.single?.(at.rowIndex, across);
  if (single === undefined) return undefined;
  if (!single) return { kind: "row", values: keys };
  const value =
    typeof cell.value === "number" ? clickedNumber(cell.value, cell.digits) : cell.value;
  return { kind: "row", values: { ...keys, [measure]: value }, column: measure };
}

function targetOf(column: string) {
  try {
    const target: unknown = JSON.parse(column);
    if (Array.isArray(target)) return target as unknown[];
  } catch {
    // A field name need not be a generated column id.
  }
}

/** The vendored grid accepts only numbers and nulls. Keep disagreement out of missing text. */
export class ReadingPivotModel extends RemotePivotModel {
  readonly #table: TableSource;
  #waiting = 0;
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
          if (!table.pivot)
            throw new GridSourceError("unsupported-query", "This table cannot read a pivot.");
          const block = await table.pivot(request, signal);
          // A grid revision has one fixed length. The source retains the
          // terminal block through this handoff, including a short block.
          if (
            !signal.aborted &&
            request.snapshot !== null &&
            block.total < (this.status.total ?? 0)
          )
            this.refresh();
          return block;
        },
      },
    });
    this.#table = table;
  }

  override get status() {
    const status = super.status;
    return { ...status, loading: Math.max(0, status.loading - this.#waiting) };
  }

  override cellAt(row: number, column: number) {
    const cell = super.cellAt(row, column);
    if (cell.value !== null || !cell.text) return cell;
    const id = targetOf(this.columnLayout[column]?.id ?? "");
    if (id?.[0] !== "across") return cell;
    const key = id[2];
    if (key !== null && typeof key !== "number" && typeof key !== "string") return cell;
    const measure = this.query.pivot.aggregate.findIndex((a) => a.aggregate === id.at(-1));
    if (measure < 0) return cell;
    const flags = this.#table.flags?.(row, key);
    return flags === undefined || (flags & (1 << (measure + 2))) !== 0
      ? { ...cell, text: "" }
      : cell;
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
