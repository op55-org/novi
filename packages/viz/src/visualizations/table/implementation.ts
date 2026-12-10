import { columnNamed, isAdditive, isMeasure, isNumber, type VizColumn } from "../../columns.ts";
import type { GridDrawing, VisualizationImplementation } from "../../contracts.ts";
import type { GridColumnDescription } from "../../grid.ts";
import {
  type CommonSettings,
  columnTitle,
  readCommon,
  SettingsReader,
  titleSection,
} from "../../settings.ts";
import { wordsOf } from "../../words.ts";

/**
 * The table: every column of the result in a Herceg grid, in the order and
 * with the titles, formats, and widths a person chose, hidden columns kept
 * so they can be shown again, conditional colors from a column's display
 * thresholds, and a totals row of the columns that add up.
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
            key: "bars",
            label: "Bars behind numbers",
            accepts: { role: "measure", families: ["number"] },
            min: 0,
            max: 2000,
          },
          {
            kind: "per-column",
            key: "columns",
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
      titleSection(),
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
    const bars = reader.columnList(
      "bars",
      (column) => isMeasure(column),
      () => [],
      0,
    );
    const widths: Record<string, number> = {};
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
      },
      issues: reader.issues,
    };
  },

  build({ result, fields, settings, context }): GridDrawing {
    const columns: GridColumnDescription[] = settings.order.flatMap((name) => {
      const column = columnNamed(result.columns, name);
      if (!column) return [];
      return [
        {
          column: name,
          title: settings.columns[name]?.title?.trim()
            ? columnTitle(result.columns, settings.columns, name)
            : undefined,
          width: settings.widths[name] ?? defaultWidth(column),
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
      totals = {};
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
      columns,
      fields,
      timeZone: result.timeZone,
      locale: context.locale,
      totals,
      ...(untotalled.length > 0 ? { untotalled } : {}),
      rowCount: result.rowCount,
      truncated: result.truncated,
    };
  },
};

/** A width that fits a column's kind of values. */
function defaultWidth(column: VizColumn): number {
  switch (column.baseType) {
    case "boolean":
      return 96;
    case "date":
      return 128;
    case "datetime":
      return 168;
    case "integer":
    case "float":
    case "decimal":
      return 120;
    default:
      return column.semanticType === "description" ? 320 : 180;
  }
}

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
