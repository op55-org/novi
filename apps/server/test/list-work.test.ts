import { nameSortKey, newId, type StructuredQuery, searchRoutes } from "@novi/core";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { namedReads } from "../src/db/question-reads.ts";
import { questions, tables } from "../src/db/schema.ts";
import { type CountedDatabase, openCountedDatabase } from "./support/counted-database.ts";
import { buildWorld, type World } from "./support/world.ts";

/**
 * What it costs to decide many questions at once: three hundred, each on a
 * table of its own, in a data source of as many tables. What a list or a
 * read of several asks the database does not grow with how many questions
 * it decides, and no list goes over the tables Novi knows once for each
 * question it passes.
 */

const MANY = 300;

let counted: CountedDatabase;
let world: World;

beforeAll(async () => {
  counted = await openCountedDatabase();
  world = await buildWorld({ database: counted.database });
  const db = world.server.services.db;
  const at = world.server.clock.now();
  const [table] = await db.select().from(tables).where(eq(tables.id, world.ids.orders));
  const [template] = await db
    .select()
    .from(questions)
    .where(eq(questions.id, world.ids.ordersQuestion));
  if (!table || !template) throw new Error("Nothing to copy.");
  const numbers = Array.from({ length: MANY }, (_, index) => index + 1);
  await db.insert(tables).values(
    numbers.map((n) => ({
      ...table,
      id: newId(),
      schema: `area_${n % 8}`,
      name: `ledger_${n}`,
      displayName: `Ledger ${n}`,
    })),
  );
  const rows = numbers.map((n) => {
    const name = `Entries of ledger ${n}`;
    const query: StructuredQuery = {
      ...world.orders(),
      source: { type: "table", schema: `area_${n % 8}`, table: `ledger_${n}` },
    };
    return {
      ...template,
      ...namedReads(query),
      id: newId(),
      name,
      sortKey: nameSortKey(name),
      query,
    };
  });
  await db.insert(questions).values(rows.map((row) => ({ ...row, createdAt: at, updatedAt: at })));
}, 300_000);
afterAll(() => world.server.stop());

/** The rows every step of a statement went over, those it left out included, as the database counted them. */
async function rowsGoneOver(query: { text: string; params: unknown[] }): Promise<number> {
  type Step = Record<string, unknown> & { Plans?: Step[] };
  const answer = await counted.client.query<{ "QUERY PLAN": { Plan: Step }[] }>(
    `explain (analyze, format json) ${query.text}`,
    query.params,
  );
  const over = (step: Step): number => {
    const count = (name: string) => Number(step[name] ?? 0);
    const rows =
      count("Actual Rows") + count("Rows Removed by Filter") + count("Rows Removed by Join Filter");
    return (step.Plans ?? []).reduce((sum, each) => sum + over(each), rows * count("Actual Loops"));
  };
  const plan = answer.rows[0]?.["QUERY PLAN"][0]?.Plan;
  if (!plan) throw new Error("The statement has no plan.");
  return over(plan);
}

describe("what deciding many questions reads", () => {
  it("goes over the tables Novi knows once for a list, not once for each question", async () => {
    // Every one of the questions holds the word, and is decided before they are ranked.
    const found = await counted.measure(() =>
      world.viewer.ok(searchRoutes.search, { query: { q: "ledger", limit: 50 } }),
    );
    expect(found.value.items).toHaveLength(50);
    const list = found.queries.find((query) => /from "questions"/.test(query.text));
    if (!list) throw new Error("The search read no questions.");
    expect(list.text).toMatch(/jsonb_to_recordset/);
    // A few steps go over each question and each table once; one over every table for
    // each question would be MANY times MANY.
    expect(await rowsGoneOver(list)).toBeLessThan(10 * MANY);
  });
});
