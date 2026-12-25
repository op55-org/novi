import { DatabaseSync } from "node:sqlite";
import {
  call,
  col,
  datasourceRoutes,
  lit,
  metadataRoutes,
  questionRoutes,
  runRoutes,
  type Stage,
  type StructuredQuery,
} from "@novi/core";
import { expect, it } from "vitest";
import { buildSampleWorld, runError, runResult, type SampleWorld } from "./support/sample-world.ts";
import { tablesWithFields } from "./support/tables.ts";

/** What a lookup shows beside the id it finds: the key unless named, of every row unless some are. */
interface Shown {
  column?: string;
  rows?: readonly number[];
}

/** The rows of `table` with the id of the row of `target` that holds the same `name`, by a join or a lookup. */
const matching = (
  world: SampleWorld,
  [table, target, name]: readonly [table: string, target: string, name: string],
  join: boolean,
  { column = name, rows }: Shown = {},
): StructuredQuery => ({
  ...world.table(table),
  stages: [
    {
      fields: [col(column), col("id", join ? { join: "m" } : { via: [name] })],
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
      filters: rows ? [call("in", [col("id"), ...rows.map((id) => lit(id))])] : [],
      orderBy: [{ by: col("id"), direction: "asc" }],
    },
  ],
});

async function answers(
  world: SampleWorld,
  table: string,
  target: string,
  name: string,
  shown?: Shown,
) {
  const values = [];
  for (const join of [false, true]) {
    const answer = await runResult(world.clients.admin, runRoutes.adHoc, {
      body: { query: matching(world, [table, target, name], join, shown), fresh: true },
    });
    values.push(answer.data);
  }
  return values;
}

const directions = [
  ["refs", "targets"],
  ["targets", "refs"],
] as const;

async function prepare(world: SampleWorld, create: (db: DatabaseSync) => void) {
  const db = new DatabaseSync(world.samplePath);
  try {
    create(db);
  } finally {
    db.close();
  }
  const { admin } = world.clients;
  const source = world.ids.source;
  await admin.ok(datasourceRoutes.sync, { params: { id: source } });
  await world.server.services.jobs.runDue();
  return tablesWithFields(admin, source);
}

