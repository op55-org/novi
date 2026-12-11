import type { ResultSet } from "@novi/core";
import { type ColumnSpec, makeResult, periods } from "../src/fixtures.ts";
import { EMPTY } from "../src/index.ts";

/**
 * Results made as a cross of what a drawing can get wrong: each kind of
 * grouping (a name, a time, a number, bins of a number) alone and in
 * pairs (two times among them), with one or two measures that add up or
 * not, and each of those with a missing value in each column in turn,
 * negative and zero values, values of both signs in every stack (each
 * place's series, and each row's measures, alternate in sign), a group on
 * two rows, a row left out (so the series of two groupings do not cover
 * the same positions), a period with no rows, names that read alike (the
 * empty group's key's own characters, a text beginning with them,
 * "(empty)", and "null", beside a group of no value), and the rows cut
 * short.
 */

type Value = string | number | null;

interface Grouping {
  spec: ColumnSpec;
  values: readonly Value[];
}

const MONTHS = periods({ year: 2026, month: 1 }, 3, "month");
const DAYS = periods({ year: 2026, month: 1, day: 5 }, 2, "day");

const GROUPINGS = {
  name: {
    spec: { name: "team", displayName: "Team", baseType: "string" },
    values: ["A", "B", "C"],
  },
  other: {
    spec: { name: "region", displayName: "Region", baseType: "string" },
    values: ["East", "West"],
  },
  time: {
    spec: { name: "month", displayName: "Month", baseType: "datetime", unit: "month" },
    values: MONTHS,
  },
  day: {
    spec: { name: "day", displayName: "Day", baseType: "datetime", unit: "day" },
    values: DAYS,
  },
  number: {
    spec: { name: "size", displayName: "Size", baseType: "integer" },
    values: [10, 20, 30],
  },
  bins: {
    spec: {
      name: "change_bins",
      displayName: "Change: 10 bins",
      baseType: "integer",
      binning: { width: 10, origin: 0 },
    },
    values: [-10, 0, 10],
  },
} satisfies Record<string, Grouping>;

/**
 * The name grouping's values as texts that read alike: the empty group's
 * key's own characters, a text beginning with them, and "(empty)".
 */
const READ_ALIKE: Readonly<Record<string, string>> = {
  A: EMPTY,
  B: `${EMPTY}genuine`,
  C: "(empty)",
};

const COUNT: ColumnSpec = {
  name: "count",
  displayName: "Count",
  baseType: "integer",
  kind: "aggregation",
  additive: true,
};
const TOTAL: ColumnSpec = {
  name: "total",
  displayName: "Total",
  baseType: "float",
  kind: "aggregation",
  additive: true,
};
const AVERAGE: ColumnSpec = {
  name: "average",
  displayName: "Average",
  baseType: "float",
  kind: "aggregation",
  additive: false,
};

const SHAPES: readonly (readonly Grouping[])[] = [
  [],
  [GROUPINGS.name],
  [GROUPINGS.time],
  [GROUPINGS.number],
  [GROUPINGS.bins],
  [GROUPINGS.name, GROUPINGS.other],
  [GROUPINGS.time, GROUPINGS.name],
  [GROUPINGS.name, GROUPINGS.number],
  [GROUPINGS.time, GROUPINGS.number],
  [GROUPINGS.time, GROUPINGS.day],
];

const MEASURES: readonly (readonly ColumnSpec[])[] = [
  [COUNT],
  [COUNT, AVERAGE],
  [COUNT, TOTAL],
  [AVERAGE],
];

/** Every row of a grid of the groupings' values, with measures from a sequence. */
function grid(groupings: readonly Grouping[], measures: readonly ColumnSpec[]): Value[][] {
  let rows: Value[][] = [[]];
  for (const grouping of groupings) {
    rows = rows.flatMap((row) => grouping.values.map((value) => [...row, value]));
  }
  return rows.map((row, index) => [
    ...row,
    ...measures.map((measure, which) =>
      measure.additive ? 3 + ((index * 7 + which * 5) % 11) : 10.5 + ((index * 3 + which) % 5),
    ),
  ]);
}

/** A result's name in a failure: its groupings and measures. */
function nameOf(groupings: readonly Grouping[], measures: readonly ColumnSpec[]): string {
  const by = groupings.map((grouping) => grouping.spec.name).join(" and ") || "nothing";
  return `${measures.map((measure) => measure.name).join(" and ")} by ${by}`;
}

