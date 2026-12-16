import {
  call,
  col,
  datasourceRoutes,
  fieldSchema,
  metadataRoutes,
  questionRoutes,
  ROOT_COLLECTION_ID,
  runRoutes,
  type StructuredQuery,
} from "@novi/core";
import pg from "pg";
import { expect, it } from "vitest";
import { builtinEngines } from "../src/engines.ts";
import { addPostgres, freshDatabase, hasPostgres } from "./support/postgres.ts";
import { runError, runResult } from "./support/sample-world.ts";
import { createTestServer, type TestClient } from "./support/server.ts";
import { readField, tablesWithFields } from "./support/tables.ts";

it.runIf(hasPostgres)(
  "matches the last displayed instant of a decimal count by its original value",
  async () => {
    const database = await freshDatabase();
    const server = await createTestServer({ engines: builtinEngines() });
    try {
      const client = new pg.Client({ connectionString: database.url });
      await client.connect();
      try {
        await client.query("CREATE TABLE edges (id integer, seconds numeric, ms numeric)");
        for (const row of [
          [1, "8640000000000", "8640000000000000"],
          [2, "8640000000000.0000001", "8640000000000000.0000001"],
          [3, "1704067200", "1704067200000"],
          [4, "8640000000001", "8640000000000001"],
        ])
          await client.query("INSERT INTO edges VALUES ($1,$2,$3)", row);
      } finally {
        await client.end();
      }
      const admin = await server.setupAdmin();
      const datasourceId = await addPostgres(admin, database.url, "Time");
      await server.services.jobs.runDue();
      const table = (await tablesWithFields(admin, datasourceId)).find((t) => t.name === "edges");
      if (!table) throw Error("Missing edges");
      const source = { type: "table", schema: "public", table: "edges" } as const;
      for (const expected of table.fields) {
        const name = expected.name;
        if (name === "id") continue;
        await admin.ok(metadataRoutes.updateField, {
          params: { id: expected.id },
          body: {
            expected,
            temporalStorage: name === "seconds" ? "epoch-seconds" : "epoch-ms",
            foreignKey: { schema: "public", table: "edges", column: name },
          },
        });
        for (const explicit of [false, true]) {
          const query: StructuredQuery = {
            type: "structured",
            version: 1,
            datasourceId,
            source,
            options: { timeZone: "UTC" },
            stages: [
              {
                fields: [
                  col("id"),
                  col(name),
                  col("id", explicit ? { join: "m" } : { via: [name] }),
                ],
                joins: explicit
                  ? [
                      {
                        strategy: "left",
                        alias: "m",
                        source,
                        on: call("=", [col(name), col(name, { join: "m" })]),
                      },
                    ]
                  : [],
                orderBy: [{ by: col("id"), direction: "asc" }],
              },
            ],
          };
          const result = await runResult(admin, runRoutes.adHoc, { body: { query } });
          expect
            .soft(result.data[1])
            .toEqual([8640000000000000, 8640000000000000, 1704067200000, null]);
          expect.soft(result.data[2]).toEqual([1, 2, 3, null]);
        }
      }
    } finally {
      await server.stop();
      await database.drop();
    }
  },
  60000,
);

