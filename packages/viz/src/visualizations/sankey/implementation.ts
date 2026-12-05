import { type ChartConfig, sankey } from "herceg";
import { baseOptions, requireColumn } from "../../charts/common.ts";
import { drawableRows, isNameGrouping, leftOutNote } from "../../charts/parts.ts";
import { isMeasure } from "../../columns.ts";
import type { ChartDrawing, VisualizationImplementation } from "../../contracts.ts";
import {
  type CommonSettings,
  columnsSection,
  readCommon,
  SettingsReader,
  titleSection,
} from "../../settings.ts";

export interface SankeySettings extends CommonSettings {
  source: string | null;
  target: string | null;
  value: string | null;
  labels: boolean;
}

export const implementation: VisualizationImplementation<SankeySettings> = {
  panel: {
    sections: [
      {
        title: "Data",
        controls: [
          {
            kind: "column",
            key: "source",
            label: "From",
            accepts: { role: "dimension", families: ["string", "boolean"] },
            min: 1,
            max: 1,
          },
          {
            kind: "column",
            key: "target",
            label: "To",
            accepts: { role: "dimension", families: ["string", "boolean"] },
            min: 1,
            max: 1,
          },
          {
            kind: "column",
            key: "value",
            label: "Width",
            accepts: { role: "measure", families: ["number"] },
            min: 1,
            max: 1,
          },
          { kind: "toggle", key: "labels", label: "Names and values" },
        ],
      },
      titleSection(),
      columnsSection(),
    ],
  },

  resolve(columns, _stats, stored) {
    const reader = new SettingsReader(columns, stored);
    const names = columns.filter(isNameGrouping);
    const source = reader.column("source", isNameGrouping, () => names[0]?.name ?? null);
    const target = reader.column(
      "target",
      (column) => isNameGrouping(column) && column.name !== source,
      () => names.find((column) => column.name !== source)?.name ?? null,
    );
    const value = reader.column("value", isMeasure, () => columns.find(isMeasure)?.name ?? null);
    return {
      settings: {
        ...readCommon(reader),
        source,
        target,
        value,
        labels: reader.boolean("labels", true),
      },
      issues: reader.issues,
    };
  },

  build(input): ChartDrawing {
    const { result, settings } = input;
    const source = requireColumn(
      result.columns,
      settings.source,
      "a grouping the flows start from",
    );
    const target = requireColumn(result.columns, settings.target, "a grouping the flows go to");
    const value = requireColumn(result.columns, settings.value, "a number for the flows' widths");
    const { table: rows, left } = drawableRows(input.table, [source.name, target.name], value.name);
    const options: ChartConfig = {
      ...baseOptions(input, settings, { notes: leftOutNote(left) }),
      legend: false,
      marks: [
        sankey(rows, {
          id: "sankey",
          source: source.name,
          target: target.name,
          value: value.name,
          labels: settings.labels,
        }),
      ],
    };
    return {
      kind: "chart",
      options,
      series: [],
      marks: {
        sankey: { table: rows, dimensions: [source.name, target.name], measures: [value.name] },
      },
      truncated: result.truncated,
    };
  },
};
