import {
  baseOptions,
  type CommonSettings,
  family,
  IssueList,
  isNumber,
  readCommon,
  rowsMeeting,
  type SettingsPanel,
  SettingsReader,
  titleSection,
  type VisualizationImplementation,
} from "@novi/viz";
import { point } from "herceg";

/** The dot plot's settings: the common ones, the columns it draws, and the dots' size. */
interface DotSettings extends CommonSettings {
  label: string | null;
  value: string | null;
  large: boolean;
}

const panel: SettingsPanel = {
  sections: [
    {
      title: "Data",
      controls: [
        {
          kind: "column",
          key: "label",
          label: "Names",
          accepts: { families: ["string"] },
          min: 1,
          max: 1,
        },
        {
          kind: "column",
          key: "value",
          label: "Number",
          accepts: { role: "measure", families: ["number"] },
          min: 1,
          max: 1,
        },
      ],
    },
    { title: "Display", controls: [{ kind: "toggle", key: "large", label: "Large dots" }] },
    titleSection(),
  ],
};

export const implementation: VisualizationImplementation<DotSettings> = {
  panel,
  resolve(columns, _stats, stored) {
    const reader = new SettingsReader(columns, stored);
    const names = columns.find((column) => family(column) === "string");
    const number = columns.find((column) => column.role === "measure" && isNumber(column));
    const settings: DotSettings = {
      ...readCommon(reader),
      label: reader.column(
        "label",
        (column) => family(column) === "string",
        () => names?.name ?? null,
      ),
      value: reader.column(
        "value",
        (column) => column.role === "measure" && isNumber(column),
        () => number?.name ?? null,
      ),
      large: reader.boolean("large", false),
    };
    return { settings, issues: reader.issues };
  },
  build(input) {
    const { settings, table } = input;
    const x = settings.label ?? "";
    const y = settings.value ?? "";
    // Herceg leaves out a dot with no number: count those rows.
    const issues = new IssueList(input);
    rowsMeeting(table, [{ column: y, need: "value" }], issues);
    return {
      kind: "chart",
      options: {
        ...baseOptions(input, settings),
        marks: [point(table, { id: "dots", x, y, radius: settings.large ? 8 : 4 })],
      },
      series: [],
      marks: { dots: { table, dimensions: [x], measures: [y] } },
      issues: issues.issues,
      truncated: input.result.truncated,
    };
  },
};
