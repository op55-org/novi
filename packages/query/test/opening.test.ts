import {
  call,
  col,
  DEFAULT_INSTANCE_SETTINGS,
  type InstanceSettings,
  lit,
  metadataFrom,
  type RelationInfo,
  type StructuredQuery,
} from "@novi/core";
import { describe, expect, it } from "vitest";
import {
  addAggregation,
  addFilter,
  type EditContext,
  isLargeTable,
  mainTimeColumn,
  newQuery,
  type OpeningSettings,
  onlyPeriod,
  removePart,
  replacePart,
  resolve,
  sentence,
  setLimit,
  setSource,
} from "../src/index.ts";
import { column, DATASOURCE, QUESTION, questionColumns } from "./fixtures.ts";

/** What a question on a table holds when it opens, and when an empty answer is the period's doing. */

const SETTINGS: OpeningSettings = { largeTablePeriod: { amount: 30, unit: "day" } };

/** A large table with a time to open on. */
const events: RelationInfo = {
  schema: "public",
  name: "events",
  displayName: "Events",
  rowEstimate: 10_000,
  large: true,
  mainTime: "at",
  columns: [
    column("id", "integer", { primaryKey: true }),
    column("at", "datetime"),
    column("day", "date"),
    column("kind", "string"),
    column("sent", "integer", { temporalStorage: "epoch-seconds" }),
    column("written", "string", { temporalStorage: "iso-text" }),
    column("clock", "time"),
  ],
};

const on = (table: RelationInfo) => ({
  type: "table" as const,
  schema: table.schema,
  table: table.name,
});

/** A new question on `table`, opened as `settings` say. */
const opened = (table: RelationInfo, settings: OpeningSettings = SETTINGS) =>
  newQuery(DATASOURCE, on(table), { metadata: metadataFrom([table]), opening: settings });

/** The filter that keeps a question to the previous 30 days of `name`, and today. */
const recent = (name: string) =>
  call("time-relative", [col(name)], {
    direction: "last",
    amount: 30,
    unit: "day",
    includeCurrent: true,
  });

const said = (query: StructuredQuery, table: RelationInfo) =>
  sentence(query, metadataFrom([table]))
    .map((part) => part.text)
    .join(" ");

describe("a new question on a table", () => {
  it.each<{
    what: string;
    table?: Partial<RelationInfo>;
    opens: string | null;
  }>([
    { what: "a large table with a time", opens: "at" },
    {
      what: "one whose estimate the person is not told",
      table: { rowEstimate: null },
      opens: "at",
    },
    { what: "one that is not large", table: { large: false }, opens: null },
    { what: "one nobody says is large", table: { large: undefined }, opens: null },
    { what: "no main time column", table: { mainTime: null }, opens: null },
    { what: "a time nobody read", table: { mainTime: undefined }, opens: null },
    { what: "a time that has left the table", table: { mainTime: "gone" }, opens: null },
    { what: "a column that holds no time", table: { mainTime: "kind" }, opens: null },
    { what: "a time of day", table: { mainTime: "clock" }, opens: null },
    { what: "a day", table: { mainTime: "day" }, opens: "day" },
    { what: "seconds since 1970", table: { mainTime: "sent" }, opens: "sent" },
    { what: "times written as text", table: { mainTime: "written" }, opens: "written" },
  ])("$what: $opens", ({ table, opens }) => {
    const relation = { ...events, ...table };
    const query = opened(relation);
    expect(query.stages).toEqual([opens === null ? {} : { filters: [recent(opens)] }]);
    expect(resolve(query, metadataFrom([relation])).diagnostics).toEqual([]);
  });

  it("does not start with a hidden field, and does with one shown in details only", () => {
    const showing = (visibility: "hidden" | "details") => ({
      ...events,
      columns: events.columns.map((each) => (each.name === "at" ? { ...each, visibility } : each)),
    });
    expect(opened(showing("hidden")).stages).toEqual([{}]);
    expect(opened(showing("details")).stages).toEqual([{ filters: [recent("at")] }]);
  });

  it("says the period in the sentence, and takes the settings' own", () => {
    expect(said(opened(events), events)).toContain("At is in the previous 30 days and today");
    const weeks = opened(events, { largeTablePeriod: { amount: 2, unit: "week" } });
    expect(said(weeks, events)).toContain("At is in the previous 2 weeks and this week");
  });

  it("opens whole where nothing says how tables open, and on a saved question", () => {
    expect(newQuery(DATASOURCE, on(events)).stages).toEqual([{}]);
    const metadata = metadataFrom([events], {
      [QUESTION]: { name: "Revenue by category", columns: questionColumns },
    });
    const question = { type: "question" as const, questionId: QUESTION };
    const query = newQuery(DATASOURCE, question, { metadata, opening: SETTINGS });
    expect(query.stages).toEqual([{}]);
  });

  it("opens an installation's large tables as its defaults say", () => {
    const rows = (rowEstimate: number) => {
      const large = isLargeTable({ rowEstimate }, DEFAULT_INSTANCE_SETTINGS);
      return opened({ ...events, rowEstimate, large }, DEFAULT_INSTANCE_SETTINGS).stages;
    };
    expect(rows(9_999_999)).toEqual([{}]);
    expect(rows(4_000_000_000)).toEqual([{ filters: [recent("at")] }]);
  });
});

