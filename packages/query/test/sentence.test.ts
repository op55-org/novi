import type { StructuredQuery } from "@novi/core";
import { call, col, lit } from "@novi/core";
import { describe, expect, it } from "vitest";
import { resolve, type SentencePart, sentence } from "../src/index.ts";
import { MISSING_QUESTION, metadata, ordersQuery, sampleQuestions } from "./fixtures.ts";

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
