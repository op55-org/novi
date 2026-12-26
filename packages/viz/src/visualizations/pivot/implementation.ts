import { NoviError, type ResultSet, VIEW_PIVOT_MEASURES, viewSorts } from "@novi/core";
import { displayOf } from "herceg/fields";
import { requireColumn } from "../../charts/common.ts";
import { columnNamed, isAdditive, isDimension, isMeasure, type VizColumn } from "../../columns.ts";
import type {
  BuildInput,
  GridDrawing,
  PivotDrawing,
  VisualizationImplementation,
} from "../../contracts.ts";
import { fieldKind, missingText } from "../../fields.ts";
import { columnWidth, pivotTooWide } from "../../grid.ts";
import { IssueList } from "../../issues.ts";
import { recordByName } from "../../records.ts";
import {
  type CommonSettings,
  columnsSection,
  columnTitle,
  readCommon,
  SettingsReader,
} from "../../settings.ts";
import { statsOf } from "../../stats.ts";
import { EMPTY, type HercegTable, isEmptyKey } from "../../table.ts";
import { wordsOf } from "../../words.ts";
import { implementation as plainTable } from "../table/implementation.ts";

/**
 * The pivot table: one grouping down, another across, and measures in the
 * cells: numbers, and text, times, or yes and no where a measure holds them
 * (the latest order, the first name). A cell of a measure that adds up is
 * the sum of its rows; of any other, the one value its rows hold, none, or
 * several. Totals are shown only when every measure adds up (sums and
 * counts); a total of averages or distinct counts would be wrong.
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
            apartFrom: ["rows"],
          },
          {
            kind: "column",
            key: "measures",
            label: "Values",
            accepts: { role: "measure" },
            min: 1,
            max: VIEW_PIVOT_MEASURES,
          },
          { kind: "toggle", key: "totals", label: "Totals" },
        ],
      },
      // No title or description: the question's name and the card's title
      // say it, and a table has no drawing to write one in. One stored is
      // kept and read as every visualization's, and drawn nowhere.
      columnsSection(),
    ],
  },

  resolve(columns, stats, stored) {
    const reader = new SettingsReader(columns, stored, implementation.panel);
    const dimensions = columns.filter(isDimension);
    // More values down than across: the grouping with fewer values goes across.
    const byValues = [...dimensions].sort(
      (a, b) => statsOf(stats, b.name).distinct - statsOf(stats, a.name).distinct,
    );
    const rows = reader.column("rows", isDimension, (free) => byValues.find(free)?.name ?? null);
    const pivot = reader.column("pivot", isDimension, (free) => byValues.find(free)?.name ?? null);
    // Numbers first: other measures where the result has no number.
    const measures = reader.columnList("measures", isCellMeasure, () => {
      const numbers = columns.filter(isMeasure);
      return (numbers.length > 0 ? numbers : columns.filter(isCellMeasure)).map(
        (column) => column.name,
      );
    });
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
    // A cell of a measure that adds up is the sum of its rows' values. One
    // that does not is never added: a cell shows the value its rows hold,
    // nothing where they hold none, and says so where they hold several,
    // those rows counted.
    const issues = new IssueList(input);
    const say = wordsOf(context);
    const apart: { column: string; several: string }[] = [];
    for (const name of settings.measures) {
      const column = columnNamed(result.columns, name);
      if (column === undefined || isAdditive(column)) continue;
      apart.push({ column: name, several: say("Several values") });
      issues.add("shared", name, rowsHoldingSeveral(table, rows.name, pivot.name, name));
    }
    const measures = settings.measures.map((name) => {
      const column = columnNamed(result.columns, name);
      return {
        column: name,
        title: columnTitle(result.columns, settings.columns, name),
        ...(column !== undefined ? { width: columnWidth(column) } : {}),
      };
    });
    const { totals } = settings;
    return {
      kind: "pivot",
      ...(pivotTooWide({ pivot: pivot.name, measures, totals }, table)
        ? { held: heldRows(input) }
        : {}),
      ...(result.truncated
        ? {
            reading: {
              allowed: pivotReadsOn(result, settings.measures, [rows.name, pivot.name]),
              notice: [
                say("Keys are in database order."),
                ...([rows, pivot].some(
                  (key) => key.baseType === "integer" || key.baseType === "decimal",
                )
                  ? [say("Numeric keys show their digits without formatting.")]
                  : []),
              ].join(" "),
            },
          }
        : {}),
      rows: rows.name,
      pivot: pivot.name,
      measures,
      rowsWidth: columnWidth(rows),
      ...(apart.length > 0 ? { apart } : {}),
      totals,
      fields: named,
      timeZone: result.timeZone,
      locale: context.locale,
      truncated: result.truncated,
      issues: issues.issues,
    };
  },
};

/**
 * The rows of an answer too wide for a pivot, as a plain table of every
 * column under the titles and formats set for it. It does not read on:
 * the pivot does, where it can.
 */
