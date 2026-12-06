import { NoviError } from "@novi/core";
import { displayOf } from "herceg/fields";
import { requireColumn } from "../../charts/common.ts";
import { columnNamed, isAdditive, isDimension, isMeasure } from "../../columns.ts";
import type { PivotDrawing, VisualizationImplementation } from "../../contracts.ts";
import { fieldKind, missingText } from "../../fields.ts";
import { IssueList } from "../../issues.ts";
import {
  type CommonSettings,
  columnsSection,
  columnTitle,
  readCommon,
  SettingsReader,
  titleSection,
} from "../../settings.ts";
import { statsOf } from "../../stats.ts";
import { EMPTY, type HercegTable } from "../../table.ts";
import { wordsOf } from "../../words.ts";

/**
 * The pivot table: one grouping down, another across, and measures in the
 * cells. Each cell is one row of the result, so the result must hold one
 * row per pair of values: exactly two groupings. Totals are shown only when
 * every measure adds up (sums and counts); a total of averages or distinct
 * counts would be wrong.
 */
export interface PivotSettings extends CommonSettings {
  rows: string | null;
  pivot: string | null;
  measures: string[];
  /** A totals row and column. Only for measures that add up. */
  totals: boolean;
}

export const implementation: VisualizationImplementation<PivotSettings> = {
  panel: {
    sections: [
      {
        title: "Data",
        controls: [
          {
            kind: "column",
            key: "rows",
            label: "Rows",
            accepts: { role: "dimension" },
            min: 1,
            max: 1,
          },
          {
            kind: "column",
            key: "pivot",
            label: "Columns",
            accepts: { role: "dimension" },
            min: 1,
            max: 1,
          },
          {
            kind: "column",
            key: "measures",
            label: "Values",
            accepts: { role: "measure", families: ["number"] },
            min: 1,
            max: 6,
          },
          { kind: "toggle", key: "totals", label: "Totals" },
        ],
      },
      titleSection(),
      columnsSection(),
    ],
  },

  resolve(columns, stats, stored) {
    const reader = new SettingsReader(columns, stored);
    const dimensions = columns.filter(isDimension);
    // More values down than across: the grouping with fewer values goes across.
    const byValues = [...dimensions].sort(
      (a, b) => statsOf(stats, b.name).distinct - statsOf(stats, a.name).distinct,
    );
    const rows = reader.column("rows", isDimension, () => byValues[0]?.name ?? null);
    const pivot = reader.column(
      "pivot",
      (column) => isDimension(column) && column.name !== rows,
      () => byValues.find((column) => column.name !== rows)?.name ?? null,
    );
    const measures = reader.columnList("measures", isMeasure, () =>
      columns.filter(isMeasure).map((column) => column.name),
    );
    const additive = measures.every((name) => {
      const column = columnNamed(columns, name);
      return column !== undefined && isAdditive(column);
    });
    let totals = reader.boolean("totals", additive);
    if (totals && !additive) {
      reader.issues.push({
        key: "totals",
        message: "Totals are left out: some values do not add up (averages, distinct counts).",
      });
      totals = false;
    }
    return {
      settings: { ...readCommon(reader), rows, pivot, measures, totals },
      issues: reader.issues,
    };
  },

  build(input): PivotDrawing {
    const { result, fields, settings, context, table } = input;
    const rows = requireColumn(result.columns, settings.rows, "a grouping for the rows");
    const pivot = requireColumn(result.columns, settings.pivot, "a grouping for the columns");
    if (settings.measures.length === 0) {
      throw new NoviError(
        "unsupported",
        "A pivot table needs a number for its cells. Choose one in its settings.",
      );
    }
    // A missing key is a row or column of its own, named as the empty group
    // (or as the column's missing text, where its display gives one).
    const named = [...fields];
    for (const column of [rows, pivot]) {
      if (missingText(fields, column.name) !== undefined) continue;
      const empty =
        fieldKind(column) === "category"
          ? displayOf(fields, { field: column.name, kind: "category" }).text(EMPTY)
          : wordsOf(context)("(empty)");
      named.push({ match: column.name, missing: empty });
    }
    // A cell of one row shows its value, none where it has none; sums (for
    // totals, or cells of several rows) write 0 there, which is counted. A
    // measure that does not add up is never added: a cell of several of its
    // rows is left empty, says so, and its rows are counted.
    const shared = rowsSharingCells(table, rows.name, pivot.name);
    const cells = settings.totals || shared > 0 ? "sum" : "value";
    const issues = new IssueList(input);
    const say = wordsOf(context);
    const apart: { column: string; several: string }[] = [];
    for (const name of settings.measures) {
      const column = columnNamed(result.columns, name);
      if (shared > 0 && column !== undefined && !isAdditive(column)) {
        issues.add("shared", name, shared);
        // Where single rows have no value either, the column's own missing
        // text says both: Herceg writes every empty cell of a measure alike.
        const missingOnes = cellsWithoutValues(table, rows.name, pivot.name, name) > 0;
        apart.push({
          column: name,
          several: missingOnes ? (missingText(named, name) ?? "") : say("Several values"),
        });
      } else if (cells === "sum") {
        issues.add("shown-as-zero", name, cellsWithoutValues(table, rows.name, pivot.name, name));
      }
    }
    return {
      kind: "pivot",
      rows: rows.name,
      pivot: pivot.name,
      measures: settings.measures.map((name) => ({
        column: name,
        title: columnTitle(result.columns, settings.columns, name),
      })),
      cells,
      ...(apart.length > 0 ? { apart } : {}),
      totals: settings.totals,
      fields: named,
      timeZone: result.timeZone,
      locale: context.locale,
      truncated: result.truncated,
      issues: issues.issues,
    };
  },
};

/** The key of a row's cell: its values of the two groupings. */
function cellKey(table: HercegTable, rows: string, pivot: string, row: number): string {
  return JSON.stringify([table.value(rows, row), table.value(pivot, row)]);
}

/** How many rows share their cell with another row. */
function rowsSharingCells(table: HercegTable, rows: string, pivot: string): number {
  const counts = new Map<string, number>();
  for (let row = 0; row < table.length; row++) {
    const key = cellKey(table, rows, pivot, row);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  let shared = 0;
  for (const count of counts.values()) if (count > 1) shared += count;
  return shared;
}

/** How many cells have rows, none of them with a finite value of `measure`. */
function cellsWithoutValues(
  table: HercegTable,
  rows: string,
  pivot: string,
  measure: string,
): number {
  if (table.kind(measure) !== "number") return 0;
  const values = table.numbers(measure);
  const valued = new Map<string, boolean>();
  for (let row = 0; row < table.length; row++) {
    const key = cellKey(table, rows, pivot, row);
    valued.set(key, (valued.get(key) ?? false) || Number.isFinite(values[row] ?? Number.NaN));
  }
  let count = 0;
  for (const has of valued.values()) if (!has) count++;
  return count;
}
