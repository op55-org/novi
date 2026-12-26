import { NoviError } from "@novi/core";
import {
  axis,
  type ChartConfig,
  type ChartMark,
  type ColumnInput,
  category,
  encodedCategory,
  table,
  text,
  waterfall,
} from "herceg";
import type { FieldRule } from "herceg/fields";
import { amountWriter, nearPlaces, ownWriter } from "../../charts/amounts.ts";
import {
  axisTitle,
  baseOptions,
  legendOption,
  requireColumn,
  valueAxisFormat,
  valueNames,
  wholeTicks,
  withNames,
  withSeriesTitles,
} from "../../charts/common.ts";
import { chosenColor } from "../../colors.ts";
import { isAdditive, isDimension, isMeasure, type VizColumn } from "../../columns.ts";
import type { ChartDrawing, StoredSettings, VisualizationImplementation } from "../../contracts.ts";
import { amountsOf, compareDigits, sumDigits } from "../../exact.ts";
import { labelOf } from "../../fields.ts";
import { IssueList, tableOf, unmet } from "../../issues.ts";
import type { PanelControl } from "../../panel.ts";
import {
  type CommonSettings,
  columnsSection,
  columnTitle,
  LEGEND_PLACES,
  type LegendPlace,
  legendControl,
  readCommon,
  SettingsReader,
  titleSection,
} from "../../settings.ts";
import { NEEDS_ADDITIVE } from "../../suitability.ts";
import { EMPTY } from "../../table.ts";
import { chromeColors, paletteColor } from "../../theme.ts";
import { wordsOf } from "../../words.ts";
import { ONE_ROW_A_STEP } from "./definition.ts";

/** Where a waterfall's closing total comes from. */
export type Closing = "added" | "last" | "none";

/** What a waterfall writes at each step. */
export type WaterfallLabels = "none" | "step" | "total" | "both";

export interface WaterfallSettings extends CommonSettings {
  /** The grouping whose values are the steps, in the result's order. */
  x: string | null;
  /** The number each step adds or takes away. */
  y: string | null;
  /** The first step is a starting balance: the total is set to it. */
  opening: boolean;
  /** A total after the last step, added by Novi; the last step as that total; or none. */
  closing: Closing;
  labels: WaterfallLabels;
  connectors: boolean;
  legend: LegendPlace;
  /** Colors of steps that rise, that fall, and of totals; null for the theme's. */
  increase: string | null;
  decrease: string | null;
  total: string | null;
  xTitle: string;
  yTitle: string;
  showXAxis: boolean;
  showYAxis: boolean;
}

/**
 * The key of the closing total Novi adds: no value a database returns is
 * it, so a step named "Total" stays a step. Its fields write it "Total".
 */
export const ADDED_TOTAL = "(total)";

/** Herceg's roles of a step, as its `measure` field holds them. */
const ROLES = ["relative", "absolute", "total"] as const;

const isStep = (column: VizColumn) => isDimension(column);
const isAmount = (column: VizColumn) => isMeasure(column) && isAdditive(column);

const panelControls: { data: PanelControl[]; display: PanelControl[]; colors: PanelControl[] } = {
  data: [
    {
      kind: "column",
      key: "x",
      label: "Steps",
      accepts: { role: "dimension" },
      min: 1,
      max: 1,
      owns: ["xTitle"],
    },
    {
      kind: "column",
      key: "y",
      label: "Amount",
      accepts: { role: "measure", families: ["number"], additive: true },
      min: 1,
      max: 1,
      owns: ["yTitle"],
      apartFrom: ["x"],
    },
  ],
  display: [
    { kind: "toggle", key: "opening", label: "First step is a starting balance" },
    {
      kind: "choice",
      key: "closing",
      label: "Total at the end",
      options: [
        { value: "added", label: "Added" },
        { value: "last", label: "The last step" },
        { value: "none", label: "None" },
      ],
    },
    {
      kind: "choice",
      key: "labels",
      label: "Values",
      options: [
        { value: "none", label: "None" },
        { value: "step", label: "Each step" },
        { value: "total", label: "Running total" },
        { value: "both", label: "Both" },
      ],
    },
    { kind: "toggle", key: "connectors", label: "Lines between steps" },
    legendControl(),
  ],
  // Herceg draws a step nobody gave a color in its theme's rise, fall, and muted color.
  colors: [
    { kind: "color", key: "increase", label: "Increase", automatic: paletteColor(2, "auto") },
    { kind: "color", key: "decrease", label: "Decrease", automatic: paletteColor(4, "auto") },
    { kind: "color", key: "total", label: "Total", automatic: chromeColors("auto").muted },
  ],
};

