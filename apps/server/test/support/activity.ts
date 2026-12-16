import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import { datasourceRoutes, type FormValue, uploadRoutes } from "@novi/core";
import mysql from "mysql2/promise";
import pg from "pg";
import { expect, inject } from "vitest";
import { builtinEngines } from "../../src/engines.ts";
import { freshDatabase, hasPostgres } from "./postgres.ts";
import { sharing } from "./public-links.ts";
import { createTestServer, ORIGIN } from "./server.ts";

/** Two rows, in column order, from literals owned by the test. */
export type Activity = Record<string, readonly [number | string, number | string]>;
const original: Activity = { rid: [1, 2], orders: [120, 180], returns: [8, 12] };
const database = `novi_columns_${process.pid}`;
const ch = inject("clickhouse");
const maria = inject("mariadb").server;
const influx = inject("influxdb");

function csv(rows: Activity) {
  return `${[Object.keys(rows), ...[0, 1].map((i) => Object.values(rows).map((pair) => pair[i]))]
    .map((line) => line.join(","))
    .join("\n")}\n`;
}

/** The data sources the tests can change under a saved SQL question. */
export async function activityWorld() {
  const dir = mkdtempSync(join(tmpdir(), "novi-activity-"));
  const engines = builtinEngines();
  const server = await createTestServer({ engines, env: { NOVI_SYNC_DIR: dir } });
  const admin = await server.setupAdmin();
  await sharing(admin);
  const clean: Array<() => Promise<unknown>> = [];
  const stop = async () => {
    await server.stop();
    for (const close of clean.reverse()) await close();
    rmSync(dir, { recursive: true, force: true });
  };
  const sources = new Map<string, { id: string; replace: (rows: Activity) => Promise<unknown> }>();
  async function create(engine: string, settings: FormValue, name = engine) {
    return (
      await admin.ok(datasourceRoutes.create, {
        body: { name, engine, settings, profiling: false, access: "none" },
      })
    ).id;
  }
  async function add(
    name: string,
    settings: FormValue,
    replace: (rows: Activity) => Promise<unknown>,
    engine = name,
  ) {
    await replace(original);
    sources.set(name, { id: await create(engine, settings, name), replace });
  }
  function select(engine: string, rows: Activity, fromReference = false) {
    const dialect = engines.find((e) => e.driver.id === engine)?.dialect;
    if (!dialect) throw Error(engine);
    if (fromReference) expect(rows.rid).toEqual(original.rid);
    return [0, 1]
      .map(
        (i) =>
          "SELECT " +
          Object.entries(rows)
            .map(([name, pair]) => {
              if (fromReference && name === "rid") return dialect.quoteIdentifier(name);
              const v = pair[i];
              const literal = typeof v === "string" ? `'${v}'` : String(v);
              return name === "unnamed"
                ? literal
                : `${literal} AS ${dialect.quoteIdentifier(name)}`;
            })
            .join(", ") +
          (fromReference
            ? i === 0
              ? " FROM reference WHERE rid = 1"
              : " FROM reference WHERE rid = 2"
            : ""),
      )
      .join(" UNION ALL ");
  }
  try {
    const path = join(dir, "activity.sqlite");
    const sqlite = new DatabaseSync(path);
    clean.push(async () => sqlite.close());
    const other = join(dir, "lookup.sqlite");
    const lookup = new DatabaseSync(other);
    // Columns from literals have no declared SQLite type. Only rid must
    // keep its declared type while the other expressions change freely.
    const reference =
      "CREATE TABLE reference (rid INTEGER PRIMARY KEY, quantity INTEGER); INSERT INTO reference VALUES (1,50),(2,60)";
    lookup.exec(reference);
    sqlite.exec(reference);
    lookup.close();
    const peer = await create("sqlite", { path: other }, "Lookups");
    await add("sqlite", { path }, async (rows) =>
      sqlite.exec(
        `DROP VIEW IF EXISTS activity; CREATE VIEW activity AS ${select("sqlite", rows, true)}`,
      ),
    );
    const file = join(dir, "activity.csv");
    await add("duckdb", { dataFiles: file }, async (rows) => writeFileSync(file, csv(rows)));
    const view = (rows: Activity) =>
      `DROP VIEW IF EXISTS activity; CREATE VIEW activity AS ${select("postgres", rows)}`;
    const db = await PGlite.create();
    const socket = new PGLiteSocketServer({ db, port: 0, host: "127.0.0.1", maxConnections: 4 });
    await socket.start();
    clean.push(
      () => db.close(),
      () => socket.stop(),
    );
    await add(
      "pglite",
      {
        host: "127.0.0.1",
        port: Number(socket.getServerConn().split(":").pop()),
        database: "postgres",
        user: "postgres",
        password: "",
        tls: "disable",
      },
      (rows) => db.exec(view(rows)),
      "postgres",
    );
    if (hasPostgres) {
      const own = await freshDatabase();
      clean.push(() => own.drop());
      const client = new pg.Client({ connectionString: own.url });
      await client.connect();
      clean.push(() => client.end());
      const url = new URL(own.url);
      await add(
        "postgres",
        {
          host: url.hostname,
          port: Number(url.port),
          database: url.pathname.slice(1),
          user: decodeURIComponent(url.username),
          password: decodeURIComponent(url.password),
          tls: "disable",
        },
        (rows) => client.query(view(rows)),
      );
    }
    if (maria) {
      const { host, port, user, password, ca } = maria;
      const client = await mysql.createConnection({
        host,
        port,
        user,
        password,
        ...(ca ? { ssl: { ca } } : {}),
      });
      clean.push(() => client.end());
      await client.query(`CREATE DATABASE \`${database}\` CHARACTER SET utf8mb4`);
      clean.push(() => client.query(`DROP DATABASE \`${database}\``));
      await add(
        "mariadb",
        { host, port, user, password, database, tls: ca ? "require" : "disable" },
        (rows) =>
          client.query(
            `CREATE OR REPLACE VIEW \`${database}\`.activity AS ${select("mariadb", rows)}`,
          ),
      );
    }
    if (ch.url) {
      const url = new URL(ch.url);
      const send = async (body: string) => {
        const response = await fetch(url, { method: "POST", body });
        if (!response.ok) throw Error(await response.text());
      };
      await send(`CREATE DATABASE \`${database}\``);
      clean.push(() => send(`DROP DATABASE \`${database}\``));
      await add(
        "clickhouse",
        { host: url.hostname, port: Number(url.port), database, user: "default", tls: "disable" },
        async (rows) => {
          await send(`DROP VIEW IF EXISTS \`${database}\`.activity`);
          await send(`CREATE VIEW \`${database}\`.activity AS ${select("clickhouse", rows)}`);
        },
      );
    }
    if (influx.url) {
      const send = async (path: string, data: unknown = "", method = "POST") => {
        const response = await fetch(influx.url + path, {
          method,
          headers: { Authorization: `Bearer ${influx.token}`, "Content-Type": "application/json" },
          body: typeof data === "string" ? data : JSON.stringify(data),
        });
        if (!response.ok) throw Error(await response.text());
      };
      await send("/api/v3/configure/database", { db: database });
      clean.push(() =>
        send(`/api/v3/configure/database?db=${database}&hard_delete_at=now`, "", "DELETE"),
      );
      let made = false;
      await add(
        "influxdb",
        {
          host: "127.0.0.1",
          port: Number(new URL(influx.url).port),
          database,
          token: influx.token ?? "",
          tls: "disable",
        },
        async (rows) => {
          if (made)
            await send(
              `/api/v3/configure/table?db=${database}&table=activity&hard_delete_at=now`,
              "",
              "DELETE",
            );
          const fields = Object.entries(rows).map(([name, [v]]) => ({
            name,
            type: typeof v === "string" ? "utf8" : Number.isInteger(v) ? "int64" : "float64",
          }));
          await send("/api/v3/configure/table", {
            db: database,
            table: "activity",
            tags: [],
            fields,
          });
          made = true;
          const lines = [0, 1].map(
            (i) =>
              "activity " +
              Object.entries(rows)
                .map(([name, pair]) => {
                  const v = pair[i];
                  return `${name}=${JSON.stringify(v)}${Number.isInteger(v) ? "i" : ""}`;
                })
                .join(",") +
              " 177232320000000000" +
              i,
          );
          await send(`/api/v3/write_lp?db=${database}&precision=nanosecond`, lines.join("\n"));
        },
      );
    }
    await server.services.jobs.runDue();
    let target: { id: string; revision: number; mode: "replace" } | undefined;
    async function upload(rows: Activity) {
      const body = csv(rows);
      const size = Buffer.byteLength(body);
      const { id } = await admin.ok(uploadRoutes.begin, {
        body: { fileName: "activity.csv", size, ...(target ? { target } : {}) },
      });
      const response = await server.app.request(`/api/v1/uploads/${id}/parts/0`, {
        method: "PUT",
        body,
        headers: {
          "X-Novi-Request": "1",
          origin: ORIGIN,
          cookie: admin.cookie ?? "",
          "content-type": "application/octet-stream",
          "content-length": String(size),
        },
      });
      expect(response.status).toBe(200);
      const params = { id };
      await admin.ok(uploadRoutes.finish, { params });
      const { token } = await admin.ok(uploadRoutes.preview, { params, body: { header: true } });
      await admin.ok(uploadRoutes.confirm, { params, body: { token, name: "activity" } });
      await server.services.jobs.runDue();
      const { table } = await admin.ok(uploadRoutes.status, { params });
      const saved = (await admin.ok(uploadRoutes.mine, { query: {} })).tables.find(
        (t) => t.name === "activity",
      );
      if (!table || !saved) throw Error("Missing uploaded table");
      const managed = await admin.ok(uploadRoutes.manage, { params: { id: saved.id } });
      if (!managed) throw Error("Missing uploaded table");
      target = { id: saved.id, revision: managed.revision, mode: "replace" };
      return table.source;
    }
    sources.set("upload", { id: await upload(original), replace: upload });
    const quote = (engine: string, name: string) => {
      const id = engine === "pglite" ? "postgres" : engine === "upload" ? "duckdb" : engine;
      const dialect = engines.find((e) => e.driver.id === id)?.dialect;
      if (!dialect) throw Error(id);
      return dialect.quoteIdentifier(name);
    };
    const lookupQuery = (source: string) =>
      source === sources.get("sqlite")?.id
        ? "SELECT rid, quantity FROM reference"
        : "SELECT 1 AS rid, 50 AS quantity UNION ALL SELECT 2 AS rid, 60 AS quantity";
    return { server, admin, peer, sources, stop, quote, lookupQuery };
  } catch (error) {
    await stop();
    throw error;
  }
}
