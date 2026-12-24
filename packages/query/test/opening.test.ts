import {
  call,
  col,
  DEFAULT_INSTANCE_SETTINGS,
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

const SETTINGS: OpeningSettings = {
  largeTableRows: 1000,
  largeTablePeriod: { amount: 30, unit: "day" },
};

/** A table with a time to open on, ten times the size that counts as large. */
const events: RelationInfo = {
  schema: "public",
  name: "events",
  displayName: "Events",
  rowEstimate: 10_000,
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
    settings?: Partial<OpeningSettings>;
    opens: string | null;
  }>([
    { what: "a large table with a time", opens: "at" },
    { what: "one of exactly the size", table: { rowEstimate: 1000 }, opens: "at" },
    { what: "one row short of it", table: { rowEstimate: 999 }, opens: null },
    { what: "no estimate", table: { rowEstimate: null }, opens: null },
    { what: "an estimate nobody read", table: { rowEstimate: undefined }, opens: null },
    { what: "no main time column", table: { mainTime: null }, opens: null },
    { what: "a time nobody read", table: { mainTime: undefined }, opens: null },
    { what: "a time that has left the table", table: { mainTime: "gone" }, opens: null },
    { what: "a column that holds no time", table: { mainTime: "kind" }, opens: null },
    { what: "a time of day", table: { mainTime: "clock" }, opens: null },
    { what: "a day", table: { mainTime: "day" }, opens: "day" },
    { what: "seconds since 1970", table: { mainTime: "sent" }, opens: "sent" },
    { what: "times written as text", table: { mainTime: "written" }, opens: "written" },
    { what: "no size that counts as large", settings: { largeTableRows: null }, opens: null },
  ])("$what: $opens", ({ table, settings, opens }) => {
    const relation = { ...events, ...table };
    const query = opened(relation, { ...SETTINGS, ...settings });
    expect(query.stages).toEqual([opens === null ? {} : { filters: [recent(opens)] }]);
    expect(resolve(query, metadataFrom([relation])).diagnostics).toEqual([]);
  });

  it("does not start with a hidden field, and does with one shown in details only", () => {
    const showing = (visibility: "hidden" | "details") => ({
      ...events,
      columns: events.columns.map((each) =>
        each.name === "at" ? { ...each, visibility } : each,
      ),
    });
    expect(opened(showing("hidden")).stages).toEqual([{}]);
    expect(opened(showing("details")).stages).toEqual([{ filters: [recent("at")] }]);
  });

  it("says the period in the sentence, and takes the settings' own", () => {
    expect(said(opened(events), events)).toContain("At is in the previous 30 days and today");
    const weeks = opened(events, { ...SETTINGS, largeTablePeriod: { amount: 2, unit: "week" } });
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
    const rows = (rowEstimate: number) =>
      opened({ ...events, rowEstimate }, DEFAULT_INSTANCE_SETTINGS).stages;
    expect(rows(9_999_999)).toEqual([{}]);
    expect(rows(4_000_000_000)).toEqual([{ filters: [recent("at")] }]);
  });
});

describe("a table told as large", () => {
  it("is one whose estimate reaches the setting", () => {
    expect(isLargeTable({ rowEstimate: 1000 }, SETTINGS)).toBe(true);
    expect(isLargeTable({ rowEstimate: 999 }, SETTINGS)).toBe(false);
    expect(isLargeTable({ rowEstimate: null }, SETTINGS)).toBe(false);
    expect(isLargeTable({}, SETTINGS)).toBe(false);
    expect(isLargeTable({ rowEstimate: 1e15 }, { largeTableRows: null })).toBe(false);
  });

  it("has the main time column it can be read by, or none", () => {
    expect(mainTimeColumn(events)?.name).toBe("at");
    expect(mainTimeColumn({ ...events, mainTime: "kind" })).toBeUndefined();
  });
});

describe("other data chosen for a question", () => {
  const small: RelationInfo = { ...events, name: "small", displayName: "Small", rowEstimate: 10 };
  const other: RelationInfo = { ...events, name: "logs", displayName: "Logs", mainTime: "day" };
  const metadata = metadataFrom([events, small, other]);
  const context: EditContext = { metadata, opening: SETTINGS };

  it("opens as a new question does while the question holds nothing but its data", () => {
    const start = newQuery(DATASOURCE, on(small), context);
    expect(start.stages).toEqual([{}]);
    const large = setSource(start, on(events), context);
    expect(large).toEqual({
      query: newQuery(DATASOURCE, on(events), context),
      dropped: [],
    });
    // The period it opened on goes with the table it was of, and is not said to be dropped.
    const next = setSource(large.query, on(other), context);
    expect(next.query.stages).toEqual([{ filters: [recent("day")] }]);
    expect(next.dropped).toEqual([]);
    expect(setSource(next.query, on(small), context).query.stages).toEqual([{}]);
  });

  it("adds nothing to a question that holds something, and keeps its own filters", () => {
    const limited = setLimit(newQuery(DATASOURCE, on(small), context), 0, 10).query;
    expect(setSource(limited, on(events), context).query.stages).toEqual([{ limit: 10 }]);
    const counted = addAggregation(
      newQuery(DATASOURCE, on(events), context),
      0,
      call("count", []),
      context,
    ).query;
    expect(setSource(counted, on(small), context).query.stages[0]?.filters).toEqual([
      recent("at"),
    ]);
  });

  it("opens the table whole where the page does not say how tables open", () => {
    const start = newQuery(DATASOURCE, on(small));
    expect(setSource(start, on(events), { metadata }).query.stages).toEqual([{}]);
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
    expect(
      onlyPeriod(filtered(call("=", [col("kind"), lit("view")])), metadata),
    ).toBeUndefined();
    expect(onlyPeriod(filtered(recent("day"), bare), metadata)).toBeUndefined();
    const range = call("time-range", [col("at"), lit("2026-01-01", "date"), lit(null)]);
    expect(onlyPeriod(filtered(range, bare), metadata)).toBeUndefined();
    // A question written before its table had a main time column says its filters as any other.
    expect(onlyPeriod(query, metadataFrom([{ ...events, mainTime: null }]))).toBeUndefined();
  });
});