it("uses the configured epoch reader for both ends of a SQLite lookup and join", async () => {
  const world = await buildSampleWorld();
  try {
    const tables = await prepare(world, (db) => {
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
    const { admin } = world.clients;
    for (const temporalStorage of ["epoch-ms", "epoch-seconds"] as const) {
      for (const column of ["d", "dt", "ts", "n"]) {
        const name = temporalStorage === "epoch-ms" ? column : `${column}s`;
        for (const [table, target] of directions) {
          const field = tables.find((t) => t.name === table)?.fields.find((f) => f.name === name);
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
          for (const data of await answers(world, table, target, name))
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
  } finally {
    await world.stop();
  }
}, 60000);

it("matches only values the SQLite result reader shows, including a generated key and a view", async () => {
  const world = await buildSampleWorld();
  try {
    const tables = await prepare(world, (db) =>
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
    // Which of them the reader reads as numbers, and the rows whose values are of their
    // column's type (an infinity is a REAL's), which alone a run may show.
    const whole = [null, null, null, "4", "9007199254740993", null];
    const numbers: Record<string, { values: (string | number | null)[]; fit: number[] }> = {
      n: { values: whole, fit: [4, 5] },
      g: { values: whole, fit: [4, 5] },
      r: { values: [null, null, null, 4, 42, null], fit: [3, 4, 5] },
    };
    const expected = {
      ...Object.fromEntries(Object.entries(numbers).map(([name, { values }]) => [name, values])),
      flag: [null, true, true, false, true, null],
      t: days,
      d: days,
      stamp: days,
    };
    for (const [table, target] of [...directions, ["v", "targets"] as const]) {
      for (const [name, values] of Object.entries(expected)) {
        if (table === "v" && !["n", "g"].includes(name)) continue;
        const field = tables.find((t) => t.name === table)?.fields.find((f) => f.name === name);
        if (!field) throw Error(name);
        await world.clients.admin.ok(metadataRoutes.updateField, {
          params: { id: field.id },
          body: {
            expected: field,
            ...(name === "t" && table === "refs" ? { temporalStorage: "iso-text" as const } : {}),
            foreignKey: { schema: null, table: target, column: name },
          },
        });
        const label = `${table}.${name}`;
        const found = values.map((v, i) => (v === null ? null : i + 1));
        const number = numbers[name];
        if (number) {
          // The key is compared in every row and shown only where it is a number.
          for (const data of await answers(world, table, target, name, { column: "id" }))
            expect.soft(data, label).toEqual([[1, 2, 3, 4, 5, 6], found]);
          const { fit } = number;
          for (const data of await answers(world, table, target, name, { rows: fit }))
            expect
              .soft(data, `${label} shown`)
              .toEqual([fit.map((id) => values[id - 1]), fit.map((id) => found[id - 1])]);
          continue;
        }
        for (const data of await answers(world, table, target, name)) {
          if (name !== "t" || table === "refs") expect.soft(data[0], label).toEqual(values);
          expect.soft(data[1], label).toEqual(found);
        }
      }
    }
    // A run that shows a number its column's type does not fit is refused, not shown as missing.
    const refused = await runError(world.clients.admin, runRoutes.adHoc, {
      body: { query: matching(world, ["refs", "targets", "n"], false) },
    });
    expect(refused.message).toMatch(/does not fit its numeric type/);
  } finally {
    await world.stop();
  }
}, 60000);

it("reads ISO text in each SQLite declaration and never labels a bad date", async () => {
  const world = await buildSampleWorld();
  try {
    const tables = await prepare(world, (db) =>
      db.exec(`
 CREATE TABLE refs(id INTEGER,d DATE,dt DATETIME,ts TIMESTAMP,n INTEGER);
 CREATE TABLE targets(id INTEGER,d DATE,dt DATETIME,ts TIMESTAMP,n INTEGER);
 INSERT INTO refs VALUES (1,'2025-02-03','2025-02-03','2025-02-03','2025-02-03'),(2,'2025-02-30','2025-02-30','2025-02-30','2025-02-30');
 INSERT INTO targets SELECT * FROM refs;`),
    );
    for (const name of ["d", "dt", "ts", "n"]) {
      for (const [table, target] of directions) {
        const field = tables.find((t) => t.name === table)?.fields.find((f) => f.name === name);
        if (!field) throw Error(name);
        await world.clients.admin.ok(metadataRoutes.updateField, {
          params: { id: field.id },
          body: {
            expected: field,
            temporalStorage: "iso-text",
            foreignKey: { schema: null, table: target, column: name },
          },
        });
      }
      for (const [table, target] of directions)
        for (const data of await answers(world, table, target, name))
          expect.soft(data, `${table}.${name}`).toEqual([
            [Date.UTC(2025, 1, 3), null],
            [1, null],
          ]);
    }
  } finally {
    await world.stop();
  }
}, 30000);

it("checks a SQLite calendar day as a day and a SQL output as the driver reads it", async () => {
  const world = await buildSampleWorld();
  try {
    const { admin } = world.clients;
    const tables = await prepare(world, (db) =>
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
      const field = tables.find((t) => t.name === table)?.fields.find((f) => f.name === "d");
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
      for (const data of await answers(world, table, target, "d"))
        expect.soft(data, table).toEqual(expected);
    const sql = async (text: string) => {
      const { id } = await admin.ok(questionRoutes.create, {
        body: {
          name: text,
          collectionId: world.ids.shared,
          query: {
            version: 1,
            type: "native",
            language: "sql",
            datasourceId: world.ids.source,
            text,
            tags: [],
          },
        },
      });
      await runResult(admin, runRoutes.question, { params: { id }, body: {} });
      return { type: "question" as const, questionId: id };
    };
    const source = await sql("SELECT id,d,dt FROM refs");
    const target = await sql("SELECT id,d,dt FROM targets");
    for (const name of ["d", "dt"]) {
      const query: StructuredQuery = {
        ...world.table("refs"),
        source,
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
  } finally {
    await world.stop();
  }
}, 30000);

it("counts and groups a time that shows blank with the missing ones", async () => {
  const world = await buildSampleWorld();
  try {
    const { admin } = world.clients;
    const tables = await prepare(world, (db) =>
      db.exec(`
 CREATE TABLE readings(id INTEGER, reading INTEGER);
 INSERT INTO readings VALUES (1,1704067200),(2,'2024-01-01T00:00:00Z'),(3,'bad'),(4,x'61'),(5,NULL),(6,9000000000000),(7,0);
 CREATE INDEX readings_reading ON readings(reading);`),
    );
    const field = tables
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
          body: { query: { ...world.table("readings"), stages: [stage] }, fresh: true },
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
  } finally {
    await world.stop();
  }
}, 30000);