describe("a large table", () => {
  it.each<[string, number | null | undefined, InstanceSettings["largeTableRows"], boolean]>([
    ["exactly the size", 1000, 1000, true],
    ["one row short of it", 999, 1000, false],
    ["no estimate", null, 1000, false],
    ["an estimate nobody read", undefined, 1000, false],
    ["any size, where none is large", 1e15, null, false],
  ])("is one whose estimate reaches the setting: %s", (_what, rowEstimate, largeTableRows, is) => {
    expect(isLargeTable({ rowEstimate }, { largeTableRows })).toBe(is);
  });

  it("has the main time column it can be read by, or none", () => {
    expect(mainTimeColumn(events)?.name).toBe("at");
    expect(mainTimeColumn({ ...events, mainTime: "kind" })).toBeUndefined();
  });
});

describe("other data chosen for a question", () => {
  const small: RelationInfo = { ...events, name: "small", displayName: "Small", large: false };
  const other: RelationInfo = { ...events, name: "logs", displayName: "Logs", mainTime: "day" };
  const metadata = metadataFrom([events, small, other]);
  const context: EditContext = { metadata, opening: SETTINGS };
  const untouched: EditContext = { ...context, asOpened: true };
  const week: OpeningSettings = { largeTablePeriod: { amount: 7, unit: "day" } };
  const lastWeek = call("time-relative", [col("at")], {
    direction: "last",
    amount: 7,
    unit: "day",
    includeCurrent: true,
  });
  const PERIOD = { stage: 0, clause: "filters", index: 0 } as const;
  /** What a person makes of a large table's question: its period removed, or made a week. */
  const removed = () => removePart(opened(events), PERIOD, context).query;
  const weekly = () => replacePart(opened(events), PERIOD, lastWeek, context).query;

  it("opens as a new question does while the question is as it opened", () => {
    const start = newQuery(DATASOURCE, on(small), context);
    expect(start.stages).toEqual([{}]);
    const large = setSource(start, on(events), untouched);
    expect(large).toEqual({
      query: newQuery(DATASOURCE, on(events), context),
      dropped: [],
      asOpened: true,
    });
    // The period it opened on goes with the table it was of, and is not said to be dropped.
    const next = setSource(large.query, on(other), untouched);
    expect(next.query.stages).toEqual([{ filters: [recent("day")] }]);
    expect(next.dropped).toEqual([]);
    expect(setSource(next.query, on(small), untouched).query.stages).toEqual([{}]);
    // Whatever the settings say by then.
    const weekly = { ...untouched, opening: week };
    expect(setSource(large.query, on(small), weekly).query.stages).toEqual([{}]);
  });

  it.each<[string, StructuredQuery, OpeningSettings, StructuredQuery["stages"][number]]>([
    ["a period they removed", removed(), SETTINGS, {}],
    ["a period they changed", weekly(), SETTINGS, { filters: [lastWeek] }],
    // The setting has become what they chose: it is their choice all the same.
    ["a period they changed to what is now the setting", weekly(), week, { filters: [lastWeek] }],
    ["a saved question of a whole table", newQuery(DATASOURCE, on(small)), SETTINGS, {}],
    [
      "a saved question of a table's recent rows",
      opened(events),
      SETTINGS,
      { filters: [recent("at")] },
    ],
  ])("leaves %s as it is, and adds nothing", (_what, query, opening, stage) => {
    for (const source of [other, small]) {
      const result = setSource(query, on(source), { ...context, opening });
      expect(result.query.stages).toEqual([stage]);
      expect(result.asOpened).toBeUndefined();
    }
  });

  it("says what the person's own period loses, as of any filter", () => {
    const timeless: RelationInfo = {
      ...small,
      name: "timeless",
      columns: events.columns.filter((each) => each.name !== "at"),
    };
    const result = setSource(weekly(), on(timeless), {
      metadata: metadataFrom([events, timeless]),
      opening: week,
    });
    expect(result.query.stages).toEqual([{}]);
    expect(result.dropped.map((part) => part.clause)).toEqual(["filters"]);
  });

  it("adds nothing to a question that holds something, and keeps its own filters", () => {
    const limited = setLimit(newQuery(DATASOURCE, on(small), context), 0, 10);
    expect(limited.asOpened).toBeUndefined();
    expect(setSource(limited.query, on(events), context).query.stages).toEqual([{ limit: 10 }]);
    const counted = addAggregation(
      newQuery(DATASOURCE, on(events), context),
      0,
      call("count", []),
      context,
    ).query;
    expect(setSource(counted, on(small), context).query.stages[0]?.filters).toEqual([recent("at")]);
  });

  it("opens the table whole where the page does not say how tables open", () => {
    const start = newQuery(DATASOURCE, on(small));
    expect(setSource(start, on(events), { metadata, asOpened: true }).query.stages).toEqual([{}]);
  });
});

