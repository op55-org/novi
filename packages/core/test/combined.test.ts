import { describe, expect, it } from "vitest";
import {
  type CombinedTooLarge,
  combinedTooLargeMessage,
  combinedTooLargeSchema,
  httpStatus,
  metadataFrom,
  newId,
  querySchema,
  type RelationInfo,
} from "../src/index.ts";

const shop = newId();
const marketing = newId();
const saved = newId();

const join = (source: Record<string, unknown>) => ({
  type: "structured",
  version: 1,
  datasourceId: shop,
  source: { type: "table", schema: "public", table: "orders" },
  stages: [
    {
      joins: [
        {
          alias: "campaigns",
          source,
          strategy: "left",
          on: {
            type: "call",
            fn: "=",
            args: [
              { type: "column", name: "campaign_id" },
              { type: "column", name: "id", join: "campaigns" },
            ],
          },
        },
      ],
    },
  ],
});

describe("a join of another data source", () => {
  it("names the data source of a table that is not the question's", () => {
    const query = join({
      type: "table",
      datasourceId: marketing,
      schema: "ads",
      table: "campaigns",
    });
    expect(querySchema.parse(query)).toEqual(query);
  });

  it("is refused where it names the question's own, so a question has one way to be written", () => {
    const parsed = querySchema.safeParse(
      join({ type: "table", datasourceId: shop, schema: "ads", table: "campaigns" }),
    );
    expect(parsed.success).toBe(false);
    expect(parsed.error?.issues.map((issue) => issue.path)).toContainEqual([
      "stages",
      0,
      "joins",
      0,
      "source",
      "datasourceId",
    ]);
  });

  it("leaves a question of one data source as it is written today", () => {
    const query = join({ type: "table", schema: "ads", table: "campaigns" });
    expect(querySchema.parse(query)).toEqual(query);
    expect(JSON.stringify(querySchema.parse(query))).toBe(JSON.stringify(query));
  });

  it("is never named by the question's own source, nor by a saved question", () => {
    const own = {
      ...join({ type: "table", schema: "ads", table: "campaigns" }),
      source: { type: "table", datasourceId: marketing, schema: "public", table: "orders" },
    };
    expect(querySchema.safeParse(own).success).toBe(false);
    const question = join({ type: "question", questionId: saved, datasourceId: marketing });
    expect(querySchema.safeParse(question).success).toBe(false);
    expect(querySchema.safeParse(join({ type: "question", questionId: saved })).success).toBe(true);
  });
});

describe("metadata of other data sources", () => {
  const table = (name: string): RelationInfo => ({
    schema: "ads",
    name,
    displayName: name,
    columns: [],
  });

  it("is found by the data source's id, with its name", () => {
    const metadata = metadataFrom(
      [table("orders")],
      {},
      {
        [marketing]: { name: "Marketing", tables: [table("campaigns")] },
      },
    );
    const other = metadata.source?.(marketing);
    expect(other?.name).toBe("Marketing");
    expect(other?.table({ schema: "ads", table: "campaigns" })?.name).toBe("campaigns");
    // A table of the question's own data source is not one of the other's.
    expect(other?.table({ schema: "ads", table: "orders" })).toBeUndefined();
    expect(metadata.table({ schema: "ads", table: "campaigns" })).toBeUndefined();
  });

  it("knows no data source it was not given", () => {
    expect(metadataFrom([table("orders")]).source?.(marketing)).toBeUndefined();
  });

  it("says which data source a saved question is of, where it is not the query's", () => {
    const metadata = metadataFrom([], {
      [saved]: { name: "Spend by month", columns: [], datasourceId: marketing },
    });
    expect(metadata.question(saved)?.datasourceId).toBe(marketing);
  });
});

describe("a question too large to combine", () => {
  const refusal = (inputs: CombinedTooLarge["inputs"]): CombinedTooLarge =>
    combinedTooLargeSchema.parse({ limit: 100_000, inputs });

  it("is refused as a query too large, not as a broken one", () => {
    expect(httpStatus("query-too-large")).toBe(422);
  });

  it("names the input that passes the cap alone, and what to do", () => {
    const message = combinedTooLargeMessage(
      refusal([
        { name: "Orders", source: null, values: 100_004, ended: false },
        { name: "Campaigns", source: "Marketing", values: 1_200, ended: true },
      ]),
    );
    expect(message).toBe(
      "Orders has more than 100,000 values to combine. Filter it, use fewer of its columns, or summarize it in a question of its own first; or ask an administrator to raise the limit.",
    );
  });

  it("names the largest where several pass it alone, with its data source", () => {
    const message = combinedTooLargeMessage(
      refusal([
        { name: "Orders", source: null, values: 100_004, ended: false },
        { name: "Campaigns", source: "Marketing", values: 100_010, ended: false },
      ]),
    );
    expect(message).toMatch(/^Campaigns from Marketing has more than 100,000 values to combine\./);
  });

  it("names every input and its size where they pass it only together", () => {
    expect(
      combinedTooLargeMessage(
        refusal([
          { name: "Orders", source: null, values: 62_000, ended: true },
          { name: "Campaigns", source: "Marketing", values: 41_000, ended: false },
        ]),
      ),
    ).toBe(
      "Orders and Campaigns from Marketing have more than 100,000 values to combine together: 62,000 and at least 41,000. Filter one of them, use fewer of its columns, or summarize it in a question of its own first; or ask an administrator to raise the limit.",
    );
    expect(
      combinedTooLargeMessage(
        refusal([
          { name: "Orders", source: null, values: 52_000, ended: true },
          { name: "Campaigns", source: "Marketing", values: 31_000, ended: true },
          { name: "Visits", source: "Web", values: 20_000, ended: false },
        ]),
      ),
    ).toMatch(
      /^Orders, Campaigns from Marketing, and Visits from Web have more than 100,000 values to combine together: 52,000, 31,000, and at least 20,000\./,
    );
  });
});
