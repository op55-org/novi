import { type ClickedValue, SERIES_SETTINGS_KEY, valueAt } from "@novi/core";
import {
  type ChartConfig,
  type ColumnInput,
  category,
  encodedCategory,
  estimateText,
  point,
  segment,
  table,
  text,
} from "herceg";
import {
  baseOptions,
  isSmall,
  requireColumn,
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
import { fromValue } from "../../click.ts";
import { colorScale, emptyColor } from "../../colors.ts";
import { columnNamed } from "../../columns.ts";
import type { ChartDrawing, SeriesInfo, VisualizationImplementation } from "../../contracts.ts";
import { amountsOf, compareDigits, exactColumn, sumDigits, writeDigits } from "../../exact.ts";
import { formatOf, labelOf } from "../../fields.ts";
import { IssueList, rowsMeeting } from "../../issues.ts";
import { ownValue, recordByName } from "../../records.ts";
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
import { isEmptyKey, keyText, MARK } from "../../table.ts";
import { themeFor } from "../../theme.ts";
import { wordsOf } from "../../words.ts";
import { type Branch, branchesOf, foldSmallest, placeBranches, walk } from "./branches.ts";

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
 * The most innermost groups drawn. A page 480 pixels high gives each of 60
 * eight, a point's own; past it they run into one another.
 */
export const MOST_LEAVES = 60;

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
    if (Array.isArray(stored.path) && stored.path.length < LEVELS.min) {
      reader.issues.push({
        key: "path",
        message: "A tree needs two groupings or more; those that fit are drawn.",
      });
    }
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
    const issues = new IssueList(input);
    const kept = rowsMeeting(
      input.table,
      value ? [{ column: value.name, need: "zero-or-more" }] : [],
      issues,
    );

    const amount = value ? amountsOf(result, value.name) : undefined;
    const each = value ? input.table.numbers(value.name) : undefined;
    const groups = levels.map(({ name }) => input.table.categories(name));
    const root = branchesOf(
      Array.from(kept.keys()).filter((row) => kept[row]),
      (row) => groups.map(({ codes, dictionary }) => dictionary[codes[row] ?? -1] ?? ""),
      (rows) =>
        amount && each ? sumDigits(rows.map((row) => amount(each[row] ?? 0))) : String(rows.length),
      settings.sort,
    );
    const inner = levels.at(-1)?.name ?? "";
    issues.add("folded", inner, foldSmallest(root, levels.length, MOST_LEAVES), {
      words: { limit: String(MOST_LEAVES) },
    });
    const { leaves, columns } = placeBranches(root);
    // No group at all, where no row is drawn.
    const branches = root.rows.length === 0 ? [] : walk(root);

    // Colored and named by the outermost grouping's values, as a treemap is.
    const keys = [
      ...new Set(branches.flatMap(({ keys: [top] }) => (top === undefined ? [] : [top]))),
    ];
    const overrides = recordByName<string>();
    const titles = recordByName<string>();
    for (const key of keys) {
      const own = ownValue(settings.seriesSettings, key);
      if (own?.color) overrides[key] = own.color;
      if (own?.title) titles[key] = own.title;
    }
    const scale = colorScale(keys, context.theme, overrides);
    scale.map[ALL] = emptyColor(context.theme);
    const say = wordsOf(context);
    const [outermost] = levels;
    const fields = withSeriesTitles(input.fields, outermost?.name ?? "", titles);
    const writers = levels.map(({ name }) => valueNames(fields, name));
    const nameOf = (branch: Branch, level = branch.keys.length - 1) => {
      const key = branch.keys[level];
      return key === undefined ? say("Total") : (writers[level]?.(key) ?? key);
    };
    const series: SeriesInfo[] = keys.map((key) => ({
      key,
      label: writers[0]?.(key) ?? key,
      color: scale.map[key] ?? "",
    }));

    // Names stand past the last column's points and before the others', in
    // room of their own at both sides, each cut to the room it has. In a
    // small card the outermost groups' come first: the point of all goes
    // without its name, and the innermost groups' take less.
    const small = isSmall(context);
    const named = settings.labels;
    const isLeaf = (branch: Branch) => branch.children.length === 0;
    const isAll = (branch: Branch) => branch.keys.length === 0;
    const widest = (some: readonly Branch[], most: number) =>
      named
        ? Math.min(
            Math.round(most),
            Math.ceil(Math.max(0, ...some.map((one) => measured(nameOf(one)))) + NAME_GAP),
          )
        : NAME_GAP;
    const before = widest(
      branches.filter((one) => one.depth === 0 && !isLeaf(one) && !(small && isAll(one))),
      context.width * (small ? 0.18 : 0.25),
    );
    const after = widest(branches.filter(isLeaf), context.width * (small ? 0.3 : 0.35));
    const steps = Math.max(1, columns - 1);
    const column = Math.max(1, (context.width - before - after) / steps);
    // As large as there is room for between two leaves. The plot reaches a
    // point's radius past its first and last columns, which draws theirs whole.
    const between = context.height / Math.max(1, leaves);
    const largest = Math.max(3, Math.min(small ? 8 : 12, between * 0.7));
    const edge = largest / column;
    const roomOf = (branch: Branch) =>
      (isLeaf(branch) ? after : branch.depth === 0 ? before : column * 0.8) - NAME_GAP;

    const amounts = exactColumn(
      branches.map((branch) => branch.total),
      branches.length,
    ).values;
    const format = value ? formatOf(fields, value.name) : undefined;
    const amountName = value ? labelOf(fields, value) : say("Rows");
    const written = (branch: Branch) => writeDigits(branch.total, format, context.locale);
    const size = value?.name ?? ROWS;
    const data = recordByName<ColumnInput>([
      [DEPTH, Float64Array.from(branches, (branch) => branch.depth)],
      [PLACE, Float64Array.from(branches, (branch) => -branch.place)],
      [FROM_DEPTH, Float64Array.from(branches, (branch) => branch.parent?.depth ?? Number.NaN)],
      [
        FROM_PLACE,
        Float64Array.from(branches, (branch) =>
          branch.parent === undefined ? Number.NaN : -branch.parent.place,
        ),
      ],
      [size, amounts],
      [TOP, category(branches.map((branch) => branch.keys[0] ?? ALL))],
      [
        PATH,
        category(
          branches.map((branch) =>
            branch.keys.length === 0
              ? nameOf(branch)
              : branch.keys.map((_, level) => nameOf(branch, level)).join(" / "),
          ),
        ),
      ],
      [AMOUNT_TEXT, category(branches.map((branch) => `${amountName}: ${written(branch)}`))],
      ...levels.map(
        ({ name }, level) =>
          [name, keyColumn(branches.map((branch) => branch.keys[level]))] as const,
      ),
    ]);
    const drawn = table(data, { origin: input.table });
    const labels = branches.map((branch) =>
      small && isAll(branch) ? "" : cut(nameOf(branch), roomOf(branch)),
    );
    const some = (keep: (branch: Branch, row: number) => boolean) => {
      const rows = branches.flatMap((branch, row) => (keep(branch, row) ? [row] : []));
      const columns: Record<string, ColumnInput> = {
        [TOP]: category(rows.map((row) => branches[row]?.keys[0] ?? ALL)),
        [NAME]: category(rows.map((row) => labels[row] ?? "")),
      };
      for (const field of [DEPTH, PLACE, FROM_DEPTH, FROM_PLACE]) {
        const all = drawn.numbers(field);
        columns[field] = Float64Array.from(rows, (row) => all[row] ?? Number.NaN);
      }
      return table(columns, { origin: drawn });
    };
    const names = (leaf: boolean) =>
      text(
        some((branch, row) => isLeaf(branch) === leaf && labels[row] !== ""),
        {
          id: leaf ? "names" : "group-names",
          x: { field: DEPTH, offset: leaf ? largest + 4 : -largest - 4 },
          y: PLACE,
          label: {
            field: NAME,
            overlap: "hide",
            // The outer groups' names before the many inside them.
            priority: leaf ? 0 : 1,
            style: { align: leaf ? "start" : "end", verticalAlign: "middle", fontSize: NAME_SIZE },
          },
          clip: false,
          pick: false,
          inspect: false,
        },
      );
    // To the library a tree is points and segments at places, which say
    // nothing to someone who cannot see it: the groups and amounts do.
    const outer = branches.filter((branch) => branch.keys.length === 1);
    const largestOuter = [...outer]
      .sort((a, b) => compareDigits(b.total, a.total))
      .slice(0, MOST_DESCRIBED);
    const groupsSaid = say(
      outer.length > MOST_DESCRIBED
        ? "{measure} by {grouping}, the {limit} largest: {groups}."
        : "{measure} by {grouping}: {groups}.",
      {
        measure: amountName,
        grouping: outermost === undefined ? "" : labelOf(fields, outermost),
        limit: MOST_DESCRIBED,
        groups: largestOuter.map((branch) => `${nameOf(branch)} ${written(branch)}`).join(", "),
      },
    );
    const base = baseOptions(input, settings);
    const theme = themeFor(context.theme);
    const options: ChartConfig = {
      ...base,
      ...(outer.length > 0
        ? { description: [base.description, groupsSaid].filter(Boolean).join(" ") }
        : {}),
      // The pointer draws no line across the plot: a level is no value on an axis.
      theme: { ...theme, style: { ...theme.style, crosshair: { stroke: "none" } } },
      fields: [
        ...fields,
        {
          match: TOP,
          label: outermost === undefined ? "" : labelOf(fields, outermost),
          mappings: [
            ...series.map(({ key, label }) => ({ value: key, text: label })),
            { value: ALL, text: say("Total") },
          ],
        },
        { match: DEPTH, label: say("Level") },
        { match: PLACE, label: say("Place") },
        { match: ROWS, label: say("Rows"), format: { maximumFractionDigits: 0 } },
      ],
      scales: { color: scale },
      legend: false,
      padding: { left: before - largest, right: after - largest, top: 8, bottom: 8 },
      x: { show: false, grid: false, domain: [-edge, steps + edge] },
      y: { show: false, grid: false, domain: [-Math.max(1, leaves) + 0.5, 0.5] },
      marks: [
        segment(
          some((branch) => branch.parent !== undefined),
          {
            id: "branches",
            x: [FROM_DEPTH, DEPTH],
            y: [FROM_PLACE, PLACE],
            series: TOP,
            width: 1,
            pick: false,
            inspect: false,
          },
        ),
        point(drawn, {
          id: "groups",
          x: DEPTH,
          y: PLACE,
          size,
          radiusRange: [2, largest],
          series: TOP,
          legend: false,
          tooltip: { heading: [{ field: PATH }], content: [{ field: AMOUNT_TEXT }] },
        }),
        ...(named ? [names(true), names(false)] : []),
      ],
    };
    return {
      kind: "chart",
      options,
      series,
      annotations: ["branches", ...(named ? ["names", "group-names"] : [])],
      marks: {
        groups: {
          table: drawn,
          members: branches.map((branch) => branch.rows),
          dimensions: levels.map(({ name }) => name),
          measures: value ? [value.name] : [],
          // A group stands for the values that lead to it; the one that
          // holds all of them, for nothing a filter could say. An innermost
          // one of one row names its amount too; a group around others adds
          // them up, and one row left of several is not what it holds.
          click: (target) => {
            const branch = branches[target.rows?.().positions[0] ?? target.row ?? -1];
            if (branch === undefined) return [];
            const values = branch.keys.flatMap((key, level): ClickedValue[] => {
              const grouping = levels[level];
              return grouping === undefined
                ? []
                : [fromValue(grouping, isEmptyKey(key) ? null : keyText(key), result.timeZone)];
            });
            const [only] = branch.rows;
            const own =
              value && result.data[result.columns.findIndex((one) => one.name === value.name)];
            const alone = branch.rows.length === 1 && branch.keys.length === levels.length;
            return value && own && only !== undefined && alone
              ? [...values, fromValue(value, valueAt(own, only), result.timeZone)]
              : values;
          },
        },
      },
      truncated: result.truncated,
      issues: issues.issues,
    };
  },
};