/** The base results: each shape with each set of measures, as they are. */
export function crossBases(): { name: string; result: ResultSet }[] {
  return [
    ...SHAPES.flatMap((groupings) =>
      MEASURES.map((measures) => ({
        name: nameOf(groupings, measures),
        result: makeResult(
          [...groupings.map((grouping) => grouping.spec), ...measures],
          grid(groupings, measures),
        ),
      })),
    ),
    placed(),
  ];
}

/**
 * Places named two ways (a city, and its country), where each lies, and a
 * count: what a map's pickers can choose among.
 */
function placed(): { name: string; result: ResultSet } {
  return {
    name: "count by city and country, placed",
    result: makeResult(
      [
        { name: "city", displayName: "City", baseType: "string", semanticType: "city" },
        { name: "country", displayName: "Country", baseType: "string" },
        { name: "latitude", displayName: "Latitude", baseType: "float", semanticType: "latitude" },
        {
          name: "longitude",
          displayName: "Longitude",
          baseType: "float",
          semanticType: "longitude",
        },
        COUNT,
      ],
      [
        ["Podgorica", "Montenegro", 42.441, 19.263, 12],
        ["Belgrade", "Serbia", 44.787, 20.457, 30],
        ["Novi Sad", "Serbia", 45.267, 19.833, 7],
        ["Sarajevo", "Bosnia and Herzegovina", 43.856, 18.413, 18],
      ],
    ),
  };
}

/** Every result of the cross: the bases, and each with what can go wrong. */
export function crossResults(): { name: string; result: ResultSet }[] {
  return SHAPES.flatMap((groupings) =>
    MEASURES.flatMap((measures) => {
      const specs = [...groupings.map((grouping) => grouping.spec), ...measures];
      const rows = grid(groupings, measures);
      const name = nameOf(groupings, measures);
      const out = [{ name, result: makeResult(specs, rows) }];
      const changed = (label: string, change: (copy: Value[][]) => Value[][]) =>
        out.push({
          name: `${name}, ${label}`,
          result: makeResult(specs, change(rows.map((row) => [...row]))),
        });
      specs.forEach((spec, column) => {
        changed(`${spec.name} missing in a row`, (copy) => {
          const row = copy[Math.min(1, copy.length - 1)];
          if (row) row[column] = null;
          return copy;
        });
      });
      measures.forEach((measure, which) => {
        const column = groupings.length + which;
        changed(`${measure.name} negative and zero`, (copy) => {
          const first = copy[0];
          const last = copy.at(-1);
          if (first) first[column] = -4;
          if (last && copy.length > 1) last[column] = 0;
          return copy;
        });
      });
      if (measures.length > 1 || groupings.length > 1) {
        // A stack of the measures, or of the series at each place, holds both signs.
        changed("both signs in every stack", (copy) =>
          copy.map((row, index) =>
            row.map((value, column) => {
              const which = column - groupings.length;
              return which >= 0 && typeof value === "number" && (index + which) % 2 === 1
                ? -value
                : value;
            }),
          ),
        );
      }
      if (groupings.length > 0) {
        changed("a group on two rows", (copy) => {
          const first = copy[0];
          return first
            ? [...copy, first.map((value, index) => (index < groupings.length ? value : 2))]
            : copy;
        });
      }
      const named = groupings.indexOf(GROUPINGS.name);
      if (named >= 0) {
        // Texts that read alike, beside a group of no value: each a group of its own.
        changed("names that read alike", (copy) => {
          const alike = copy.map((row) => {
            const value = row[named];
            const own = typeof value === "string" ? READ_ALIKE[value] : undefined;
            return own === undefined ? row : row.map((cell, at) => (at === named ? own : cell));
          });
          const first = alike.find((row) => row[named] === READ_ALIKE.A);
          if (first === undefined) return alike;
          const as = (value: Value) => first.map((cell, at) => (at === named ? value : cell));
          return [...alike, as(null), as("null")];
        });
      }
      if (groupings.length > 1) {
        // One series lacks a position the others have.
        changed("a row left out", (copy) => copy.filter((_, index) => index !== 1));
      }
      const time = groupings.findIndex((grouping) => grouping.spec.baseType === "datetime");
      if (time >= 0) {
        // A period between others that no row has.
        const gap = groupings[time]?.values[1];
        changed("a period with no rows", (copy) => copy.filter((row) => row[time] !== gap));
      }
      out.push({
        name: `${name}, cut short`,
        result: makeResult(specs, rows, { truncated: true }),
      });
      return out;
    }),
  ).concat(placed());
}
