import { newId, questionRoutes, runRoutes, type StructuredQuery } from "@novi/core";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { questions } from "../src/db/schema.ts";
import { buildSampleWorld, runError, type SampleWorld } from "./support/sample-world.ts";

/**
 * A join of a table of another data source, which the query model can
 * write and this server does not combine: refused wherever it is read, so
 * it is never stored, and never read as a table of the question's own
 * source.
 */

let world: SampleWorld;
beforeAll(async () => {
  world = await buildSampleWorld();
}, 120_000);
afterAll(() => world?.stop());

const REFUSAL = { code: "unsupported", message: "This server cannot combine data sources." };

/** Orders joined with a table of the same name on another data source. */
const joined = (): StructuredQuery => {
  const query = world.table("orders");
  return {
    ...query,
    stages: [
      {
        joins: [
          {
            alias: "other",
            source: { type: "table", datasourceId: newId(), schema: null, table: "orders" },
            strategy: "left",
            on: {
              type: "call",
              fn: "=",
              args: [
                { type: "column", name: "id" },
                { type: "column", name: "id", join: "other" },
              ],
            },
          },
        ],
      },
    ],
  };
};

describe("a join of another data source", () => {
  it("is not saved, even by an administrator", async () => {
    const refused = await world.clients.admin.fails(
      questionRoutes.create,
      { body: { name: "Combined", collectionId: world.ids.shared, query: joined() } },
      "unsupported",
    );
    expect(refused).toEqual(REFUSAL);
  });

  it("is not run", async () => {
    expect(
      await runError(world.clients.admin, runRoutes.adHoc, { body: { query: joined() } }),
    ).toEqual(REFUSAL);
  });

  it("is not run where a saved question holds one, nor where a question is built on it", async () => {
    const id = world.ids.questions.plainOrders;
    await world.server.services.db
      .update(questions)
      .set({ query: joined() })
      .where(eq(questions.id, id));
    expect(
      await runError(world.clients.admin, runRoutes.question, { params: { id }, body: {} }),
    ).toEqual(REFUSAL);
    const built: StructuredQuery = {
      ...world.table("orders"),
      source: { type: "question", questionId: id },
    };
    expect(
      await runError(world.clients.admin, runRoutes.adHoc, { body: { query: built } }),
    ).toEqual(REFUSAL);
  });
});
