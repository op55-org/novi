import { call, col, custom, questionRoutes, runRoutes, type StructuredQuery } from "@novi/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { queryExecutionInputs, queryExecutions } from "../src/db/schema.ts";
import { buildCombinedWorld, type CombinedWorld } from "./support/combined-world.ts";
import { runError, runResult } from "./support/sample-world.ts";

/**
 * Errors of a question over several data sources hold no values where they
 * are kept: what a person is told may hold their data, what is logged and
 * recorded may not.
 */

/** A visit's time off the calendar, and text that must never be logged or recorded. */
const VISITS = `
CREATE TABLE visits (id INTEGER PRIMARY KEY, customer_id INTEGER, seen_at DATETIME, note TEXT);
INSERT INTO visits VALUES
  (1, 1, '2024-01-05 10:00:00', 'fine'),
  (2, 2, '2024-13-01 10:00:00', 'Codename Bluefin');
`;

let world: CombinedWorld;
beforeAll(async () => {
  world = await buildCombinedWorld({ shopSql: VISITS });
}, 120_000);
afterAll(() => world?.stop());

/** Everything the server logged and recorded, as text. */
async function kept(): Promise<string> {
  const db = world.server.services.db;
  return JSON.stringify([
    world.server.logs.lines,
    await db.select().from(queryExecutions),
    await db.select().from(queryExecutionInputs),
  ]);
}

describe("a value its column's type cannot hold", () => {
  it("is refused naming its column and input, never the value, and nothing kept holds it", async () => {
    // A question in SQL hands over the stored text as it is; a table's field reads it as no time.
    const visits = (
      await world.clients.admin.ok(questionRoutes.create, {
        body: {
          name: "Visits",
          collectionId: world.ids.shared,
          query: {
            type: "native",
            version: 1,
            language: "sql",
            datasourceId: world.ids.copy,
            text: "SELECT customer_id, seen_at, note FROM visits",
            tags: [],
          },
        },
      })
    ).id;
    // Run once, so its columns are known to what builds on it.
    await runResult(world.clients.admin, runRoutes.question, { params: { id: visits }, body: {} });
    const query: StructuredQuery = {
      ...world.table("shop", "customers"),
      stages: [
        {
          joins: [
            {
              alias: "v",
              strategy: "inner",
              source: { type: "question", questionId: visits },
              on: call("=", [col("id"), col("customer_id", { join: "v" })]),
            },
          ],
          fields: [col("name"), col("seen_at", { join: "v" }), col("note", { join: "v" })],
        },
      ],
    };
    const error = await runError(world.clients.admin, runRoutes.adHoc, { body: { query } });
    expect(error.code).toBe("query-failed");
    expect(error.message).toBe(
      "Visits from Shop copy: seen_at holds a value that is no date and time: a month, a day, or an hour past its last. Correct it at its data source, or filter it out, to combine it with other data.",
    );
    expect(await kept()).not.toMatch(/2024-13|Bluefin/);
  });
});

describe("an error the combining engine raises", () => {
  it("may tell the person their values, and nothing logged or recorded holds them", async () => {
    // A whole number at the end of 128 bits, added to an order's id: computed where the
    // sources are combined, as it reads both, and past what the sum can hold.
    const query: StructuredQuery = {
      ...world.table("shop", "orders"),
      stages: [
        {
          joins: [
            {
              alias: "a",
              strategy: "inner",
              source: world.joined("ledger", "accounts"),
              on: call("=", [col("customer_id"), col("customer_id", { join: "a" })]),
            },
          ],
          custom: [{ name: "over", expr: call("+", [col("big", { join: "a" }), col("id")]) }],
          fields: [col("id"), custom("over")],
        },
      ],
    };
    const said =
      "The step that combines this question's data sources could not compute it. Check its custom columns and filters, or ask someone who may write SQL on each of its data sources to see the error.";
    const analyst = await runError(world.clients.analyst, runRoutes.adHoc, { body: { query } });
    const builder = await runError(world.clients.builder, runRoutes.adHoc, { body: { query } });
    // Nothing logged or recorded holds the value, nor the engine's words.
    expect(await kept()).not.toMatch(/17014118346046923173|Overflow in addition/);
    // Someone who may write SQL on each source is told the engine's own words, the value in them.
    expect(analyst.code).toBe("query-failed");
    expect(analyst.message).toBe(said);
    expect(analyst.details?.databaseMessage).toMatch(
      /Overflow in addition of INT128 \(170141183460469231731687303715884105727 \+ 1\)/,
    );
    // Someone who may not is told what failed, without them.
    expect(builder).toEqual({ code: "query-failed", message: said });
  });
});
