import { COLUMN_SETTINGS_KEY, VIEW_GROUP_LEVELS, viewGroups } from "@novi/core";
import { columnNamed, isAdditive, isMeasure, isNumber, type VizColumn } from "../../columns.ts";
import type { GridDrawing, VisualizationImplementation } from "../../contracts.ts";
import { valueWriter } from "../../fields.ts";
import { columnWidth, type GridColumnDescription, numberWidth } from "../../grid.ts";
import { recordByName } from "../../records.ts";
import { type CommonSettings, columnTitle, readCommon, SettingsReader } from "../../settings.ts";
import { wordsOf } from "../../words.ts";

/**
 * The table: every column of the result in a Herceg grid, in the order and
 * with the titles, formats, and widths a person chose, hidden columns kept
 * so they can be shown again, conditional colors from a column's display
 * thresholds, a totals row of the columns that add up, and the rows
 * grouped by the columns a person chose, each group's row with its value,
 * how many rows it holds, and its totals. While the rows are grouped, the
 * grouping columns are drawn first.
 */
export interface TableSettings extends CommonSettings {
  /** Every column, in the order shown. */
  order: string[];
  /** Columns left out of view. */
  hidden: string[];
  /** Widths in CSS pixels, by column. */
  widths: Record<string, number>;
  /** Numbers drawn with a bar behind them, by column. */
  bars: string[];
  /** A totals row under the rows: sums of the columns that add up. */
  totals: boolean;
  /**
   * The columns the rows are grouped by, outermost first; none for rows
   * alone. Only columns a view may group by (`viewGroups`), so a table
   * that reads on groups in the database as one that does not groups in
   * the page.
   */
  groupBy: string[];
}

const MIN_WIDTH = 48;

