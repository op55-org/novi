import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  call,
  col,
  datasourceRoutes,
  runRoutes,
  type StructuredQuery,
  uploadRoutes,
} from "@novi/core";
import pg from "pg";
import { expect, inject, it } from "vitest";
import { builtinEngines } from "../src/engines.ts";
import { checkTransfer } from "./support/key-transfer.ts";
import { addPostgres, freshDatabase, hasPostgres } from "./support/postgres.ts";
import { runResult } from "./support/sample-world.ts";
import { createTestServer, ORIGIN } from "./support/server.ts";

it.runIf(hasPostgres)(
  "joins an uploaded code to a SQLite table and to PostgreSQL over HTTP",
  async () => {
    const folder = await mkdtemp(join(tmpdir(), "novi-upload-keys-"));
    const server = await createTestServer({
      engines: builtinEngines(),
      env: { NOVI_SYNC_DIR: folder },
    });
    const database = await freshDatabase();
    try {
      const admin = await server.setupAdmin();
      const path = join(folder, "file.sqlite");
      const file = new DatabaseSync(path);
      const ddl =
        "CREATE TABLE codes(k TEXT,label TEXT); INSERT INTO codes VALUES('GB','Britain'),('US','America')";
      try {
        file.exec(ddl);
      } finally {
        file.close();
      }
      const db = new pg.Client({ connectionString: database.url });
      await db.connect();
      try {
        await db.query(ddl);
      } finally {
        await db.end();
      }
      const sqlite = (
        await admin.ok(datasourceRoutes.create, {
          body: {
            name: "Files",
            engine: "sqlite",
            settings: { path },
            timeZone: null,
            access: "none",
            profiling: false,
          },
        })
      ).id;
      const postgres = await addPostgres(admin, database.url, "Remote");
      const data = "k\nGB\nUS\n";
      const size = Buffer.byteLength(data);
      const { id } = await admin.ok(uploadRoutes.begin, { body: { fileName: "codes.csv", size } });
      const params = { id };
      const response = await server.app.request(`/api/v1/uploads/${id}/parts/0`, {
        method: "PUT",
        body: data,
        headers: {
          "X-Novi-Request": "1",
          origin: ORIGIN,
          cookie: admin.cookie ?? "",
          "content-type": "application/octet-stream",
          "content-length": String(size),
        },
      });
      expect(response.status).toBe(200);
      await admin.ok(uploadRoutes.finish, { params });
      const { token } = await admin.ok(uploadRoutes.preview, { params, body: {} });
      await admin.ok(uploadRoutes.confirm, { params, body: { token, name: "Countries" } });
      while (await server.services.jobs.runNext()) {}
      const { table } = await admin.ok(uploadRoutes.status, { params });
      if (!table) throw Error("No table");
      for (const [datasourceId, schema] of [
        [postgres, "public"],
        [sqlite, null],
      ] as const) {
        const query: StructuredQuery = {
          version: 1,
          type: "structured",
          datasourceId: table.source,
          source: { type: "table", schema: null, table: table.name },
          stages: [
            {
              joins: [
                {
                  alias: "t",
                  source: { type: "table", schema, table: "codes", datasourceId },
                  strategy: "left",
                  on: call("=", [col("k"), col("k", { join: "t" })]),
                },
              ],
              fields: [col("k"), col("label", { join: "t" })],
              orderBy: [{ by: col("k"), direction: "asc" }],
            },
          ],
        };
        const result = await runResult(admin, runRoutes.adHoc, { body: { query } });
        expect(result.data.at(-1)).toEqual(["Britain", "America"]);
      }
    } finally {
      await server.stop();
      await database.drop();
      await rm(folder, { recursive: true, force: true });
    }
  },
  180_000,
);

it.runIf(hasPostgres)(
  "refuses a lost PostgreSQL day in either era, retaining local labels",
  async () => {
    const database = await freshDatabase();
    const server = await createTestServer({ engines: builtinEngines() });
    try {
      const client = new pg.Client({ connectionString: database.url });
      await client.connect();
      try {
        await client.query("CREATE TABLE days (id integer, future date, ancient date, label text)");
        await client.query("INSERT INTO days VALUES ($1,$2,$3,$4)", [
          1,
          "10000-01-01",
          "0001-01-01 BC",
          "same",
        ]);
      } finally {
        await client.end();
      }
      const admin = await server.setupAdmin();
      const a = await addPostgres(admin, database.url, "A"),
        b = await addPostgres(admin, database.url, "B");
      await server.services.jobs.runDue();
      const table = { type: "table", schema: "public", table: "days" } as const;
      for (const field of ["future", "ancient"]) {
        const query: StructuredQuery = {
          type: "structured",
          version: 1,
          datasourceId: a,
          source: table,
          options: { timeZone: "UTC" },
          stages: [
            {
              fields: [col(field), col("label", { join: "m" })],
              joins: [
                {
                  strategy: "left",
                  alias: "m",
                  source: table,
                  on: call("=", [col(field), col(field, { join: "m" })]),
                },
              ],
            },
          ],
        };
        const local = await runResult(admin, runRoutes.adHoc, { body: { query } });
        expect(local.data).toEqual([[expect.any(Number)], ["same"]]);
      }
      const days = { schema: "public", table: "days" };
      await checkTransfer(
        admin,
        { ...days, datasourceId: a },
        { ...days, datasourceId: b },
        ["future", "ancient"],
        null,
        /cannot be matched exactly.*stored/i,
      );
    } finally {
      await server.stop();
      await database.drop();
    }
  },
  180_000,
);

