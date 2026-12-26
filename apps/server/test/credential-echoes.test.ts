import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { athenaDriver, trinoDriver } from "@novi/connectors";
import { datasourceRoutes, type FormValue } from "@novi/core";
import { athena, trino } from "@novi/sql";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { syncDatasource } from "../src/datasources/sync.ts";
import { dataSources, jobs } from "../src/db/schema.ts";
import { createTestServer, type TestClient, type TestServer } from "./support/server.ts";
import { tablesWithFields } from "./support/tables.ts";

/**
 * What a sync keeps and tells of a service that repeats what Novi signs in
 * with, through the engines' own drivers, the database, and the API: a
 * driver uses of a credential what was saved of it and nothing else, since
 * that is what the server takes out of what it is told. The services are
 * this file's own, on this machine.
 */

let server: TestServer;
let admin: TestClient;
beforeAll(async () => {
  server = await createTestServer({
    engines: [
      { driver: athenaDriver(), dialect: athena },
      { driver: trinoDriver(), dialect: trino },
    ],
  });
  admin = await server.setupAdmin();
});
afterAll(() => server.stop());

const listen = (service: http.Server | https.Server) =>
  new Promise<number>((resolve) => {
    service.listen(0, "127.0.0.1", () => resolve((service.address() as AddressInfo).port));
  });
const close = (service: http.Server | https.Server) =>
  new Promise<void>((resolve) => {
    service.close(() => resolve());
    service.closeAllConnections();
  });
const json = (reply: http.ServerResponse, body: unknown) =>
  reply.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(body));
const bodyOf = async (request: http.IncomingMessage): Promise<string> => {
  const pieces: Buffer[] = [];
  for await (const piece of request as AsyncIterable<Buffer>) pieces.push(piece);
  return Buffer.concat(pieces).toString("utf8");
};

async function save(engine: string, settings: FormValue): Promise<string> {
  const { id } = await admin.ok(datasourceRoutes.create, {
    body: { name: `${engine} ${Math.random()}`, engine, settings, access: "query" },
  });
  await server.services.db.delete(jobs);
  return id;
}

/** How the last sync ended, and all that is kept and told of it: the stored row, the API's answer, and the log. */
async function told(id: string) {
  const [stored] = await server.services.db
    .select({ error: dataSources.lastSyncError, progress: dataSources.syncProgress })
    .from(dataSources)
    .where(eq(dataSources.id, id));
  const { sync } = await admin.ok(datasourceRoutes.get, { params: { id } });
  return {
    status: sync.status,
    lastError: sync.lastError,
    all: JSON.stringify([stored, sync, server.logs.lines]),
  };
}

/** A source whose form refuses `settings` for the blanks in one of its credentials, and which is never used with them. */
async function refuses(engine: string, settings: FormValue, credential: string): Promise<void> {
  const words = /without the spaces or line breaks around it/;
  await expect(
    admin.ok(datasourceRoutes.test, { body: { engine, settings } }),
    credential,
  ).rejects.toThrow(words);
  // The API saves a source nobody tested.
  const id = await save(engine, settings);
  await expect(syncDatasource(server.services, id)).rejects.toThrow(words);
  const { status, lastError, all } = await told(id);
  expect(status).toBe("failed");
  expect(lastError).toMatch(words);
  expect(all).not.toContain(credential);
}

