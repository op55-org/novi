import { DatabaseSync } from "node:sqlite";
import {
  call,
  col,
  datasourceRoutes,
  type Query,
  type QueryColumn,
  questionRoutes,
  type ResultSet,
  runRoutes,
  type Stage,
} from "@novi/core";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { questions } from "../src/db/schema.ts";
import {
  buildSampleWorld,
  rawRequest,
  runError,
  runResult,
  type SampleWorld,
} from "./support/sample-world.ts";

/**
 * A SQLite column can hold values of another kind than its declared type:
 * a cell left blank by an import, a fraction under `INTEGER`, text under a
 * type name SQLite does not know. A table that has them can still be read.
 * A person's own SQL is asked to convert them.
 */

let world: SampleWorld;
let shop: DatabaseSync;
/** SQL questions that ran while the file held nothing out of place. */
const written: Record<string, string> = {};
beforeAll(async () => {
  world = await buildSampleWorld();
  shop = new DatabaseSync(world.samplePath);
  shop.exec(`CREATE TABLE visits (id INTEGER, due INTEGER, hours INTEGER, code STRING, ref UUID);
    INSERT INTO visits VALUES (1, 5, 2, 'A1', 'f00d-1');
    CREATE TABLE notes (mark INTEGER);
    INSERT INTO notes VALUES (1);
    CREATE VIEW marks AS SELECT mark AS n FROM notes`);
  await world.clients.admin.ok(datasourceRoutes.sync, { params: { id: world.ids.source } });
  await world.server.services.jobs.runDue();
  for (const [name, text] of Object.entries({
    due: "SELECT id, due FROM visits",
    hours: "SELECT id, hours FROM visits",
    n: "SELECT n FROM marks",
    names: "SELECT code, ref FROM visits",
    ids: "SELECT id AS visit FROM visits",
  })) {
    const id = await save(`Written ${name}`, world.native(text));
    await run(id);
    written[name] = id;
  }
  shop.exec(`INSERT INTO visits VALUES (2, '', 9.99, 'B2', 'f00d-2');
    INSERT INTO notes VALUES ('all')`);
}, 120_000);
afterAll(async () => {
  shop?.close();
  await world?.stop();
});

const save = async (name: string, query: Query) =>
  (
    await world.clients.admin.ok(questionRoutes.create, {
      body: { name, collectionId: world.ids.shared, query },
    })
  ).id;
const run = (id: string) =>
  runResult(world.clients.viewer, runRoutes.question, { params: { id }, body: { fresh: true } });
const file = (id: string) =>
  rawRequest(world.server, world.clients.viewer, runRoutes.downloadQuestion, {
    params: { id },
    body: { revision: 1, format: "csv" },
  });
const over = (table: string, stage: Stage): Query => ({ ...world.table(table), stages: [stage] });
const built = (questionId: string, stage: Stage): Query => ({
  ...world.table("visits"),
  source: { type: "question", questionId },
  stages: [stage],
});
/** Each column's name, kind and values, and whether it says one could not be read. */
const shown = (result: ResultSet) =>
  result.columns.map(({ name, baseType, lossy }, index) => [
    name,
    baseType,
    result.data[index],
    lossy ?? false,
  ]);

/** What a reader who may only see the question is told: of its run, and of its file. */
async function refusal(id: string) {
  const error = await runError(world.clients.viewer, runRoutes.question, {
    params: { id },
    body: { fresh: true },
  });
  const answer = await file(id);
  expect(answer.status).toBe(422);
  expect(await answer.json()).toEqual({ error });
  return error;
}

describe("a question on tables and views alone", () => {
  it("shows what can be read, and says that the rest could not", async () => {
    const visits = await save(
      "Visits",
      over("visits", { fields: ["id", "due", "hours", "code", "ref"].map((name) => col(name)) }),
    );
    expect(shown(await run(visits))).toEqual([
      ["id", "integer", [1, 2], false],
      // A blank is missing; text that is not is a value that could not be read.
      ["due", "integer", [5, null], false],
      ["hours", "integer", [2, 9.99], false],
      ["code", "string", ["A1", "B2"], false],
      ["ref", "string", ["f00d-1", "f00d-2"], false],
    ]);
    expect((await file(visits)).status).toBe(200);
    const marks = await save("Marks", over("marks", { fields: [col("n")] }));
    expect(shown(await run(marks))).toEqual([["n", "integer", [1, null], true]]);
    expect((await file(marks)).status).toBe(200);
  });

  it("reads a table joined to a SQL question as it reads the table alone", async () => {
    const joined = await save(
      "Joined",
      built(written.ids ?? "", {
        fields: [col("visit"), col("due", { join: "v" }), col("hours", { join: "v" })],
        joins: [
          {
            alias: "v",
            strategy: "left",
            source: { type: "table", schema: null, table: "visits" },
            on: call("=", [col("visit"), col("id", { join: "v" })]),
          },
        ],
        orderBy: [{ by: col("visit"), direction: "asc" }],
      }),
    );
    expect(shown(await run(joined)).map((column) => column.slice(1))).toEqual([
      ["integer", [1, 2], false],
      ["integer", [5, null], false],
      ["integer", [2, 9.99], false],
    ]);
  });
});