it.skipIf(!hasPostgres)(
  "tries all 144 PostgreSQL key pairs and runs every saved lookup",
  async () => {
    const database = await freshDatabase();
    const server = await createTestServer({ engines: builtinEngines() });
    try {
      const db = new pg.Client({ connectionString: database.url });
      await db.connect();
      try {
        await db.query(`CREATE TABLE accounts (
        txt text, num bigint, dbl double precision, deci numeric(20,2), flag boolean,
        day date, dt timestamp, clock time, doc json, data bytea, duration interval, guid uuid, answer integer);
        INSERT INTO accounts VALUES ('f9e87800-683f-4b28-9733-87d5685255aa',9007199254740993,9007199254740992,9007199254740993,
        true,'2020-01-01','2020-01-01 00:00:00','12:01','{}','ABC','1 day','f9e87800-683f-4b28-9733-87d5685255aa',42);
        CREATE TABLE payments AS SELECT * FROM accounts;
CREATE TABLE shifted(id integer,txt text);
INSERT INTO shifted VALUES (1,'1');
CREATE TABLE others AS SELECT * FROM shifted;
CREATE TABLE refs(id integer, day date,tm timestamp,stamp timestamptz, amount numeric);
INSERT INTO refs VALUES (1,'300000-01-01','290000-01-01','290000-01-01 00:00:00+00','1e400'),
(2,'2025-01-01','2025-01-01','2025-01-01 00:00:00+00',42),
(3,null,null,null,'1e309'), (4,null,null,null,1.0),
(5,'275760-09-13','275760-09-12 12:00','275760-09-13 00:00:00.000999+00',null),
(6,'275760-09-14','275760-09-11 12:00','275760-09-13 00:00:00.001+00',null);
CREATE TABLE targets AS SELECT * FROM refs;
UPDATE targets SET amount=1::numeric(500,410) WHERE id=4`);
      } finally {
        await db.end();
      }
      const admin = await server.setupAdmin();
      const url = new URL(database.url);
      const { id } = await admin.ok(datasourceRoutes.create, {
        body: {
          name: "Accounts",
          engine: "postgres",
          settings: {
            host: url.hostname,
            port: Number(url.port),
            database: url.pathname.slice(1),
            user: decodeURIComponent(url.username),
            password: decodeURIComponent(url.password),
            tls: "disable",
          },
          timeZone: "America/New_York",
          access: "none",
          profiling: false,
        },
      });
      await server.services.jobs.runDue();
      const tables = await tablesWithFields(admin, id);
      const attempts: string[] = [];
      const failures: string[] = [];
      for (const left of tables.find((t) => t.name === "payments")?.fields.slice(0, -1) ?? []) {
        for (const right of tables.find((t) => t.name === "accounts")?.fields.slice(0, -1) ?? []) {
          const pair = `${left.name} → ${right.name}`;
          attempts.push(pair);
          const response = await admin.call(metadataRoutes.updateField, {
            params: { id: left.id },
            body: {
              expected: left,
              foreignKey: { schema: "public", table: "accounts", column: right.name },
            },
          });
          const allowed =
            left.name === right.name
              ? !["doc", "duration"].includes(left.name)
              : ["num → deci", "deci → num"].includes(pair);
          expect.soft(response.status, pair).toBe(allowed ? 200 : 400);
          if (response.status !== 200) continue;
          Object.assign(left, fieldSchema.parse(response.body));
          const query: StructuredQuery = {
            type: "structured",
            version: 1,
            datasourceId: id,
            source: { type: "table", schema: "public", table: "payments" },
            stages: [{ fields: [col("answer", { via: [left.name] })] }],
          };
          try {
            const result = await runResult(admin, runRoutes.adHoc, {
              body: { query, fresh: true },
            });
            expect.soft(result.data, pair).toEqual([[42]]);
          } catch {
            failures.push(pair);
          }
        }
      }
      expect(attempts).toHaveLength(144);
      expect(failures).toEqual([]);
      await checkNamedKey(admin, id);
      await checkReaders(admin, id);
      const num = tables.find((t) => t.name === "payments")?.fields.find((f) => f.name === "num");
      if (!num) throw Error();
      const point = async (column: string) =>
        admin.ok(metadataRoutes.updateField, {
          params: { id: num.id },
          body: {
            expected: await readField(admin, id, num.id),
            foreignKey: { schema: "public", table: "accounts", column },
          },
        });
      await point("num");
      const query: StructuredQuery = {
        type: "structured",
        version: 1,
        datasourceId: id,
        source: { type: "table", schema: "public", table: "payments" },
        stages: [{ fields: [col("answer", { via: ["num"] })] }],
      };
      const issues = async () =>
        (
          await admin.ok(metadataRoutes.tableList, { params: { id }, query: { checkKeys: "true" } })
        ).tables.find((t) => t.name === "payments")?.keyIssues?.fields ?? [];
      const change = async (statement: string, sync = true) => {
        const connection = new pg.Client({ connectionString: database.url });
        await connection.connect();
        try {
          await connection.query(statement);
        } finally {
          await connection.end();
        }
        if (!sync) return;
        await admin.ok(datasourceRoutes.sync, { params: { id } });
        await server.services.jobs.runDue();
      };
      const txt = tables.find((t) => t.name === "shifted")?.fields.find((f) => f.name === "txt");
      if (!txt) throw Error();
      await admin.ok(metadataRoutes.updateField, {
        params: { id: txt.id },
        body: { expected: txt, foreignKey: { schema: "public", table: "others", column: "txt" } },
      });
      const shifted: StructuredQuery = {
        ...query,
        source: { type: "table", schema: "public", table: "shifted" },
        stages: [{ fields: [col("id", { via: ["txt"] })] }],
      };
      for (const table of ["others", "shifted"]) {
        await change(
          table === "others"
            ? "ALTER TABLE others ALTER COLUMN txt TYPE bigint USING txt::bigint"
            : "ALTER TABLE shifted ALTER COLUMN txt TYPE bigint USING txt::bigint",
          false,
        );
        const error = await runError(admin, runRoutes.adHoc, {
          body: { query: shifted, fresh: true },
        });
        expect.soft(error.details?.databaseCode).toBe(table === "others" ? "42883" : "42804");
        expect.soft(error.message).toMatch(/sync.*data source/i);
      }
      for (const [statement, reason] of [
        ["ALTER TABLE accounts ALTER COLUMN num TYPE double precision", /exactly/],
        ["ALTER TABLE accounts DROP COLUMN num", /column is missing/],
        ["ALTER TABLE accounts RENAME TO former_accounts", /table is missing/],
      ] as const) {
        await change(statement);
        expect(await issues()).toContain(num.id);
        const error = await runError(admin, runRoutes.adHoc, { body: { query, fresh: true } });
        expect(error.message).toMatch(/Num.*Accounts.*Num.*data model/i);
        expect(error.message).toMatch(reason);
        const held = (await tablesWithFields(admin, id))
          .find((t) => t.name === "payments")
          ?.fields.find((f) => f.id === num.id);
        expect(held?.foreignKey?.column).toBe("num");
      }
      await change("ALTER TABLE former_accounts RENAME TO accounts");
      await point("deci");
      expect(await issues()).not.toContain(num.id);
      expect(
        (await runResult(admin, runRoutes.adHoc, { body: { query, fresh: true } })).data,
      ).toEqual([[42]]);
    } finally {
      await server.stop();
      await database.drop();
    }
  },
  90000,
);

