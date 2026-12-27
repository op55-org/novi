import { type ClickedValue, valueAt } from "@novi/core";
import {
  type ChartConfig,
  type ColumnInput,
  category,
  encodedCategory,
  graph,
  table,
} from "herceg";
import type { FieldRule } from "herceg/fields";
import { amountWriter, layoutAmounts } from "../../charts/amounts.ts";
import {
  baseOptions,
  isSmall,
  MOVABLE_VIEW,
  requireColumn,
  valueNames,
} from "../../charts/common.ts";
import {
  defaultMeasure,
  isNameGrouping,
  isPartMeasure,
  requireAdditive,
} from "../../charts/parts.ts";
import { clickedValues, fromValue } from "../../click.ts";
import { columnNamed, family, type VizColumn } from "../../columns.ts";
import type { BuildInput, ChartDrawing, VisualizationImplementation } from "../../contracts.ts";
import { amountsOf, compareDigits, exactColumn, sumDigits, writeDigits } from "../../exact.ts";
import { labelOf } from "../../fields.ts";
import { IssueList, keptRows, rowsMeeting, tableOf } from "../../issues.ts";
import { recordByName } from "../../records.ts";
import {
  type CommonSettings,
  columnsSection,
  readCommon,
  SettingsReader,
  titleSection,
} from "../../settings.ts";
import { EMPTY, type HercegTable, MARK } from "../../table.ts";
import { wordsOf } from "../../words.ts";

export interface NetworkSettings extends CommonSettings {
  /** The grouping links start from. */
  source: string | null;
  /** The grouping they go to: a name in both is one thing. */
  target: string | null;
  /** What a link's width adds up: a measure; null counts its rows. */
  value: string | null;
  /** Arrows from a link's start to its end; without, links both ways between two things are one. */
  arrows: boolean;
  /** Things as large as their links add up to; else all alike. */
  sized: boolean;
  labels: boolean;
  /** Things placed near what they link to, around a circle, or in layers from start to end. */
  layout: "links" | "circle" | "layers";
}

/**
 * The most links and things drawn, the same ones at every size. In a small
 * card (240 by 160 pixels) one of 100 links among 80 things can still be
 * followed from end to end; past them the middle is a knot, and on a page
 * the names between them go.
 */
export const MOST_LINKS = 100;
export const MOST_THINGS = 80;

const LAYOUTS = { links: "force", circle: "circular", layers: "layered" } as const;

