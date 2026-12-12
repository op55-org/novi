import { displayOf } from "herceg/fields";
import { niceCeil, requireColumn } from "../../charts/common.ts";
import {
  chosenText,
  numberAt,
  readSingle,
  type SingleSettings,
  shareText,
  singleControls,
  writeValue,
} from "../../charts/single.ts";
import type { StoredSettings, TileDrawing, VisualizationImplementation } from "../../contracts.ts";
import { compareDigits, digitsOf, ratio } from "../../exact.ts";
import { fieldKind } from "../../fields.ts";
import { beyondFirst, IssueList } from "../../issues.ts";
import { SettingsReader, titleSection } from "../../settings.ts";
import { statsOf } from "../../stats.ts";
import { paletteColor } from "../../theme.ts";
import { spanOf } from "../../variations.ts";

/** A number against a goal: how far along, as a bar and a share. */
export interface ProgressSettings extends SingleSettings {
  goal: number;
  /** Whether the goal was chosen from the value because none was set: the panel asks for one. */
  goalIsDefault: boolean;
}

export const implementation: VisualizationImplementation<ProgressSettings> = {
  panel: {
    sections: [
      {
        title: "Progress",
        controls: [
          ...singleControls(),
          { kind: "number", key: "goal", label: "Goal", required: true },
        ],
      },
      titleSection(),
    ],
  },

  resolve(columns, stats, stored) {
    const reader = new SettingsReader(columns, stored, implementation.panel);
    const single = readSingle(reader, columns);
    const max = single.value === null ? null : statsOf(stats, single.value).max;
    const storedGoal = reader.number("goal", null);
    const goal =
      storedGoal !== null && storedGoal > 0
        ? storedGoal
        : niceCeil(typeof max === "number" ? max * 1.1 : 1);
    if (storedGoal !== null && storedGoal <= 0) {
      reader.issues.push({
        key: "goal",
        message: "A goal must be above zero; one was chosen from the value.",
      });
    }
    return {
      settings: { ...single, goal, goalIsDefault: storedGoal === null || storedGoal <= 0 },
      issues: reader.issues,
    };
  },

  variations(columns, stats): StoredSettings[] {
    // A goal past the value, short of it, and none a goal can be.
    const value = columns.find((column) => column.role === "measure")?.name;
    const { high, mid } = spanOf(stats, value) ?? { high: 1, mid: 0.5 };
    return [{ goal: high * 2 + 1 }, { goal: mid > 0 ? mid : 1 }, { goal: 0 }, { goal: -1 }];
  },

  build(input): TileDrawing {
    const { result, table, fields, settings, context } = input;
    const column = requireColumn(result.columns, settings.value, "a number to show");
    const value = numberAt(table, column.name, 0);
    const written = writeValue(input, fields, column, value);
    const goal = digitsOf(settings.goal);
    const below = value !== null && goal !== undefined && compareDigits(written.digits, goal) < 0;
    const portion =
      value === null || !Number.isFinite(value) || goal === undefined
        ? null
        : ratio(written.digits, goal);
    // A share one digit short of the goal can round to one in a double.
    const share = below && portion === 1 ? 1 - Number.EPSILON / 2 : portion;
    // A tile shows the first row: the others are counted.
    const issues = new IssueList(input);
    beyondFirst(issues, column.name, result.rowCount);
    const goalText = displayOf(
      fields,
      { field: column.name, kind: fieldKind(column) },
      {
        locale: context.locale,
        timeZone: result.timeZone,
      },
    ).format(settings.goal);
    return {
      kind: "tile",
      tile: {
        type: "progress",
        label: settings.label,
        value,
        text: chosenText(written, settings.compact, context.width),
        goal: settings.goal,
        goalText,
        share,
        shareText: share === null ? "–" : shareText(share, context.locale),
        // Past the goal, the palette's viridian; short of it, the accent.
        color: paletteColor(share !== null && share >= 1 ? 2 : 0, context.theme),
      },
      source: table.length > 0 ? { row: 0, column: column.name } : null,
      truncated: result.truncated,
      issues: issues.issues,
    };
  },
};
