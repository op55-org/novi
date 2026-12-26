import {
  call,
  col,
  collectionRoutes,
  lit,
  type Query,
  questionRoutes,
  type RunEvent,
  runRoutes,
  type StructuredQuery,
  searchRoutes,
} from "@novi/core";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { questions } from "../src/db/schema.ts";
import {
  buildSampleWorld,
  type Person,
  runError,
  runEvents,
  runResult,
  type SampleWorld,
} from "./support/sample-world.ts";
import type { TestClient } from "./support/server.ts";

/**
 * Who may run what: the three operations against every kind of person,
 * including every refusal, over the real pipeline and the sample database.
 */

let world: SampleWorld;
beforeAll(async () => {
  world = await buildSampleWorld();
});
afterAll(() => world?.stop());

/** `ok`, or the code of the run's error; for a dashboard, of one card's (or the whole dashboard's). */
function outcomeOf(events: RunEvent[], key?: string): string {
  const error = events.find(
    (event) => event.type === "error" && (event.key === undefined || event.key === key),
  );
  if (error?.type === "error") return error.error.code;
  return events.some((event) => event.type === "result" && event.key === key) ? "ok" : "none";
}

type Operation =
  | "saved"
  | "adHocCopy"
  | "modifiedCopy"
  | "nativeAdHoc"
  | "savedNative"
  | "builtOn"
  | "card";

async function attempt(client: TestClient, operation: Operation): Promise<string> {
  const saved = world.ids.questions;
  const byStatus = (
    await world.clients.admin.ok(questionRoutes.get, { params: { id: saved.byStatus } })
  ).query as StructuredQuery;
  switch (operation) {
    case "saved":
      return outcomeOf(
        await runEvents(client, runRoutes.question, { params: { id: saved.byStatus }, body: {} }),
      );
    case "adHocCopy":
      return outcomeOf(await runEvents(client, runRoutes.adHoc, { body: { query: byStatus } }));
    case "modifiedCopy": {
      const stage = byStatus.stages[0] ?? {};
      const query: Query = {
        ...byStatus,
        stages: [{ ...stage, filters: [call(">", [col("total"), lit(100)])] }],
      };
      return outcomeOf(await runEvents(client, runRoutes.adHoc, { body: { query } }));
    }
    case "nativeAdHoc":
      return outcomeOf(
        await runEvents(client, runRoutes.adHoc, {
          body: { query: world.native("SELECT count(*) AS n FROM orders") },
        }),
      );
    case "savedNative":
      return outcomeOf(
        await runEvents(client, runRoutes.question, { params: { id: saved.native }, body: {} }),
      );
    case "builtOn":
      return outcomeOf(
        await runEvents(client, runRoutes.question, { params: { id: saved.onByStatus }, body: {} }),
      );
    case "card": {
      const key = world.ids.cards.byStatus;
      return outcomeOf(
        await runEvents(client, runRoutes.dashboard, {
          params: { id: world.ids.dashboard },
          body: { cardIds: [key] },
        }),
        key,
      );
    }
  }
}

