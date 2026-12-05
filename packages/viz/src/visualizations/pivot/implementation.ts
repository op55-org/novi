import { NoviError } from "@novi/core";
import { requireColumn } from "../../charts/common.ts";
import { columnNamed, isAdditive, isDimension, isMeasure } from "../../columns.ts";
import type { PivotDrawing, VisualizationImplementation } from "../../contracts.ts";
import {
  type CommonSettings,
  columnsSection,
  columnTitle,
  readCommon,
  SettingsReader,
  titleSection,
} from "../../settings.ts";
import { statsOf } from "../../stats.ts";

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
          {
            kind: "toggle",
            key: "totals",
            label: "Totals",
            help: "Only for values that add up, such as sums and counts.",
          },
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

  build({ result, fields, settings, context }): PivotDrawing {
    const rows = requireColumn(result.columns, settings.rows, "a grouping for the rows");
    const pivot = requireColumn(result.columns, settings.pivot, "a grouping for the columns");
    if (settings.measures.length === 0) {
      throw new NoviError(
        "unsupported",
        "A pivot table needs a number for its cells. Choose one in its settings.",
      );
    }
    return {
      kind: "pivot",
      rows: rows.name,
      pivot: pivot.name,
      measures: settings.measures.map((name) => ({
        column: name,
        title: columnTitle(result.columns, settings.columns, name),
      })),
      totals: settings.totals,
      fields,
      timeZone: result.timeZone,
      locale: context.locale,
      truncated: result.truncated,
    };
  },
};
