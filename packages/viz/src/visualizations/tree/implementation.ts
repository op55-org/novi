import { SERIES_SETTINGS_KEY } from "@novi/core";
import { type ChartConfig, category, tree } from "herceg";
import type { FieldRule } from "herceg/fields";
import { amountWriter } from "../../charts/amounts.ts";
import {
  baseOptions,
  categoryValues,
  chosenFor,
  isSmall,
  requireColumn,
  seriesInfo,
  valueNames,
  withSeriesTitles,
} from "../../charts/common.ts";
import {
  defaultMeasure,
  isNameGrouping,
  isPartMeasure,
  nameGroupings,
  requireAdditive,
} from "../../charts/parts.ts";
import { columnNamed } from "../../columns.ts";
import type { ChartDrawing, VisualizationImplementation } from "../../contracts.ts";
import { amountsOf, sumDigits, writeDigits } from "../../exact.ts";
import { labelOf } from "../../fields.ts";
import { IssueList, rowsMeeting, rowsOf } from "../../issues.ts";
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
import { nestedNames } from "../../suitability.ts";
import { EMPTY, ownFields } from "../../table.ts";
import { wordsOf } from "../../words.ts";
import { branchesOf, foldSmallest, larger, walk } from "./branches.ts";

export interface TreeSettings extends CommonSettings {
  /** The groupings, outermost first. */
  path: string[];
  /** What a group's size adds up: a measure; null counts its rows. */
  value: string | null;
  labels: boolean;
  /** Groups in the results' order, or largest first. */
  sort: "input" | "value";
  /** Each outermost group's name and color, by its value. */
  seriesSettings: Record<string, SeriesSettings>;
}

/** The levels a tree draws: one alone is a list, and more than four leave no room for names. */
const LEVELS = { min: 2, max: 4 };

/**
 * The most rows of groups drawn, a row being a group with none drawn inside
 * it; the same ones at every size. A small card (160 pixels high) gives
 * each of 40 four, a point's own; past it they run into one another.
 */
export const MOST_LEAVES = 40;

