import type { Expr, NamedExpr, Stage, StructuredQuery } from "@novi/core";
import { call, col, lit } from "@novi/core";
import { describe, expect, it } from "vitest";
import {
  describe as describeColumns,
  drillChoices,
  drills,
  filterText,
  listsApart,
  resolve,
  resolvedSentence,
  resolveTableExpression,
  type SentenceOptions,
  type SentencePart,
  sentence,
} from "../src/index.ts";
import { MISSING_QUESTION, metadata, orders, ordersQuery, sampleQuestions } from "./fixtures.ts";

const text = (query: StructuredQuery) =>
  sentence(query, metadata)
    .map((part) => part.text)
    .join(" ");
const phrases = (query: StructuredQuery) =>
  sentence(query, metadata).filter((part) => part.kind !== "text");

describe("sentence", () => {
  it("reads each sample question", () => {
    for (const sample of sampleQuestions) {
      expect(resolve(sample.query, metadata).diagnostics, sample.name).toEqual([]);
      expect(text(sample.query), sample.name).toBe(sample.text);
    }
  });

  it("gives each phrase the part it stands for, and the stage", () => {
    const query = ordersQuery(
      {
        joins: [
          {
            alias: "people",
            source: { type: "table", schema: "public", table: "people" },
            strategy: "left",
            on: call("=", [col("user_id"), col("id", { join: "people" })]),
          },
        ],
        breakouts: [{ name: "status", expr: col("status") }],
        aggregations: [{ name: "count", expr: call("count", []) }],
      },
      { orderBy: [{ by: col("count"), direction: "desc" }], limit: 5 },
    );
    expect(phrases(query).map((part) => [part.kind, part.stage, part.ref, part.path])).toEqual([
      ["measure", 0, { stage: 0, clause: "aggregations", index: 0 }, "stages[0].aggregations[0]"],
      ["source", 0, undefined, "source"],
      ["join", 0, { stage: 0, clause: "joins", index: 0 }, "stages[0].joins[0]"],
      ["grouping", 0, { stage: 0, clause: "breakouts", index: 0 }, "stages[0].breakouts[0]"],
      ["sort", 1, { stage: 1, clause: "orderBy", index: 0 }, "stages[1].orderBy[0]"],
      ["limit", 1, undefined, "stages[1].limit"],
    ]);
    for (const part of sentence(query, metadata)) {
      expect(part.diagnostics).toEqual([]);
      expect(part.severity).toBeUndefined();
    }
  });

  it("marks the phrase a problem is in, with the problem in words", () => {
    const query = ordersQuery({
      filters: [call("=", [col("status"), lit("paid")]), call("=", [col("gone"), lit(1)])],
    });
    const [source, paid, gone] = phrases(query) as [SentencePart, SentencePart, SentencePart];
    expect(source.severity).toBeUndefined();
    expect(paid.severity).toBeUndefined();
    expect(gone).toMatchObject({
      kind: "filter",
      text: "Gone is 1",
      ref: { stage: 0, clause: "filters", index: 1 },
      severity: "error",
      diagnostics: [
        {
          path: "stages[0].filters[1].args[0]",
          code: "unknown-column",
          message: "There is no column named gone here.",
          severity: "error",
        },
      ],
    });
  });

  it("writes a blank for what is missing, and keeps the phrase", () => {
    // Before, a filter missing its values threw.
    const between = ordersQuery({ filters: [call("between", [col("total")])] });
    expect(text(between)).toBe("Orders where Total is between … and …");
    expect(phrases(between)[1]).toMatchObject({ kind: "filter", severity: "error" });

    expect(text(ordersQuery({ filters: [call("=", [col("status")])] }))).toBe(
      "Orders where Status is …",
    );
    expect(text(ordersQuery({ filters: [call("in", [col("status")])] }))).toBe(
      "Orders where Status is …",
    );
    expect(text(ordersQuery({ filters: [call("=", [])] }))).toBe("Orders where … is …");
    expect(text(ordersQuery({ aggregations: [{ name: "sum", expr: call("sum", []) }] }))).toBe(
      "Sum of … from Orders",
    );
    expect(text(ordersQuery({ filters: [call("and", [])] }))).toBe("Orders where …");

    const gone: StructuredQuery = {
      ...ordersQuery(),
      source: { type: "question", questionId: MISSING_QUESTION },
    };
    expect(phrases(gone)[0]).toMatchObject({ kind: "source", text: "…", severity: "error" });
    const table: StructuredQuery = {
      ...ordersQuery(),
      source: { type: "table", schema: "public", table: "old_orders" },
    };
    expect(phrases(table)[0]).toMatchObject({ text: "Old orders", severity: "error" });
  });

  it("reads a relative period of one day as the day", () => {
    const within = (direction: string, amount: number, includeCurrent: boolean) =>
      text(
        ordersQuery({
          filters: [
            call("time-relative", [col("created_at")], {
              direction,
              amount,
              unit: "day",
              includeCurrent,
            }),
          ],
        }),
      );
    expect(within("current", 1, false)).toBe("Orders where Created at is today");
    expect(within("last", 1, false)).toBe("Orders where Created at is yesterday");
    expect(within("next", 1, false)).toBe("Orders where Created at is tomorrow");
    expect(within("last", 1, true)).toBe(
      "Orders where Created at is in the previous day and today",
    );
    expect(within("last", 7, false)).toBe("Orders where Created at is in the previous 7 days");
  });

  it("reads a stage's listed columns as one phrase", () => {
    const listed = ordersQuery({ fields: [col("id"), col("total")] });
    expect(text(listed)).toBe("Orders showing ID and Total");
    expect(phrases(listed)[1]).toMatchObject({
      kind: "fields",
      stage: 0,
      path: "stages[0].fields",
    });
    const many = ordersQuery({
      fields: [col("id"), col("total"), col("status"), col("gone")],
    });
    expect(text(many)).toBe("Orders showing 4 columns");
    expect(phrases(many)[1]).toMatchObject({
      severity: "error",
      diagnostics: [{ path: "stages[0].fields[3]", code: "unknown-column" }],
    });
  });
});

