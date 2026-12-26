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
 * "(empty)", and "null", beside a group of no value), names alike but
 * for case and a trailing space, one row and none, a measure missing at the
 * end, of 1e-12 and 1e18, and a series of none, and the rows cut short;
 * then results hard by their size or times (`hardResults`). Numbers past
 * 2^53 and decimals of thirty digits are `exact.test.ts`'s, over every
 * chart.
 */

type Value = string | number | null;

/**
 * A result to draw, and what is particular about it: how it is grouped,
 * what it measures, and what is wrong in it. The suite draws a setting over
 * a result for each trait, not over every result that has it (`plan.ts`).
 */
export interface CrossResult {
  name: string;
  result: ResultSet;
  traits: readonly string[];
}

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

/** The name grouping's values as names that differ only by case or a trailing space. */
const BY_CASE: Readonly<Record<string, string>> = { A: "a", B: "A ", C: "A" };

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

/** What a result is of and by, as traits of it: its measures, and its groupings. */
function traitsOf(groupings: readonly Grouping[], measures: readonly ColumnSpec[]): string[] {
  const by = groupings.map((grouping) => grouping.spec.name).join(" and ") || "nothing";
  return [measures.map((measure) => measure.name).join(" and "), `by ${by}`];
}

/**
 * What is wrong in a result, as traits of it: with each thing a chart does
 * otherwise by. Rows that share a place are summed where their measure adds
 * up, and the last is shown where it does not; a group missing, or a row,
 * is one thing in a series and another where a place has one value; and a
 * time or number with no value has no place on an axis, where a name is the
 * empty group. So a setting drawn over the one is not drawn over the other.
 */
function wrongTraits(
  wrong: string,
  groupings: readonly Grouping[],
  measures: readonly ColumnSpec[],
): string[] {
  const [along] = groupings;
  const type = along?.spec.baseType ?? "nothing";
  return [
    // A chart of several measures takes the first where it takes one.
    `${wrong}, of a measure that ${measures[0]?.additive ? "adds up" : "does not add up"}`,
    `${wrong}, by ${groupings.length > 1 ? "two groupings" : "one"}`,
    `${wrong}, along ${along?.spec.binning === undefined ? type : "bins"}`,
  ];
}

/** A result's name in a failure: its measures and groupings. */
function nameOf(groupings: readonly Grouping[], measures: readonly ColumnSpec[]): string {
  return traitsOf(groupings, measures).join(" ");
}

/** The base results: each shape with each set of measures, as they are. */
export function crossBases(): CrossResult[] {
  return [
    ...SHAPES.flatMap((groupings) =>
      MEASURES.map((measures) => ({
        name: nameOf(groupings, measures),
        traits: traitsOf(groupings, measures),
        result: makeResult(
          [...groupings.map((grouping) => grouping.spec), ...measures],
          grid(groupings, measures),
        ),
      })),
    ),
    placed(),
    ...spans().slice(0, 1),
    ...byCountry().slice(1, 2),
  ];
}

/**
 * Places named two ways (a city, and its country), where each lies, and a
 * count: what a map's pickers can choose among.
 */
