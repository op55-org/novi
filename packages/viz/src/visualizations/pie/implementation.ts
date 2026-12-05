import {
  type ChartConfig,
  type ChartMark,
  type ColumnInput,
  category,
  pie,
  table,
  text,
} from "herceg";
import {
  baseOptions,
  categoryValues,
  isSmall,
  legendOption,
  requireColumn,
  withSeriesTitles,
} from "../../charts/common.ts";
import { defaultMeasure, drawableRows, isNameGrouping, leftOutNote } from "../../charts/parts.ts";
import { writeValue } from "../../charts/single.ts";
import { chosenColor, colorScale } from "../../colors.ts";
import type { ChartDrawing, SeriesInfo, VisualizationImplementation } from "../../contracts.ts";
import { fieldKind } from "../../fields.ts";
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
import { chromeColors } from "../../theme.ts";

/**
 * Pie and donut: a slice per value of a grouping, sized by a measure. Past
 * a handful of slices the smallest are gathered into one "Other" slice, so
 * the pie stays readable; a donut writes the total in its middle.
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

/** The name of the slice that gathers small slices. */
export const OTHER = "Other";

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
          },
          {
            kind: "column",
            key: "value",
            label: "Sized by",
            accepts: { role: "measure", families: ["number"] },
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
            help: "Slices under this share of the whole join “Other”: 0.02 is 2%.",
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
    const reader = new SettingsReader(columns, stored);
    const common = readCommon(reader);
    const dimension = reader.column(
      "dimension",
      isNameGrouping,
      () => columns.find(isNameGrouping)?.name ?? null,
    );
    const value = reader.column(
      "value",
      (column) => column.role === "measure" && fieldKind(column) === "number",
      () => defaultMeasure(columns),
    );
    const maxSlices = Math.round(reader.number("maxSlices", 8) ?? 8);
    const minShare = reader.number("minShare", 0.02) ?? 0.02;
    return {
      settings: {
        ...common,
        dimension,
        value,
        style: reader.choice("style", ["donut", "pie"] as const, "donut"),
        labels: reader.boolean("labels", true),
        legend: reader.choice("legend", LEGEND_PLACES, "none"),
        maxSlices: Math.min(50, Math.max(2, maxSlices)),
        minShare: Math.min(0.5, Math.max(0, minShare)),
        showTotal: reader.boolean("showTotal", true),
        seriesSettings: readSeriesSettings(reader),
      },
      issues: reader.issues,
    };
  },

  build(input): ChartDrawing {
    const { result, settings, context } = input;
    const dimension = requireColumn(
      result.columns,
      settings.dimension,
      "a grouping of names for the slices",
    );
    const measure = requireColumn(result.columns, settings.value, "a number to size the slices");
    const { table: rows, left } = drawableRows(input.table, [dimension.name], measure.name);

    // Totals by slice, largest first; the tail beyond the limits becomes "Other".
    const totals = new Map<string, number>();
    const values = rows.numbers(measure.name);
    for (let row = 0; row < rows.length; row++) {
      const name = rows.value(dimension.name, row);
      if (typeof name !== "string") continue;
      totals.set(name, (totals.get(name) ?? 0) + (values[row] ?? 0));
    }
    const whole = [...totals.values()].reduce((sum, value) => sum + value, 0);
    const ranked = [...totals.entries()].sort((a, b) => b[1] - a[1]);
    // Slices too small or too many join "Other", when that gathers at least two.
    const fits = ranked.filter(
      ([, value], index) =>
        index < settings.maxSlices - 1 && (whole === 0 || value / whole >= settings.minShare),
    );
    const tooMany = ranked.length > settings.maxSlices;
    const tooSmall = ranked.some(([, value]) => whole > 0 && value / whole < settings.minShare);
    const shown = (tooMany || tooSmall) && ranked.length - fits.length >= 2 ? fits : ranked;
    const other = ranked.slice(shown.length).reduce((sum, [, value]) => sum + value, 0);
    const gathered = shown.length < ranked.length;
    const slices = gathered
      ? table(
          {
            [dimension.name]: category([...shown.map(([name]) => name), OTHER]),
            [measure.name]: new Float64Array([...shown.map(([, value]) => value), other]),
          } as Record<string, ColumnInput>,
          { origin: input.table },
        )
      : rows;

    const keys = gathered
      ? [...shown.map(([name]) => name), OTHER]
      : categoryValues(rows, dimension.name);
    const overrides: Record<string, string> = {};
    const titles: Record<string, string> = {};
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
    const fields = withSeriesTitles(input.fields, dimension.name, titles);
    const series: SeriesInfo[] = keys.map((key) => ({
      key,
      label: titles[key] ?? key,
      color: scale.map[key] ?? "",
    }));

    const marks: ChartMark[] = [
      pie(slices, {
        id: "pie",
        category: dimension.name,
        value: measure.name,
        innerRadius: settings.style === "donut" ? 0.6 : 0,
        labels: settings.labels && !isSmall(context),
        sort: "value",
      }),
    ];
    if (settings.style === "donut" && settings.showTotal && whole > 0) {
      const written = writeValue(input, fields, measure, whole);
      const total = written.text.length > 9 ? written.compact : written.text;
      marks.push(
        text({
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

    const notes = leftOutNote(left);
    if (gathered)
      notes.push(`${ranked.length - shown.length} smaller slices are gathered as “${OTHER}”.`);
    const options: ChartConfig = {
      ...baseOptions(input, settings, { notes }),
      fields,
      scales: { color: scale },
      legend: legendOption(settings.legend, keys.length, context),
      marks,
    };
    return {
      kind: "chart",
      options,
      series,
      marks: {
        pie: {
          table: slices,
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
    };
  },
};