// The stored UUID behind the builder's first column and the SQL author's
// k0 are distinct references. The same UUID printed as text is not a key.
async function checkNamedKey(admin: TestClient, datasourceId: string) {
  const native = await admin.ok(questionRoutes.create, {
    body: {
      name: "Codes",
      collectionId: ROOT_COLLECTION_ID,
      query: {
        type: "native",
        language: "sql",
        version: 1,
        datasourceId,
        text: "SELECT guid AS k0, txt AS printed, answer + 1 AS label FROM accounts",
        tags: [],
      },
    },
  });
  await runResult(admin, runRoutes.question, { params: { id: native.id }, body: {} });
  const codes = await admin.ok(questionRoutes.create, {
    body: {
      name: "References",
      collectionId: ROOT_COLLECTION_ID,
      query: {
        type: "structured",
        version: 1,
        datasourceId,
        source: { type: "table", schema: "public", table: "payments" },
        stages: [
          {
            custom: [{ name: "code", expr: col("guid") }],
            fields: [{ type: "custom", name: "code" }],
          },
        ],
      },
    },
  });
  const query = (name: string): StructuredQuery => ({
    type: "structured",
    version: 1,
    datasourceId,
    source: { type: "question", questionId: codes.id },
    stages: [
      {
        joins: [
          {
            alias: "r",
            source: { type: "question", questionId: native.id },
            strategy: "inner",
            on: call("=", [col("code"), col(name, { join: "r" })]),
          },
        ],
        fields: [col("answer", { via: ["code"] }), col("label", { join: "r" })],
      },
    ],
  });
  const result = await runResult(admin, runRoutes.adHoc, { body: { query: query("k0") } });
  expect(result.data).toEqual([[42], [43]]);
  const error = await runError(admin, runRoutes.adHoc, { body: { query: query("printed") } });
  expect(error.message).toMatch(/cannot be matched exactly/);
}

async function checkReaders(admin: TestClient, datasourceId: string) {
  const tables = await tablesWithFields(admin, datasourceId);
  for (const table of ["refs", "targets"]) {
    const target = table === "refs" ? "targets" : "refs";
    for (const name of ["day", "tm", "stamp", "amount"]) {
      const field = tables.find((t) => t.name === table)?.fields.find((f) => f.name === name);
      if (!field) throw Error(name);
      await admin.ok(metadataRoutes.updateField, {
        params: { id: field.id },
        body: { expected: field, foreignKey: { schema: "public", table: target, column: name } },
      });
      for (const join of [true, false]) {
        const query: StructuredQuery = {
          version: 1,
          type: "structured",
          datasourceId,
          source: { type: "table", schema: "public", table },
          stages: [
            {
              fields: [col(name), col("id", join ? { join: "m" } : { via: [name] })],
              joins: join
                ? [
                    {
                      source: { type: "table", schema: "public", table: target },
                      alias: "m",
                      strategy: "left",
                      on: call("=", [col(name), col(name, { join: "m" })]),
                    },
                  ]
                : [],
              orderBy: [{ by: col("id"), direction: "asc" }],
            },
          ],
        };
        const result = await runResult(admin, runRoutes.adHoc, { body: { query, fresh: true } });
        expect.soft(result.data, `${table}.${name}`).toEqual([
          [
            null,
            name === "amount" ? 42 : Date.UTC(2025, 0, 1, name === "tm" || name === "day" ? 5 : 0),
            null,
            name === "amount" && table === "refs" ? 1 : null,
            name === "stamp" ? 8.64e15 : null,
            name === "tm" ? expect.any(Number) : null,
          ],
          [null, 2, null, null, name === "stamp" ? 5 : null, name === "tm" ? 6 : null],
        ]);
      }
    }
  }
}
