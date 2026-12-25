import { SERIES_SETTINGS_KEY } from "@novi/core";
import { type ChartConfig, type ColumnInput, encodedCategory, sankey, table } from "herceg";
import { displayOf, type FieldRule } from "herceg/fields";
import { layoutAmounts } from "../../charts/amounts.ts";
import {
  baseOptions,
  categoryValues,
  requireColumn,
  valueNames,
  withSeriesTitles,
} from "../../charts/common.ts";
import {
  defaultMeasure,
  isNameGrouping,
  isPartMeasure,
  requireAdditive,
} from "../../charts/parts.ts";
import { colorScale, emptyColor } from "../../colors.ts";
import type { ChartDrawing, SeriesInfo, VisualizationImplementation } from "../../contracts.ts";
import { IssueList, keptRows, rowsMeeting } from "../../issues.ts";
import { recordByName } from "../../records.ts";
import {
  type CommonSettings,
  columnsSection,
  readCommon,
  readSeriesSettings,
  type SeriesSettings,
  SettingsReader,
  seriesSection,
  titleSection,
} from "../../settings.ts";
import { EMPTY, type HercegTable } from "../../table.ts";

/**
 * The key of the empty group among the flows' ends: where a flow goes to
 * no value, a node of its own, apart from the empty node flows start from,
 * so the two never make a flow back to where it came from.
 */
const EMPTY_TARGET = `${EMPTY}→`;

