import { SERIES_SETTINGS_KEY } from "@novi/core";
import {
  type ChartConfig,
  type ChartMark,
  type ColumnInput,
  category,
  pie,
  table,
  text,
} from "herceg";
import { layoutAmounts, partsOf, summedRows, sumsNeedDigits } from "../../charts/amounts.ts";
import {
  baseOptions,
  categoryValues,
  isSmall,
  legendOption,
  requireColumn,
  valueNames,
  withSeriesTitles,
} from "../../charts/common.ts";
import {
  defaultMeasure,
  isNameGrouping,
  isPartMeasure,
  partRows,
  requireAdditive,
} from "../../charts/parts.ts";
import { compactFormat } from "../../charts/single.ts";
import { chosenColor, colorScale } from "../../colors.ts";
import type {
  ChartDrawing,
  SeriesInfo,
  StoredSettings,
  VisualizationImplementation,
} from "../../contracts.ts";
import { belowShare, compareDigits, sumDigits, writeDigits } from "../../exact.ts";
import { formatOf } from "../../fields.ts";
import { IssueList, originalRow } from "../../issues.ts";
import { recordByName } from "../../records.ts";
import {
  type CommonSettings,
  columnsSection,
  LEGEND_PLACES,
  type LegendPlace,
  legendControl,
  readCommon,
  readSeriesSettings,
  type SeriesSettings,
  SettingsReader,
  seriesSection,
  titleSection,
} from "../../settings.ts";
import { MARK } from "../../table.ts";
import { chromeColors } from "../../theme.ts";
import { wordsOf } from "../../words.ts";

/**
 * Pie and donut: a slice per value of a grouping, sized by a measure. Past
 * a handful of slices the smallest are gathered into one "Other" slice, so
 * the pie stays readable; a donut writes the total in its middle. Rows
 * whose grouping has no value are the "(empty)" slice; a row with no
 * amount or a negative one has no slice, is left out of the total, and is
 * counted in the drawing's issues.
 */
export interface PieSettings extends CommonSettings {
  dimension: string | null;
  value: string | null;
  style: "donut" | "pie";
  /** Names and shares beside the slices. */
  labels: boolean;
  legend: LegendPlace;
  /** Slices at most this many; the rest are one "Other" slice. */
  maxSlices: number;
  /** Slices smaller than this share of the whole join "Other". */
  minShare: number;
  /** The total in a donut's middle. */
  showTotal: boolean;
  seriesSettings: Record<string, SeriesSettings>;
}

/**
 * The key of the slice that gathers small slices, written "Other": a key
 * of Novi's own (`MARK` first), so a real "Other" stays a slice of its own.
 */
export const OTHER = `${MARK}Other`;

