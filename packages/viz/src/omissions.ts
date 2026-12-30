import type { ResultSet } from "@novi/core";
import type { Omission, OmissionReport } from "herceg";
import type { ChartDrawing, Notice } from "./contracts.ts";
import { labelOf } from "./fields.ts";
import type { Translate } from "./words.ts";

/** What Herceg could not draw in this frame, in addition to what Novi counted before layout. */
export function omissionNotices(
  report: OmissionReport,
  drawing: ChartDrawing,
  result: ResultSet,
  say: Translate,
): Notice[] {
  const notices: Notice[] = [];
  // A mark counts its own rows or observations. Never add counts from different marks.
  for (const mark of report.marks) {
    for (const omission of mark.omissions) {
      const { field, count, unit, reason } = omission;
      // A row Novi already counted (such as an infinite measure) has a more specific notice.
      if (
        field &&
        drawing.issues?.some(
          (issue) =>
            issue.column === field &&
            issue.rows === (omission.sourceRows ?? count) &&
            (issue.reason === reason ||
              (reason === "missing-value" &&
                (issue.reason === "infinite" || issue.reason === "missing")) ||
              (reason === "replaced" && issue.reason === "repeated")),
        )
      )
        continue;
      const column = result.columns.find((each) => each.name === field);
      const label = column
        ? Array.isArray(drawing.options.fields)
          ? labelOf(drawing.options.fields, column)
          : column.displayName
        : say("a value");
      const amount = say(UNITS[unit], { count });
      // The one reason of rows that are drawn.
      if (reason === "overlapping") {
        const source = "{amount} drawn over others at the same place.";
        notices.push({ kind: "drawn-otherwise", source, text: say(source, { amount }) });
        continue;
      }
      const source = "{amount} not shown ({reason}).";
      notices.push({
        kind: "left-out",
        source,
        text: say(source, {
          amount,
          reason: say(REASONS[reason] ?? reason, { column: label }),
        }),
      });
    }
  }
  for (const layer of report.omittedLayers ?? []) {
    const source = "{layer} is not shown.";
    notices.push({
      kind: "left-out",
      source,
      text: say(source, { layer: layer === "basemap" ? say("The street map") : layer }),
    });
  }
  for (const axis of report.omittedAxes ?? []) {
    const source = SIDES.get(axis) ?? "The {axis} axis does not fit. Its values are still shown.";
    notices.push({ kind: "drawn-otherwise", source, text: say(source, { axis }) });
  }
  return notices;
}

/**
 * An axis that is not a series' own is reported by its side, in Herceg's
 * word for it; a series' own, by the series' name, which can be any text.
 */
const SIDES: ReadonlyMap<string, string> = new Map([
  ["left", "The left axis does not fit. Its values are still shown."],
  ["right", "The right axis does not fit. Its values are still shown."],
]);

const UNITS: Record<Omission["unit"], string> = {
  row: "{count} rows",
  observation: "{count} values",
  slice: "{count} slices",
  spoke: "{count} spokes",
  flow: "{count} flows",
};

const REASONS: Record<Exclude<Omission["reason"], "overlapping">, string> = {
  "missing-category": "missing {column}",
  "missing-value": "missing {column}",
  "non-positive-log": "{column} is zero or less on a logarithmic scale",
  "time-break": "in a break on the time axis",
  negative: "negative {column}",
  replaced: "replaced by later values",
  cycle: "the flow would form a cycle",
  overflow: "the total is too large",
  limit: "outside the chart’s range",
};
