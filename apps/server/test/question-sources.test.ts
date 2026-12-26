import { datasourceRoutes, metadataRoutes, newId, questionRoutes } from "@novi/core";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { questions } from "../src/db/schema.ts";
import type { TestClient } from "./support/server.ts";
import { buildWorld, type World } from "./support/world.ts";

/**
 * The saved questions the builder offers as data beside a data source's
 * tables: only those the person may build on, as a question composed on
 * them would be decided, and whether their columns are known.
 */

let world: World;
beforeAll(async () => {
  world = await buildWorld();
}, 120_000);
afterAll(() => world?.server.stop());

const listed = async (client: TestClient, q?: string) => {
  const part = await client.ok(metadataRoutes.questions, {
    params: { id: world.ids.source },
    query: q === undefined ? {} : { q },
  });
  return part.questions.map((question) => question.name);
};

describe("saved questions as data", () => {
  it("lists for each person only the questions they may build on, by name", async () => {
    const cases: [string, TestClient, string[]][] = [
      [
        "an administrator: all of them",
        world.admin,
        ["Orders by customer", "Orders by region", "Raw SQL", "Revenue", "Salaries"],
      ],
      [
        "an analyst, who may query and write SQL, and see Finance",
        world.analyst,
        ["Orders by customer", "Orders by region", "Raw SQL", "Revenue", "Salaries"],
      ],
      // Query on orders alone: not customers (read through a key), not SQL, not hr, not Finance.
      ["a seller, who may query orders only", world.seller, ["Orders by region"]],
      ["a viewer, who may see saved questions but build none", world.viewer, []],
    ];
    for (const [who, client, names] of cases) {
      expect(await listed(client), who).toEqual(names);
    }
  });

  it("finds questions by words in their names", async () => {
    expect(await listed(world.analyst, "orders by")).toEqual([
      "Orders by customer",
      "Orders by region",
    ]);
  });

  it("says a question in SQL has no columns known until it is run", async () => {
    const before = await world.admin.ok(metadataRoutes.questions, {
      params: { id: world.ids.source },
      query: { q: "Raw SQL" },
    });
    expect(before.questions).toEqual([
      expect.objectContaining({ name: "Raw SQL", native: true, columnsKnown: false }),
    ]);
    // A run of the saved SQL stores its columns (pipeline-questions.test.ts); here they are stored.
    await world.server.services.db
      .update(questions)
      .set({
        resultColumns: [
          { name: "one", displayName: "One", baseType: "integer", kind: "raw", role: "measure" },
        ],
      })
      .where(eq(questions.id, world.ids.nativeQuestion));
    const after = await world.admin.ok(metadataRoutes.questions, {
      params: { id: world.ids.source },
      query: { q: "Raw SQL" },
    });
    expect(after.questions[0]).toMatchObject({ native: true, columnsKnown: true });
    const orders = await world.admin.ok(metadataRoutes.questions, {
      params: { id: world.ids.source },
      query: { q: "Orders by region" },
    });
    expect(orders.questions[0]).toMatchObject({ native: false, columnsKnown: true });
  });

  it("says a builder that used up its column names has none to offer, as building on it does", async () => {
    const { id } = await world.admin.ok(questionRoutes.create, {
      body: { name: "Used up", collectionId: world.ids.shared, query: world.orders() },
    });
    const known = async () => {
      const { questions: found } = await world.admin.ok(metadataRoutes.questions, {
        params: { id: world.ids.source },
        query: { q: "Used up" },
      });
      return found.map((question) => question.columnsKnown);
    };
    const built = {
      ...world.orders(),
      source: { type: "question" as const, questionId: id },
      stages: [{}],
    };
    const build = () =>
      world.admin.call(questionRoutes.create, {
        body: { name: "On it", collectionId: world.ids.shared, query: built },
      });
    expect(await known()).toEqual([true]);
    expect((await build()).status).toBe(200);
    const { resultColumns: columns } = await world.admin.ok(questionRoutes.get, { params: { id } });
    await world.server.services.db
      .update(questions)
      .set({
        resultColumns: { version: 3, generation: 0, pending: false, columns, retiredNames: null },
      })
      .where(eq(questions.id, id));
    expect(await known()).toEqual([false]);
    expect((await build()).status).toBe(422);
  });

  it("leaves out what is in the trash", async () => {
    const made = await world.admin.ok(questionRoutes.create, {
      body: { name: "Thrown away", collectionId: world.ids.shared, query: world.orders() },
    });
    expect(await listed(world.admin, "Thrown")).toEqual(["Thrown away"]);
    await world.admin.ok(questionRoutes.trash, {
      params: { id: made.id },
      body: { revision: made.revision },
    });
    expect(await listed(world.admin, "Thrown")).toEqual([]);
  });

  it("says which rows of a join the data source's engine can keep", async () => {
    const { datasources } = await world.seller.ok(datasourceRoutes.list, {});
    expect(datasources.find((source) => source.id === world.ids.source)?.joinStrategies).toEqual([
      "left",
      "inner",
      "right",
      "full",
    ]);
  });

  it("refuses a data source that does not exist", async () => {
    await world.analyst.fails(
      metadataRoutes.questions,
      { params: { id: newId() }, query: {} },
      "not-found",
    );
  });
});
