import { NoviError, SERIES_SETTINGS_KEY } from "@novi/core";
import { type ChartConfig, type ChartMark, funnel, sunburst, treemap } from "herceg";
import { colorScale } from "../colors.ts";
import { isAdditive, isMeasure, isNumber, type VizColumn } from "../columns.ts";
import type {
  BuildInput,
  ChartDrawing,
  Resolved,
  SeriesInfo,
  StoredSettings,
} from "../contracts.ts";
import { IssueList } from "../issues.ts";
import type { SettingsPanel } from "../panel.ts";
import { recordByName } from "../records.ts";
import {
  type CommonSettings,
  columnsSection,
  readCommon,
  readSeriesSettings,
  type SeriesSettings,
  SettingsReader,
  seriesSection,
  titleSection,
} from "../settings.ts";
import type { ResultStats } from "../stats.ts";
import { ONE_ROW_PER_STEP } from "../suitability.ts";
import { EMPTY, type HercegTable } from "../table.ts";
import { paletteColor } from "../theme.ts";
import { layoutAmounts, partsOf, summedRows, sumsNeedDigits } from "./amounts.ts";
import {
  baseOptions,
  categoryValues,
  requireColumn,
  valueNames,
  withSeriesTitles,
} from "./common.ts";
import {
  defaultMeasure,
  isNameGrouping,
  isPartMeasure,
  nameGroupings,
  partRows,
  requireAdditive,
} from "./parts.ts";

/**
 * Funnels, treemaps, and sunbursts: groupings of names (one for a funnel,
 * nested ones for trees) sized by a measure.
 */
export type HierarchyKind = "funnel" | "treemap" | "sunburst";

export interface HierarchySettings extends CommonSettings {
  /** The groupings, outermost first. */
  path: string[];
  value: string | null;
  labels: boolean;
  /** Funnel: stages in the results' order, or largest first. */
  sort: "input" | "value";
  seriesSettings: Record<string, SeriesSettings>;
}

const LEVELS: Record<HierarchyKind, { min: number; max: number }> = {
  funnel: { min: 1, max: 1 },
  treemap: { min: 1, max: 2 },
  sunburst: { min: 1, max: 3 },
};

export function hierarchyPanel(kind: HierarchyKind): SettingsPanel {
  const levels = LEVELS[kind];
  return {
    sections: [
      {
        title: "Data",
        controls: [
          {
            kind: "column",
            key: "path",
            label: kind === "funnel" ? "Steps" : "Groups, outermost first",
            accepts: { role: "dimension", families: ["string", "boolean"] },
            min: levels.min,
            max: levels.max,
            // The outermost grouping's values are what is colored and named:
            // a funnel's steps, a tree's outermost groups.
            owns: [SERIES_SETTINGS_KEY],
          },
          {
            kind: "column",
            key: "value",
            label: "Sized by",
            // A funnel compares its steps and adds none up, but Herceg sums
            // the rows of one step; a tree's groups are sums.
            accepts: {
              role: "measure",
              families: ["number"],
              ...(kind === "funnel" ? { summedAt: "path" } : { additive: true }),
            },
            min: 1,
            max: 1,
          },
        ],
      },
      {
        title: "Display",
        controls: [
          {
            kind: "toggle",
            key: "labels",
            label: kind === "funnel" ? "Values and shares" : "Names",
          },
          ...(kind === "funnel"
            ? [
                {
                  kind: "choice" as const,
                  key: "sort",
                  label: "Order",
                  options: [
                    { value: "input", label: "As in the results" },
                    { value: "value", label: "Largest first" },
                  ],
                },
              ]
            : []),
        ],
      },
      seriesSection(),
      titleSection(),
      columnsSection(),
    ],
  };
}

export function resolveHierarchy(
  kind: HierarchyKind,
  columns: readonly VizColumn[],
  stats: ResultStats,
  stored: StoredSettings,
): Resolved<HierarchySettings> {
  const reader = new SettingsReader(columns, stored, hierarchyPanel(kind));
  const levels = LEVELS[kind];
  const path = reader.columnList(
    "path",
    isNameGrouping,
    () => nameGroupings(columns, stats, levels.max),
    levels.min,
    levels.max,
  );
  // A funnel compares its steps with the first and adds none up: any
  // measure, those that add up first.
  const value =
    kind === "funnel"
      ? reader.column(
          "value",
          isStepMeasure,
          () => defaultMeasure(columns) ?? columns.find(isStepMeasure)?.name ?? null,
        )
      : reader.column("value", isPartMeasure, () => defaultMeasure(columns));
  return {
    settings: {
      ...readCommon(reader),
      path,
      value,
      labels: reader.boolean("labels", true),
      sort: reader.choice("sort", ["input", "value"] as const, "input"),
      seriesSettings: readSeriesSettings(reader),
    },
    issues: reader.issues,
  };
}

