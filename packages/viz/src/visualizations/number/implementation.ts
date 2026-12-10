import { requireColumn } from "../../charts/common.ts";
import {
  chosenText,
  numberAt,
  readSingle,
  type SingleSettings,
  singleControls,
  writeValue,
} from "../../charts/single.ts";
import type { TileDrawing, VisualizationImplementation } from "../../contracts.ts";
import { beyondFirst, IssueList } from "../../issues.ts";
import { SettingsReader, titleSection } from "../../settings.ts";

/** One number: a column's value in the first row, written as its display writes it. */
export const implementation: VisualizationImplementation<SingleSettings> = {
  panel: { sections: [{ title: "Number", controls: singleControls() }, titleSection()] },
  resolve(columns, _stats, stored) {
    const reader = new SettingsReader(columns, stored, implementation.panel);
    return { settings: readSingle(reader, columns), issues: reader.issues };
  },
  build(input): TileDrawing {
    const { result, table, fields, settings, context } = input;
    const column = requireColumn(result.columns, settings.value, "a number to show");
    const value = numberAt(table, column.name, 0);
    const written = writeValue(input, fields, column, value);
    // A tile shows the first row: the others are counted.
    const issues = new IssueList(input);
    beyondFirst(issues, column.name, result.rowCount);
    return {
      kind: "tile",
      tile: {
        type: "number",
        label: settings.label,
        value,
        text: chosenText(written, settings.compact, context.width),
        compact: written.compact,
      },
      source: table.length > 0 ? { row: 0, column: column.name } : null,
      truncated: result.truncated,
      issues: issues.issues,
    };
  },
};
