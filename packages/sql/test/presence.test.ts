import {
  type BaseType,
  type ColumnExpr,
  type CustomExpr,
  call,
  col,
  custom,
  type Expr,
  lit,
  metadataFrom,
  type QueryColumn,
  type Stage,
  type TemporalStorage,
} from "@novi/core";
import { listingQuery, resolve } from "@novi/query";
import { beforeAll, expect } from "vitest";
import { compile, type SqlParam } from "../src/index.ts";
import { type Engine, forEachEngine, run, type Value } from "./engines.ts";
import { DATASOURCE, nativeTable, tableQuery } from "./fixtures.ts";
import { info } from "./text-columns.ts";

/**
 * An engine can keep a time that no result shows: a day past the last one
 * the result's calendar has, a count of seconds no clock holds, text in a
 * column of dates. The person sees a blank. Whatever tells a missing value
 * from one that is there (a filter, a list of values, a count, a group)
 * answers as someone would who counted the rows by eye, so each answer here
 * is held to the rows the same engine reads.
 */

/**
 * A column of times: how it is kept, one value that reads as blank, two that
 * read, and another that reads as blank where its type has one.
 */
interface Kept {
  name: string;
  base: BaseType;
  type: string;
  storage: TemporalStorage;
  values: [blank: SqlParam, first: SqlParam, second: SqlParam, other?: SqlParam];
}

const HELD = "held";
const COUNT = { name: "n", expr: call("count", []) };

/** What a person sees of a value read: a time on the result's calendar, or a blank. */
const seen = (value: Value | undefined): number | null =>
  typeof value === "number" && Number.isFinite(new Date(value).getTime()) ? value : null;

/** Groups as a person compares them: in order, blanks last. */
const inOrder = (groups: Value[][]): Value[][] =>
  [...groups].sort(([a], [b]) =>
    a === b ? 0 : a === null ? 1 : b === null ? -1 : Number(a) - Number(b),
  );