describe("the access table", () => {
  const ALL: Operation[] = [
    "saved",
    "adHocCopy",
    "modifiedCopy",
    "nativeAdHoc",
    "savedNative",
    "builtOn",
    "card",
  ];
  // Expected outcome of each operation, in the order of ALL.
  const table: [Person, string[]][] = [
    ["admin", ["ok", "ok", "ok", "ok", "ok", "ok", "ok"]],
    ["analyst", ["ok", "ok", "ok", "ok", "ok", "ok", "ok"]],
    // `query` without SQL: everything but writing SQL.
    ["builder", ["ok", "ok", "ok", "forbidden", "ok", "ok", "ok"]],
    // `view` only: what is saved, never what the client composed.
    ["viewer", ["ok", "forbidden", "forbidden", "forbidden", "ok", "ok", "ok"]],
    // Content but no data: every run refused, though the question and dashboard open. What the
    // client composed on a source they may not use answers as one on a source that is not there.
    [
      "contentOnly",
      ["forbidden", "not-found", "not-found", "not-found", "forbidden", "forbidden", "forbidden"],
    ],
    // Data but no content: their own queries, nothing saved, which answers as nothing at all.
    ["dataOnly", ["not-found", "ok", "ok", "forbidden", "not-found", "not-found", "not-found"]],
    // Neither.
    [
      "nobody",
      ["not-found", "not-found", "not-found", "not-found", "not-found", "not-found", "not-found"],
    ],
  ];
  for (const [who, expected] of table) {
    it(`${who}: ${expected.join(", ")}`, async () => {
      const got: string[] = [];
      for (const operation of ALL) got.push(await attempt(world.clients[who], operation));
      expect(Object.fromEntries(ALL.map((op, i) => [op, got[i]]))).toEqual(
        Object.fromEntries(ALL.map((op, i) => [op, expected[i]])),
      );
    });
  }

  it("refuses a table the person may not see as one that does not exist, naming nothing else", async () => {
    const error = await runError(world.clients.ordersOnly, runRoutes.adHoc, {
      body: { query: world.table("customers") },
    });
    expect(error).toMatchObject({
      code: "invalid-query",
      message: "The table customers does not exist or you cannot see it.",
    });
    // And a source the person may not use at all as one that is not there.
    const unused = await runError(world.clients.nobody, runRoutes.adHoc, {
      body: { query: world.table("orders") },
    });
    expect(unused).toMatchObject({
      code: "not-found",
      message: "There is no such data source, or you do not have access to it.",
    });
    const missing = await runError(world.clients.builder, runRoutes.adHoc, {
      body: { query: world.table("no_such_table") },
    });
    expect(missing.message).toBe("The table no_such_table does not exist or you cannot see it.");
  });
});

describe("diagnostics", () => {
  it("are given only to someone who may run every table that was found", async () => {
    // A join that does not bind: what is read cannot be decided.
    const query: Query = {
      ...world.table("orders"),
      stages: [
        {
          joins: [
            {
              alias: "x",
              source: { type: "table", schema: null, table: "missing" },
              strategy: "left",
              on: call("=", [col("customer_id"), col("id", { join: "x" })]),
            },
          ],
          filters: [call("=", [col("no_such_column"), lit(1)])],
        },
      ],
    };
    // A viewer may not compose queries on orders: told so, not what is wrong with it.
    const viewer = await runError(world.clients.viewer, runRoutes.adHoc, { body: { query } });
    expect(viewer.code).toBe("forbidden");
    expect(viewer.details).toBeUndefined();
    const builder = await runError(world.clients.builder, runRoutes.adHoc, { body: { query } });
    expect(builder.code).toBe("invalid-query");
    expect(builder.details?.diagnostics).toBeDefined();
  });
});