describe("the sentence of the rest of the builder", () => {
  const people = (strategy: "left" | "inner" | "full" | "right") => ({
    alias: "people",
    source: { type: "table" as const, schema: "public", table: "people" },
    strategy,
    on: call("=", [col("user_id"), col("id", { join: "people" })]),
  });

  it("says which rows a join keeps in its words", () => {
    expect(text(ordersQuery({ joins: [people("left")] }))).toBe("Orders with People");
    expect(text(ordersQuery({ joins: [people("inner")] }))).toBe("Orders with matching People");
    expect(text(ordersQuery({ joins: [people("full")] }))).toBe("Orders with all People");
    expect(
      text(ordersQuery({ joins: [people("left"), { ...people("inner"), alias: "buyers" }] })),
    ).toBe("Orders with People and matching People");
  });

  it("adds columns of one's own, with a pause before what follows", () => {
    const tax = { name: "tax", expr: call("*", [col("total"), lit(0.2)]), displayName: "Tax" };
    expect(text(ordersQuery({ custom: [tax] }))).toBe("Orders , adding Tax");
    expect(
      text(
        ordersQuery({
          custom: [tax],
          aggregations: [{ name: "sum_tax", expr: call("sum", [{ type: "custom", name: "tax" }]) }],
          breakouts: [{ name: "status", expr: col("status") }],
        }),
      ),
    ).toBe("Sum of Tax from Orders , adding Tax , by Status");
  });

  it("reads a filter on a summary's result as keeping its rows, by the unit of time it groups by", () => {
    const monthly = {
      breakouts: [
        {
          name: "created_at_month",
          expr: call("time-bucket", [col("created_at")], { unit: "month" }),
        },
      ],
      aggregations: [{ name: "sum_total", expr: call("sum", [col("total")]) }],
    };
    expect(
      text(
        ordersQuery(monthly, {
          filters: [call(">", [col("sum_total"), lit(10_000)])],
          orderBy: [{ by: col("sum_total"), direction: "desc" }],
          limit: 3,
        }),
      ),
    ).toBe(
      "Sum of Total from Orders by Created at: Month , keeping months where Sum of Total is more than 10,000 , sorted by Sum of Total, largest first , first 3 rows",
    );
    // A step that only sorts reads on without "then".
    expect(
      text(ordersQuery(monthly, { orderBy: [{ by: col("sum_total"), direction: "desc" }] })),
    ).toBe("Sum of Total from Orders by Created at: Month , sorted by Sum of Total, largest first");
    // A step that summarizes again starts afresh.
    expect(
      text(
        ordersQuery(monthly, {
          aggregations: [{ name: "avg", expr: call("avg", [col("sum_total")]) }],
        }),
      ),
    ).toBe("Sum of Total from Orders by Created at: Month , then Average of Sum of Total");
  });

  it("says a grouping by time is automatic, and what it came to once there is an answer", () => {
    const summary: Stage = {
      breakouts: [{ name: "at", expr: call("time-bucket", [col("created_at")], { unit: "auto" }) }],
      aggregations: [{ name: "count", expr: call("count", []) }],
    };
    const query = ordersQuery(summary);
    const more = ordersQuery(summary, { filters: [call(">", [col("count"), lit(5)])] });
    const answer = describeColumns(query, metadata).map((column) =>
      column.name === "at" ? { ...column, unit: "week" as const } : column,
    );
    const said = (of: StructuredQuery, options?: SentenceOptions) =>
      sentence(of, metadata, options)
        .map((part) => part.text)
        .join(" ");
    expect(said(query)).toBe("Count from Orders by Created at: Automatic");
    expect(said(query, { answer })).toBe("Count from Orders by Created at: Automatic (Week)");
    // The rows a later step keeps are weeks once they are known to be.
    expect(said(more)).toBe(
      "Count from Orders by Created at: Automatic , keeping rows where Count is more than 5",
    );
    expect(said(more, { answer })).toBe(
      "Count from Orders by Created at: Automatic (Week) , keeping weeks where Count is more than 5",
    );
    // A question's name says neither: it stays when the period shown changes.
    const grouping = sentence(query, metadata, { answer }).find((part) => part.kind === "grouping");
    expect(grouping?.name).toBe("Created at");
    // One that a person named keeps its name, and says its unit beside it.
    const named = ordersQuery({
      ...summary,
      breakouts: [{ ...(summary.breakouts?.[0] as NamedExpr), displayName: "When" }],
    });
    expect(said(named, { answer })).toBe("Count from Orders by When: Automatic (Week)");
    expect(
      sentence(named, metadata, { answer }).find((part) => part.kind === "grouping")?.name,
    ).toBe("When");
  });

  it("writes words between parts only where the parts on both sides say something", () => {
    const monthly: Stage = {
      breakouts: [
        {
          name: "created_at_month",
          expr: call("time-bucket", [col("created_at")], { unit: "month" }),
        },
      ],
      aggregations: [{ name: "sum_total", expr: call("sum", [col("total")]) }],
    };
    // Each part a stage can hold, alone in a later stage: after rows, and after a summary.
    const afterRows: [string, Stage][] = [
      [
        "joins",
        {
          joins: [
            {
              alias: "people",
              source: { type: "table", schema: "public", table: "people" },
              strategy: "left",
              on: call("=", [col("user_id"), col("id", { join: "people" })]),
            },
          ],
        },
      ],
      ["custom", { custom: [{ name: "double", expr: call("*", [col("total"), lit(2)]) }] }],
      ["fields", { fields: [col("total")] }],
      ["breakouts", { breakouts: [{ name: "status", expr: col("status") }] }],
      ["aggregations", { aggregations: [{ name: "count", expr: call("count", []) }] }],
      ["filters", { filters: [call("=", [col("status"), lit("paid")])] }],
      ["orderBy", { orderBy: [{ by: col("total"), direction: "desc" }] }],
      ["limit", { limit: 5 }],
      ["nothing", {}],
    ];
    const afterSummary: [string, Stage][] = [
      ["custom", { custom: [{ name: "half", expr: call("/", [col("sum_total"), lit(2)]) }] }],
      ["fields", { fields: [col("sum_total")] }],
      ["breakouts", { breakouts: [{ name: "sum_total", expr: col("sum_total") }] }],
      ["aggregations", { aggregations: [{ name: "count", expr: call("count", []) }] }],
      ["filters", { filters: [call(">", [col("sum_total"), lit(10)])] }],
      ["orderBy", { orderBy: [{ by: col("sum_total"), direction: "desc" }] }],
      ["limit", { limit: 5 }],
      ["nothing", {}],
    ];
    const said: Record<string, string> = {};
    for (const [first, cases] of [
      ["rows", afterRows],
      ["summary", afterSummary],
    ] as const) {
      for (const [part, later] of cases) {
        const query = ordersQuery(first === "rows" ? {} : monthly, later);
        const name = `${part} after ${first}`;
        expect(resolve(query, metadata).diagnostics, name).toEqual([]);
        const parts = sentence(query, metadata);
        // Words open and close nothing, and two never meet where the second separates
        // what is before it from what follows: each comma stands between two phrases.
        expect(parts[0]?.kind, name).not.toBe("text");
        expect(parts.at(-1)?.kind, name).not.toBe("text");
        parts.forEach((at, i) => {
          if (i > 0 && at.kind === "text" && parts[i - 1]?.kind === "text")
            expect(at.text, `${name}: ${parts[i - 1]?.text} ${at.text}`).not.toMatch(/^,/);
        });
        said[name] = text(query);
      }
    }
    expect(said).toEqual({
      "joins after rows": "Orders , then with People",
      "custom after rows": "Orders , then adding Total × 2",
      "fields after rows": "Orders , then showing Total",
      "breakouts after rows": "Orders , then Distinct values by Status",
      "aggregations after rows": "Orders , then Count",
      "filters after rows": "Orders , then where Status is paid",
      "orderBy after rows": "Orders , then sorted by Total, largest first",
      "limit after rows": "Orders , then any 5 rows",
      "nothing after rows": "Orders",
      "custom after summary":
        "Sum of Total from Orders by Created at: Month , then adding Sum of Total ÷ 2",
      "fields after summary":
        "Sum of Total from Orders by Created at: Month , then showing Sum of Total",
      "breakouts after summary":
        "Sum of Total from Orders by Created at: Month , then Distinct values by Sum of Total",
      "aggregations after summary": "Sum of Total from Orders by Created at: Month , then Count",
      "filters after summary":
        "Sum of Total from Orders by Created at: Month , keeping months where Sum of Total is more than 10",
      "orderBy after summary":
        "Sum of Total from Orders by Created at: Month , sorted by Sum of Total, largest first",
      "limit after summary": "Sum of Total from Orders by Created at: Month , first 5 rows",
      "nothing after summary": "Sum of Total from Orders by Created at: Month",
    });
  });

  it("says a range of whole days, months, or years in the report's zone as those, and any other as its times", () => {
    const filtered = (from: string | null, to: string | null) =>
      ordersQuery({
        filters: [
          call("time-range", [
            col("created_at"),
            lit(from, from?.includes("T") ? "datetime" : "date"),
            lit(to, to?.includes("T") ? "datetime" : "date"),
          ]),
        ],
      });
    const said = (from: string | null, to: string | null, timeZone?: string) =>
      sentence(filtered(from, to), metadata, { timeZone }).find((part) => part.kind === "filter")
        ?.text;
    // A month drilled into in UTC, and in New York, where its days start at 05:00 or 04:00 UTC.
    expect(said("2026-01-01T00:00:00.000Z", "2026-02-01T00:00:00.000Z")).toBe(
      "Created at is in January 2026",
    );
    expect(said("2026-01-01T05:00:00.000Z", "2026-02-01T05:00:00.000Z", "America/New_York")).toBe(
      "Created at is in January 2026",
    );
    expect(said("2026-03-01T05:00:00.000Z", "2026-04-01T04:00:00.000Z", "America/New_York")).toBe(
      "Created at is in March 2026",
    );
    // The same instants in UTC are not whole days there: their times are said.
    expect(said("2026-01-01T05:00:00.000Z", "2026-02-01T05:00:00.000Z")).toBe(
      "Created at is from January 1, 2026 at 05:00 up to February 1, 2026 at 05:00",
    );
    expect(said("2026-01-01", "2026-04-01")).toBe(
      "Created at is from January 2026 through March 2026",
    );
    expect(said("2026-01-01", "2027-01-01")).toBe("Created at is in 2026");
    expect(said("2025-01-01", "2027-01-01")).toBe("Created at is from 2025 through 2026");
    expect(said("2026-03-05", "2026-03-06")).toBe("Created at is on March 5, 2026");
    expect(said("2026-03-05", "2026-03-12")).toBe(
      "Created at is from March 5, 2026 through March 11, 2026",
    );
    expect(said("2026-03-05", null)).toBe("Created at is on or after March 5, 2026");
    expect(said(null, "2026-03-05")).toBe("Created at is before March 5, 2026");
    expect(said("2026-03-05T09:30:00.000Z", "2026-03-05T17:00:00.000Z")).toBe(
      "Created at is from March 5, 2026 at 09:30 up to March 5, 2026 at 17:00",
    );
  });

  it("says a time inside a day as the report's clock reads it, however the filter compares it", () => {
    const at = lit("2026-03-05T14:30:00.000Z", "datetime");
    const later = lit("2026-03-06T02:00:00.000Z", "datetime");
    const created = col("created_at");
    const said = (filter: Expr, timeZone?: string) =>
      sentence(ordersQuery({ filters: [filter] }), metadata, { timeZone }).find(
        (part) => part.kind === "filter",
      )?.text;
    const zone = "America/New_York";
    const range = call("time-range", [created, at, later]);
    expect(said(range, zone)).toBe(
      "Created at is from March 5, 2026 at 09:30 up to March 5, 2026 at 21:00",
    );
    expect(said(range)).toBe(
      "Created at is from March 5, 2026 at 14:30 up to March 6, 2026 at 02:00",
    );
    expect(said(call("time-range", [created, at, lit(null, "datetime")]), zone)).toBe(
      "Created at is on or after March 5, 2026 at 09:30",
    );
    expect(said(call("time-range", [created, lit(null, "datetime"), at]), zone)).toBe(
      "Created at is before March 5, 2026 at 09:30",
    );
    expect(said(call("=", [created, at]), zone)).toBe("Created at is on March 5, 2026 at 09:30");
    expect(said(call("in", [created, at, later]), zone)).toBe(
      "Created at is March 5, 2026 at 09:30 or March 5, 2026 at 21:00",
    );
    // Inside others, and in a part of the day a bucket starts.
    expect(said(call("not", [call("=", [created, at])]), zone)).toBe(
      "not (Created at is on March 5, 2026 at 09:30)",
    );
    const month = call("time-bucket", [created], { unit: "month" });
    expect(
      said(call("=", [month, lit("2026-02-28T23:00:00.000Z", "datetime")]), "Europe/Zagreb"),
    ).toBe("Created at: Month is March 2026");
  });
});