// The fields of the drawing's table beside the result's: no column is named so.
const DEPTH = `${MARK}depth`;
const PLACE = `${MARK}place`;
const FROM_DEPTH = `${MARK}parent depth`;
const FROM_PLACE = `${MARK}parent place`;
const TOP = `${MARK}top`;
const ROWS = `${MARK}rows`;
const NAME = `${MARK}name`;
const PATH = `${MARK}path`;
const AMOUNT_TEXT = `${MARK}amount text`;

/** The key of the group that holds every outermost one, among their colors. */
const ALL = `${MARK}all`;

/** The most outermost groups the description says, with their amounts: a sentence's worth. */
const MOST_DESCRIBED = 10;

const NAME_SIZE = 11;
/** Pixels between a name and the edge of its room, a point's radius among them. */
const NAME_GAP = 18;

const measured = (name: string): number => estimateText(name, `${NAME_SIZE}px sans-serif`);

/** The fewest letters of a name cut short that still say which it is. */
const FEWEST_LETTERS = 4;

/**
 * A name on one line, cut short with "…" where it is wider than its room;
 * nothing where too few of its letters would be left.
 */
function cut(name: string, room: number): string {
  const line = name.replace(/\s+/g, " ");
  if (measured(line) <= room) return line;
  const letters = [...line];
  while (letters.length > 0 && measured(`${letters.join("")}…`) > room) letters.pop();
  return letters.length < FEWEST_LETTERS ? "" : `${letters.join("").trimEnd()}…`;
}

/** Keys as a category column, none where a group lies above the level. */
function keyColumn(keys: readonly (string | undefined)[]): ColumnInput {
  const codes = new Map<string, number>();
  return encodedCategory(
    Int32Array.from(keys, (key) => {
      if (key === undefined) return -1;
      const code = codes.get(key) ?? codes.size;
      codes.set(key, code);
      return code;
    }),
    [...codes.keys()],
  );
}
