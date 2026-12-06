import { type ChartConfig, type ColumnInput, gauge, table } from "herceg";
import { passes } from "../../charts/bounds.ts";
import { baseOptions, niceCeil, requireColumn } from "../../charts/common.ts";
import {
  numberAt,
  readSingle,
  type SingleSettings,
  singleControls,
  withLabel,
} from "../../charts/single.ts";
import { isColor } from "../../colors.ts";
import type { ChartDrawing, StoredSettings, VisualizationImplementation } from "../../contracts.ts";
import { beyondFirst, IssueList } from "../../issues.ts";
import { SettingsReader, titleSection } from "../../settings.ts";
import { statsOf } from "../../stats.ts";
import { spanOf } from "../../variations.ts";

/** A number on a dial from a least to a greatest value, with colored bands. */
export interface GaugeSettings extends SingleSettings {
  min: number;
  max: number;
  /** Bands of the dial by their upper ends; none draws the column's thresholds, if any. */
  bands: { to: number; color?: string }[];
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
    const reader = new SettingsReader(columns, stored);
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
    const bands: GaugeSettings["bands"] = [];
    const storedBands = stored.bands;
    if (Array.isArray(storedBands)) {
      let previous = min;
      for (const band of storedBands) {
        if (band === null || typeof band !== "object" || Array.isArray(band)) continue;
        const to = band.to;
        if (typeof to !== "number" || !Number.isFinite(to) || to <= previous) continue;
        bands.push(
          isColor(band.color)
            ? { to: Math.min(to, max), color: band.color }
            : { to: Math.min(to, max) },
        );
        previous = to;
        if (to >= max) break;
      }
    }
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
    const columns: Record<string, ColumnInput> = {
      [column.name]: new Float64Array([value ?? Number.NaN]),
    };
    const one = table(columns);
    const fields = withLabel(input.fields, column.name, settings.label);
    // A dial shows the first row: the others are counted.
    const issues = new IssueList(input);
    beyondFirst(issues, column.name, result.rowCount);
    // A value past the dial's ends fills it to that end, written as it is: cut off.
    if (value !== null && passes(value, value, [settings.min, settings.max])) {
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
      marks: { gauge: { table: one, dimensions: [], measures: [column.name] } },
      truncated: result.truncated,
      issues: issues.issues,
    };
  },
};