export const implementation: VisualizationImplementation<PieSettings> = {
  panel: {
    sections: [
      {
        title: "Data",
        controls: [
          {
            kind: "column",
            key: "dimension",
            label: "Slices for",
            accepts: { role: "dimension", families: ["string", "boolean"] },
            min: 1,
            max: 1,
            owns: [SERIES_SETTINGS_KEY],
          },
          {
            kind: "column",
            key: "value",
            label: "Sized by",
            accepts: { role: "measure", families: ["number"], additive: true },
            min: 1,
            max: 1,
          },
        ],
      },
      {
        title: "Display",
        controls: [
          {
            kind: "choice",
            key: "style",
            label: "Style",
            options: [
              { value: "donut", label: "Donut" },
              { value: "pie", label: "Pie" },
            ],
          },
          { kind: "toggle", key: "labels", label: "Names beside slices" },
          {
            kind: "toggle",
            key: "showTotal",
            label: "Total in the middle",
            visibleWhen: { key: "style", in: ["donut"] },
          },
          legendControl(),
          {
            kind: "number",
            key: "maxSlices",
            label: "Most slices",
            min: 2,
            max: 50,
            integer: true,
            advanced: true,
          },
          {
            kind: "number",
            key: "minShare",
            label: "Smallest slice",
            help: "A share of the whole: 0.02 is 2%.",
            min: 0,
            max: 0.5,
            advanced: true,
          },
        ],
      },
      seriesSection(),
      titleSection(),
      columnsSection(),
    ],
  },

  resolve(columns, _stats, stored) {
    const reader = new SettingsReader(columns, stored, implementation.panel);
    const common = readCommon(reader);
    const dimension = reader.column(
      "dimension",
      isNameGrouping,
      () => columns.find(isNameGrouping)?.name ?? null,
    );
    const value = reader.column("value", isPartMeasure, () => defaultMeasure(columns));
    // Kept within the panel's range, and said where they were not.
    const maxSlices = reader.number("maxSlices", 8) ?? 8;
    const minShare = reader.number("minShare", 0.02) ?? 0.02;
    return {
      settings: {
        ...common,
        dimension,
        value,
        style: reader.choice("style", ["donut", "pie"] as const, "donut"),
        labels: reader.boolean("labels", true),
        legend: reader.choice("legend", LEGEND_PLACES, "none"),
        maxSlices,
        minShare,
        showTotal: reader.boolean("showTotal", true),
        seriesSettings: readSeriesSettings(reader),
      },
      issues: reader.issues,
    };
  },

  variations: (): StoredSettings[] => [
    // Slices gathered into one beyond a few, or beyond a share, and none.
    { maxSlices: 2 },
    { maxSlices: 50 },
    { minShare: 0.2 },
    { minShare: 0, maxSlices: 3 },
  ],

  build(input): ChartDrawing {
    const { result, settings, context } = input;
    const dimension = requireColumn(
      result.columns,
      settings.dimension,
      "a grouping of names for the slices",
    );
    const measure = requireColumn(result.columns, settings.value, "a number to size the slices");
    requireAdditive(measure);
    const issues = new IssueList(input);
    const rows = partRows(input.table, [dimension.name], measure.name, issues);
    const say = wordsOf(context);

    // Totals by slice, largest first; the tail beyond the limits becomes "Other".
    const by = [dimension.name];
    const totals = partsOf(input, rows, by, measure.name).map((part) => ({
      ...part,
      name: String(rows.value(dimension.name, part.rows[0] ?? 0)),
      amount: part.amount ?? "0",
    }));
    const whole = sumDigits(totals.map((part) => part.amount));
    const ranked = [...totals].sort((a, b) => compareDigits(b.amount, a.amount));
    const small = (part: (typeof totals)[number]) =>
      belowShare(part.amount, whole, settings.minShare);
    const fits = ranked.filter((part, index) => index < settings.maxSlices - 1 && !small(part));
    const grouped =
      (ranked.length > settings.maxSlices || ranked.some(small)) &&
      ranked.length - fits.length >= 2;
    const shown = grouped ? fits : ranked;
    const rest = ranked.slice(shown.length);
    const gathered = rest.length > 0;
    const parts = gathered
      ? [
          ...shown,
          {
            name: OTHER,
            rows: rest.flatMap((part) => part.rows),
            amount: sumDigits(rest.map((part) => part.amount)),
          },
        ]
      : totals;
    const keys = gathered ? parts.map((part) => part.name) : categoryValues(rows, dimension.name);
    const overrides = recordByName<string>();
    const titles = recordByName<string>();
    for (const key of keys) {
      const own = settings.seriesSettings[key];
      if (own?.color) overrides[key] = own.color;
      if (own?.title) titles[key] = own.title;
    }
    const scale = colorScale(keys, context.theme, overrides);
    if (gathered) {
      const own = overrides[OTHER];
      scale.map[OTHER] =
        own === undefined ? chromeColors(context.theme).faint : chosenColor(own, context.theme);
    }
    // The gathered slice is written "Other", unless a person titled it.
    const named =
      gathered && titles[OTHER] === undefined ? { ...titles, [OTHER]: say("Other") } : titles;
    const fields = withSeriesTitles(input.fields, dimension.name, named);
    const reduced = sumsNeedDigits(input, rows, measure, fields, parts, { whole: true })
      ? summedRows(input, rows, by, measure, fields, {
          parts,
          names: parts.map((part) => part.name),
          shares: "whole",
        })
      : undefined;
    const slices =
      reduced?.table ??
      (gathered
        ? table(
            {
              [dimension.name]: category(keys),
              [measure.name]: Float64Array.from(parts, (part) => Number(part.amount)),
            } as Record<string, ColumnInput>,
            { origin: input.table },
          )
        : rows);
    const approximate = layoutAmounts(
      input,
      issues,
      rows,
      measure,
      fields,
      [by],
      slices.numbers(measure.name),
    );
    const name = valueNames(fields, dimension.name);
    const series: SeriesInfo[] = keys.map((key) => ({
      key,
      label: name(key),
      color: scale.map[key] ?? "",
    }));

    const marks: ChartMark[] = [
      pie(slices, {
        id: "pie",
        ...(reduced ? { tooltip: reduced.tooltip } : {}),
        category: dimension.name,
        value: measure.name,
        innerRadius: settings.style === "donut" ? 0.6 : 0,
        labels: settings.labels && !isSmall(context),
        sort: "value",
      }),
    ];
    if (settings.style === "donut" && settings.showTotal && whole !== "0") {
      const format = formatOf(fields, measure.name);
      const compact = compactFormat(format);
      const written = writeDigits(whole, format, context.locale);
      const total =
        written.length > 9 && compact && compareDigits(whole, "1000") >= 0
          ? writeDigits(whole, compact, context.locale)
          : written;
      marks.push(
        text({
          id: "total",
          at: { x: { fraction: 0.5 }, y: { fraction: 0.5 } },
          label: {
            text: total,
            style: { fontSize: 18, fontWeight: 650, align: "center", verticalAlign: "middle" },
          },
          pick: false,
          inspect: false,
        }),
      );
    }

    if (gathered) {
      // The rows of the slices gathered are drawn, as one slice: said, by slices.
      const own = new Set(shown.map((part) => part.name));
      let inOther = 0;
      for (let row = 0; row < rows.length; row++) {
        const name = rows.value(dimension.name, row);
        if (typeof name === "string" && !own.has(name)) inOther++;
      }
      issues.add("gathered", dimension.name, inOther, { count: ranked.length - shown.length });
    }
    const options: ChartConfig = {
      ...baseOptions(input, settings),
      fields: [...(reduced?.fields ?? fields), ...approximate],
      scales: { color: scale },
      // Where there is no room for names beside the slices, a legend names them.
      legend: legendOption(
        settings.legend === "none" && settings.labels && isSmall(context)
          ? "bottom"
          : settings.legend,
        series.map((one) => one.label),
        context,
        { issues, column: dimension.name, rows: result.rowCount },
      ),
      marks,
    };
    return {
      kind: "chart",
      options,
      series,
      ...(marks.length > 1 ? { annotations: ["total"] } : {}),
      marks: {
        pie: {
          table: slices,
          // A table of slices holds none of the result's rows as it is.
          members:
            reduced?.members ??
            (gathered
              ? parts.map((part) => part.rows.map((row) => originalRow(rows, row)))
              : undefined),
          dimensions: [dimension.name],
          measures: [measure.name],
          // "Other" stands for several values: a click on it names none of them.
          click: (target) => {
            if (!gathered) return undefined;
            const names = target.provenance?.groups.find((group) => group.field === dimension.name);
            return names !== undefined && "value" in names && names.value === OTHER
              ? []
              : undefined;
          },
        },
      },
      truncated: result.truncated,
      issues: issues.issues,
    };
  },
};