describe("what cannot be bound to a table refuses the run", () => {
  const orders = () => world.table("orders");
  const shapes: [string, Person, () => Query, string, string?][] = [
    [
      "a join to a table that does not exist",
      "builder",
      () => ({
        ...orders(),
        stages: [
          {
            joins: [
              {
                alias: "x",
                source: { type: "table", schema: null, table: "missing" },
                strategy: "left",
                on: call("=", [col("customer_id"), col("id", { join: "x" })]),
              },
            ],
          },
        ],
      }),
      "invalid-query",
      "stages[0].joins[0].source",
    ],
    [
      "a join in a later step to a table that does not exist",
      "builder",
      () => ({
        ...orders(),
        stages: [
          { fields: [col("id"), col("customer_id")] },
          {
            joins: [
              {
                alias: "x",
                source: { type: "table", schema: null, table: "missing" },
                strategy: "left",
                on: call("=", [col("customer_id"), col("id", { join: "x" })]),
              },
            ],
          },
        ],
      }),
      "invalid-query",
      "stages[1].joins[0].source",
    ],
    [
      "a join to a table the person may not see",
      "ordersOnly",
      () => ({
        ...orders(),
        stages: [
          {
            joins: [
              {
                alias: "c",
                source: { type: "table", schema: null, table: "customers" },
                strategy: "inner",
                on: call("=", [col("customer_id"), col("id", { join: "c" })]),
              },
            ],
          },
        ],
      }),
      "invalid-query",
      "stages[0].joins[0].source",
    ],
    [
      "a foreign key path through a column that is not a key",
      "builder",
      () => ({ ...orders(), stages: [{ fields: [col("name", { via: ["total"] })] }] }),
      "invalid-query",
      "stages[0].fields[0]",
    ],
    [
      "a foreign key to a table the person may not see",
      "ordersOnly",
      () => ({ ...orders(), stages: [{ fields: [col("country", { via: ["customer_id"] })] }] }),
      "invalid-query",
      "stages[0].fields[0]",
    ],
    [
      "a foreign key read in a later step",
      "builder",
      () => ({
        ...orders(),
        stages: [{}, { fields: [col("country", { via: ["customer_id"] })] }],
      }),
      "invalid-query",
      "stages[1].fields[0]",
    ],
    [
      "a foreign key from a saved question's column to a table the person may not see",
      "ordersOnly",
      () => ({
        ...orders(),
        source: { type: "question", questionId: world.ids.questions.plainOrders },
        stages: [{ fields: [col("country", { via: ["customer_id"] })] }],
      }),
      "invalid-query",
      "stages[0].fields[0]",
    ],
    [
      "a column of a join that does not exist",
      "builder",
      () => ({ ...orders(), stages: [{ fields: [col("id", { join: "nowhere" })] }] }),
      "invalid-query",
      "stages[0].fields[0]",
    ],
    [
      "a saved question that does not exist",
      "builder",
      () => ({
        ...orders(),
        source: { type: "question", questionId: "01938f00-0000-7000-8000-000000000000" },
      }),
      "not-found",
    ],
    [
      "a join in a later step to a question the person may not see",
      "builder",
      () => ({
        ...orders(),
        stages: [
          { fields: [col("id"), col("status")] },
          {
            joins: [
              {
                alias: "f",
                source: { type: "question", questionId: world.ids.questions.finance },
                strategy: "left",
                on: call("=", [col("status"), col("status", { join: "f" })]),
              },
            ],
          },
        ],
      }),
      // A question the person may not see answers as one that does not exist.
      "not-found",
    ],
  ];
  for (const [name, who, query, code, path] of shapes) {
    it(name, async () => {
      const error = await runError(world.clients[who], runRoutes.adHoc, {
        body: { query: query() },
      });
      expect(error.code).toBe(code);
      if (path !== undefined) {
        const paths = (error.details?.diagnostics as { path: string }[] | undefined)?.map(
          (d) => d.path,
        );
        expect(paths).toContain(path);
      }
    });
  }

  it("follows a foreign key from a saved question's column when the person may read its table", async () => {
    const result = await runResult(world.clients.builder, runRoutes.adHoc, {
      body: {
        query: {
          ...orders(),
          source: { type: "question", questionId: world.ids.questions.plainOrders },
          stages: [
            {
              breakouts: [{ name: "country", expr: col("country", { via: ["customer_id"] }) }],
              aggregations: [{ name: "count", expr: call("count", []) }],
            },
          ],
        },
      },
    });
    // The saved question returns 2,000 orders; each is counted under its customer's country.
    expect(result.rowCount).toBeGreaterThan(5);
  });
});