describe("a person's own SQL", () => {
  it.each([
    ["due", "“due” holds text"],
    ["hours", "“hours” holds a floating-point number"],
    ["n", "“n” holds text"],
  ])("is refused for %s, by the name it gives, with what to do", async (name, holds) => {
    const id = written[name] ?? "";
    const words = `${holds} where its type is a whole number. In the SQL, convert it to text to show the values as they are stored, or to a number, then run it again.`;
    expect(await refusal(id)).toEqual({
      code: "invalid-query",
      message: `In “Written ${name}”, ${words}`,
      details: { questionId: id },
    });
    const { query } = await world.clients.admin.ok(questionRoutes.get, { params: { id } });
    expect(await runError(world.clients.admin, runRoutes.adHoc, { body: { query } })).toMatchObject(
      { code: "invalid-query", message: words },
    );
    // So is a question built on it, whether it shows the column or adds it up.
    for (const [title, stage] of [
      ["Shown", { fields: [col(name)] }],
      ["Added", { aggregations: [{ name: "total", expr: call("sum", [col(name)]) }] }],
    ] satisfies [string, Stage][])
      expect(await refusal(await save(`${title} ${name}`, built(id, stage)))).toMatchObject({
        code: "invalid-query",
        message: expect.stringMatching(new RegExp(`Written ${name}”.*“${name}”.*whole number`)),
      });
  });

  it("shows the values once the SQL converts them", async () => {
    const query = world.native("SELECT CAST(due AS TEXT) AS due FROM visits");
    const result = await runResult(world.clients.admin, runRoutes.adHoc, { body: { query } });
    expect(shown(result)).toEqual([["due", "string", ["5", ""], false]]);
  });

  it("shows text under a type name that SQLite does not know", async () => {
    const id = written.names ?? "";
    const values = [
      ["code", "string", ["A1", "B2"], false],
      ["ref", "string", ["f00d-1", "f00d-2"], false],
    ];
    expect(shown(await run(id))).toEqual(values);
    expect(await (await file(id)).text()).toMatch(/A1,f00d-1\r?\nB2,f00d-2/);
    const on = await save("On names", built(id, { fields: [col("code"), col("ref")] }));
    expect(shown(await run(on))).toEqual(values);
    expect(await (await file(on)).text()).toMatch(/A1,f00d-1\r?\nB2,f00d-2/);
  });
});

it("goes on adding up a number whose type name was once taken for a decimal", async () => {
  shop.exec("CREATE TABLE bills (price EURO); INSERT INTO bills VALUES (1.5), (2)");
  const id = await save("Bills", world.native("SELECT price FROM bills"));
  const price: QueryColumn = {
    name: "price",
    reportedName: "price",
    displayName: "price",
    baseType: "decimal",
    databaseType: "EURO",
    kind: "raw",
    role: "measure",
  };
  await world.server.services.db
    .update(questions)
    .set({ resultColumns: [price] })
    .where(eq(questions.id, id));
  const total = await save(
    "Total",
    built(id, { aggregations: [{ name: "total", expr: call("sum", [col("price")]) }] }),
  );
  expect((await run(total)).data).toEqual([[3.5]]);
  await run(id);
  expect((await run(total)).data).toEqual([[3.5]]);
});

it("reads a flag and a day stored as another kind as missing", async () => {
  shop.exec(`CREATE TABLE stays (paid BOOLEAN, day DATE);
    INSERT INTO stays VALUES (1, '2026-01-02'), ('perhaps', 'soon')`);
  const id = await save("Stays", world.native("SELECT paid, day FROM stays"));
  expect(shown(await run(id))).toEqual([
    ["paid", "boolean", [true, null], true],
    ["day", "date", [Date.UTC(2026, 0, 2), null], true],
  ]);
});