describe("a time in a filter's words", () => {
  it("is on the report's clock in the sentence as one line, as in its parts", () => {
    const resolved = resolve(
      ordersQuery({
        aggregations: [{ name: "count", expr: call("count", []) }],
        filters: [call("<", [col("created_at"), lit("2026-03-05T14:30:00.000Z", "datetime")])],
      }),
      metadata,
    );
    expect(resolvedSentence(resolved, { timeZone: "America/New_York" })).toBe(
      "Count from Orders where Created at is before March 5, 2026 at 09:30",
    );
    expect(resolvedSentence(resolved)).toContain("March 5, 2026 at 14:30");
  });

  it("tells the two ends of a range apart in the hour a clock shows twice", () => {
    const range = call("time-range", [
      col("created_at"),
      lit("2026-11-01T05:55:00.000Z", "datetime"),
      lit("2026-11-01T06:05:00.000Z", "datetime"),
    ]);
    const said = sentence(ordersQuery({ filters: [range] }), metadata, {
      timeZone: "America/New_York",
    }).find((part) => part.kind === "filter");
    expect(said?.text).toBe(
      "Created at is from November 1, 2026 at 01:55 (UTC−4) up to November 1, 2026 at 01:05 (UTC−5)",
    );
  });

  it("decides the offsets of what a time is between for its two ends together", () => {
    const said = (subject: Expr, from: string, to: string, timeZone: string) =>
      sentence(
        ordersQuery({
          filters: [call("between", [subject, lit(from, "datetime"), lit(to, "datetime")])],
        }),
        metadata,
        { timeZone },
      ).find((part) => part.kind === "filter")?.text;
    const created = col("created_at");
    // An hour and five minutes apart, which 01:55 and 02:00 alone do not say.
    expect(said(created, "2026-11-01T05:55Z", "2026-11-01T07:00Z", "America/New_York")).toBe(
      "Created at is between November 1, 2026 at 01:55 (UTC−4) and November 1, 2026 at 02:00 (UTC−5)",
    );
    expect(said(created, "2026-11-01T04:00Z", "2026-11-01T05:00Z", "America/Havana")).toBe(
      "Created at is between November 1, 2026 at 00:00 (UTC−4) and November 1, 2026 at 00:00 (UTC−5)",
    );
    expect(said(created, "2026-11-01T04:30Z", "2026-11-01T07:30Z", "America/New_York")).toBe(
      "Created at is between November 1, 2026 at 00:30 and November 1, 2026 at 02:30",
    );
    // An hour of the clock is one bucket, which holds both of its readings.
    const hour = call("time-bucket", [created], { unit: "hour" });
    expect(said(hour, "2026-11-01T05:00Z", "2026-11-01T07:00Z", "America/New_York")).toBe(
      "Created at: Hour is between November 1, 2026 at 01:00 and November 1, 2026 at 02:00",
    );
  });

  it("is the same on the drill menu and in the sentence, on the report's clock", () => {
    const rows = ordersQuery({ fields: [col("id"), col("created_at")] });
    const timeZone = "America/New_York";
    const value = Date.parse("2026-03-05T02:15:00.000Z");
    const filter = drills(rows, [{ column: "created_at", value }], metadata, { timeZone })
      .flatMap(drillChoices)
      .find((choice) => choice.label.includes(" on "));
    expect(filter?.label).toBe("Created at is on March 4, 2026 at 21:15");
    const said =
      filter?.query &&
      sentence(filter.query, metadata, { timeZone }).find((part) => part.kind === "filter")?.text;
    expect(said).toBe(filter?.label);
  });

  it("is written to its finest part, so times a second and a millisecond apart read apart", () => {
    const rows = ordersQuery({ fields: [col("id"), col("created_at")] });
    const times = [
      "2026-03-05T18:00:00.000Z",
      "2026-03-05T18:00:01.000Z",
      "2026-03-05T18:00:01.001Z",
    ];
    const said = times.map((time) => {
      // A click on the time in a row: the drill menu's words, and the sentence's for its question.
      const found = drills(rows, [{ column: "created_at", value: Date.parse(time) }], metadata);
      const filter = found.flatMap(drillChoices).find((choice) => choice.label.includes(" on "));
      const words = filter?.query
        ? sentence(filter.query, metadata).find((part) => part.kind === "filter")?.text
        : undefined;
      expect(words).toBe(filter?.label);
      return filter?.label;
    });
    expect(said).toEqual([
      "Created at is on March 5, 2026 at 18:00",
      "Created at is on March 5, 2026 at 18:00:01",
      "Created at is on March 5, 2026 at 18:00:01.001",
    ]);
  });
});

