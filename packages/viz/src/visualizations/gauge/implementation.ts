import type { Json } from "@novi/core";
import { type ChartConfig, type ColumnInput, gauge, table } from "herceg";
import { baseOptions, niceCeil, requireColumn } from "../../charts/common.ts";
import {
  numberAt,
  readSingle,
  type SingleSettings,
  singleControls,
  withLabel,
} from "../../charts/single.ts";
import { isColor } from "../../colors.ts";
import { rowDimensions } from "../../columns.ts";
import type {
  ChartDrawing,
  SettingIssue,
  StoredSettings,
  VisualizationImplementation,
} from "../../contracts.ts";
import { amountsOf, compareDigits, digitsOf } from "../../exact.ts";
import { beyondFirst, IssueList, rowsOf } from "../../issues.ts";
import { SettingsReader, titleSection } from "../../settings.ts";
import { statsOf } from "../../stats.ts";
import { spanOf } from "../../variations.ts";

/** A number on a dial from a least to a greatest value, with colored bands. */
export interface GaugeSettings extends SingleSettings {
  min: number;
  max: number;
  /**
   * Bands of the dial by their upper ends, in order; none draws the
   * column's thresholds, if any. A band covers from the end of the band
   * below it (the dial's start for the first) to its own end.
   */
  bands: Band[];
}

interface Band {
  to: number;
  color?: string;
}

export const implementation: VisualizationImplementation<GaugeSettings> = {
  panel: {
    sections: [
      {
        title: "Gauge",
        controls: [
          ...singleControls().filter((control) => control.key !== "compact"),
          { kind: "number", key: "min", label: "Dial starts at" },
          { kind: "number", key: "max", label: "Dial ends at" },
          { kind: "bands", key: "bands", label: "Bands" },
        ],
      },
      titleSection(),
    ],
  },

  resolve(columns, stats, stored) {
    const reader = new SettingsReader(columns, stored, implementation.panel);
    const single = readSingle(reader, columns);
    const extent = single.value === null ? null : statsOf(stats, single.value);
    const low = typeof extent?.min === "number" ? extent.min : 0;
    const high = typeof extent?.max === "number" ? extent.max : 1;
    const min = reader.number("min", Math.min(0, low)) ?? 0;
    let max = reader.number("max", niceCeil(Math.max(high, min + 1) * 1.2)) ?? 1;
    if (max <= min) {
      reader.issues.push({
        key: "max",
        message: "The dial must end above where it starts; its end was chosen from the value.",
      });
      max = niceCeil(Math.max(high, min + 1) * 1.2);
    }
    const bands = readBands(stored.bands, min, max, reader.issues);
    return { settings: { ...single, min, max, bands }, issues: reader.issues };
  },

  variations(columns, stats): StoredSettings[] {
    // A dial that ends inside the values, starts past them, both, and ends
    // that do not rise; bands to its end.
    const value = columns.find((column) => column.role === "measure")?.name;
    const { high, mid } = spanOf(stats, value) ?? { high: 1, mid: 0.5 };
    return [
      { max: mid },
      { min: high + Math.abs(high) + 1 },
      { min: 0, max: mid },
      { min: high, max: 0 },
      { bands: [{ to: mid }, { to: high * 2 + 1, color: "#e0464f" }] },
    ];
  },

  build(input): ChartDrawing {
    const { result, table: source, settings } = input;
    const column = requireColumn(result.columns, settings.value, "a number to show");
    // The gauge shows its field's last value: give it the first row's, as the number does.
    const value = numberAt(source, column.name, 0);
    // The dial's one row is the result's first, with every grouping that
    // makes it its own, so a click on it stands for that row.
    const groupings = rowDimensions(result.columns).filter((name) => name !== column.name);
    // Of no rows, none: Herceg draws the dial empty.
    const none: Record<string, ColumnInput> = { [column.name]: new Float64Array(0) };
    const one = source.length > 0 ? rowsOf(source, [0], [...groupings, column.name]) : table(none);
    const fields = withLabel(input.fields, column.name, settings.label);
    // A dial shows the first row: the others are counted.
    const issues = new IssueList(input);
    beyondFirst(issues, column.name, result.rowCount);
    // A value past the dial's ends fills it to that end, written as it is: cut off.
    const actual =
      value === null || !Number.isFinite(value) ? undefined : amountsOf(result, column.name)(value);
    const low = digitsOf(settings.min);
    const high = digitsOf(settings.max);
    if (
      (value !== null && !Number.isFinite(value)) ||
      (actual !== undefined &&
        ((low !== undefined && compareDigits(actual, low) < 0) ||
          (high !== undefined && compareDigits(actual, high) > 0)))
    ) {
      issues.add("cut-off", column.name, 1, { ends: "dial" });
    }
    const options: ChartConfig = {
      ...baseOptions(input, settings),
      fields,
      legend: false,
      marks: [
        gauge(one, {
          id: "gauge",
          value: column.name,
          min: settings.min,
          max: settings.max,
          ...(settings.bands.length > 0 ? { bands: settings.bands } : {}),
        }),
      ],
    };
    return {
      kind: "chart",
      options,
      series: [],
      marks: {
        gauge: {
          table: one,
          dimensions: source.length > 0 ? groupings : [],
          measures: [column.name],
          rowOf: () => (one.length > 0 ? 0 : undefined),
        },
      },
      truncated: result.truncated,
      issues: issues.issues,
    };
  },
};

/**
 * The bands a dial draws, from those stored. Each band is known by its
 * end, so bands stored out of order are put in order: that changes
 * nothing a band covers. A band reaching past the dial's end is drawn to
 * it. What cannot be drawn as stored is said in `issues`: bands that cover
 * no part of the dial (with no end, ending at or below its start or where
 * another ends, or starting past its end), and colors that cannot be used,
 * whose bands take their automatic colors.
 */
function readBands(
  stored: Json | undefined,
  min: number,
  max: number,
  issues: SettingIssue[],
): Band[] {
  if (stored === undefined || stored === null) return [];
  if (!Array.isArray(stored)) {
    issues.push({
      key: "bands",
      reason: "invalid",
      message: "A saved setting could not be used.",
      shown: [],
    });
    return [];
  }
  let unused = 0;
  let uncolored = 0;
  const ends: { to: number; color: Json | undefined }[] = [];
  for (const band of stored) {
    const to =
      band !== null && typeof band === "object" && !Array.isArray(band) ? band.to : undefined;
    if (typeof to !== "number" || !Number.isFinite(to)) unused++;
    else ends.push({ to, color: (band as Readonly<Record<string, Json>>).color });
  }
  ends.sort((a, b) => a.to - b.to);
  const bands: Band[] = [];
  let previous = min;
  for (const { to, color } of ends) {
    if (to <= previous || previous >= max) {
      unused++;
      continue;
    }
    const usable = color === undefined || color === null || isColor(color);
    if (!usable) uncolored++;
    bands.push(
      usable && typeof color === "string"
        ? { to: Math.min(to, max), color }
        : { to: Math.min(to, max) },
    );
    previous = to;
  }
  if (unused > 0) {
    issues.push({
      key: "bands",
      message:
        "{setting} could not be used as saved; {count} bands cover no part of the dial and are not shown.",
      values: { count: unused },
    });
  }
  if (uncolored > 0) {
    issues.push({
      key: "bands",
      message:
        "{setting} could not be used as saved; {count} bands' colors cannot be used, and the automatic ones are shown.",
      values: { count: uncolored },
    });
  }
  return bands;
}