describe("questions built on questions", () => {
  const onQuestion = (
    questionId: string,
    extra: Partial<StructuredQuery> = {},
  ): StructuredQuery => ({
    ...world.table("orders"),
    source: { type: "question", questionId },
    stages: [{ fields: [col("id"), col("total")] }],
    ...extra,
  });
  const save = async (name: string, query: Query) =>
    (
      await world.clients.analyst.ok(questionRoutes.create, {
        body: { name, collectionId: world.ids.shared, query },
      })
    ).id;

  it("refuses a question that reads itself, when saved and when run", async () => {
    const first = await save("First", {
      ...world.table("orders"),
      stages: [{ fields: [col("id"), col("total")] }],
    });
    const second = await save("Second", onQuestion(first));
    const firstQuestion = await world.clients.analyst.ok(questionRoutes.get, {
      params: { id: first },
    });
    await world.clients.analyst.fails(
      questionRoutes.update,
      {
        params: { id: first },
        body: { revision: firstQuestion.revision, query: onQuestion(second) },
      },
      "invalid-query",
    );
    // A cycle that reached the database some other way is refused when run.
    await world.server.services.db
      .update(questions)
      .set({ query: onQuestion(second) })
      .where(eq(questions.id, first));
    const error = await runError(world.clients.analyst, runRoutes.question, {
      params: { id: first },
      body: {},
    });
    expect(error).toMatchObject({
      code: "invalid-query",
      message: expect.stringMatching(/built on itself/),
    });
  });

  it("refuses chains deeper than eight", async () => {
    let previous = await save("Level 0", {
      ...world.table("orders"),
      stages: [{ fields: [col("id"), col("total")] }],
    });
    for (let level = 1; level <= 8; level++)
      previous = await save(`Level ${level}`, onQuestion(previous));
    const error = await runError(world.clients.analyst, runRoutes.adHoc, {
      body: { query: onQuestion(previous) },
    });
    expect(error).toMatchObject({
      code: "invalid-query",
      message: expect.stringMatching(/more than 8 deep/),
    });
  });

  it("decides each question once, and refuses a statement that would repeat them too often", async () => {
    // Each level reads the one before twice: as its source and in a join.
    const doubled = (questionId: string, joined = questionId): StructuredQuery => ({
      ...world.table("orders"),
      source: { type: "question", questionId },
      stages: [
        {
          joins: [
            {
              alias: "again",
              source: { type: "question", questionId: joined },
              strategy: "inner",
              on: call("=", [col("id"), col("id", { join: "again" })]),
            },
          ],
          fields: [col("id"), col("total")],
        },
      ],
    });
    const orders = {
      ...world.table("orders"),
      stages: [{ fields: [col("id"), col("total")] }],
    };
    let [below, previous] = [await save("Shared 0", orders), await save("Shared 1", orders)];
    // Each reads the two under it, so there are more ways down than questions a run may read:
    // the last is refused where a question reached again is decided again.
    for (let level = 2; level <= 7; level++) {
      const next = await save(`Shared ${level}`, doubled(previous, below));
      [below, previous] = [previous, next];
    }
    previous = await save("Doubled 0", orders);
    for (let level = 1; level <= 5; level++)
      previous = await save(`Doubled ${level}`, doubled(previous));
    const error = await runError(world.clients.analyst, runRoutes.adHoc, {
      body: { query: doubled(previous) },
    });
    expect(error).toMatchObject({
      code: "invalid-query",
      message: expect.stringMatching(/too many times/),
    });
  });

  it("refuses a question of another data source", async () => {
    const error = await runError(world.clients.analyst, runRoutes.adHoc, {
      body: {
        query: {
          ...onQuestion(world.ids.questions.byStatus),
          datasourceId: "01938f00-0000-7000-8000-0000000000aa",
        },
      },
    });
    expect(error.code).toBe("not-found");
  });
});

describe("a client cannot widen a saved run", () => {
  it("refuses values for parameters the question does not have", async () => {
    const structured = await runError(world.clients.viewer, runRoutes.question, {
      params: { id: world.ids.questions.byStatus },
      body: { parameters: { status: "Cancelled" } },
    });
    expect(structured.code).toBe("invalid-request");
    const native = await runError(world.clients.viewer, runRoutes.question, {
      params: { id: world.ids.questions.native },
      body: { parameters: { anything: 1 } },
    });
    expect(native.code).toBe("invalid-request");
    const dashboard = await runEvents(world.clients.viewer, runRoutes.dashboard, {
      params: { id: world.ids.dashboard },
      body: { cardIds: [world.ids.cards.byStatus], parameters: { nope: "x" } },
    });
    expect(dashboard).toEqual([
      expect.objectContaining({
        type: "error",
        error: expect.objectContaining({ code: "invalid-request" }),
      }),
      { type: "done" },
    ]);
  });

  it("refuses a query in place of the saved one", async () => {
    const result = await world.clients.viewer.call(runRoutes.question, {
      params: { id: world.ids.questions.byStatus },
      body: { query: world.table("customers") } as never,
    });
    expect(result.status).toBe(400);
    expect(result.body).toMatchObject({ error: { code: "invalid-request" } });
  });
});

describe("the database's own error text", () => {
  it("reaches only people who may write SQL on the source", async () => {
    const id = (
      await world.clients.admin.ok(questionRoutes.create, {
        body: {
          name: "Broken SQL",
          collectionId: world.ids.shared,
          query: world.native("SELECT no_such_column FROM orders"),
        },
      })
    ).id;
    const asViewer = await runError(world.clients.viewer, runRoutes.question, {
      params: { id },
      body: {},
    });
    expect(asViewer.code).toBe("query-failed");
    expect(asViewer.details).toBeUndefined();
    expect(JSON.stringify(asViewer)).not.toContain("no_such_column");
    const asAnalyst = await runError(world.clients.analyst, runRoutes.question, {
      params: { id },
      body: {},
    });
    expect(asAnalyst.code).toBe("query-failed");
    expect(String(asAnalyst.details?.databaseMessage)).toContain("no_such_column");
  });
});