function placed(): CrossResult {
  return {
    name: "count by city and country, placed",
    traits: ["places"],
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
export function crossResults(): CrossResult[] {
  return SHAPES.flatMap((groupings) =>
    MEASURES.flatMap((measures) => {
      const specs = [...groupings.map((grouping) => grouping.spec), ...measures];
      const rows = grid(groupings, measures);
      const name = nameOf(groupings, measures);
      const traits = traitsOf(groupings, measures);
      const out: CrossResult[] = [{ name, traits, result: makeResult(specs, rows) }];
      // `wrong` is the label without the column it is wrong in.
      const changed = (label: string, change: (copy: Value[][]) => Value[][], wrong = label) =>
        out.push({
          name: `${name}, ${label}`,
          traits: [...traits, ...wrongTraits(wrong, groupings, measures)],
          result: makeResult(specs, change(rows.map((row) => [...row]))),
        });
      specs.forEach((spec, column) => {
        changed(
          `${spec.name} missing in a row`,
          (copy) => {
            const row = copy[Math.min(1, copy.length - 1)];
            if (row) row[column] = null;
            return copy;
          },
          column < groupings.length ? "a group missing" : "a measure missing",
        );
      });
      measures.forEach((measure, which) => {
        const column = groupings.length + which;
        changed(
          `${measure.name} negative and zero`,
          (copy) => {
            const first = copy[0];
            const last = copy.at(-1);
            if (first) first[column] = -4;
            if (last && copy.length > 1) last[column] = 0;
            return copy;
          },
          "negative and zero",
        );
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
      if (named >= 0) {
        // Names that differ only by case or a trailing space: three groups.
        changed("names alike but for case and a space", (copy) =>
          copy.map((row) => {
            const value = row[named];
            const own = typeof value === "string" ? BY_CASE[value] : undefined;
            return own === undefined ? row : row.map((cell, at) => (at === named ? own : cell));
          }),
        );
      }
      if (groupings.length > 0) {
        changed("one row", (copy) => copy.slice(0, 1));
        changed("no rows", () => []);
      }
      measures.forEach((measure, which) => {
        const column = groupings.length + which;
        changed(
          `${measure.name} missing at the end`,
          (copy) => {
            const last = copy.at(-1);
            if (last) last[column] = null;
            return copy;
          },
          "missing at the end",
        );
        if (measure.additive) {
          // Sizes far below and far above what a double writes plainly.
          changed(
            `${measure.name} of 1e-12 and 1e18`,
            (copy) =>
              copy.map((row, index) =>
                row.map((value, at) => (at === column ? (index % 2 === 0 ? 1e-12 : 1e18) : value)),
              ),
            "1e-12 and 1e18",
          );
        }
      });
      if (groupings.length > 1) {
        // One series lacks a position the others have.
        changed("a row left out", (copy) => copy.filter((_, index) => index !== 1));
        // Every value of one series missing.
        const series = groupings[1]?.values[0];
        changed("a series with no values", (copy) =>
          copy.map((row) =>
            row[1] === series
              ? row.map((value, at) => (at >= groupings.length ? null : value))
              : row,
          ),
        );
      }
      const time = groupings.findIndex((grouping) => grouping.spec.baseType === "datetime");
      if (time >= 0) {
        // A period between others that no row has.
        const gap = groupings[time]?.values[1];
        changed("a period with no rows", (copy) => copy.filter((row) => row[time] !== gap));
      }
      out.push({
        name: `${name}, cut short`,
        traits: [...traits, ...wrongTraits("cut short", groupings, measures)],
        result: makeResult(specs, rows, { truncated: true }),
      });
      return out;
    }),
  ).concat(placed(), spans(), byCountry(), hardResults());
}

/** Results of one kind, which one trait names together: a setting is drawn over one of them. */
function withTrait(
  trait: string,
  results: readonly { name: string; result: ResultSet }[],
): CrossResult[] {
  return results.map((entry) => ({ ...entry, traits: [trait] }));
}

/**
 * Numbers by country, as data sources write countries: by name and by code;
 * then with what can go wrong (one country written three ways, one with no
 * outline, two that are none, no country, no number, one below zero); an
 * average, whose rows of one country cannot be added up; and by a second
 * grouping, a country on several rows.
 */
function byCountry(): CrossResult[] {
  const country: ColumnSpec = {
    name: "country",
    displayName: "Country",
    baseType: "string",
    semanticType: "country",
  };
  const hard: Value[][] = [
    ["United Kingdom", 8],
    ["Singapore", 5],
    ["GB", 3],
    ["Atlantis", 4],
    [null, 2],
    ["France", null],
    ["UK", 6],
    ["Korea", 1],
    ["Côte d'Ivoire", -2],
  ];
  return withTrait("countries", [
    {
      name: "count by country",
      result: makeResult(
        [country, COUNT],
        [
          ["Germany", 12],
          ["France", 7],
          ["Spain", 3],
        ],
      ),
    },
    {
      name: "count by country code, over the world",
      result: makeResult(
        [country, COUNT],
        [
          ["US", 40],
          ["DEU", 12],
          ["jp", 9],
          ["BR", 7],
          ["LU", 1],
        ],
      ),
    },
    {
      name: "count by country, of islands less than a pixel apart",
      result: makeResult(
        [country, COUNT],
        [
          ["Saint Martin", 3],
          ["Sint Maarten", 26],
          ["Anguilla", 4],
          ["Canada", 10],
          ["Japan", 20],
        ],
      ),
    },
    {
      name: "count by country, with what can go wrong",
      result: makeResult([country, COUNT], hard),
    },
    {
      name: "average by country, with what can go wrong",
      result: makeResult([country, AVERAGE], hard),
    },
    {
      name: "count by country and region",
      result: makeResult(
        [country, GROUPINGS.other.spec, COUNT],
        [
          ["Norway", "East", 4],
          ["Norway", "West", 6],
          ["Sweden", "East", 5],
        ],
      ),
    },
  ]);
}

/**
 * Rows from a start to an end, in teams and states: what a timeline's
 * pickers can choose among. Some overlap in their team, two touch, and one
 * is a moment; then with what can go wrong (a row with no start, two with
 * no end, one that ends before it starts, no team, no state); more teams
 * than have room; the first and last time of each team; days in New York
 * across its clock change, each end the whole of its day; and lanes that
 * are numbers, one row with none.
 */
function spans(): CrossResult[] {
  const team = GROUPINGS.name.spec;
  const at = (day: number, hour = 0) => Date.UTC(2026, 0, day, hour);
  const column = (
    name: string,
    displayName: string,
    own: Partial<ColumnSpec> = {},
  ): ColumnSpec => ({
    name,
    displayName,
    baseType: "datetime",
    kind: "raw",
    ...own,
  });
  const task: ColumnSpec = { name: "task", displayName: "Task", baseType: "string", kind: "raw" };
  const state: ColumnSpec = { name: "state", displayName: "State", baseType: "string" };
  const specs = [
    task,
    team,
    state,
    column("started_at", "Started at"),
    column("ended_at", "Ended at"),
  ];
  const rows: Value[][] = [
    ["Plan", "A", "Done", at(5, 9), at(9, 17)],
    ["Draft", "A", "Done", at(8), at(14, 12)],
    ["Check", "A", "Late", at(14, 12), at(20)],
    ["Build", "B", "Done", at(6), at(19)],
    ["Try", "B", "Late", at(12), at(12)],
    ["Ship", "C", "Late", at(19), at(21)],
  ];
  // Midnights in New York, whose clocks go forward on March 8, 2026.
  const day = (date: number) => Date.UTC(2026, 2, date, date > 8 ? 4 : 5);
  return withTrait("spans", [
    { name: "tasks from a start to an end", result: makeResult(specs, rows) },
    {
      name: "tasks from a start to an end, with what can go wrong",
      result: makeResult(specs, [
        ...rows,
        ["Repair", "B", "Late", at(10), null],
        ["Return", "C", null, null, at(12)],
        ["Survey", null, "Done", at(7), at(11)],
        ["Undo", "A", "Done", at(18), at(10)],
        ["Wait", "C", "Late", at(21), null],
      ]),
    },
    {
      name: "tasks from a start to an end, of 90 teams",
      result: makeResult(
        specs,
        Array.from({ length: 100 }, (_, index) => [
          `Task ${index + 1}`,
          `Team ${(index % 90) + 1}`,
          index % 3 === 0 ? "Late" : "Done",
          at(1 + (index % 20)),
          at(3 + (index % 23)),
        ]),
      ),
    },
    {
      name: "the first and last time of each team",
      result: makeResult(
        [
          team,
          column("min_at", "Min of At", { kind: "aggregation", role: "measure" }),
          column("max_at", "Max of At", { kind: "aggregation", role: "measure" }),
        ],
        [
          ["A", at(2), at(9)],
          ["B", at(4), at(4)],
          ["C", at(1), at(30)],
        ],
      ),
    },
    {
      name: "tasks of whole days across New York's clock change",
      result: makeResult(
        [
          task,
          team,
          column("starts_on", "Starts on", { baseType: "date" }),
          column("ends_on", "Ends on", { baseType: "date" }),
        ],
        [
          ["Plan", "A", day(6), day(8)],
          ["Draft", "A", day(9), day(9)],
          ["Build", "B", day(7), day(12)],
        ],
        { timeZone: "America/New_York" },
      ),
    },
    {
      name: "tasks from a start to an end, by the number of their shift",
      result: makeResult(
        [
          { name: "shift", displayName: "Shift", baseType: "integer", kind: "breakout" },
          column("started_at", "Started at"),
          column("ended_at", "Ended at"),
        ],
        [
          [2, at(2), at(6)],
          [1, at(1), at(4)],
          [null, at(3), at(5)],
          [1, at(5), at(9)],
        ],
      ),
    },
    { name: "tasks from a start to an end, no rows", result: makeResult(specs, []) },
    { name: "tasks from a start to an end, one row", result: makeResult(specs, rows.slice(4, 5)) },
  ]);
}

/**
 * Results hard by their size or their times, each once rather than crossed:
 * 5,000 groups; 200 groups, and 200 series; a grouping of dates (a category of times);
 * days, hours, and Sunday weeks across New York's clock change, in that
 * zone, with a bucket missing; one bucket. The 5,000 take a second to draw
 * and read: they have no trait, so no setting but those of a whole crossing
 * (`plan.ts`) is drawn over them, and the 200 stand for many groups.
 */
function hardResults(): CrossResult[] {
  const team = GROUPINGS.name.spec;
  const region = GROUPINGS.other.spec;
  const count = (index: number) => 1 + ((index * 37) % 101);
  const zone = { timeZone: "America/New_York" };
  // Midnights and hours in New York around March 9, 2025, when its clocks go forward.
  const days = [7, 8, 9, 10, 12].map((day) => Date.UTC(2025, 2, day, day >= 10 ? 4 : 5));
  const hours = [4, 5, 6, 8].map((hour) => Date.UTC(2025, 2, 9, hour));
  const sundays = [2, 9, 23].map((day) => Date.UTC(2025, 2, day, day >= 10 ? 4 : 5));
  const by = (unit: string) => ({
    name: "at",
    displayName: "At",
    baseType: "datetime" as const,
    unit: unit as "day",
  });
  const teams = (length: number) =>
    makeResult(
      [team, COUNT],
      Array.from({ length }, (_, index) => [`Team ${index + 1}`, count(index)]),
    );
  const many = { name: "count by 5,000 teams", traits: [], result: teams(5000) };
  const others = withTrait("hard", [
    { name: "count by 200 teams", result: teams(200) },
    {
      name: "count by month and 200 teams",
      result: makeResult(
        [GROUPINGS.time.spec, team, COUNT],
        MONTHS.flatMap((month, at) =>
          Array.from({ length: 200 }, (_, index) => [
            month,
            `Team ${index + 1}`,
            count(index + at),
          ]),
        ),
      ),
    },
    {
      name: "count by a date and a region",
      result: makeResult(
        [{ name: "on", displayName: "On", baseType: "date" }, region, COUNT],
        ["2026-01-05", "2026-01-06", "2026-01-08"].flatMap((on, at) =>
          ["East", "West"].map((own, index) => [on, own, count(at * 2 + index)]),
        ),
      ),
    },
    {
      name: "count by day across New York's clock change, a day missing",
      result: makeResult(
        [by("day"), COUNT],
        days.map((at, index) => [at, count(index)]),
        zone,
      ),
    },
    {
      name: "count by hour across New York's clock change",
      result: makeResult(
        [by("hour"), COUNT],
        hours.map((at, index) => [at, count(index)]),
        zone,
      ),
    },
    {
      name: "count by week from Sunday in New York, a week missing",
      result: makeResult(
        [by("week"), COUNT],
        sundays.map((at, index) => [at, count(index)]),
        zone,
      ),
    },
    {
      name: "count by week, one week",
      result: makeResult([by("week"), COUNT], [[Date.UTC(2025, 0, 5), 4]]),
    },
  ]);
  return [many, ...others];
}