function heldRows(input: BuildInput<PivotSettings>): GridDrawing {
  const { result, settings, context } = input;
  const { reading: _reading, ...table } = plainTable.build({
    ...input,
    settings: {
      ...settings,
      order: result.columns.map((column) => column.name),
      hidden: [],
      widths: recordByName(),
      bars: [],
      totals: false,
      groupBy: [],
    },
  }) as GridDrawing;
  const source =
    settings.measures.length > 1
      ? "Too many columns for a pivot, so its rows are shown as a table. Choose fewer values or filter “{column}”."
      : "Too many columns for a pivot, so its rows are shown as a table. Filter “{column}”.";
  const column = columnTitle(result.columns, settings.columns, settings.pivot ?? "");
  return { ...table, instead: { source, text: wordsOf(context)(source, { column }) } };
}

/**
 * A pivot orders its own groups. Limits on the answer itself still apply,
 * and the view's on its measures, which a question of more shows where none
 * were chosen.
 */
function pivotReadsOn(result: ResultSet, measures: string[], keys: string[]): ResultSet["readsOn"] {
  const allowed = result.readsOn;
  if (
    allowed === undefined ||
    (allowed !== true && allowed.code !== "no-order" && allowed.code !== "unsortable")
  )
    return allowed;
  for (const column of result.columns) {
    if (!keys.includes(column.name) && !measures.includes(column.name)) continue;
    if (!viewSorts(column))
      return {
        code: "invalid",
        message: `“${column.displayName}” cannot be used in a pivot in the database.`,
      };
  }
  if (measures.length > VIEW_PIVOT_MEASURES)
    return {
      code: "invalid",
      message: `Choose ${VIEW_PIVOT_MEASURES} values or fewer to read the rest.`,
    };
  return true;
}

/** What a cell can show: any measure, a number or not. */
const isCellMeasure = (column: VizColumn): boolean => column.role === "measure";

/**
 * How many rows are in cells whose rows hold different values of
 * `measure`: such a cell says it holds several, and shows none of them.
 * Rows holding no value add nothing to what a cell holds.
 */
function rowsHoldingSeveral(
  table: HercegTable,
  rows: string,
  pivot: string,
  measure: string,
): number {
  const cells = new Map<string, { rows: number; values: Set<string | number> }>();
  for (let row = 0; row < table.length; row++) {
    const key = JSON.stringify([table.value(rows, row), table.value(pivot, row)]);
    const cell = cells.get(key) ?? { rows: 0, values: new Set() };
    cell.rows++;
    const value = table.value(measure, row);
    if (
      value !== null &&
      !isEmptyKey(value) &&
      !(typeof value === "number" && Number.isNaN(value))
    ) {
      cell.values.add(value);
    }
    cells.set(key, cell);
  }
  let count = 0;
  for (const cell of cells.values()) if (cell.values.size > 1) count += cell.rows;
  return count;
}
