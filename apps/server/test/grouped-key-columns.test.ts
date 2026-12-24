import { DatabaseSync } from "node:sqlite";
import {
  call,
  col,
  datasourceRoutes,
  metadataRoutes,
  questionRoutes,
  ROOT_COLLECTION_ID,
  runRoutes,
  type StructuredQuery,
} from "@novi/core";
import pg from "pg";
import { expect, it } from "vitest";
import { builtinEngines } from "../src/engines.ts";
import { buildCombinedWorld, rowsOf } from "./support/combined-world.ts";
import { addPostgres, freshDatabase, hasPostgres } from "./support/postgres.ts";
import { runEvents, runResult } from "./support/sample-world.ts";
import { createTestServer, type TestClient } from "./support/server.ts";
import { tablesWithFields } from "./support/tables.ts";

const values = `
 INSERT INTO sales(code,folded,exact_code) VALUES ('A','A','A'),('a','a','a'),('A','A','A'),('B','B','B');
 CREATE TABLE names(code TEXT, label INTEGER);
 INSERT INTO names VALUES ('A',11),('a',22),('B',33);`;

async function follow(
  admin: TestClient,
  datasourceId: string,
  schema: string | null,
  name: string,
  exact: boolean | "stale",
  table = "sales",
) {
  const fields = (await tablesWithFields(admin, datasourceId)).find(
    (t) => t.name === table,
  )?.fields;
  const expected = fields?.find((f) => f.name === name);
  if (!expected) throw Error("Missing column");
  if (!expected.foreignKey)
    await admin.ok(metadataRoutes.updateField, {
      params: { id: expected.id },
      body: { expected, foreignKey: { schema, table: "names", column: "code" } },
    });
  const query: StructuredQuery = {
    type: "structured",
    version: 1,
    datasourceId,
    source: { type: "table", schema, table },
    stages: [
      {
        breakouts: [{ name: "customer", expr: col(name) }],
        aggregations: [{ name: "total", expr: call("count", []) }],
      },
    ],
  };
  const { id } = await admin.ok(questionRoutes.create, {
    body: { name: "By code", collectionId: ROOT_COLLECTION_ID, query },
  });
  const rows = rowsOf(
    await runResult(admin, runRoutes.question, { params: { id }, body: { fresh: true } }),
  );
  const linked: StructuredQuery = {
    ...query,
    source: { type: "question", questionId: id },
    stages: [{ fields: [col("customer"), col("total"), col("label", { via: ["customer"] })] }],
  };
  const events = await runEvents(admin, runRoutes.adHoc, { body: { query: linked, fresh: true } });
  const problem = events.find((e) => e.type === "error")?.error.message;
  const result = events.find((e) => e.type === "result")?.result;
  if (exact === "stale") {
    expect.soft(rows.map((r) => r[1]).sort()).toEqual([1, 3]);
    expect.soft(result).toBeUndefined();
    expect.soft(problem).toMatch(/sync/i);
  } else if (exact) {
    expect.soft(problem, name).toBeUndefined();
    expect.soft(result && rowsOf(result).sort(), name).toEqual([
      ["A", 2, 11],
      ["B", 1, 33],
      ["a", 1, 22],
    ]);
    expect.soft(rows.sort()).toEqual([
      ["A", 2],
      ["B", 1],
      ["a", 1],
    ]);
  } else {
    expect.soft(result, name).toBeUndefined();
    expect.soft(problem, name).toMatch(/before grouping/i);
    expect.soft(problem, name).not.toMatch(/administrator/i);
    if (table === "sales") expect.soft(rows.map((r) => r[1]).sort()).toEqual([1, 3]);
  }
}

it("uses each synced column's own grouping, including after a change of collation", async () => {
  const ddl = `CREATE TABLE sales (
    code TEXT DEFAULT 'a, code TEXT COLLATE NOCASE',
    folded TEXT /* COLLATE BINARY */ COLLATE NOCASE,
    "inside, ()" TEXT,
    exact_code TEXT COLLATE "BINARY",
    CHECK (code COLLATE NOCASE <> 'X')
  );`;
  const world = await buildCombinedWorld({
    shopSql: `${ddl}${values}CREATE VIEW v AS SELECT code FROM sales;`,
    ledgerSql: ddl + values,
  });
  try {
    const { admin } = world.clients;
    for (const [id, schema] of [
      [world.ids.shop, null],
      [world.ids.ledger, "main"],
    ] as const) {
      for (const name of ["code", "folded", "exact_code"])
        await follow(admin, id, schema, name, name !== "folded");
    }
    await follow(admin, world.ids.shop, null, "code", false, "v");
    const db = new DatabaseSync(world.shopPath);
    try {
      // Leave the view, column names, declared types and rows alone.
      // The changed order is the only difference sync can observe.
      db.exec(`DROP TABLE sales; ${ddl.replace("code TEXT DEFAULT", "code TEXT COLLATE NOCASE DEFAULT")}
          INSERT INTO sales(code,folded,exact_code) SELECT code,code,code FROM names;
          INSERT INTO sales(code,folded,exact_code) VALUES ('A','A','A');`);
    } finally {
      db.close();
    }
    await follow(admin, world.ids.shop, null, "code", "stale");
    await admin.ok(datasourceRoutes.sync, { params: { id: world.ids.shop } });
    await world.server.services.jobs.runDue();
    await follow(admin, world.ids.shop, null, "code", false);
  } finally {
    await world.stop();
  }
}, 60000);

it("recognizes SQLite's stored separator immediately before COLLATE", async () => {
  const world = await buildCombinedWorld({
    shopSql: `CREATE TABLE sales(code TEXT \uFEFFCOLLATE NOCASE, folded TEXT, exact_code TEXT);
      ${values}`,
  });
  try {
    const db = new DatabaseSync(world.shopPath, { readOnly: true });
    try {
      const row = db.prepare("SELECT sql FROM sqlite_schema WHERE name=?").get("sales");
      expect(row?.sql).toContain("\uFEFFCOLLATE NOCASE");
      expect(
        db
          .prepare("SELECT COUNT(*) AS n FROM sales GROUP BY code ORDER BY n")
          .all()
          .map((r) => r.n),
      ).toEqual([1, 3]);
    } finally {
      db.close();
    }
    await follow(world.clients.admin, world.ids.shop, null, "code", false);
  } finally {
    await world.stop();
  }
}, 60000);

it.runIf(hasPostgres)(
  "keeps deterministic PostgreSQL codes and stops an ICU grouping at sync",
  async (ctx) => {
    const database = await freshDatabase();
    const server = await createTestServer({ engines: builtinEngines() });
    try {
      const db = new pg.Client({ connectionString: database.url });
      await db.connect();
      try {
        if (!(await db.query("SELECT 1 FROM pg_collation WHERE collprovider='i' LIMIT 1")).rowCount)
          return ctx.skip("no ICU");
        await db.query(`CREATE COLLATION folded (provider=icu,locale='und-u-ks-level1',deterministic=false);
        CREATE TABLE sales(code text,folded text COLLATE folded,exact_code text COLLATE "C");${values}`);
      } finally {
        await db.end();
      }
      const admin = await server.setupAdmin();
      const id = await addPostgres(admin, database.url, "Company");
      await server.services.jobs.runDue();
      for (const name of ["code", "folded", "exact_code"])
        await follow(admin, id, "public", name, name !== "folded");
    } finally {
      await server.stop();
      await database.drop();
    }
  },
  60000,
);