export const implementation: VisualizationImplementation<WaterfallSettings> = {
  panel: {
    sections: [
      { title: "Data", controls: panelControls.data },
      { title: "Display", controls: panelControls.display },
      { title: "Colors", controls: panelControls.colors },
      {
        title: "Axes",
        controls: [
          { kind: "toggle", key: "showXAxis", label: "Show the x axis" },
          { kind: "text", key: "xTitle", label: "X axis title" },
          { kind: "toggle", key: "showYAxis", label: "Show the y axis" },
          { kind: "text", key: "yTitle", label: "Y axis title" },
        ],
      },
      titleSection(),
      columnsSection(),
    ],
  },

  resolve(columns, stats, stored) {
    const reader = new SettingsReader(columns, stored, implementation.panel);
    const common = readCommon(reader);
    const x = reader.column(
      "x",
      isStep,
      (free) => columns.find((one) => isStep(one) && free(one))?.name ?? null,
    );
    const y = reader.column(
      "y",
      isAmount,
      (free) => columns.find((one) => isAmount(one) && free(one))?.name ?? null,
    );
    const steps = stats.rowCount;
    return {
      settings: {
        ...common,
        x,
        y,
        opening: reader.boolean("opening", false),
        closing: reader.choice("closing", ["added", "last", "none"] as const, "added"),
        labels: reader.choice(
          "labels",
          ["none", "step", "total", "both"] as const,
          steps <= 12 ? "step" : "none",
        ),
        connectors: reader.boolean("connectors", true),
        legend: reader.choice("legend", LEGEND_PLACES, "top"),
        increase: reader.color("increase"),
        decrease: reader.color("decrease"),
        total: reader.color("total"),
        xTitle: reader.text("xTitle", x === null ? "" : columnTitle(columns, common.columns, x)),
        yTitle: reader.text("yTitle", y === null ? "" : columnTitle(columns, common.columns, y)),
        showXAxis: reader.boolean("showXAxis", true),
        showYAxis: reader.boolean("showYAxis", true),
      },
      issues: reader.issues,
    };
  },

  variations(): StoredSettings[] {
    // Colors of the suite's own for each kind of step.
    return [{ increase: "#7a3fb2", decrease: "#2b8a3e", total: "#b4541a" }];
  },

  build(input): ChartDrawing {
    const { result, settings, context, stats } = input;
    const x = requireColumn(result.columns, settings.x, "a grouping for the steps");
    const y = requireColumn(result.columns, settings.y, "a number for each step");
    if (!isAdditive(y)) throw new NoviError("unsupported", NEEDS_ADDITIVE);
    const say = wordsOf(context);
    // Steps are bands in the result's order: a time or a number as its name.
    // A row with no time or number has no step (as on an axis of them) and
    // is counted; a row with no name is the empty group's step.
    const issues = new IssueList(input);
    const placedByName = input.table.kind(x.name) === "category";
    const named = withNames(input, input.table, x);
    const source = named.table;
    const { codes, dictionary } = source.categories(x.name);
    const amounts = source.numbers(y.name);
    const rowCount = source.length;
    const order: number[] = [];
    const seen = new Set<number>();
    for (let row = 0; row < rowCount; row++) {
      const code = codes[row] ?? -1;
      if (!placedByName && dictionary[code] === EMPTY) {
        issues.add("missing", x.name, 1);
        continue;
      }
      if (seen.has(code)) throw new NoviError("unsupported", ONE_ROW_A_STEP);
      seen.add(code);
      order.push(row);
    }
    // A step needs its amount. The last step as the closing total stands
    // at its own amount, a balance (Herceg's "absolute"), as the first does
    // as the opening balance; with no amount it is the total so far.
    const last = order.at(-1);
    const first = order[0];
    const closing = settings.closing === "last" ? last : undefined;
    const given = closing !== undefined && Number.isFinite(amounts[closing] ?? Number.NaN);
    const kept = order.filter((row) => {
      if (row === closing) return true;
      const reason = unmet(amounts[row] ?? Number.NaN, "value");
      if (reason === undefined) return true;
      issues.add(reason, y.name, 1);
      return false;
    });
    const roleOf = (row: number): (typeof ROLES)[number] =>
      row === closing
        ? given
          ? "absolute"
          : "total"
        : settings.opening && row === first
          ? "absolute"
          : "relative";
    const added = settings.closing === "added" && kept.length > 0;
    const steps = [...dictionary];
    const addedCode = steps.length;
    if (added) steps.push(ADDED_TOTAL);
    const stepCodes = Int32Array.from([
      ...kept.map((row) => codes[row] ?? -1),
      ...(added ? [addedCode] : []),
    ]);
    const values = Float64Array.from([
      ...kept.map((row) => amounts[row] ?? Number.NaN),
      ...(added ? [Number.NaN] : []),
    ]);
    const roles = Int32Array.from([
      ...kept.map((row) => ROLES.indexOf(roleOf(row))),
      ...(added ? [ROLES.indexOf("total")] : []),
    ]);
    const columns: Record<string, ColumnInput> = {
      [x.name]: encodedCategory(stepCodes, steps),
      [y.name]: values,
      [ROLE]: encodedCategory(roles, [...ROLES]),
    };
    const filled = added
      ? Uint8Array.from({ length: stepCodes.length }, (_, row) =>
          row === stepCodes.length - 1 ? 1 : 0,
        )
      : undefined;
    // Each step is written as the column writes its value; the added total "Total".
    const fields: FieldRule[] = withSeriesTitles(named.fields, x.name, {
      ...named.titles,
      ...(added ? { [ADDED_TOTAL]: say("Total") } : {}),
    });

    const digits = amountsOf(result, y.name);
    const balances = runningTotals(
      kept.map((row) => ({
        amount: roleOf(row) === "total" ? "0" : digits(amounts[row] ?? 0),
        role: roleOf(row),
      })),
    );
    // Each step's body: its role, its amount, and the balance before and after it.
    const bodies = kept.map((row, at) => ({
      role: roleOf(row),
      amount: amounts[row] ?? 0,
      before: roleOf(row) === "relative" ? (balances[at - 1] ?? "0") : "0",
      after: balances[at] ?? "0",
    }));
    if (added)
      bodies.push({ role: "total", amount: 0, before: "0", after: balances.at(-1) ?? "0" });
    // Amounts and balances are written as the column writes its values, by
    // their digits; a step's amount, a rise with a plus sign.
    const write = amountWriter(named.fields, y, context);
    const writeOwn = ownWriter(input, named.fields, y);
    const stepText = (amount: number) => (amount > 0 ? `+${writeOwn(amount)}` : writeOwn(amount));
    // The tooltip, and a picture's titles, read each step in these words
    // (Herceg's own write the amount and the total from the double in a
    // format of their own): a step's amount and the total after it; a
    // balance or a total, the total.
    const read = bodies.map(({ role, amount, after }) =>
      role === "relative"
        ? say("{step} · total {total}", { step: stepText(amount), total: write(after) })
        : say("total {total}", { total: write(after) }),
    );
    columns[STEP_TEXT] = category(read);
    const rows = tableOf(columns, source, kept);
    // A closing balance the steps before it do not add up to is drawn as
    // given, and both are said; one that no step comes before is only a balance.
    const carried = balances.at(-2) ?? "0";
    const closed = closing === undefined ? Number.NaN : (amounts[closing] ?? Number.NaN);
    if (given && closing !== undefined && kept.length > 1 && carried !== digits(closed)) {
      issues.add("unbalanced", x.name, 1, {
        words: {
          step: valueNames(fields, x.name)(dictionary[codes[closing] ?? -1] ?? ""),
          amount: writeOwn(closed),
          total: write(carried),
        },
      });
    }
    // The value axis spans every balance the steps carry.
    const extent = [
      Math.min(0, ...balances.map(Number)),
      Math.max(0, ...balances.map(Number)),
    ] as const;
    const format = valueAxisFormat([y], settings.columns, stats, extent);
    const colors = {
      ...(settings.increase ? { rise: chosenColor(settings.increase, context.theme) } : {}),
      ...(settings.decrease ? { fall: chosenColor(settings.decrease, context.theme) } : {}),
      ...(settings.total ? { totalColor: chosenColor(settings.total, context.theme) } : {}),
    };
    // Herceg's waterfall labels write numbers in a format of their own, so
    // the values are text over each step: past its body's top, those that
    // would meet left out.
    const written: ChartMark[] = [];
    if (settings.labels !== "none") {
      // A step writes its amount, rises with a plus sign, the balance after
      // it, or both; a balance or a total writes its balance once.
      const texts = bodies.map(({ role, amount, after }) => {
        if (role !== "relative" || settings.labels === "total") return write(after);
        const step = stepText(amount);
        return settings.labels === "both" ? `${step} · ${write(after)}` : step;
      });
      written.push(
        text(
          table({
            [x.name]: encodedCategory(stepCodes, steps),
            [VALUE_AT]: Float64Array.from(bodies, (body) => Number(topOf(body))),
            [VALUE_TEXT]: category(texts),
          }),
          {
            id: "values",
            x: x.name,
            y: { field: VALUE_AT, offset: -10 },
            label: { field: VALUE_TEXT, overlap: "hide" },
            pick: false,
            inspect: false,
          },
        ),
      );
    }
    // The description reads the balance it opens at, the one it closes at,
    // and where each value written stands, off the places drawn.
    const nameOf = valueNames(fields, x.name);
    const carriedAt = carriedPlaces(values, roles);
    const near = nearPlaces(
      input,
      y,
      named.fields,
      bodies
        .map((body, at) => ({
          places: [
            ...(at === 0 || at === bodies.length - 1
              ? [{ value: carriedAt[at] ?? 0, amount: body.after }]
              : []),
            ...(written.length > 0 ? [{ value: Number(topOf(body)), amount: topOf(body) }] : []),
          ],
          words: () => `${nameOf(steps[stepCodes[at] ?? -1] ?? "")} ${write(body.after)}`,
        }))
        // The balance it closes at is said first.
        .reverse(),
    );
    const options: ChartConfig = {
      ...baseOptions(input, settings),
      fields,
      legend: legendOption(
        settings.legend,
        // Herceg's names for the colors it draws.
        ["Increase or unchanged", "Decrease", "Total or reset"],
        context,
        { issues, column: y.name, rows: result.rowCount },
      ),
      x: {
        show: settings.showXAxis,
        ...axisTitle(settings.xTitle, context),
        // The steps stand in the result's order, the added total last.
        domain: [
          ...kept.map((row) => dictionary[codes[row] ?? -1] ?? ""),
          ...(added ? [ADDED_TOTAL] : []),
        ],
      },
      y: {
        show: settings.showYAxis,
        ...axisTitle(settings.yTitle, context),
        ...(format ? { format } : {}),
        ...(near ? { tooltipFormat: near.tooltipFormat } : {}),
        ...wholeTicks([y]),
      },
      // Every step is named, its name turned where the names would meet; of more steps than
      // names fit beside each other turned, those that would still meet are left out.
      ...(settings.showXAxis
        ? {
            guides: [
              axis({
                scale: "x",
                labels: {
                  overlap: steps.length > NAMED_STEPS ? "hide" : "show",
                  rotation: { candidates: [0, -45, -90] },
                },
              }),
            ],
          }
        : {}),
      marks: [
        waterfall(rows, {
          id: "waterfall",
          x: x.name,
          y: y.name,
          measure: ROLE,
          connectors: settings.connectors,
          tooltip: { content: [{ field: STEP_TEXT }] },
          label: labelOf(fields, y),
          ...colors,
        }),
        ...written,
      ],
    };
    return {
      kind: "chart",
      options,
      series: [],
      marks: {
        waterfall: {
          table: rows,
          dimensions: [x.name],
          measures: [y.name],
          ...(filled ? { filled } : {}),
          // The added total is no step of the result: a click on it names nothing.
          ...(added
            ? { click: (target) => (target.row === rows.length - 1 ? [] : undefined) }
            : {}),
        },
      },
      ...(written.length > 0 ? { annotations: ["values"] } : {}),
      ...(near ? { said: near.said } : {}),
      truncated: result.truncated,
      issues: issues.issues,
    };
  },
};