export const implementation: VisualizationImplementation<TableSettings> = {
  panel: {
    sections: [
      {
        title: "Columns",
        controls: [
          {
            kind: "column",
            key: "order",
            label: "Columns, in order",
            accepts: {},
            min: 1,
            max: 2000,
          },
          {
            kind: "column",
            key: "hidden",
            label: "Hidden columns",
            accepts: {},
            min: 0,
            max: 2000,
          },
          {
            kind: "column",
            key: "groupBy",
            label: "Group rows by",
            accepts: { groupsRows: true },
            min: 0,
            max: VIEW_GROUP_LEVELS,
          },
          {
            kind: "column",
            key: "bars",
            label: "Bars behind numbers",
            accepts: { role: "measure", families: ["number"] },
            min: 0,
            max: 2000,
          },
          {
            kind: "per-column",
            key: COLUMN_SETTINGS_KEY,
            label: "Each column",
            controls: [
              { kind: "text", key: "title", label: "Title" },
              { kind: "format", key: "display", label: "Format and colors" },
            ],
          },
        ],
      },
      {
        title: "Totals",
        controls: [{ kind: "toggle", key: "totals", label: "Totals row" }],
      },
      // No title or description: the question's name and the card's title
      // say it, and a table has no drawing to write one in. One stored is
      // kept and read as every visualization's, and drawn nowhere.
    ],
  },

  resolve(columns, _stats, stored) {
    const reader = new SettingsReader(columns, stored);
    const names = columns.map((column) => column.name);
    const any = () => true;
    // A stored order keeps its columns where they are; new columns join at the end.
    const ordered = reader.columnList("order", any, () => names, 0);
    const order = [...ordered, ...names.filter((name) => !ordered.includes(name))];
    const hidden = reader.columnList("hidden", any, () => [], 0);
    const groupBy = reader.columnList("groupBy", viewGroups, () => [], 0, VIEW_GROUP_LEVELS);
    const bars = reader.columnList(
      "bars",
      (column) => isMeasure(column),
      () => [],
      0,
    );
    const widths = recordByName<number>();
    const rawWidths = stored.widths;
    if (rawWidths !== null && typeof rawWidths === "object" && !Array.isArray(rawWidths)) {
      for (const [name, width] of Object.entries(rawWidths)) {
        if (columnNamed(columns, name) === undefined) {
          reader.issues.push({
            key: "widths",
            column: name,
            reason: "dropped",
            message: "“{column}” is no longer in the results.",
          });
        } else if (typeof width === "number" && Number.isFinite(width)) {
          widths[name] = Math.max(MIN_WIDTH, Math.round(width));
        }
      }
    }
    return {
      settings: {
        ...readCommon(reader),
        order,
        hidden,
        widths,
        bars,
        totals: reader.boolean("totals", false),
        groupBy,
      },
      issues: reader.issues,
    };
  },

  build({ result, table, fields, settings, context }): GridDrawing {
    // A group's row names its group and counts its rows in the first column: the grouping
    // columns lead, outermost first, so the name stands in its own column, as wide as its
    // values are, and not in whatever column the order puts first (an id too narrow for it).
    const grouping = settings.groupBy;
    const order = [...grouping, ...settings.order.filter((name) => !grouping.includes(name))];
    /** A column's width where no one set one: a number's fits the rows it opens with (`numberWidth`). */
    const firstWidth = (column: VizColumn): number => {
      if (!isNumber(column)) return columnWidth(column);
      const writer = valueWriter(fields, column, {
        locale: context.locale,
        timeZone: result.timeZone,
      });
      const values = Array.from({ length: table.length }, (_, row) =>
        table.value(column.name, row),
      );
      const level = grouping.indexOf(column.name);
      const heading = settings.columns[column.name]?.title?.trim()
        ? columnTitle(result.columns, settings.columns, column.name)
        : writer.label;
      return numberWidth(column, values, writer.text, heading, level < 0 ? undefined : level + 1);
    };
    const columns: GridColumnDescription[] = order.flatMap((name) => {
      const column = columnNamed(result.columns, name);
      if (!column) return [];
      return [
        {
          column: name,
          title: settings.columns[name]?.title?.trim()
            ? columnTitle(result.columns, settings.columns, name)
            : undefined,
          width: settings.widths[name] ?? firstWidth(column),
          hidden: settings.hidden.includes(name),
          measure: isMeasure(column),
          bar: settings.bars.includes(name),
          colored: hasColors(column, settings.columns[name]?.display),
        },
      ];
    });
    let totals: Record<string, "sum"> | null = null;
    const untotalled: { column: string; name: string }[] = [];
    if (settings.totals) {
      totals = recordByName<"sum">();
      const say = wordsOf(context);
      for (const column of result.columns) {
        if (settings.hidden.includes(column.name)) continue;
        if (isAdditive(column)) totals[column.name] = "sum";
        else if (isMeasure(column)) {
          const label = columnTitle(result.columns, settings.columns, column.name);
          untotalled.push({
            column: column.name,
            name: say("{column} is not totalled", { column: label }),
          });
        }
      }
    }
    return {
      kind: "grid",
      ...(result.truncated ? { reading: { allowed: result.readsOn } } : {}),
      columns,
      fields,
      timeZone: result.timeZone,
      locale: context.locale,
      totals,
      ...(untotalled.length > 0 ? { untotalled } : {}),
      ...(settings.groupBy.length > 0 ? { groupBy: settings.groupBy } : {}),
      rowCount: result.rowCount,
      truncated: result.truncated,
    };
  },
};

/** Whether a column's display colors its values (thresholds, or mappings with colors). */
function hasColors(column: VizColumn, own: Record<string, unknown> | undefined): boolean {
  const colors = (display: Record<string, unknown> | undefined) => {
    if (display === undefined) return false;
    if (isNumber(column) && display.thresholds !== undefined && display.thresholds !== false)
      return true;
    const mappings = display.mappings;
    return (
      Array.isArray(mappings) &&
      mappings.some(
        (mapping) => typeof mapping === "object" && mapping !== null && "color" in mapping,
      )
    );
  };
  return colors(own) || colors(column.display);
}