describe("the period that alone leaves an answer empty", () => {
  const metadata = metadataFrom([events]);
  const context: EditContext = { metadata };
  const query = opened(events);

  it("is found with its words, and removing it opens the table whole", () => {
    const period = onlyPeriod(query, metadata);
    expect(period).toEqual({
      ref: { stage: 0, clause: "filters", index: 0 },
      text: "the previous 30 days and today",
    });
    if (!period) throw Error();
    expect(removePart(query, period.ref, context).query.stages).toEqual([{}]);
  });

  it("follows the person's own change of it", () => {
    const today = call("time-relative", [col("at")], {
      direction: "current",
      amount: 1,
      unit: "day",
      includeCurrent: true,
    });
    const changed = replacePart(
      query,
      { stage: 0, clause: "filters", index: 0 },
      today,
      context,
    ).query;
    expect(onlyPeriod(changed, metadata)?.text).toBe("today");
  });

  it("is none beside another filter, on another column, or of a range of dates", () => {
    const filtered = (filter: Parameters<typeof addFilter>[2], base = query) =>
      addFilter(base, 0, filter, context).query;
    const bare = newQuery(DATASOURCE, on(events));
    expect(onlyPeriod(bare, metadata)).toBeUndefined();
    expect(onlyPeriod(filtered(call("=", [col("kind"), lit("view")])), metadata)).toBeUndefined();
    expect(onlyPeriod(filtered(recent("day"), bare), metadata)).toBeUndefined();
    const range = call("time-range", [col("at"), lit("2026-01-01", "date"), lit(null)]);
    expect(onlyPeriod(filtered(range, bare), metadata)).toBeUndefined();
    // A question written before its table had a main time column says its filters as any other.
    expect(onlyPeriod(query, metadataFrom([{ ...events, mainTime: null }]))).toBeUndefined();
  });
});
