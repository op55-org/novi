import { DatabaseSync } from "node:sqlite";
import {
  col,
  datasourceRoutes,
  type Query,
  questionRoutes,
  resultRows,
  runRoutes,
  type Stage,
} from "@novi/core";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  buildSampleWorld,
  rawRequest,
  runError,
  runResult,
  type SampleWorld,
} from "./support/sample-world.ts";

/**
 * A SQLite column can hold values of another kind than its declared type.
 * A number refuses the answer, in words for whoever ran it: what they call
 * the column, and what they can do about what they ran.
 */

let world: SampleWorld;
let shop: DatabaseSync;
beforeAll(async () => {
  world = await buildSampleWorld();
  shop = new DatabaseSync(world.samplePath);
  shop.exec(`CREATE TABLE visits (id INTEGER, amount_due INTEGER, paid BOOLEAN, day DATE);
    INSERT INTO visits VALUES (1, 5, 1, '2026-01-02'), (2, '7 units', 'perhaps', 'soon');
    CREATE VIEW open_visits AS SELECT id, amount_due FROM visits`);
  await world.clients.admin.ok(datasourceRoutes.sync, { params: { id: world.ids.source } });
  await world.server.services.jobs.runDue();
}, 120_000);
afterAll(async () => {
  shop?.close();
  await world?.stop();
});

const over = (table: string, stage: Stage): Query => ({ ...world.table(table), stages: [stage] });
const save = async (name: string, query: Query) =>
  (
    await world.clients.admin.ok(questionRoutes.create, {
      body: { name, collectionId: world.ids.shared, query },
    })
  ).id;
/** What a reader who may only see the question is told: of its run, and of its file. */
async function refusals(id: string) {
  const { viewer } = world.clients;
  const run = await runError(viewer, runRoutes.question, { params: { id }, body: {} });
  const file = await rawRequest(world.server, viewer, runRoutes.downloadQuestion, {
    params: { id },
    body: { revision: 1, format: "csv" },
  });
  expect(file.status).toBe(422);
  expect(await file.json()).toEqual({ error: run });
  return run;
}

it("names a table's field, and who can correct its values", async () => {
  for (const stage of [
    { fields: [col("id"), col("amount_due")] },
    { breakouts: [{ name: "due", expr: col("amount_due") }] },
  ] satisfies Stage[]) {
    expect(await refusals(await save("Dues", over("visits", stage)))).toEqual({
      code: "invalid-query",
      message:
        "“Amount due” in “Visits” holds text where its type is a whole number. Ask whoever keeps this data to correct the values, or leave the column out.",
    });
  }
  const rest = await save("Visits", over("visits", { fields: [col("id")] }));
  const result = await runResult(world.clients.viewer, runRoutes.question, {
    params: { id: rest },
    body: {},
  });
  expect(resultRows(result)).toEqual([{ id: 1 }, { id: 2 }]);
});

it("names a view's column as it names a table's, through a question built on it", async () => {
  const id = await save("Open", over("open_visits", { fields: [col("amount_due")] }));
  const built = await save("Built", {
    ...world.table("visits"),
    source: { type: "question", questionId: id },
    stages: [{}],
  });
  for (const question of [id, built])
    expect((await refusals(question)).message).toMatch(
      /^“Amount due” in “Open visits” holds text where its type is a whole number\. Ask whoever keeps this data to correct/,
    );
});

it("names a SQL question's output by its label, and says to convert it in the SQL", async () => {
  const sql = world.native("SELECT id, amount_due AS owed FROM visits");
  const words =
    "“owed” holds text where its type is a whole number. In the SQL, convert it to text to show the values as they are stored, or to a number, then run it again.";
  const id = await save("Money owed", sql);
  expect(await refusals(id)).toEqual({
    code: "invalid-query",
    message: `In “Money owed”, ${words}`,
    details: { questionId: id },
  });
  expect(
    await runError(world.clients.admin, runRoutes.adHoc, { body: { query: sql } }),
  ).toMatchObject({ code: "invalid-query", message: words });
  const text = await runResult(world.clients.admin, runRoutes.adHoc, {
    body: { query: world.native("SELECT CAST(amount_due AS TEXT) AS owed FROM visits") },
  });
  expect(resultRows(text)).toEqual([{ owed: "5" }, { owed: "7 units" }]);
});

it("reads a flag and a day stored as another kind as missing", async () => {
  const id = await save("Paid", over("visits", { fields: [col("id"), col("paid"), col("day")] }));
  const result = await runResult(world.clients.viewer, runRoutes.question, {
    params: { id },
    body: {},
  });
  expect(result.data[1]).toEqual([true, null]);
  expect(result.data[2]).toEqual([Date.UTC(2026, 0, 2), null]);
});
