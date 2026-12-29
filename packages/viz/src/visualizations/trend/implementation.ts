import { NoviError } from "@novi/core";
import { type ChartConfig, line } from "herceg";
import { displayOf } from "herceg/fields";
import { requireColumn } from "../../charts/common.ts";
import {
  apartTexts,
  chosenText,
  numberAt,
  readSingle,
  type SingleSettings,
  singleControls,
  type Written,
  writeValue,
} from "../../charts/single.ts";
import { isTemporal, isTimeDimension } from "../../columns.ts";
import type { TileDrawing, VisualizationImplementation } from "../../contracts.ts";
import { changeBetween, ratio } from "../../exact.ts";
import { IssueList, rowsMeeting, rowsOf } from "../../issues.ts";
import { SettingsReader, titleSection } from "../../settings.ts";
import { paletteColor, themeFor } from "../../theme.ts";
import { ONE_ROW_PER_PERIOD } from "./definition.ts";

/**
 * A number, its change against the period before, and a line of every
 * period: the last row of a result grouped by a time unit, compared with
 * the row before it.
 */
export interface TrendSettings extends SingleSettings {
  /** The time grouping. */
  x: string | null;
  /** Whether a rise is good news (revenue) or bad (refunds). */
  increaseIsGood: boolean;
  /** Draw the line of every period under the number. */
  sparkline: boolean;
}

export const implementation: VisualizationImplementation<TrendSettings> = {
  panel: {
    sections: [
      {
        title: "Number",
        controls: [
          {
            kind: "column",
            key: "x",
            label: "Periods",
            accepts: { role: "dimension", families: ["temporal"] },
            min: 1,
            max: 1,
          },
          ...singleControls(),
          {
            kind: "choice",
            key: "increaseIsGood",
            label: "A rise is",
            options: [
              { value: true, label: "Good news" },
              { value: false, label: "Bad news" },
            ],
          },
          { kind: "toggle", key: "sparkline", label: "Line of every period" },
        ],
      },
      titleSection(),
    ],
  },

  resolve(columns, _stats, stored) {
    const reader = new SettingsReader(columns, stored, implementation.panel);
    const single = readSingle(reader, columns);
    const x = reader.column(
      "x",
      isTemporal,
      () => (columns.find(isTimeDimension) ?? columns.find(isTemporal))?.name ?? null,
    );
    return {
      settings: {
        ...single,
        x,
        increaseIsGood: reader.boolean("increaseIsGood", true),
        sparkline: reader.boolean("sparkline", true),
      },
      issues: reader.issues,
    };
  },

  build(input): TileDrawing {
    const { result, table, fields, settings, context } = input;
    const x = requireColumn(result.columns, settings.x, "a time grouping");
    const column = requireColumn(result.columns, settings.value, "a number to show");
    // Rows in time order, those without a time left out.
    const times = table.numbers(x.name);
    // A row with no period has no place in the line or the comparison:
    // counted. A period with no value is a gap in the line.
    const issues = new IssueList(input);
    const kept = rowsMeeting(
      table,
      [
        { column: x.name, need: "value" },
        { column: column.name, need: "finite" },
      ],
      issues,
    );
    const rows = Array.from({ length: table.length }, (_, row) => row)
      .filter((row) => kept[row] === 1)
      .sort((a, b) => (times[a] ?? 0) - (times[b] ?? 0));
    // A period on several rows would be compared with itself.
    for (let index = 1; index < rows.length; index++) {
      if (times[rows[index] ?? 0] === times[rows[index - 1] ?? 0]) {
        throw new NoviError("unsupported", ONE_ROW_PER_PERIOD);
      }
    }
    // One table of the periods in time order, which the comparison and the
    // line both read: the line runs through the periods as they follow.
    const periods = rowsOf(table, rows, [x.name, column.name]);
    const last = rows.at(-1);
    if (last === undefined) {
      throw new NoviError(
        "unsupported",
        "A trend needs at least one period. The results have none.",
      );
    }
    const previousRow = rows.at(-2);
    const value = numberAt(periods, column.name, rows.length - 1);
    const previous =
      previousRow === undefined ? null : numberAt(periods, column.name, rows.length - 2);
    const written = writeValue(input, fields, column, value);
    const writtenPrevious = previous === null ? null : writeValue(input, fields, column, previous);
    const timeText = displayOf(
      fields,
      { field: x.name, kind: "time" },
      { locale: context.locale, timeZone: result.timeZone },
    );
    const change =
      value !== null && writtenPrevious !== null && writtenPrevious.digits !== "0"
        ? ratio(
            changeBetween(writtenPrevious.digits, written.digits, [column]),
            writtenPrevious.digits.replace(/^-/, ""),
          )
        : null;
    const direction =
      change === null ? null : Math.abs(change) < 0.0005 ? "flat" : change > 0 ? "up" : "down";
    const good =
      direction === null || direction === "flat"
        ? null
        : (direction === "up") === settings.increaseIsGood;
    // A change of a tenth or more in whole percents; a smaller one to its
    // two significant digits, so a change is never written as none.
    const changeText =
      change === null
        ? null
        : new Intl.NumberFormat(context.locale, {
            style: "percent",
            ...(Math.abs(change) >= 0.1
              ? { maximumFractionDigits: 0 }
              : { maximumSignificantDigits: 2 }),
            signDisplay: "exceptZero",
          }).format(change);
    // The two periods compared, never shortened alike where the number changed.
    const chosen = (one: Written) => chosenText(one, settings.compact, context.width);
    const [text, previousText] =
      writtenPrevious === null || change === 0
        ? [chosen(written), writtenPrevious && chosen(writtenPrevious)]
        : apartTexts(
            { value, written },
            { value: previous, written: writtenPrevious },
            settings.compact,
            context.width,
          );

    let sparkline: ChartConfig | null = null;
    // Without the line, the tile shows the two periods it compares.
    if (!settings.sparkline) issues.add("earlier", x.name, Math.max(0, rows.length - 2));
    if (settings.sparkline && rows.length >= 2) {
      sparkline = {
        theme: themeFor(context.theme),
        timeZone: result.timeZone,
        locale: context.locale,
        fields,
        padding: 2,
        legend: false,
        // Room for the stroke at the ends, inside the plot the line is cut to.
        x: { show: false, nice: false, padding: { px: 2 } },
        y: { show: false, nice: false, padding: { px: 2 } },
        animation: false,
        marks: [
          line(periods, {
            id: "sparkline",
            x: x.name,
            y: column.name,
            color: paletteColor(0, context.theme),
          }),
        ],
      };
    }

    return {
      kind: "tile",
      tile: {
        type: "trend",
        label: settings.label,
        value,
        text,
        compact: written.compact,
        period: timeText.text(periods.numbers(x.name)[rows.length - 1] ?? Number.NaN),
        previousPeriod:
          previousRow === undefined
            ? null
            : timeText.text(periods.numbers(x.name)[rows.length - 2] ?? Number.NaN),
        previous,
        previousText,
        change,
        changeText,
        direction,
        good,
        sparkline,
      },
      source: { row: last, column: column.name },
      truncated: result.truncated,
      issues: issues.issues,
    };
  },
};