forEachEngine(({ engines, descriptor: { schema, keys, types: t, differences }, it }) => {
  const [day, clock, instant] =
    typeof keys.blankCalendar === "string" ? [null, null, null] : keys.blankCalendar;
  const [seconds, milliseconds] =
    typeof keys.blankEpoch === "string" ? [null, null] : keys.blankEpoch;
  const clockType = keys.clockType ?? t.local;
  const instantType = keys.clockType ?? t.instant;
  const kept: Kept[] = [
    {
      name: "iso",
      base: "datetime",
      type: t.text,
      storage: "iso-text",
      values: ["not-a-date", "2025-01-02T10:00:00Z", "2025-02-03T10:00:00Z"],
    },
    {
      name: "seconds",
      base: "integer",
      type: t.bigint,
      storage: "epoch-seconds",
      values: [seconds, 1700000000, 1710000000],
    },
    {
      name: "millis",
      base: "integer",
      type: t.bigint,
      storage: "epoch-ms",
      values: [milliseconds, 1700000000123, 1710000000123],
    },
    {
      name: "a_day",
      base: "date",
      type: t.date,
      storage: "date",
      values: [day, "2025-01-02", "2025-02-03"],
    },
    {
      name: "a_clock",
      base: "datetime",
      type: clockType,
      storage: "local",
      values: [clock, "2025-01-02 10:00:00", "2025-02-03 10:00:00"],
    },
    {
      name: "a_time",
      base: "datetime",
      type: instantType,
      storage: "instant",
      values: [instant, "2025-01-02 10:00:00", "2025-02-03 10:00:00"],
    },
  ];
  // Where a column holds any kind of value, a count no calendar reaches is another way to be blank.
  if (typeof seconds === "string") {
    kept.push({
      name: "far",
      base: "integer",
      type: t.bigint,
      storage: "epoch-seconds",
      values: [9_000_000_000_000, 1700000000, 1710000000],
    });
  }

  for (const { blanks, ...each } of keys.blankEnds ?? []) {
    kept.push({ ...each, values: [blanks[0], "2025-01-02", "2025-02-03", blanks[1]] });
  }

  beforeAll(async () => {
    for (const engine of engines) {
      await engine.create(
        HELD,
        [["id", t.integer], ...kept.map(({ name, type }): [string, string] => [name, type])],
        // The first value twice, so a group holds more than one row; two blanks and a missing one.
        ([0, 1, null, 1, 2, 3] as const).map((pick, index) => [
          index + 1,
          ...kept.map(({ values }) =>
            pick === null ? null : pick === 3 ? (values[3] ?? values[0]) : values[pick],
          ),
        ]),
      );
    }
  });

  /** Answers a question over the table, or over a SQL question of its rows (`sql`), read in `zone`. */
  const asking = (engine: Engine, zone: string, sql: boolean) => {
    const { dialect } = engine;
    const zones = { reportTimeZone: zone, sourceTimeZone: "UTC" };
    const native: QueryColumn[] = [
      { name: "id", base: "integer" as const, type: t.integer },
      ...kept.filter(({ storage }) => ["date", "local", "instant"].includes(storage)),
    ].map(({ name, base, type }) => ({
      name,
      displayName: name,
      baseType: base,
      databaseType: type,
      kind: "raw",
      role: "dimension",
    }));
    const metadata = {
      ...metadataFrom(
        [
          {
            name: HELD,
            schema,
            displayName: "Held",
            columns: [
              info("id", "integer", t.integer),
              ...kept.map(({ name, base, type, storage }) => ({
                ...info(name, base, type),
                temporalStorage: storage,
              })),
            ],
          },
        ],
        { rows: { name: "Rows", columns: native } },
      ),
      keyTypes: dialect.keyTypes,
    };
    const table = tableQuery(engine.id, HELD);
    const base = sql
      ? { ...table, source: { type: "question" as const, questionId: "rows" } }
      : table;
    const text = `SELECT ${native.map(({ name }) => dialect.quoteIdentifier(name)).join(", ")} FROM ${nativeTable(engine, HELD)}`;
    const compiled = (stages: Stage[]) => {
      const resolved = resolve({ ...base, stages }, metadata);
      expect(resolved.diagnostics.filter((each) => each.severity === "error")).toEqual([]);
      return compile(resolved, dialect, {
        ...zones,
        weekStart: 1,
        questions: {
          rows: {
            type: "native",
            query: {
              type: "native",
              version: 1,
              language: "sql",
              datasourceId: DATASOURCE,
              text,
              tags: [],
            },
            values: {},
          },
        },
      });
    };
    return {
      base,
      text: (...stages: Stage[]) => compiled(stages).request.text,
      ask: async (...stages: Stage[]) => {
        const { request, decoding } = compiled(stages);
        return run(engine, request, decoding, zones);
      },
    };
  };

  /**
   * Holds every way of telling a missing value of `value` from one that is
   * there to `rows`, what the engine reads of it by id. `before` are the
   * steps and `start` the parts of the step the question is asked in.
   */
  const holds = async (
    { ask, base }: ReturnType<typeof asking>,
    label: string,
    value: ColumnExpr | CustomExpr,
    rows: ReadonlyMap<number, number | null>,
    { before = [], start = {} }: { before?: Stage[]; start?: Stage } = {},
  ) => {
    const ids = (blank: boolean) =>
      [...rows].filter(([, at]) => (at === null) === blank).map(([id]) => id);
    const there = [...rows.values()].filter((at) => at !== null);
    const month = call("time-bucket", [value], { unit: "month" });
    const early = lit("1971-01-01T00:00:00Z", "datetime");
    const late = lit("2100-01-01T00:00:00Z", "datetime");

    const filters: [string, Expr, number[]][] = [
      ["is missing", call("is-null", [value]), ids(true)],
      ["is there", call("not-null", [value]), ids(false)],
      ["is one of nothing", call("in", [value, lit(null)]), ids(true)],
      ["is nothing", call("=", [value, lit(null)]), ids(true)],
      ["is something", call("!=", [value, lit(null)]), ids(false)],
      ["is after", call(">", [value, early]), ids(false)],
      ["is before", call("<", [value, late]), ids(false)],
      ["is within", call("time-range", [value, early, late]), ids(false)],
      ["is in a month after", call(">", [month, early]), ids(false)],
      ["is in a month before", call("<", [month, late]), ids(false)],
      ["is in no month", call("is-null", [month]), ids(true)],
    ];
    for (const [name, filter, expected] of filters) {
      const answer = await ask(...before, {
        ...start,
        filters: [filter],
        fields: [col("id")],
        orderBy: [{ by: col("id"), direction: "asc" }],
      });
      expect
        .soft(
          answer.map(([id]) => Number(id)),
          `${label} ${name}`,
        )
        .toEqual(expected);
    }

    const distinct = new Set(there).size;
    const counts: [string, Expr, number][] = [
      ["count", call("count", [value]), there.length],
      ["count of a choice", call("count", [call("coalesce", [value, value])]), there.length],
      ["distinct count", call("count-distinct", [value]), distinct],
    ];
    if (differences.lacks?.["approx-distinct"] === undefined) {
      counts.push(["approximate count", call("approx-distinct", [value]), distinct]);
    }
    const [counted] = await ask(...before, {
      ...start,
      aggregations: counts.map(([, expr], index) => ({ name: `n${index}`, expr })),
    });
    expect
      .soft(
        counts.map(([name], index) => [name, Number(counted?.[index])]),
        `${label} counts`,
      )
      .toEqual(counts.map(([name, , size]) => [name, size]));

    const sizes = new Map<number | null, number>();
    for (const at of rows.values()) sizes.set(at, (sizes.get(at) ?? 0) + 1);
    const groups = inOrder([...sizes]);
    const grouped = { ...start, breakouts: [{ name: "v", expr: value }] };
    // A count and a least merge over groups of groups; an average and a distinct count do not.
    for (const [name, beside] of [
      ["merging", call("min", [col("id")])],
      ["whole", call("avg", [col("id")])],
      ["distinct", call("count-distinct", [value])],
    ] as const) {
      const answer = await ask(...before, {
        ...grouped,
        aggregations: [COUNT, { name: "beside", expr: beside }],
      });
      expect
        .soft(
          inOrder(answer.map(([at, size]) => [seen(at), Number(size)])),
          `${label} groups, ${name}`,
        )
        .toEqual(groups);
    }
    const after = await ask(...before, {
      ...grouped,
      filters: [call(">", [value, early])],
      aggregations: [COUNT],
    });
    expect
      .soft(
        inOrder(after.map(([at, size]) => [seen(at), Number(size)])),
        `${label} groups after a filter`,
      )
      .toEqual(groups.filter(([at]) => at !== null));

    const months = await ask(...before, {
      ...start,
      breakouts: [
        { name: "m", expr: month },
        { name: "v", expr: value },
      ],
      aggregations: [COUNT],
    });
    expect
      .soft(
        months.filter(([at]) => seen(at) === null).map(([, at, size]) => [seen(at), Number(size)]),
        `${label} months that are blank`,
      )
      .toEqual(groups.filter(([at]) => at === null));

    const list = listingQuery(
      { ...base, stages: [...before, start] },
      { column: value, name: "v", filters: [call("not-null", [value])], limit: 20 },
    );
    expect
      .soft(inOrder((await ask(...list.stages)).map(([at]) => [seen(at)])), `${label} listed`)
      .toEqual(groups.filter(([at]) => at !== null).map(([at]) => [at]));
  };

  /** What the engine reads of the column `name`, by id, as a person sees it. */
  const read = async ({ ask }: ReturnType<typeof asking>, name: string) => {
    const rows = await ask({
      fields: [col("id"), col(name)],
      orderBy: [{ by: col("id"), direction: "asc" }],
    });
    return new Map(rows.map(([id, at]) => [Number(id), seen(at)]));
  };

  for (const zone of ["UTC", "America/New_York"]) {
    it(`takes a time that reads as blank as missing wherever that is told, in ${zone}`, async () => {
      for (const engine of engines) {
        const question = asking(engine, zone, false);
        for (const { name, values } of kept) {
          const label = `${engine.name} ${name}`;
          const rows = await read(question, name);
          // The value kept to be blank is, or every case below would pass by itself.
          if (values[0] !== null) expect(rows.get(1), `${label} blank`).toBeNull();
          expect([...rows.values()].filter((at) => at !== null).length, label).toBe(3);

          await holds(question, label, col(name), rows);
          // Where a column's value is read a step later or by a column of one's own does not
          // depend on the zone.
          if (zone !== "UTC") continue;
          // Passed on by a step, which keeps its rows with a limit.
          const fields = [col("id"), col(name)];
          const before = [
            { fields, orderBy: [{ by: col("id"), direction: "asc" as const }], limit: 10 },
          ];
          await holds(question, `${label}, a step later`, col(name), rows, { before });
          // Read by a column of one's own, chosen where a condition holds or not, which another reads.
          for (const [how, expr] of [
            ["a column of one's own", col(name)],
            ["one chosen", call("case", [call(">", [col("id"), lit(0)]), col(name), lit(null)])],
          ] as const) {
            await holds(question, `${label}, ${how}`, custom("same"), rows, {
              start: {
                custom: [
                  { name: "same", expr },
                  { name: "month", expr: call("time-bucket", [custom("same")], { unit: "month" }) },
                ],
              },
            });
          }
        }
      }
    });
  }

  it("takes a SQL question's time that reads as blank as missing", async () => {
    for (const engine of engines) {
      const question = asking(engine, "UTC", true);
      for (const { name, base, type, storage } of kept) {
        if (!["date", "local", "instant"].includes(storage)) continue;
        // A date and time of a type the dialect does not classify is refused where it is read.
        const { nativeTimes } = engine.dialect;
        if (base === "datetime" && !nativeTimes.some(({ pattern }) => pattern.test(type))) continue;
        await holds(
          question,
          `${engine.name} ${name}, a SQL question's`,
          col(name),
          await read(question, name),
        );
      }
    }
  });

  it("tests a column once where a filter has told its blanks already", () => {
    for (const engine of engines) {
      const { text } = asking(engine, "UTC", false);
      for (const { name } of kept) {
        const group = (filters: Expr[]): Stage => ({
          filters,
          breakouts: [{ name: "v", expr: col(name) }],
          aggregations: [{ name: "n", expr: call("count-distinct", [col(name)]) }],
        });
        const select = (stage: Stage) => text(stage).split("\nFROM ")[0];
        const within = call("time-range", [
          col(name),
          lit("2020-01-01", "date"),
          lit("2030-01-01", "date"),
        ]);
        // Grouped by the column as it is read, as if every value in it read.
        expect(select(group([within])), `${engine.name} ${name}`).toBe(
          select(group([call("not-null", [col(name)])])),
        );
      }
    }
  });
});