/** The most steps whose names all stand along the axis. */
const NAMED_STEPS = 60;

/** The field of each step's role in the table Herceg is handed: no column of the result is named so. */
const ROLE = "role";

/** The field of each step's words as the tooltip reads it: no column of the result is named so. */
const STEP_TEXT = "step text";

/** The fields of the values written over the steps: where each stands, and its words. */
const VALUE_AT = "value at";
const VALUE_TEXT = "value text";

/** Where a step's body reaches: the higher of the balances before and after it. */
const topOf = ({ before, after }: { before: string; after: string }): string =>
  compareDigits(before, after) > 0 ? before : after;

/** The balance each step ends at as Herceg draws it, adding doubles one by one. */
function carriedPlaces(values: Float64Array, roles: Int32Array): number[] {
  let total = 0;
  return Array.from(values, (value, at) => {
    const role = ROLES[roles[at] ?? -1];
    if (role === "absolute") total = value;
    else if (role === "relative") total += value;
    return total;
  });
}

/** The balance after each step, from zero, reset by an absolute step: by its digits. */
function runningTotals(
  steps: readonly { amount: string; role: (typeof ROLES)[number] }[],
): string[] {
  let total = "0";
  return steps.map(({ amount, role }) => {
    if (role === "absolute") total = amount;
    else if (role === "relative") total = sumDigits([total, amount]);
    return total;
  });
}