export const implementation: VisualizationImplementation<NetworkSettings> = {
  panel: {
    sections: [
      {
        title: "Data",
        controls: [
          {
            kind: "column",
            key: "source",
            label: "From",
            accepts: { role: "dimension", families: ["string", "boolean"] },
            min: 1,
            max: 1,
          },
          {
            kind: "column",
            key: "target",
            label: "To",
            accepts: { role: "dimension", families: ["string", "boolean"] },
            min: 1,
            max: 1,
            apartFrom: ["source"],
          },
          {
            kind: "column",
            key: "value",
            label: "Width",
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
          {
            kind: "choice",
            key: "layout",
            label: "Layout",
            options: [
              { value: "links", label: "By links" },
              { value: "circle", label: "In a circle" },
              { value: "layers", label: "In layers" },
            ],
          },
          { kind: "toggle", key: "labels", label: "Names" },
          { kind: "toggle", key: "arrows", label: "Arrows" },
          { kind: "toggle", key: "sized", label: "Size by links" },
        ],
      },
      titleSection(),
      columnsSection(),
    ],
  },

  resolve(columns, _stats, stored) {
    const reader = new SettingsReader(columns, stored, implementation.panel);
    const names = columns.filter(isNameGrouping);
    const first = (free: (column: VizColumn) => boolean) => names.find(free)?.name ?? null;
    return {
      settings: {
        ...readCommon(reader),
        source: reader.column("source", isNameGrouping, first),
        target: reader.column("target", isNameGrouping, first),
        value: reader.column("value", isPartMeasure, () => defaultMeasure(columns), true),
        arrows: reader.boolean("arrows", true),
        sized: reader.boolean("sized", true),
        labels: reader.boolean("labels", true),
        layout: reader.choice("layout", ["links", "circle", "layers"] as const, "links"),
      },
      issues: reader.issues,
    };
  },

  build(input): ChartDrawing {
    const { result, settings, context } = input;
    const source = requireColumn(
      result.columns,
      settings.source,
      "a grouping the links start from",
    );
    const target = requireColumn(result.columns, settings.target, "a grouping the links go to");
    const value = columnNamed(result.columns, settings.value);
    if (value) requireAdditive(value);
    const issues = new IssueList(input);
    const kept = rowsMeeting(
      input.table,
      value ? [{ column: value.name, need: "positive" }] : [],
      issues,
    );
    const { things, ...found } = linksOf(input, { source, target, value }, kept, issues);
    const width = value?.name ?? ROWS;
    const links = keptRows(found.table, kept, [
      ...new Set([source.name, target.name, found.from, found.to, width]),
    ]);
    const say = wordsOf(context);
    const write = value
      ? amountWriter(input.fields, value, context)
      : (count: string) => writeDigits(count, undefined, context.locale);
    // What a thing's links add up to, and of links both ways, what each way does.
    const amountOf = ({ total, into, out }: Thing) =>
      settings.arrows && into !== "0" && out !== "0"
        ? say("{total} ({into} in, {out} out)", {
            total: write(total),
            into: write(into),
            out: write(out),
          })
        : write(total);
    const nodes = table(
      recordByName<ColumnInput>([
        [NODE, category(things.map(({ key }) => key))],
        [
          SIZE,
          // Past every double, as large as a thing can be.
          exactColumn(
            things.map(({ total }) => total),
            things.length,
          ).values.map((size) => (Number.isNaN(size) ? Number.MAX_VALUE : size)),
        ],
        [AMOUNT_TEXT, category(things.map(amountOf))],
      ]),
    );
    // A thing is written as the grouping that names it writes its values: "Yes" for true.
    const names = things.map(({ key, name, starts }) => ({
      value: key,
      text: valueNames(input.fields, starts ? source.name : target.name)(name),
    }));
    const fields: FieldRule[] = [
      ...input.fields,
      { match: ROWS, label: say("Rows"), format: { maximumFractionDigits: 0 } },
      // A thing has one name at either end of a link: where they differ, Herceg writes none.
      { match: NODE, mappings: names },
      { match: found.from, label: labelOf(input.fields, source), mappings: names },
      { match: found.to, label: labelOf(input.fields, target), mappings: names },
    ];
    if (value) {
      // Herceg writes a link's amount: of the rows from one end to the other, or both ways.
      const ends = [found.from, found.to].map((field) => ({
        write: valueNames(fields, field),
        at: (row: number) => String(links.value(field, row)),
      }));
      const both = {
        key: (row: number) => {
          const names = ends.map(({ at }) => at(row));
          return JSON.stringify(settings.arrows ? names : names.sort());
        },
        name: (row: number) =>
          ends.map((end) => end.write(end.at(row))).join(settings.arrows ? " → " : " — "),
      };
      fields.push(...layoutAmounts(input, issues, links, value, fields, [both]));
    }
    const options: ChartConfig = {
      ...baseOptions(input, settings),
      fields,
      legend: false,
      marks: [
        graph(links, {
          id: "network",
          source: found.from,
          target: found.to,
          // Links of a row each are alike: a width would say nothing.
          ...(value !== undefined || found.repeated ? { value: width } : {}),
          directed: settings.arrows,
          // Every thing drawn is named where its name covers nothing; by itself Herceg names fewer.
          labels: settings.labels && { max: MOST_THINGS },
          layout: LAYOUTS[settings.layout],
          nodes,
          node: NODE,
          ...(settings.sized ? { size: SIZE } : {}),
          nodeTooltip: { content: [{ series: true }, ": ", { field: AMOUNT_TEXT }] },
        }),
      ],
      ...(context.mode === "interactive" && !isSmall(context) ? { interaction: MOVABLE_VIEW } : {}),
    };
    const stands = {
      dimensions: [source.name, target.name],
      measures: value ? [value.name] : [],
    };
    const drawing: Omit<ChartDrawing, "marks"> = {
      kind: "chart",
      options,
      series: [],
      truncated: result.truncated,
      issues: issues.issues,
    };
    // A thing's number is of the rows of its links, whichever end it is at,
    // and is read as any number of several rows is.
    const ofThings = { ...stands, table: nodes, members: things.map(({ rows }) => rows) };
    return {
      ...drawing,
      marks: {
        network: {
          ...stands,
          table: links,
          // A link is read by its rows, as any item is.
          click: (item) => {
            const picked = item.rows?.();
            if (picked === undefined || (picked.table as unknown) !== nodes) return undefined;
            const thing = things[picked.positions[0] ?? -1];
            if (thing === undefined) return [];
            return value === undefined
              ? endsOf(result, { source, target }, thing)
              : clickedValues(
                  { target: item },
                  { result, drawing: { ...drawing, marks: { network: ofThings } } },
                );
          },
        },
      },
    };
  },
};

/** The fields of the links' and things' tables beside the result's: no column is named so. */
const ROWS = `${MARK}rows`;
const FROM = `${MARK}from`;
const TO = `${MARK}to`;
const SIZE = `${MARK}size`;
const NODE = `${MARK}node`;
const AMOUNT_TEXT = `${MARK}amount text`;

interface Ends {
  source: VizColumn;
  target: VizColumn;
  /** What a link's width adds up; its rows, where there is none. */
  value: VizColumn | undefined;
}

/** A thing drawn. */
interface Thing {
  /** What it is told apart by, and its name's key in the grouping that names it. */
  key: string;
  name: string;
  /** Whether a row drawn starts from it. */
  starts: boolean;
  /** What its links drawn add up to, in digits, one to itself once; and those into it, and out of it. */
  total: string;
  into: string;
  out: string;
  /** The rows of those links; of a thing drawn alone, those that name it and nothing it is linked to. */
  rows: number[];
  /** The end of all those rows it is at, if it is one: they start from it, or go to it. */
  end: "source" | "target" | undefined;
}

interface Found {
  /** The rows' ends, none where the result has none, and the width each adds. */
  table: HercegTable;
  /** The table's fields that tell a link's ends apart. */
  from: string;
  to: string;
  /** Each thing drawn, in the order rows first name them. */
  things: Thing[];
  /** Whether some link is of several rows. */
  repeated: boolean;
}

/**
 * Reads the rows flagged as drawn as links, and flags off those that are
 * none, or are past the most there is room for, counting each: a row that
 * names neither end, links that add up past every double, and the thinnest
 * past `MOST_LINKS`, or past the widest whose ends are `MOST_THINGS`. A row
 * that names one end alone is no link to an "(empty)" thing, which would tie
 * together what has nothing in common: the thing it names is drawn alone,
 * while there is room, and Herceg, which would count the row as left out, is
 * not handed it.
 */
function linksOf(
  input: BuildInput<NetworkSettings>,
  { source, target, value }: Ends,
  kept: Uint8Array,
  issues: IssueList,
): Found {
  // The text "true" and a yes or no are two things, though a table holds both as "true".
  const typed = family(source) !== family(target);
  const from = endOf(input.table, source, typed);
  const to = endOf(input.table, target, typed);
  const each = value && input.table.numbers(value.name);
  const digits = value && amountsOf(input.result, value.name);
  const pairs = new Map<string, { ends: string[]; total: string; rows: number[] }>();
  // Ends in the order rows first hold them, with those of no link among them.
  const order: { key: string; name: string; starts: boolean; row: number; pair?: string }[] = [];
  for (let row = 0; row < kept.length; row++) {
    if (!kept[row]) continue;
    const [a, b] = [from.at(row), to.at(row)];
    if (a === undefined || b === undefined) {
      const only = a ?? b;
      if (only === undefined) {
        kept[row] = 0;
        issues.add("missing", source.name, 1);
        continue;
      }
      kept[row] = 0;
      order.push({ ...only, starts: a !== undefined, row });
      continue;
    }
    // Without arrows, a link one way and one back are the same.
    const ends = [a.key, b.key];
    const pair = JSON.stringify(input.settings.arrows ? ends : ends.sort());
    const held = pairs.get(pair);
    if (held === undefined) pairs.set(pair, { ends, total: "0", rows: [row] });
    else held.rows.push(row);
    order.push({ ...a, starts: true, row, pair }, { ...b, starts: false, row, pair });
  }
  const leaveOut = (key: string, rows: readonly number[]) => {
    pairs.delete(key);
    for (const row of rows) kept[row] = 0;
  };
  for (const [key, pair] of pairs) {
    // Added as Herceg adds them, which has no width for such a link.
    if (value && each && pair.rows.reduce((sum, row) => sum + (each[row] ?? 0), 0) === Infinity) {
      leaveOut(key, pair.rows);
      issues.add("too-large", value.name, pair.rows.length);
      continue;
    }
    pair.total =
      each && digits
        ? sumDigits(pair.rows.map((row) => digits(each[row] ?? 0)))
        : String(pair.rows.length);
  }
  // The widest there is room for: past the first that does not fit, none thinner is drawn.
  const widest = [...pairs].sort(([, one], [, other]) => compareDigits(other.total, one.total));
  const named = new Set<string>();
  let shown = 0;
  for (const [, { ends }] of widest) {
    // Both ends of a link from a thing to itself are one thing.
    const more = [...new Set(ends)].filter((key) => !named.has(key));
    if (shown === MOST_LINKS || named.size + more.length > MOST_THINGS) break;
    for (const key of more) named.add(key);
    shown++;
  }
  for (const [key, pair] of widest.slice(shown)) {
    leaveOut(key, pair.rows);
    issues.add("thin-link", value?.name ?? target.name, pair.rows.length, {
      words: { limit: String(shown) },
    });
  }
  const things = new Map<
    string,
    Pick<Thing, "key" | "name" | "starts"> & { pairs: Set<string>; alone: number[] }
  >();
  for (const { key, name, starts, row, pair } of order) {
    if (pair !== undefined && !pairs.has(pair)) continue;
    // Things with no link, in what room those with one leave.
    const room = named.has(key) || named.size < MOST_THINGS;
    if (room) named.add(key);
    if (pair === undefined) {
      const absent = starts ? target.name : source.name;
      issues.add(room ? "no-link" : "no-room", absent, 1);
    }
    if (!room) continue;
    let thing = things.get(key);
    if (thing === undefined) {
      thing = { key, name, starts, pairs: new Set(), alone: [] };
      things.set(key, thing);
    }
    // Named as the first of the two groupings that has a row from it writes it.
    if (starts && !thing.starts) Object.assign(thing, { starts, name });
    if (pair !== undefined) thing.pairs.add(pair);
    else thing.alone.push(row);
  }
  const plain = [
    [source.name, from.column],
    [target.name, to.column],
  ] as const;
  return {
    table: tableOf(
      recordByName<ColumnInput>([
        ...plain,
        ...(typed
          ? ([
              [FROM, from.typed],
              [TO, to.typed],
            ] as const)
          : []),
        [
          value?.name ?? ROWS,
          each ? Float64Array.from(each) : new Float64Array(kept.length).fill(1),
        ],
      ]),
      input.table,
    ),
    from: typed ? FROM : source.name,
    to: typed ? TO : target.name,
    things: [...things.values()].map(({ pairs: own, alone, ...thing }) => {
      const links = [...own].flatMap((pair) => pairs.get(pair) ?? []);
      const rows = links.length > 0 ? links.flatMap((link) => link.rows) : alone;
      const sum = (some: typeof links) => sumDigits(some.map(({ total }) => total));
      const at = (end: typeof from) => rows.every((row) => end.at(row)?.key === thing.key);
      return {
        ...thing,
        total: sum(links),
        into: sum(links.filter(({ ends }) => ends[1] === thing.key)),
        out: sum(links.filter(({ ends }) => ends[0] === thing.key)),
        rows,
        end: at(from) ? "source" : at(to) ? "target" : undefined,
      };
    }),
    repeated: [...pairs.values()].some((pair) => pair.rows.length > 1),
  };
}

/** The key a yes or no is told apart by from a text that reads the same: one of Novi's own. */
const boolKey = (label: string): string => `${MARK}${label}`;

/** One end of each row's link: its name's key, or none where the result has no value. */
function endOf(source: HercegTable, column: VizColumn, typed: boolean) {
  const { codes, dictionary } = source.categories(column.name);
  const empty = dictionary.indexOf(EMPTY);
  const own = Int32Array.from(codes, (code) => (code === empty ? -1 : code));
  const keyOf = typed && family(column) === "boolean" ? boolKey : (label: string) => label;
  return {
    /** The names as the result's table holds them, and as they are told apart from the other end's. */
    column: encodedCategory(own, [...dictionary]),
    typed: encodedCategory(own, dictionary.map(keyOf)),
    at(row: number): { key: string; name: string } | undefined {
      const name = dictionary[own[row] ?? -1];
      return name === undefined ? undefined : { key: keyOf(name), name };
    },
  };
}

/**
 * What a click on a thing stands for where its size counts rows, which is
 * no number of the result's to name their groups by: the end it is at in
 * all of them, or both their ends, where that says exactly them. Nothing
 * where neither does: no filter says "either end" of links both ways, and
 * a row among them that is not drawn is said beside the drawing, never
 * opened by a click.
 */
function endsOf(
  result: BuildInput<unknown>["result"],
  { source, target }: Pick<Ends, "source" | "target">,
  { rows, end }: Thing,
): ClickedValue[] {
  const [first] = rows;
  if (first === undefined || end === undefined) return [];
  const own = new Set(rows);
  const mine = end === "source" ? source : target;
  for (const columns of [[mine], [source, target]]) {
    const held = columns.map((column) => {
      const data = result.data[result.columns.findIndex(({ name }) => name === column.name)] ?? [];
      return { column, data, raw: valueAt(data, first) };
    });
    let exact = true;
    for (let row = 0; exact && row < result.rowCount; row++) {
      exact = held.every(({ data, raw }) => valueAt(data, row) === raw) === own.has(row);
    }
    if (exact) return held.map(({ column, raw }) => fromValue(column, raw, result.timeZone));
  }
  return [];
}