describe("a question in the trash", () => {
  it("runs for no one, by any operation, nor as the source of another, which says so", async () => {
    const save = async (name: string, query: Query, collectionId = world.ids.shared) =>
      (
        await world.clients.admin.ok(questionRoutes.create, {
          body: { name, collectionId, query },
        })
      ).id;
    const base = await save("Trashed orders", {
      ...world.table("orders"),
      stages: [{ fields: [col("id"), col("status")] }],
    });
    const built = await save("On trashed orders", {
      ...world.table("orders"),
      source: { type: "question", questionId: base },
      stages: [{ fields: [col("status")] }],
    });
    await runResult(world.clients.viewer, runRoutes.question, { params: { id: built }, body: {} });
    const before = await world.clients.admin.ok(questionRoutes.get, { params: { id: base } });
    const dependents = await world.clients.admin.ok(questionRoutes.dependents, {
      params: { id: base },
    });
    expect(dependents.count).toBe(1);
    await world.clients.admin.ok(questionRoutes.trash, {
      params: { id: base },
      body: { revision: before.revision },
    });
    const inTheTrash = "This question reads “Trashed orders”, which is in the trash.";
    for (const who of ["admin", "viewer"] as const) {
      const direct = await runError(world.clients[who], runRoutes.question, {
        params: { id: base },
        body: {},
      });
      expect(direct.code).toBe("not-found");
      // What is built on it is still theirs to see, and says what is wrong.
      const opened = await world.clients[who].ok(questionRoutes.get, { params: { id: built } });
      expect(opened.archived).toBe(false);
      const source = await runError(world.clients[who], runRoutes.question, {
        params: { id: built },
        body: {},
      });
      expect(source).toMatchObject({ code: "conflict", message: inTheTrash });
    }
    const listed = await world.clients.viewer.ok(searchRoutes.search, {
      query: { q: "On trashed orders" },
    });
    expect(listed.items.map((item) => item.id)).toContain(built);
    const composed = {
      query: {
        ...world.table("orders"),
        source: { type: "question" as const, questionId: base },
        stages: [{}],
      },
    };
    const adHoc = await runError(world.clients.builder, runRoutes.adHoc, { body: composed });
    expect(adHoc).toMatchObject({ code: "conflict", message: inTheTrash });
    // Someone who may not see it is told nothing of it.
    const unseen = await runError(world.clients.dataOnly, runRoutes.adHoc, { body: composed });
    expect(unseen.code).toBe("not-found");
    expect(JSON.stringify(unseen)).not.toContain("Trashed orders");
  });

  it("runs, saved by a newer version, for no one, and says so only to who may see it", async () => {
    const id = (
      await world.clients.admin.ok(questionRoutes.create, {
        body: {
          name: "From the future",
          collectionId: world.ids.shared,
          query: world.table("orders"),
        },
      })
    ).id;
    await world.server.services.db.execute(
      sql`update questions set query = jsonb_set(query, '{version}', '2') where id = ${id}::uuid`,
    );
    const seen = await runError(world.clients.viewer, runRoutes.question, {
      params: { id },
      body: {},
    });
    expect(seen).toMatchObject({
      code: "unsupported",
      message: "This question was saved by a newer version of Novi. Update Novi to open it.",
    });
    const unseen = await runError(world.clients.dataOnly, runRoutes.question, {
      params: { id },
      body: {},
    });
    expect(unseen.code).toBe("not-found");
  });

  it("counts a question whose collection is in the trash as in the trash", async () => {
    const folder = await world.clients.admin.ok(collectionRoutes.create, {
      body: { name: "Old reports", parentId: world.ids.shared },
    });
    const id = (
      await world.clients.admin.ok(questionRoutes.create, {
        body: { name: "Old", collectionId: folder.id, query: world.table("products") },
      })
    ).id;
    await runResult(world.clients.admin, runRoutes.question, { params: { id }, body: {} });
    await world.clients.admin.ok(collectionRoutes.trash, {
      params: { id: folder.id },
      body: { revision: folder.revision },
    });
    const error = await runError(world.clients.admin, runRoutes.question, {
      params: { id },
      body: {},
    });
    expect(error.code).toBe("not-found");
  });
});