it("puts a value of a list in quotation marks where it could be taken for more or less than itself", () => {
  const said = (...values: (string | null)[]) => {
    const list = call("in", [col("status"), ...values.map((value) => lit(value))]);
    return filterText(resolveTableExpression(list, orders).expr);
  };
  expect(said("France", "Spain", "Belgium")).toBe("Status is France, Spain, or Belgium");
  expect(said("France, Spain", "Belgium")).toBe('Status is "France, Spain" or Belgium');
  expect(said("France or Spain", 'the "north"')).toBe(
    'Status is "France or Spain" or "the \\"north\\""',
  );
  expect(said("", " Peru", "Oregon")).toBe('Status is "", "␣Peru", or Oregon');
  expect(said("\tPeru", "␣Peru", "Peru\u00a0")).toBe(
    'Status is "\\tPeru", "\\u2423Peru", or "Peru\\u00a0"',
  );
  expect(said("empty", null, "9 more")).toBe('Status is "empty", empty, or "9 more"');
});

describe("versions of a filter side by side", () => {
  const said = (versions: Expr[]) => {
    const resolved = versions.map((expr) => resolveTableExpression(expr, orders).expr);
    const lists = listsApart(resolved.map((expr) => [expr]));
    return resolved.map((expr) => filterText(expr, "UTC", lists));
  };
  const statuses = (...values: string[]) =>
    call("in", [col("status"), ...values.map((value) => lit(value))]);
  const many = Array.from({ length: 40 }, (_, at) => `s${at + 1}`);

  it("write every value of a list, inside other conditions too", () => {
    const five = (last: string) => statuses("A", "B", "C", "D", last);
    const total = call(">", [col("total"), lit(5)]);
    expect(
      said([call("not", [five("E")]), call("or", [call("and", [five("F"), total]), total])]),
    ).toEqual([
      "not (Status is A, B, C, D, or E)",
      "(Status is A, B, C, D, or F and Total is more than 5) or Total is more than 5",
    ]);
  });

  it("count of a long list only what every version of it has", () => {
    const first = many.slice(0, 30).join(", ");
    expect(said([statuses(...many, "Lost"), statuses("Won", ...many)])).toEqual([
      `Status is ${first}, Lost, or 10 more`,
      `Status is Won, ${many.slice(0, 29).join(", ")}, or 11 more`,
    ]);
    // Alone, or where the other version has no such list, nothing in it is to be told apart.
    expect(said([statuses(...many), call("is-null", [col("status")])])[0]).toBe(
      `Status is ${first}, or 10 more`,
    );
  });
});
