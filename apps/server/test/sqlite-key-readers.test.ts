import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { sqliteDriver } from "@novi/connectors";
import {
  call,
  col,
  datasourceRoutes,
  metadataRoutes,
  questionRoutes,
  ROOT_COLLECTION_ID,
  runRoutes,
  type Stage,
  type StructuredQuery,
} from "@novi/core";
import { sqlite } from "@novi/sql";
import { afterAll, beforeAll, expect, it } from "vitest";
import { runResult } from "./support/sample-world.ts";
import { createTestServer, type TestClient, type TestServer } from "./support/server.ts";
import { tablesWithFields } from "./support/tables.ts";

let server: TestServer;
let admin: TestClient;
const dir = mkdtempSync(join(tmpdir(), "novi-key-readers-"));
beforeAll(async () => {
  server = await createTestServer({ engines: [{ driver: sqliteDriver(), dialect: sqlite }] });
  admin = await server.setupAdmin();
});
afterAll(async () => {
  await server?.stop();
  rmSync(dir, { recursive: true, force: true });
});

/** A SQLite file of a test's own, as a data source. */
interface Source {
  id: string;
  tables: Awaited<ReturnType<typeof tablesWithFields>>;
  /** A question of no stages on one of its tables. */
  table(name: string): StructuredQuery;
}

let files = 0;
async function sourceOf(create: (db: DatabaseSync) => void): Promise<Source> {
  const path = join(dir, `${++files}.sqlite`);
  const db = new DatabaseSync(path);
  try {
    create(db);
  } finally {
    db.close();
  }
  const { id } = await admin.ok(datasourceRoutes.create, {
    body: { name: `File ${files}`, engine: "sqlite", settings: { path }, access: "none" },
  });
  await server.services.jobs.runDue();
  return {
    id,
    tables: await tablesWithFields(admin, id),
    table: (table) => ({
      type: "structured",
      version: 1,
      datasourceId: id,
      source: { type: "table", schema: null, table },
      stages: [{}],
    }),
  };
}

/**
 * What a lookup and a join by `name` answer: `shown` of each row (the key unless another
 * column is named) and the id of the row of `target` that holds the same key.
 */
async function answers(source: Source, table: string, target: string, name: string, shown = name) {
  const query = (join: boolean): StructuredQuery => ({
    ...source.table(table),
    stages: [
      {
        fields: [col(shown), col("id", join ? { join: "m" } : { via: [name] })],
        joins: join
          ? [
              {
                source: { type: "table", schema: null, table: target },
                alias: "m",
                strategy: "left",
                on: call("=", [col(name), col(name, { join: "m" })]),
              },
            ]
          : [],
        orderBy: [{ by: col("id"), direction: "asc" }],
      },
    ],
  });
  const values = [];
  for (const join of [false, true]) {
    const answer = await runResult(admin, runRoutes.adHoc, {
      body: { query: query(join), fresh: true },
    });
    values.push(answer.data);
  }
  return values;
}

const directions = [
  ["refs", "targets"],
  ["targets", "refs"],
] as const;

it("uses the configured epoch reader for both ends of a SQLite lookup and join", async () => {
  const source = await sourceOf((db) => {
    db.exec(`CREATE TABLE refs(id INTEGER, d DATE, dt DATETIME, ts TIMESTAMP, n INTEGER,
        ds DATE, dts DATETIME, tss TIMESTAMP, ns INTEGER);
        CREATE TABLE targets(id INTEGER, d DATE, dt DATETIME, ts TIMESTAMP, n INTEGER,
        ds DATE, dts DATETIME, tss TIMESTAMP, ns INTEGER);`);
    const insert = db.prepare("INSERT INTO refs VALUES (?,?,?,?,?,?,?,?,?)");
    for (const [id, ms, s] of [
      [1, 1704067200000, 1704067200],
      [2, 1704067200123, 1704067201],
      [3, 9e99, 9e99],
      [4, "bad", "bad"],
      [5, "2025-01-01", "2025-01-01"],
    ] as const)
      insert.run(id, ms, ms, ms, ms, s, s, s, s);
    db.exec("INSERT INTO targets SELECT * FROM refs");
  });
  for (const temporalStorage of ["epoch-ms", "epoch-seconds"] as const) {
    for (const column of ["d", "dt", "ts", "n"]) {
      const name = temporalStorage === "epoch-ms" ? column : `${column}s`;
      for (const [table, target] of directions) {
        const field = source.tables
          .find((t) => t.name === table)
          ?.fields.find((f) => f.name === name);
        if (!field) throw Error("Missing key");
        await admin.ok(metadataRoutes.updateField, {
          params: { id: field.id },
          body: {
            expected: field,
            temporalStorage,
            foreignKey: { schema: null, table: target, column: name },
          },
        });
      }
      for (const [table, target] of directions)
        for (const data of await answers(source, table, target, name))
          expect.soft(data, [name, table, temporalStorage].join(" ")).toEqual([
            [
              1704067200000,
              temporalStorage === "epoch-ms" ? 1704067200123 : 1704067201000,
              null,
              null,
              null,
            ],
            [1, 2, null, null, null],
          ]);
    }
  }
});