export const implementation: VisualizationImplementation<TreeSettings> = {
  panel: {
    sections: [
      {
        title: "Data",
        controls: [
          {
            kind: "column",
            key: "path",
            label: "Groups, outermost first",
            accepts: { role: "dimension", families: ["string", "boolean"] },
            ...LEVELS,
            // The outermost grouping's values are what is colored and named.
            owns: [SERIES_SETTINGS_KEY],
          },
          {
            kind: "column",
            key: "value",
            label: "Sized by",
            help: "Empty counts rows.",
            accepts: { role: "measure", families: ["number"], additive: true },
            min: 0,
            max: 1,
          },
        ],
      },
      {
        title: "Display",
        controls: [
          { kind: "toggle", key: "labels", label: "Names" },
          {
            kind: "choice",
            key: "sort",
            label: "Order",
            options: [
              { value: "input", label: "As in the results" },
              { value: "value", label: "Largest first" },
            ],
          },
        ],
      },
      seriesSection(),
      titleSection(),
      columnsSection(),
    ],
  },

  resolve(columns, stats, stored) {
    const reader = new SettingsReader(columns, stored, implementation.panel);
    const path = reader.columnList(
      "path",
      isNameGrouping,
      () => {
        // A grouping inside another comes after it, whichever the result has first.
        const nested = nestedNames(columns, stats);
        return nested
          ? [nested.outer.name, nested.inner.name]
          : nameGroupings(columns, stats, LEVELS.max);
      },
      LEVELS.min,
      LEVELS.max,
    );
    return {
      settings: {
        ...readCommon(reader),
        path,
        value: reader.column("value", isPartMeasure, () => defaultMeasure(columns), true),
        labels: reader.boolean("labels", true),
        sort: reader.choice("sort", ["input", "value"] as const, "input"),
        seriesSettings: readSeriesSettings(reader),
      },
      issues: reader.issues,
    };
  },

  build(input): ChartDrawing {
    const { result, settings, context } = input;
    const levels = settings.path.map((name) =>
      requireColumn(result.columns, name, "a grouping of names"),
    );
    if (levels.length < LEVELS.min) {
      requireColumn(result.columns, null, "two groupings of names, one inside the other");
    }
    const value = columnNamed(result.columns, settings.value);
    if (value) requireAdditive(value);
    const names = levels.map(({ name }) => name);
    const issues = new IssueList(input);
    const kept = rowsMeeting(
      input.table,
      value ? [{ column: value.name, need: "zero-or-more" }] : [],
      issues,
    );
    const groups = names.map((name) => {
      const { codes, dictionary } = input.table.categories(name);
      return (row: number) => dictionary[codes[row] ?? -1] ?? EMPTY;
    });
    const amount = value ? amountsOf(result, value.name) : undefined;
    const each = value ? input.table.numbers(value.name) : undefined;
    const all = branchesOf(
      Array.from(kept.keys()).filter((row) => kept[row]),
      (row) => groups.map((key) => key(row)),
      (own) =>
        amount && each ? sumDigits(own.map((row) => amount(each[row] ?? 0))) : String(own.length),
      settings.sort,
    );
    // Herceg takes groups in the order rows first hold them.
    const rows = walk(all).flatMap((branch) => (branch.children.size === 0 ? branch.rows : []));
    const outermost = [...all.children.values()];
    const [only = all] = outermost;
    const root = outermost.length > 1 ? all : only;
    issues.add("folded", names.at(-1) ?? "", foldSmallest(root, MOST_LEAVES));

    // A row's path ends at the last group drawn around it, whose amount and
    // that of every one around that it holds, each in its level's column.
    const write =
      value === undefined
        ? (count: string) => writeDigits(count, undefined, context.locale)
        : amountWriter(input.fields, value, context);
    const own = ownFields(result);
    const paths = names.map((): string[] => []);
    const amounts = ["", ...names].map((): string[] => []);
    for (const { key, depth, rows: held, total } of walk(all)) {
      const written = write(total);
      for (const row of held) {
        (amounts[depth] ?? [])[row] = written;
        (paths[depth - 1] ?? [])[row] = key;
      }
    }
    const column = (texts: readonly string[]) => category(rows.map((row) => texts[row]));
    const data = rowsOf(input.table, rows, value ? [value.name] : [], {
      // Herceg draws no group of nothing: a zero is the least there is, which adds to no sum.
      ...(value && each
        ? { [value.name]: Float64Array.from(rows, (row) => each[row] || Number.MIN_VALUE) }
        : {}),
      ...recordByName(names.map((name, level) => [name, column(paths[level] ?? [])] as const)),
      ...recordByName(
        amounts.map((texts, level) => [own(`amount ${level}`), column(texts)] as const),
      ),
    });

    // Colored and named by the outermost grouping's values, as a treemap is.
    const top = names[0] ?? "";
    const keys = categoryValues(data, top);
    const { titles, scale } = chosenFor(keys, settings, context.theme);
    const fields: FieldRule[] = [
      ...withSeriesTitles(input.fields, top, titles),
      // A path cut short is of no group there: a missing name of the data has its own key.
      ...names.map((match) => ({ match, includeMissingCategory: false })),
    ];
    const nameOf = valueNames(fields, top);
    const say = wordsOf(context);
    const measure = value ? labelOf(fields, value) : say("Rows");
    const largest = outermost.sort(larger).slice(0, MOST_DESCRIBED);
    const options: ChartConfig = {
      ...baseOptions(input, settings),
      fields,
      messages: { all: say("Total") },
      scales: { color: scale },
      legend: false,
      marks: [
        tree(data, {
          id: "tree",
          path: names,
          ...(value ? { value: value.name } : {}),
          // In a small card the name of all rows makes room for the others: its part writes nothing.
          labels:
            settings.labels && isSmall(context)
              ? {
                  content: [
                    { field: top, level: 0 },
                    ...names.map((field, at) => ({ field, level: at + 1 })),
                  ],
                }
              : settings.labels,
          sort: "input",
          tooltip: {
            heading: [{ path: true }],
            content: [
              `${measure}: `,
              ...amounts.map((_, level) => ({ field: own(`amount ${level}`), level })),
            ],
          },
          description:
            largest.length > 0 &&
            say(
              outermost.length > largest.length
                ? "{measure} by {grouping}, the {limit} largest: {groups}."
                : "{measure} by {grouping}: {groups}.",
              {
                measure,
                grouping: levels[0] === undefined ? "" : labelOf(fields, levels[0]),
                limit: largest.length,
                groups: largest
                  .map(({ key, total }) => `${nameOf(key)} ${write(total)}`)
                  .join(", "),
              },
            ),
        }),
      ],
    };
    return {
      kind: "chart",
      options,
      series: seriesInfo(keys, nameOf, scale),
      marks: {
        tree: { table: data, dimensions: names, measures: value ? [value.name] : [] },
      },
      truncated: result.truncated,
      issues: issues.issues,
    };
  },
};

/** The most outermost groups the description says, with their amounts: a sentence's worth. */
const MOST_DESCRIBED = 10;