it.runIf(hasPostgres)(
  "refuses distinct SQL_ASCII bytes that decode alike while keeping ordinary codes",
  async () => {
    const database = await freshDatabase("SQL_ASCII");
    const server = await createTestServer({ engines: builtinEngines() });
    try {
      const client = new pg.Client({ connectionString: database.url });
      await client.connect();
      try {
        await client.query(`CREATE TABLE refs (id int, k text, good text,label text);
 INSERT INTO refs VALUES(1,convert_from(decode('ff','hex'),'SQL_ASCII'),'GB','match');
CREATE TABLE clean(id INTEGER PRIMARY KEY,k VARCHAR(30),email TEXT,uid TEXT,d DATE,flag BOOLEAN,n BIGINT,label TEXT);
INSERT INTO clean VALUES (1,'GB','alice@demo.example','f9e87800-683f-4b28-9733-87d5685255aa','2026-01-02',true,9007199254740993,'match');
 CREATE TABLE dest AS SELECT id,convert_from(decode('fe','hex'),'SQL_ASCII') AS k,good,label FROM refs;`);
        // The protocol asks for UTF-8. A SQL_ASCII database can store
        // the two bytes but refuses to send either as UTF-8.
        await expect(client.query("SELECT k FROM refs")).rejects.toMatchObject({ code: "22021" });
      } finally {
        await client.end();
      }
      const admin = await server.setupAdmin();
      const a = await addPostgres(admin, database.url, "One"),
        b = await addPostgres(admin, database.url, "Two");
      await server.services.jobs.runDue();
      const refs = { datasourceId: a, schema: "public", table: "refs" },
        dest = { datasourceId: b, schema: "public", table: "dest" };
      await checkTransfer(
        admin,
        { ...refs, table: "clean" },
        { ...dest, table: "clean" },
        ["k", "email", "uid", "d", "flag", "n"],
        ["match"],
      );
      await checkTransfer(admin, refs, dest, ["good"], ["match"]);
      await checkTransfer(
        admin,
        refs,
        dest,
        ["k"],
        null,
        /invalid.*(encoding|utf-?8)|encoding.*(fix|check)/i,
      );
    } finally {
      await server.stop();
      await database.drop();
    }
  },
  180_000,
);

const influx = inject("influxdb");
it.skipIf(!influx.url)(
  "InfluxDB rejects malformed tag bytes and transfers Unicode tags unchanged",
  async () => {
    const db = `key_tags_${process.pid}`;
    const headers = { Authorization: `Bearer ${influx.token}` };
    const write = (body: Buffer | string) =>
      fetch(`${influx.url}/api/v3/write_lp?db=${db}&precision=nanosecond`, {
        method: "POST",
        headers,
        body,
      });
    const server = await createTestServer({ engines: builtinEngines() });
    try {
      const made = await fetch(`${influx.url}/api/v3/configure/database`, {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({ db }),
      });
      expect(made.ok).toBe(true);
      for (const byte of [255, 254]) {
        const response = await write(
          Buffer.concat([
            Buffer.from("refs,k="),
            Buffer.from([byte]),
            Buffer.from(' id=3i,label="bad" 1772323200000000002'),
          ]),
        );
        expect(response.status, await response.text()).toBe(400);
      }
      const answer = await write(
        'refs,k=GB id=1i,label="first" 1772323200000000000\nrefs,k=GB� id=2i,label="second" 1772323200000000001',
      );
      expect(answer.ok, await answer.text()).toBe(true);
      const admin = await server.setupAdmin();
      const addTags = async (name: string) =>
        (
          await admin.ok(datasourceRoutes.create, {
            body: {
              name,
              engine: "influxdb",
              settings: {
                host: "127.0.0.1",
                port: Number(new URL(influx.url ?? "").port),
                database: db,
                token: influx.token ?? "",
                tls: "disable",
              },
              access: "none",
              profiling: false,
            },
          })
        ).id;
      const a = await addTags("Tags"),
        b = await addTags("More tags");
      await server.services.jobs.runDue();
      await checkTransfer(
        admin,
        { datasourceId: a, schema: null, table: "refs" },
        { datasourceId: b, schema: null, table: "refs" },
        ["k"],
        ["first", "second"],
      );
    } finally {
      await server.stop();
      await fetch(`${influx.url}/api/v3/configure/database?db=${db}&hard_delete_at=now`, {
        method: "DELETE",
        headers,
      });
    }
  },
  180_000,
);
