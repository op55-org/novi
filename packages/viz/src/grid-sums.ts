import { NoviError } from "@novi/core";
import {
  type AggregateResult,
  type GroupAggregate,
  only,
  RowGroups,
  RowTotals,
  type RowView,
  type Schema,
  sum,
} from "herceg";
import type { FieldRule, ValueMapping } from "herceg/fields";
import { type PivotResult, type PivotSnapshot, RowPivot } from "herceg/pivot";
import type { GridDrawing, PivotDrawing } from "./contracts.ts";
import {
  above,
  amountsOf,
  carriedAsDigits,
  compareDigits,
  digitsOf,
  readsOtherwise,
  sumAsDoubles,
  sumDigits,
  writeDigits,
} from "./exact.ts";
import { formatOf } from "./fields.ts";
import { recordByName } from "./records.ts";
import { type HercegTable, resultOf } from "./table.ts";

/**
 * Sums of a bounded result, keyed by the grid's actual group keys. A pivot
 * has two axes: [] for either total, [null] for a missing key. Keeping
 * the axes nested distinguishes a row total from a column total.
 */
function cells(drawing: GridDrawing | PivotDrawing, table: HercegTable, row: number): string[] {
  if (drawing.kind === "grid") {
    const keys: unknown[] = [];
    const out = ["[]"];
    for (const name of drawing.groupBy ?? []) {
      keys.push(table.value(name, row));
      out.push(JSON.stringify(keys));
    }
    return out;
  }
  const a = [table.value(drawing.rows, row)];
  const b = [table.value(drawing.pivot, row)];
  const out = [JSON.stringify([a, b])];
  if (drawing.totals) out.push(JSON.stringify([a, []]), JSON.stringify([[], b]), "[[],[]]");
  return out;
}

/**
 * Local Herceg sums use doubles and ignore value mappings. For a measure
 * carried as digits, or one with a total that no double reads as, give its
 * cells one precomputed value each and use the single-value writer. Other
 * operations keep their own semantics.
 * The result and the set of rows in a bounded grid are fixed. A sort
 * changes neither group identity nor any of these totals.
 */
export class GridSums {
  readonly ops = recordByName<GroupAggregate>();
  readonly fields: FieldRule[];
  readonly #values = new Map<string, Map<string, number>>();
  constructor(
    drawing: GridDrawing | PivotDrawing,
    table: HercegTable,
    view: RowView<Schema>,
    names: readonly string[],
  ) {
    const result = resultOf(table);
    this.fields = [...drawing.fields];
    for (const name of names) {
      const column = result?.columns.find((column) => column.name === name);
      const numbers = table.numbers(name);
      const carried = column !== undefined && carriedAsDigits(column);
      this.ops[name] = sum(name);
      if (!result || !column || (!carried && sumAsDoubles(numbers))) continue;
      const amount = amountsOf(result, name);
      const format = formatOf(drawing.fields, name);
      const parts = new Map<string, string[]>();
      const added = new Map<string, number>();
      const { length, indices } = view.read();
      for (let i = 0; i < length; i++) {
        const row = indices?.[i] ?? i;
        const value = numbers[row] ?? NaN;
        if (!Number.isFinite(value)) continue;
        const digits = amount(value);
        for (const key of cells(drawing, table, row)) {
          let list = parts.get(key);
          if (!list) {
            list = [];
            parts.set(key, list);
          }
          list.push(digits);
          added.set(key, (added.get(key) ?? 0) + value);
        }
      }
      const totals = Array.from(parts, ([key, texts]) => [key, sumDigits(texts)] as const);
      // Doubles do for a column of them whose every total, added as doubles,
      // reads as it is. A sum with an infinite part has no digits.
      const misread = ([key, text]: readonly [string, string]) =>
        readsOtherwise(added.get(key) ?? NaN, text, format, drawing.locale);
      if (!carried && (numbers.some((n) => Math.abs(n) === Infinity) || !totals.some(misread)))
        continue;
      this.ops[name] = only(name);
      const sorted = [...new Set(totals.map(([, value]) => value))].sort(compareDigits);
      const coords = new Map<string, number>();
      const used = new Set(numbers);
      const mappings: ValueMapping[] = [];
      let last = -Infinity;
      for (const text of sorted) {
        let value = Number(text);
        if (value <= last) value = above(last);
        while (Number.isFinite(value) && used.has(value) && amount(value) !== text)
          value = above(value);
        if (!Number.isFinite(value))
          throw new NoviError(
            "unsupported",
            "A total is too large to show. Choose a smaller range of rows.",
          );
        coords.set(text, value);
        last = value;
        if (
          (carried && digitsOf(value) !== text) ||
          readsOtherwise(value, text, format, drawing.locale)
        )
          mappings.push({ value, text: writeDigits(text, format, drawing.locale) });
      }
      const own = drawing.fields.findLast(
        (rule) => rule.match === name && rule.mappings !== undefined,
      )?.mappings;
      this.fields.push({ match: name, mappings: [...mappings, ...(own || [])] });
      const byKey = new Map<string, number>();
      for (const [key, text] of totals) byKey.set(key, coords.get(text) ?? NaN);
      this.#values.set(name, byKey);
    }
  }
  /** The sum for a nonempty cell, or the grid's result when the column is not exact. */
  result(name: string, key: string): AggregateResult<number> | undefined {
    const sums = this.#values.get(name);
    if (!sums) return undefined;
    const value = sums.get(key);
    return value === undefined ? { state: "none" } : { state: "one", value };
  }
  /** Whether the grid needs a writer for exact sums. */
  get exact(): boolean {
    return this.#values.size > 0;
  }
}