it("matches only values the SQLite result reader shows, including a generated key and a view", async () => {
  const source = await sourceOf((db) =>
    db.exec(`
 CREATE TABLE refs(id INTEGER PRIMARY KEY,n INTEGER COLLATE NOCASE, flag BOOLEAN,r REAL,t TEXT,stamp DATETIME,d DATE,g INTEGER GENERATED ALWAYS AS (n) STORED) WITHOUT ROWID;
 CREATE TABLE targets(id INTEGER PRIMARY KEY,n INTEGER COLLATE RTRIM, flag BOOLEAN,r REAL,t TEXT,stamp DATETIME,d DATE,g INTEGER);
 CREATE INDEX nbin ON targets(n COLLATE BINARY);
 INSERT INTO refs VALUES (1,'A','bad','A','not-a-date','bad','bad'),(2,x'41',2,x'41','2025-01-01','2025-01-01','2025-01-01'),(3,9e999,1,9e999,'2025-01-02','2025-01-02','2025-01-02'),(4,4,0,4,'2025-01-03','2025-01-03','2025-01-03'),(5,9007199254740993,7,42,'2025-01-04','2025-01-04','2025-01-04');
 -- A no-break space keeps SQLite from storing only the numeric prefix.
 INSERT INTO refs VALUES (6,CHAR(160)||'4'||CHAR(0)||'bad','Y'||CHAR(0)||'bad',CHAR(160)||'2'||CHAR(0)||'bad',NULL,NULL,NULL);
 INSERT INTO targets SELECT * FROM refs;
 CREATE VIEW v AS SELECT id,n,g FROM refs;`),
  );
  const days = [null, ...[1, 2, 3, 4].map((day) => Date.UTC(2025, 0, day)), null];
  const whole = [null, null, null, "4", "9007199254740993", null];
  const expected = {
    n: whole,
    g: whole,
    r: [null, null, null, 4, 42, null],
    flag: [null, true, true, false, true, null],
    t: days,
    d: days,
    stamp: days,
  };
  for (const [table, target] of [...directions, ["v", "targets"] as const]) {
    for (const [name, values] of Object.entries(expected)) {
      if (table === "v" && !["n", "g"].includes(name)) continue;
      const field = source.tables
        .find((t) => t.name === table)
        ?.fields.find((f) => f.name === name);
      if (!field) throw Error(name);
      await admin.ok(metadataRoutes.updateField, {
        params: { id: field.id },
        body: {
          expected: field,
          ...(name === "t" && table === "refs" ? { temporalStorage: "iso-text" as const } : {}),
          foreignKey: { schema: null, table: target, column: name },
        },
      });
      const label = `${table}.${name}`;
      const found = values.map((v, i) => (v === null ? null : i + 1));
      // By the rows it finds, whether or not the answer shows the key.
      for (const data of await answers(source, table, target, name, "id"))
        expect.soft(data, `${label} compared`).toEqual([[1, 2, 3, 4, 5, 6], found]);
      for (const data of await answers(source, table, target, name)) {
        if (name !== "t" || table === "refs") expect.soft(data[0], label).toEqual(values);
        expect.soft(data[1], label).toEqual(found);
      }
    }
  }
});

it("reads ISO text in each SQLite declaration and never labels a bad date", async () => {
  const source = await sourceOf((db) =>
    db.exec(`
 CREATE TABLE refs(id INTEGER,d DATE,dt DATETIME,ts TIMESTAMP,n INTEGER);
 CREATE TABLE targets(id INTEGER,d DATE,dt DATETIME,ts TIMESTAMP,n INTEGER);
 INSERT INTO refs VALUES (1,'2025-02-03','2025-02-03','2025-02-03','2025-02-03'),(2,'2025-02-30','2025-02-30','2025-02-30','2025-02-30');
 INSERT INTO targets SELECT * FROM refs;`),
  );
  for (const name of ["d", "dt", "ts", "n"]) {
    for (const [table, target] of directions) {
      const field = source.tables
        .find((t) => t.name === table)
        ?.fields.find((f) => f.name === name);
      if (!field) throw Error(name);
      await admin.ok(metadataRoutes.updateField, {
        params: { id: field.id },
        body: {
          expected: field,
          temporalStorage: "iso-text",
          foreignKey: { schema: null, table: target, column: name },
        },
      });
    }
    for (const [table, target] of directions)
      for (const data of await answers(source, table, target, name))
        expect.soft(data, `${table}.${name}`).toEqual([
          [Date.UTC(2025, 1, 3), null],
          [1, null],
        ]);
  }
});