export function buildHierarchy(
  kind: HierarchyKind,
  input: BuildInput<HierarchySettings>,
): ChartDrawing {
  const { result, settings, context } = input;
  const levels = settings.path.map((name) =>
    requireColumn(result.columns, name, "a grouping of names"),
  );
  if (levels.length === 0) requireColumn(result.columns, null, "a grouping of names");
  const measure = requireColumn(result.columns, settings.value, "a number to size the parts");
  const names = levels.map((column) => column.name);
  if (kind !== "funnel") requireAdditive(measure);
  else if (!isAdditive(measure) && repeats(input.table, names[0] ?? "")) {
    // Herceg adds up a step's rows, which a measure that does not add up may not be.
    throw new NoviError("unsupported", ONE_ROW_PER_STEP);
  }
  // A missing grouping is the empty group, at any level; a missing or
  // negative amount has no size, and is counted.
  const issues = new IssueList(input);
  const rows = partRows(input.table, names, measure.name, issues);
  const top = names[0] ?? "";

  // Colors follow the outermost grouping's values, as series do elsewhere.
  // A funnel's steps are one measure: each takes the chart's accent (the
  // empty step its neutral color) unless a person colors it.
  const keys = categoryValues(rows, top);
  const overrides = recordByName<string>();
  const titles = recordByName<string>();
  for (const key of keys) {
    const own = settings.seriesSettings[key];
    if (own?.color) overrides[key] = own.color;
    if (own?.title) titles[key] = own.title;
  }
  const scale = colorScale(keys, context.theme, overrides);
  if (kind === "funnel") {
    for (const key of keys) {
      if (key !== EMPTY && overrides[key] === undefined) {
        scale.map[key] = paletteColor(0, context.theme);
      }
    }
  }
  const fields = withSeriesTitles(input.fields, top, titles);
  const name = valueNames(fields, top);
  const series: SeriesInfo[] = keys.map((key) => ({
    key,
    label: name(key),
    color: scale.map[key] ?? "",
  }));

  const parts = names.length === 1 ? partsOf(input, rows, names, measure.name) : [];
  const reduced =
    names.length === 1 &&
    sumsNeedDigits(input, rows, measure, fields, parts, { whole: kind !== "funnel" })
      ? summedRows(input, rows, names, measure, fields, {
          parts,
          shares: kind !== "funnel" ? "whole" : settings.sort === "value" ? "largest" : "first",
        })
      : undefined;
  const data = reduced?.table ?? rows;
  // A tree says the whole of its parts; a funnel adds none of its steps up.
  const approximate = layoutAmounts(
    input,
    issues,
    rows,
    measure,
    fields,
    names.map((_, i) => names.slice(0, i + 1)),
    kind === "funnel" ? undefined : data.numbers(measure.name),
  );
  const tooltip = reduced ? { tooltip: reduced.tooltip } : {};
  let mark: ChartMark;
  if (kind === "funnel") {
    mark = funnel(data, {
      ...tooltip,
      id: "funnel",
      category: top,
      value: measure.name,
      color: top,
      labels: settings.labels,
      sort: settings.sort,
    });
  } else if (kind === "treemap") {
    mark = treemap(data, {
      ...tooltip,
      id: "treemap",
      path: names,
      value: measure.name,
      labels: settings.labels,
    });
  } else {
    mark = sunburst(data, {
      ...tooltip,
      id: "sunburst",
      path: names,
      value: measure.name,
      labels: settings.labels,
    });
  }
  const options: ChartConfig = {
    ...baseOptions(input, settings),
    fields: [...(reduced?.fields ?? fields), ...approximate],
    marks: [mark],
    scales: { color: scale },
    // Funnels name their stages; trees name their groups in place.
    legend: false,
  };
  return {
    kind: "chart",
    options,
    series,
    marks: {
      [kind]: {
        table: data,
        members: reduced?.members,
        dimensions: names,
        measures: [measure.name],
      },
    },
    truncated: result.truncated,
    issues: issues.issues,
  };
}

/** A number a funnel's steps are measured by: any measure. */
const isStepMeasure = (column: VizColumn): boolean => isMeasure(column) && isNumber(column);

/** Whether some value of a category field is on more than one row. */
function repeats(table: HercegTable, field: string): boolean {
  const { codes } = table.categories(field);
  const seen = new Set<number>();
  for (const code of codes) {
    if (seen.has(code)) return true;
    seen.add(code);
  }
  return false;
}