/** Totals of the rows of a bounded view. */
export class ExactTotals extends RowTotals<Schema, Record<string, "number">> {
  readonly sums: GridSums;
  constructor(view: RowView<Schema>, sums: GridSums) {
    super(view, { ops: sums.ops });
    this.sums = sums;
  }
  override result(name: string) {
    return this.sums.result(name, "[]") ?? super.result(name);
  }
}

/** Group totals at every depth, with the same display as the totals row. */
export class ExactGroups extends RowGroups<Schema, Record<string, "number">> {
  readonly sums: GridSums;
  constructor(view: RowView<Schema>, by: string[], sums: GridSums) {
    super(view, { by, ops: sums.ops });
    this.sums = sums;
  }
  override result(group: number, name: string, depth?: number) {
    return (
      this.sums.result(name, JSON.stringify(this.keyOf(group, depth))) ??
      super.result(group, name, depth)
    );
  }
}

/** A pivot keeps its native sparse index, missing cells, ordering and row membership. */
export class ExactPivot extends RowPivot {
  readonly sums: GridSums;
  constructor(view: RowView<Schema>, drawing: PivotDrawing, sums: GridSums) {
    super(view, {
      rows: drawing.rows,
      pivot: drawing.pivot,
      ops: sums.ops,
      totals: drawing.totals,
    });
    this.sums = sums;
  }
  override read(): PivotSnapshot {
    const snapshot = super.read();
    const result = (row: number, index: number, name: string): PivotResult => {
      const native = snapshot.result(row, index, name);
      if (native.state === "absent") return native;
      const key = JSON.stringify([
        row < 0 ? [] : [snapshot.rowKey(row)],
        index < 0 ? [] : [snapshot.values[index]],
      ]);
      return this.sums.result(name, key) ?? native;
    };
    const value = (row: number, index: number, name: string) => {
      const cell = result(row, index, name);
      return cell.state === "one" ? cell.value : cell.state === "absent" ? undefined : NaN;
    };
    return {
      rowCount: snapshot.rowCount,
      values: snapshot.values,
      columns: snapshot.columns,
      dense: snapshot.dense,
      failure: snapshot.failure,
      rowKey: (row) => snapshot.rowKey(row),
      indexOf: (value) => snapshot.indexOf(value),
      column: (id) => snapshot.column(id),
      cell: (row, index) => snapshot.cell(row, index),
      size: (row, index) => snapshot.size(row, index),
      result,
      value,
      columnTotal: (index, name) => value(-1, index, name) ?? NaN,
    };
  }
}