it("checks a SQLite calendar day as a day and a SQL output as the driver reads it", async () => {
  const source = await sourceOf((db) =>
    db.exec(`
 CREATE TABLE refs (id INTEGER, d DATE,dt DATETIME);
 CREATE TABLE targets (id INTEGER,d DATE,dt DATETIME);
 INSERT INTO refs VALUES (1,'bad','bad'),(2,'2025-02-03','2025-02-03'),(3,1704067200000,1704067200000);
 INSERT INTO targets SELECT * FROM refs;`),
  );
  const expected = [
    [null, Date.UTC(2025, 1, 3), 1704067200000],
    [null, 2, 3],
  ];
  for (const [table, target] of directions) {
    const field = source.tables.find((t) => t.name === table)?.fields.find((f) => f.name === "d");
    if (!field) throw Error(table);
    await admin.ok(metadataRoutes.updateField, {
      params: { id: field.id },
      body: {
        expected: field,
        temporalStorage: "date",
        foreignKey: { schema: null, table: target, column: "d" },
      },
    });
  }
  for (const [table, target] of directions)
    for (const data of await answers(source, table, target, "d"))
      expect.soft(data, table).toEqual(expected);
  const sql = async (text: string) => {
    const { id } = await admin.ok(questionRoutes.create, {
      body: {
        name: text,
        collectionId: ROOT_COLLECTION_ID,
        query: {
          version: 1,
          type: "native",
          language: "sql",
          datasourceId: source.id,
          text,
          tags: [],
        },
      },
    });
    await runResult(admin, runRoutes.question, { params: { id }, body: {} });
    return { type: "question" as const, questionId: id };
  };
  const from = await sql("SELECT id,d,dt FROM refs");
  const target = await sql("SELECT id,d,dt FROM targets");
  for (const name of ["d", "dt"]) {
    const query: StructuredQuery = {
      ...source.table("refs"),
      source: from,
      stages: [
        {
          fields: [col(name), col("id", { join: "m" })],
          joins: [
            {
              source: target,
              alias: "m",
              strategy: "left",
              on: call("=", [col(name), col(name, { join: "m" })]),
            },
          ],
          orderBy: [{ by: col("id"), direction: "asc" }],
        },
      ],
    };
    const answer = await runResult(admin, runRoutes.adHoc, { body: { query } });
    expect.soft(answer.data, name).toEqual(expected);
  }
});

it("counts and groups a time that shows blank with the missing ones", async () => {
  const source = await sourceOf((db) =>
    db.exec(`
 CREATE TABLE readings(id INTEGER, reading INTEGER);
 INSERT INTO readings VALUES (1,1704067200),(2,'2024-01-01T00:00:00Z'),(3,'bad'),(4,x'61'),(5,NULL),(6,9000000000000),(7,0);
 CREATE INDEX readings_reading ON readings(reading);`),
  );
  const field = source.tables
    .find((t) => t.name === "readings")
    ?.fields.find((f) => f.name === "reading");
  if (!field) throw Error("Missing field");
  await admin.ok(metadataRoutes.updateField, {
    params: { id: field.id },
    body: { expected: field, temporalStorage: "epoch-seconds" },
  });
  const reading = col("reading");
  const count = [{ name: "n", expr: call("count", []) }];
  const ask = async (stage: Stage) =>
    (
      await runResult(admin, runRoutes.adHoc, {
        body: { query: { ...source.table("readings"), stages: [stage] }, fresh: true },
      })
    ).data;
  const shown = 1704067200000;
  const inOrder = [{ by: col("id"), direction: "asc" as const }];
  expect(await ask({ fields: [col("id"), reading], orderBy: inOrder })).toEqual([
    [1, 2, 3, 4, 5, 6, 7],
    [shown, null, null, null, null, null, 0],
  ]);
  // Two are shown and five are blank, whichever way they are counted.
  expect
    .soft(await ask({ aggregations: [{ name: "n", expr: call("count", [reading]) }] }))
    .toEqual([[2]]);
  expect
    .soft(await ask({ filters: [call("is-null", [reading])], aggregations: count }))
    .toEqual([[5]]);
  expect
    .soft(await ask({ breakouts: [{ name: "v", expr: reading }], aggregations: count }))
    .toEqual([
      [0, shown, null],
      [1, 1, 5],
    ]);
  expect
    .soft(
      await ask({
        breakouts: [{ name: "v", expr: call("time-bucket", [reading], { unit: "year" }) }],
        aggregations: count,
      }),
    )
    .toEqual([
      [0, shown, null],
      [1, 1, 5],
    ]);
});