describe("Athena", () => {
  const credentials = {
    accessKeyId: "ASIASESSION000000001",
    secretAccessKey: "of-the-session",
    sessionToken: "tok/en+of==",
  };
  const secrets = Object.values(credentials);
  const id = { Name: "id", Type: "bigint" };
  /** What the catalog's one database holds, and how many requests came. */
  let tables: unknown[] = [];
  let asked = 0;
  const service = http.createServer((request, reply) => {
    asked += 1;
    if (request.url?.includes("/tables?")) json(reply, { TableMetadataList: tables });
    else json(reply, { DatabaseList: [{ Name: "lake" }] });
  });
  let settings: FormValue;
  beforeAll(async () => {
    const endpoint = `http://127.0.0.1:${await listen(service)}`;
    const place = { region: "eu-west-1", workgroup: "primary", catalog: "AwsDataCatalog" };
    settings = { ...credentials, ...place, endpoint };
  });
  afterAll(() => close(service));
  beforeEach(() => {
    asked = 0;
    server.logs.lines.length = 0;
  });

  it.each([
    ["some of its tables", [{ Name: "good", Columns: [id] }], "ok"],
    ["none of its tables", [], "failed"],
  ])("repeats a credential as a table's name, where Novi can read %s", async (_, good, status) => {
    const source = await save("athena", settings);
    tables = [...good, ...secrets.map((Name) => ({ Name, Columns: [] }))];
    await syncDatasource(server.services, source).catch(() => undefined);
    const after = await told(source);
    expect(after.status).toBe(status);
    expect(after.lastError?.match(/"lake\.\[hidden\]": The data catalog has no/g)).toHaveLength(3);
    for (const secret of secrets) expect(after.all).not.toContain(secret);
  });

  it.each([
    ["accessKeyId", ` ${credentials.accessKeyId} `],
    ["secretAccessKey", ` ${credentials.secretAccessKey}`],
    ["sessionToken", `${credentials.sessionToken}\n`],
  ])("is sent nothing with blanks around its %s", async (key, padded) => {
    await refuses("athena", { ...settings, [key]: padded }, padded.trim());
    expect(asked).toBe(0);
  });

  it("describes a table's columns by what is no list, which leaves the fields Novi has", async () => {
    const source = await save("athena", settings);
    const orders = {
      Name: "orders",
      Columns: [{ Name: "cost", Type: "double" }],
      PartitionKeys: [{ Name: "day", Type: "string" }],
    };
    const sync = async (...now: unknown[]) => {
      tables = now;
      await syncDatasource(server.services, source);
      const { status } = await told(source);
      const known = (await tablesWithFields(admin, source)).map(({ name, fields, unread }) => [
        name,
        fields.map((field) => field.name),
        unread === true,
      ]);
      return { status, known };
    };
    const later = { Name: "refunds", Columns: [id] };
    const whole = await sync(orders);
    expect(whole.known).toEqual([["orders", ["cost", "day"], false]]);
    for (const wrong of [{ PartitionKeys: {} }, { Columns: {} }, { Columns: "cost" }]) {
      expect(await sync({ ...orders, ...wrong }, later), JSON.stringify(wrong)).toEqual({
        status: "ok",
        known: [
          ["orders", ["cost", "day"], true],
          ["refunds", ["id"], false],
        ],
      });
    }
    expect((await sync(orders, later)).known).toContainEqual(["orders", ["cost", "day"], false]);
    // One left out says that there are none.
    const { Name, Columns } = orders;
    expect((await sync({ Name, Columns }, later)).known).toContainEqual([
      "orders",
      ["cost"],
      false,
    ]);
  });
});

describe("Trino", () => {
  const user = "novi_reader";
  const password = "of-the-reader";
  const basic = Buffer.from(`${user}:${password}`).toString("base64");
  const folder = mkdtempSync(join(tmpdir(), "novi-echo-cert-"));
  /** The tables of the catalog's one schema; those of `readable` alone have a column. */
  let names: string[] = [];
  const readable = new Set(["good"]);
  /** What a statement that reads a part of the catalog is given. */
  const given = (text: string): { width: number; data: (string | null)[][] } => {
    if (/schemata/.test(text)) return { width: 1, data: [["lake"]] };
    if (/table_comments/.test(text)) return { width: 2, data: [] };
    if (/information_schema\.tables/.test(text)) {
      return { width: 2, data: names.map((name) => [name, "BASE TABLE"]) };
    }
    return {
      width: 6,
      data: [...readable].map((name) => [name, "id", "bigint", "YES", null, null]),
    };
  };
  let asked = 0;
  let service: https.Server;
  let settings: FormValue;
  beforeAll(async () => {
    const [key, cert] = [join(folder, "key"), join(folder, "cert")];
    execFileSync(
      "openssl",
      [
        ...["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1"],
        ...["-subj", "/CN=localhost", "-keyout", key, "-out", cert],
      ],
      { stdio: "ignore" },
    );
    const tls = { key: readFileSync(key), cert: readFileSync(cert) };
    service = https.createServer(tls, async (request, reply) => {
      asked += 1;
      const text = await bodyOf(request);
      const { width, data } = given(text);
      const columns = Array.from({ length: width }, (_, at) => ({
        name: `c${at}`,
        type: "varchar",
      }));
      json(reply, { id: "q1", columns, data, stats: { state: "FINISHED" } });
    });
    const port = await listen(service);
    settings = { host: "localhost", port, tls: "require", signIn: "password", catalog: "lake" };
  });
  afterAll(async () => {
    await close(service);
    rmSync(folder, { recursive: true, force: true });
  });
  beforeEach(() => {
    asked = 0;
    server.logs.lines.length = 0;
  });

  it.each([
    ["some of its tables", ["good"], "ok"],
    ["none of its tables", [], "failed"],
  ])("repeats the password as a table's name, where Novi can read %s", async (_, good, status) => {
    const source = await save("trino", { ...settings, user, password });
    names = [...good, password];
    await syncDatasource(server.services, source).catch(() => undefined);
    const after = await told(source);
    expect(after.status).toBe(status);
    expect(after.lastError).toContain('"lake.[hidden]": Trino gave no columns');
    for (const form of [password, basic]) expect(after.all).not.toContain(form);
  });

  it("repeats the password as its header has it, which ends the listing", async () => {
    const source = await save("trino", { ...settings, user, password });
    names = ["good", `Basic ${basic}`];
    await syncDatasource(server.services, source).catch(() => undefined);
    const after = await told(source);
    expect(after.status).toBe("failed");
    for (const form of [password, basic]) expect(after.all).not.toContain(form);
  });

  it("is sent nothing with blanks around its token", async () => {
    const token = "ey.J0.of-the-reader";
    await refuses("trino", { ...settings, signIn: "token", token: `${token}\n` }, token);
    expect(asked).toBe(0);
  });
});
