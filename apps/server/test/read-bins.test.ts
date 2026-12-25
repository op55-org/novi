import { DatabaseSync } from "node:sqlite";
import {
  call,
  col,
  type Expr,
  lit,
  type Query,
  questionRoutes,
  runRoutes,
  type Stage,
  type StructuredQuery,
} from "@novi/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { queueSync } from "../src/datasources/sync.ts";
import { rowsOf } from "./support/combined-world.ts";
import { buildSampleWorld, runResult, type SampleWorld } from "./support/sample-world.ts";

/**
 * Bins that something reads: a step after them, or a question built on
 * theirs. Whoever reads them reads the same rows, whatever their question
 * is filtered to.
 */

let world: SampleWorld;

beforeAll(async () => {
  world = await buildSampleWorld();
  const writer = new DatabaseSync(world.samplePath);
  try {
    // One of each whole number from 0 to 100, so ten bins of all of them are ten wide.
    writer.exec(`CREATE TABLE amounts (id INTEGER PRIMARY KEY, amount INTEGER NOT NULL);
      INSERT INTO amounts
      WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < 100)
      SELECT i + 1, i FROM n`);
  } finally {
    writer.close();
  }
  const { services } = world.server;
  await queueSync(services, services.db, world.ids.source);
  await services.jobs.runDue();
}, 120_000);
afterAll(() => world?.stop());

const count = { name: "count", expr: call("count", []) };
const bins = (options: Record<string, number>) => call("bin", [col("amount")], options);
const amounts = (...stages: Stage[]): StructuredQuery => ({ ...world.table("amounts"), stages });
const over = (questionId: string, ...stages: Stage[]): StructuredQuery => ({
  ...amounts(...stages),
  source: { type: "question", questionId },
});
const save = async (name: string, query: Query) =>
  (
    await world.clients.admin.ok(questionRoutes.create, {
      body: { name, collectionId: world.ids.shared, query },
    })
  ).id;

describe("a number of bins that something reads", () => {
  const fifties = call("between", [col("amount"), lit(50), lit(55)]);
  const grouped = (expr: Expr): Stage => ({
    filters: [fifties],
    breakouts: [{ name: "step", expr }],
    aggregations: [count],
  });
  const answer = async (query: Query) => {
    const { clients } = world;
    const result = await runResult(clients.admin, runRoutes.adHoc, { body: { query } });
    return { rows: rowsOf(result), width: result.columns[0]?.binning?.width };
  };
  const ten = bins({ count: 10 });

  it("fits the range its question shows, where only that shows it", async () => {
    const shown = await answer(amounts(grouped(ten)));
    expect(shown).toMatchObject({ width: 0.5 });
    expect(shown.rows).toHaveLength(6);
  });

  it.each<[string, (expr: Expr) => StructuredQuery | Promise<StructuredQuery>]>([
    [
      "a second question that keeps the bin at 50",
      async (expr) =>
        over(await save("In the fifties", amounts(grouped(expr))), {
          filters: [call("=", [col("step"), lit(50)])],
        }),
    ],
    [
      "a third question, on that one",
      async (expr) => {
        const second = over(await save("In the fifties", amounts(grouped(expr))), {
          filters: [call("=", [col("step"), lit(50)])],
        });
        return over(await save("The bin at 50", second), {});
      },
    ],
    [
      "a filter on its summary",
      (expr) => amounts(grouped(expr), { filters: [call(">", [col("count"), lit(3)])] }),
    ],
  ])("is as wide as the whole column makes it for %s", async (_, query) => {
    const read = await answer(await query(ten));
    // Fifty to fifty-five are one bin of ten, and its six rows.
    expect(read).toEqual({ rows: [[50, 6]], width: 10 });
    expect(read).toEqual(await answer(await query(bins({ width: 10 }))));
  });
});
