import {
  baseOptions,
  type CommonSettings,
  family,
  fit,
  IssueList,
  isNumber,
  misfit,
  readCommon,
  rowsMeeting,
  SettingsReader,
  titleSection,
  type VisualizationDefinition,
  type VisualizationImplementation,
  type VizColumn,
} from "@novi/viz";
import { point } from "herceg";

/** A chart of one's own: a dot for each name, as high as its number. */

interface DotSettings extends CommonSettings {
  label: string | null;
  value: string | null;
}

const isName = (column: VizColumn) => family(column) === "string";

const implementation: VisualizationImplementation<DotSettings> = {
  panel: { sections: [titleSection()] },
  resolve(columns, _stats, stored) {
    const reader = new SettingsReader(columns, stored);
    const settings: DotSettings = {
      ...readCommon(reader),
      label: reader.column("label", isName, () => columns.find(isName)?.name ?? null),
      value: reader.column("value", isNumber, () => columns.find(isNumber)?.name ?? null),
    };
    return { settings, issues: reader.issues };
  },
  build(input) {
    const { settings, table, result } = input;
    const x = settings.label ?? "";
    const y = settings.value ?? "";
    const issues = new IssueList(input);
    rowsMeeting(table, [{ column: y, need: "value" }], issues);
    return {
      kind: "chart",
      options: { ...baseOptions(input, settings), marks: [point(table, { id: "dots", x, y })] },
      series: [],
      marks: { dots: { table, dimensions: [x], measures: [y] } },
      issues: issues.issues,
      truncated: result.truncated,
    };
  },
};

export const dotPlot: VisualizationDefinition = {
  id: "dot-plot",
  name: "Dot plot",
  icon: [["circle", { cx: "12", cy: "12", r: "3" }]],
  group: { id: "own", label: "Ours" },
  skeleton: "bars",
  suitability: (columns) =>
    columns.some(isName) && columns.some(isNumber)
      ? fit(0.2)
      : misfit("Needs a grouping of names and a number for the dots."),
  load: async () => implementation as VisualizationImplementation,
};