export interface SankeySettings extends CommonSettings {
  source: string | null;
  target: string | null;
  value: string | null;
  labels: boolean;
  /** Each node's name and color, by its value. */
  seriesSettings: Record<string, SeriesSettings>;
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
            // The nodes are the values of both ends: what is set for each goes with them.
            owns: [SERIES_SETTINGS_KEY],
          },
          {
            kind: "column",
            key: "target",
            label: "To",
            accepts: { role: "dimension", families: ["string", "boolean"] },
            min: 1,
            max: 1,
            owns: [SERIES_SETTINGS_KEY],
            apartFrom: ["source"],
          },
          {
            kind: "column",
            key: "value",
            label: "Width",
            accepts: { role: "measure", families: ["number"], additive: true },
            min: 1,
            max: 1,
          },
          { kind: "toggle", key: "labels", label: "Names and values" },
        ],
      },
      seriesSection(),
      titleSection(),
      columnsSection(),
    ],
  },

  resolve(columns, _stats, stored) {
    const reader = new SettingsReader(columns, stored, implementation.panel);
    const names = columns.filter(isNameGrouping);
    const source = reader.column(
      "source",
      isNameGrouping,
      (free) => names.find(free)?.name ?? null,
    );
    const target = reader.column(
      "target",
      isNameGrouping,
      (free) => names.find(free)?.name ?? null,
    );
    const value = reader.column("value", isPartMeasure, () => defaultMeasure(columns));
    return {
      settings: {
        ...readCommon(reader),
        source,
        target,
        value,
        labels: reader.boolean("labels", true),
        seriesSettings: readSeriesSettings(reader),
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
    requireAdditive(value);
    // A flow needs a width above zero; one back to where it came from (a
    // cycle, or a flow from a node to itself) cannot be laid out.
    const issues = new IssueList(input);
    const kept = rowsMeeting(input.table, [{ column: value.name, need: "positive" }], issues);
    const ends = withEmptyTarget(input.table, source.name, target.name, value.name);
    leaveOutCycles(ends, source.name, target.name, kept, issues);
    const rows = keptRows(ends, kept, [source.name, target.name, value.name]);
    // Nodes are named and colored by value, as series are elsewhere:
    // sources' names first, as Herceg reads them, then targets'.
    const keys = [
      ...new Set([...categoryValues(rows, source.name), ...categoryValues(rows, target.name)]),
    ];
    const overrides = recordByName<string>();
    const titles = recordByName<string>();
    for (const key of keys) {
      const own = settings.seriesSettings[key];
      if (own?.color) overrides[key] = own.color;
      if (own?.title) titles[key] = own.title;
    }
    const scale = colorScale(keys, input.context.theme, overrides);
    // The empty target is the empty group too: neutral, as the empty source is.
    if (keys.includes(EMPTY_TARGET) && overrides[EMPTY_TARGET] === undefined) {
      scale.map[EMPTY_TARGET] = emptyColor(input.context.theme);
    }
    const fields = withSeriesTitles(
      withSeriesTitles(emptyTargetNamed(input.fields, target.name), source.name, titles),
      target.name,
      titles,
    );
    const approximate = layoutAmounts(input, issues, rows, value, fields, [
      [source.name],
      [target.name],
      [source.name, target.name],
    ]);
    const sources = new Set(categoryValues(rows, source.name));
    const nameFrom = valueNames(fields, source.name);
    const nameTo = valueNames(fields, target.name);
    const series: SeriesInfo[] = keys.map((key) => ({
      key,
      label: sources.has(key) ? nameFrom(key) : nameTo(key),
      color: scale.map[key] ?? "",
    }));
    const options: ChartConfig = {
      ...baseOptions(input, settings),
      fields: [...fields, ...approximate],
      scales: { color: scale },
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
      series,
      marks: {
        sankey: {
          table: rows,
          dimensions: [source.name, target.name],
          measures: [value.name],
          // A node stands for the flows in and out of it, which no grouping
          // says (Herceg gives it no groups, a flow its two ends): a click
          // on it names nothing, even where it has one flow.
          click: (target) => ((target.provenance?.groups.length ?? 0) === 0 ? [] : undefined),
        },
      },
      truncated: result.truncated,
      issues: issues.issues,
    };
  },
};

/** The flows' ends and widths, the target's empty group keyed apart (`EMPTY_TARGET`). */
function withEmptyTarget(
  source: HercegTable,
  from: string,
  to: string,
  width: string,
): HercegTable {
  const { codes, dictionary } = source.categories(to);
  if (!dictionary.includes(EMPTY)) return source;
  const own = source.categories(from);
  const columns: Record<string, ColumnInput> = {
    [from]: encodedCategory(Int32Array.from(own.codes), [...own.dictionary]),
    [to]: encodedCategory(
      Int32Array.from(codes),
      dictionary.map((label) => (label === EMPTY ? EMPTY_TARGET : label)),
    ),
    [width]: Float64Array.from(source.numbers(width)),
  };
  return table(columns, { origin: source });
}

/** The rules with the target's empty group written as the column writes its own. */
function emptyTargetNamed(rules: FieldRule[], to: string): FieldRule[] {
  const text = displayOf(rules, { field: to, kind: "category" }).text(EMPTY);
  return withSeriesTitles(rules, to, { [EMPTY_TARGET]: text });
}

/**
 * Leaves out, in row order, each flow that would close a cycle (one from a
 * node to itself included), as Herceg leaves them out of the layout, and
 * counts them: the flows drawn then form no cycle.
 */
function leaveOutCycles(
  source: HercegTable,
  from: string,
  to: string,
  kept: Uint8Array,
  issues: IssueList,
): void {
  const next = new Map<string, Set<string>>();
  const reaches = (start: string, goal: string): boolean => {
    const seen = new Set<string>([start]);
    const queue = [start];
    for (let node = queue.pop(); node !== undefined; node = queue.pop()) {
      if (node === goal) return true;
      for (const after of next.get(node) ?? []) {
        if (!seen.has(after)) {
          seen.add(after);
          queue.push(after);
        }
      }
    }
    return false;
  };
  let left = 0;
  for (let row = 0; row < source.length; row++) {
    if (!kept[row]) continue;
    const a = String(source.value(from, row));
    const b = String(source.value(to, row));
    if (a === b || reaches(b, a)) {
      kept[row] = 0;
      left++;
      continue;
    }
    let ends = next.get(a);
    if (ends === undefined) {
      ends = new Set();
      next.set(a, ends);
    }
    ends.add(b);
  }
  issues.add("cycle", to, left);
}
