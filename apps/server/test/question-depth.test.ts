import {
  call,
  col,
  questionRoutes,
  runRoutes,
  type StructuredQuery,
  searchRoutes,
} from "@novi/core";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { queueDueReads } from "../src/content/reads.ts";
import { rowsOf } from "../src/db/database.ts";
import { fillQuestionDepths } from "../src/db/question-reads.ts";
import { runError } from "./support/sample-world.ts";
import type { TestClient } from "./support/server.ts";
import { buildWorld, type World } from "./support/world.ts";

/**
 * How deep a question is built on others is the longest chain of questions
 * under it, whatever order a run walks them in; it is kept on its row,
 * written when a question below it changes, put right where two saves at
 * once left it out of step, and read by a list's statement as by a run.
 */
describe("the depth of a question built on others", () => {
  let world: World;

  beforeAll(async () => {
    world = await buildWorld();
  }, 120_000);

  afterAll(async () => {
    await world.server.stop();
  });

  const onQuestion = (questionId: string, join?: string): StructuredQuery => ({
    ...world.orders(),
    source: { type: "question", questionId },
    stages: [
      {
        ...(join
          ? {
              joins: [
                {
                  alias: "other",
                  source: { type: "question" as const, questionId: join },
                  strategy: "inner" as const,
                  on: call("=", [col("id"), col("id", { join: "other" })]),
                },
              ],
            }
          : {}),
        fields: [col("id"), col("total")],
      },
    ],
  });

  /** A chain of `length` questions in Shared, each on the one before, the first on orders. */
  async function chain(client: TestClient, name: string, length: number): Promise<string[]> {
    const ids: string[] = [];
    for (let level = 0; level < length; level++) {
      const below = ids.at(-1);
      const made = await client.ok(questionRoutes.create, {
        body: {
          name: `${name} ${level}`,
          collectionId: world.ids.shared,
          query: below === undefined ? world.orders() : onQuestion(below),
        },
      });
      ids.push(made.id);
    }
    return ids;
  }

  const depths = async (ids: readonly string[]): Promise<(number | null)[]> => {
    const rows = rowsOf(
      await world.server.services.db.execute(
        sql`select id::text as id, depth from questions where id = any(${sql.param([...ids])}::uuid[])`,
      ),
    );
    const byId = new Map(rows.map((row) => [String(row.id), row.depth as number | null]));
    return ids.map((id) => byId.get(id) ?? null);
  };

  /** The names of the questions a person's search for `words` finds. */
  const found = async (client: TestClient, words: string): Promise<string[]> => {
    const part = await client.ok(searchRoutes.search, {
      query: { q: words, type: "question", limit: 50 },
    });
    return part.items.map((item) => item.name).sort();
  };

  it("refuses a chain deeper than eight whichever way a run walks it", async () => {
    // Seven under the one, and eight under the other, which is built on the one.
    const ids = await chain(world.analyst, "Walked", 8);
    const one = ids.at(-1) ?? "";
    const other = (
      await world.analyst.ok(questionRoutes.create, {
        body: { name: "Walked other", collectionId: world.ids.shared, query: onQuestion(one) },
      })
    ).id;
    expect(await depths([one, other])).toEqual([7, 8]);
    // Reached first through the shorter way, or through the longer: nine deep either way.
    for (const query of [onQuestion(one, other), onQuestion(other, one)]) {
      const error = await runError(world.analyst, runRoutes.adHoc, { body: { query } });
      expect(error).toMatchObject({
        code: "invalid-query",
        message: expect.stringMatching(/more than 8 deep/),
      });
      await world.analyst.fails(
        questionRoutes.create,
        { body: { name: "Walked top", collectionId: world.ids.shared, query } },
        "invalid-query",
      );
    }
  });

  it("is written for every question above one whose query changes, and a list reads it", async () => {
    const ids = await chain(world.admin, "Climb", 9);
    const top = ids.at(-1) ?? "";
    expect(await depths(ids)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8]);
    expect(await found(world.viewer, "Climb 8")).toEqual(["Climb 8"]);

    // The foot built on another question: everything above is a step deeper, the top too deep.
    const under = (
      await world.admin.ok(questionRoutes.create, {
        body: { name: "Climb under", collectionId: world.ids.shared, query: world.orders() },
      })
    ).id;
    const foot = await world.admin.ok(questionRoutes.get, { params: { id: ids[0] ?? "" } });
    await world.admin.ok(questionRoutes.update, {
      params: { id: foot.id },
      body: { revision: foot.revision, query: onQuestion(under) },
    });
    expect(await depths(ids)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
    expect(await found(world.viewer, "Climb 8")).toEqual([]);
    const error = await runError(world.viewer, runRoutes.question, {
      params: { id: top },
      body: {},
    });
    expect(error).toMatchObject({ message: expect.stringMatching(/more than 8 deep/) });

    // Back on orders: the top is read again.
    const moved = await world.admin.ok(questionRoutes.get, { params: { id: foot.id } });
    await world.admin.ok(questionRoutes.update, {
      params: { id: foot.id },
      body: { revision: moved.revision, query: world.orders() },
    });
    expect(await depths(ids)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8]);
    expect(await found(world.viewer, "Climb 8")).toEqual(["Climb 8"]);
  });

  it("is put right by its source's job where two saves at once left it out of step", async () => {
    const services = world.server.services;
    const ids = await chain(world.admin, "Askew", 4);
    // As a save on one server and a save below it on another leave it: each worked out
    // without the other's change.
    await services.db.execute(sql`update questions set depth = 9 where id = ${ids[2] ?? ""}::uuid`);
    await services.db.execute(sql`update questions set depth = 0 where id = ${ids[3] ?? ""}::uuid`);
    expect(await found(world.viewer, "Askew 2")).toEqual([]);
    await queueDueReads(services);
    while (await services.jobs.runNext()) {}
    expect(await depths(ids)).toEqual([0, 1, 2, 3]);
    expect(await found(world.viewer, "Askew")).toEqual([
      "Askew 0",
      "Askew 1",
      "Askew 2",
      "Askew 3",
    ]);
  });

  it("is written where a migration left a question without one", async () => {
    const db = world.server.services.db;
    const ids = await chain(world.admin, "Filled", 3);
    await db.execute(
      sql`update questions set depth = null where id = any(${sql.param(ids)}::uuid[])`,
    );
    expect(await found(world.viewer, "Filled")).toEqual([]);
    expect(await fillQuestionDepths(db)).toBe(3);
    expect(await depths(ids)).toEqual([0, 1, 2]);
    expect(await found(world.viewer, "Filled")).toEqual(["Filled 0", "Filled 1", "Filled 2"]);
  });
});
