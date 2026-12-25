import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import https from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { datasourceRoutes, type NativeQuery, runRoutes } from "@novi/core";
import { afterAll, beforeAll, expect, it } from "vitest";
import { builtinEngines } from "../src/engines.ts";
import { runError } from "./support/sample-world.ts";
import { createTestServer, type TestClient, type TestServer } from "./support/server.ts";

/**
 * A Databricks workspace that repeats what Novi signs in with, in the
 * answer to a sign-in, in an error's code, and in a cell: through the whole
 * pipeline, to the person who may write SQL on the source and so sees the
 * database's own words, and to the server's log. The workspace is stood in
 * for by the few answers these questions need; how the driver reads the API
 * is `packages/connectors/test/databricks.test.ts`'s to hold.
 */

const CLIENT = "5b1c-client";
const SECRET = "dose-77aa-the-client-secret";
const TOKEN = "eyJ-the-token-of-the-principal";
const BASIC = Buffer.from(`${CLIENT}:${SECRET}`).toString("base64").replace(/=+$/, "");

/** What the workspace answers a sign-in and a statement's state with. */
let signIn: { status: number; body: object };
let statement: (text: string) => object;
const SIGNED_IN = { status: 200, body: { access_token: TOKEN, expires_in: 3600 } };

let workspace: https.Server;
let certificate = "";
let server: TestServer;
let admin: TestClient;

beforeAll(async () => {
  const folder = mkdtempSync(join(tmpdir(), "novi-databricks-"));
  const [keyFile, certFile] = [join(folder, "key"), join(folder, "cert")];
  try {
    const request =
      "req -x509 -newkey rsa:2048 -nodes -subj /CN=novi-test -days 1 -addext subjectAltName=IP:127.0.0.1";
    execFileSync("openssl", [...request.split(" "), "-keyout", keyFile, "-out", certFile], {
      stdio: "ignore",
    });
    certificate = readFileSync(certFile, "utf8");
    const texts: string[] = [];
    workspace = https.createServer(
      { key: readFileSync(keyFile), cert: certificate },
      async (request, response) => {
        const pieces: Buffer[] = [];
        for await (const piece of request) pieces.push(piece as Buffer);
        const answer = (status: number, body: object) =>
          response
            .writeHead(status, { "Content-Type": "application/json" })
            .end(JSON.stringify(body));
        if (request.url === "/oidc/v1/token") {
          answer(signIn.status, signIn.body);
          return;
        }
        if (request.method === "POST" && request.url === "/api/2.0/sql/statements") {
          texts.push(JSON.parse(Buffer.concat(pieces).toString("utf8")).statement);
          answer(200, { statement_id: `01ef-${texts.length - 1}`, status: { state: "PENDING" } });
          return;
        }
        const id = /01ef-(\d+)$/.exec(request.url ?? "")?.[1];
        answer(200, id === undefined ? {} : { statement_id: `01ef-${id}`, ...statement(texts[Number(id)] ?? "") });
      },
    );
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
  await new Promise<void>((resolve) => workspace.listen(0, "127.0.0.1", resolve));
  server = await createTestServer({ engines: builtinEngines() });
  admin = await server.setupAdmin();
});

afterAll(async () => {
  await server?.stop();
  workspace?.closeAllConnections();
  await new Promise((resolve) => workspace?.close(resolve));
});

/** A result of one text column with one row. */
const cell = (type: string, value: string) => ({
  status: { state: "SUCCEEDED" },
  manifest: {
    format: "JSON_ARRAY",
    schema: { column_count: 1, columns: [{ name: "it", position: 0, type_text: type }] },
    total_chunk_count: 1,
    total_row_count: 1,
    truncated: false,
  },
  result: { chunk_index: 0, row_offset: 0, row_count: 1, data_array: [[value]] },
});

it("shows neither a person nor the log what the workspace repeats of a credential", async () => {
  signIn = SIGNED_IN;
  statement = () => cell("STRING", TOKEN);
  const { port } = workspace.address() as AddressInfo;
  const created = await admin.ok(datasourceRoutes.create, {
    body: {
      name: "Lakehouse",
      engine: "databricks",
      settings: {
        host: `127.0.0.1:${port}`,
        warehouse: "abcdef0123456789",
        signIn: "principal",
        clientId: CLIENT,
        clientSecret: SECRET,
        results: "workspace",
        caCertificate: certificate,
      },
      access: "query",
      profiling: false,
    },
  });
  const ask = (text: string) => {
    const query: NativeQuery = {
      type: "native",
      version: 1,
      datasourceId: created.id,
      language: "sql",
      text,
      tags: [],
    };
    return runError(admin, runRoutes.adHoc, { body: { query } });
  };

  const said: unknown[] = [];
  // An error whose code and words are the token.
  statement = () => ({
    status: {
      state: "FAILED",
      sql_state: TOKEN,
      error: { error_code: TOKEN, message: `Bad ${TOKEN} ${SECRET}` },
    },
  });
  const failed = await ask("SELECT 1 AS one");
  // Someone who may write SQL sees the database's own words, without it.
  expect(failed.details).toMatchObject({ databaseMessage: "Bad [hidden] [hidden]" });
  said.push(failed);
  // A cell that holds it where a time zone would be.
  statement = (text) =>
    text.includes("current_timezone")
      ? cell("STRING", TOKEN)
      : cell("TIMESTAMP", "2026-03-08 07:30:00");
  said.push(await ask("SELECT now() AS at"));
  // An answer to the sign-in that quotes its header. A statement refused as unauthorized signs in again.
  const echo = `Authorization: Basic ${BASIC}`;
  signIn = { status: 401, body: { error: "invalid_client", error_description: echo } };
  const again = await admin.fails(
    datasourceRoutes.test,
    {
      body: {
        engine: "databricks",
        settings: {
          host: `127.0.0.1:${port}`,
          warehouse: "abcdef0123456789",
          signIn: "principal",
          clientId: CLIENT,
          clientSecret: SECRET,
          caCertificate: certificate,
        },
      },
    },
    "datasource-unavailable",
  );
  expect(again.message).toMatch(/refused the service principal/);
  said.push(again);

  const everything = JSON.stringify([said, server.logs.lines]);
  for (const secret of [TOKEN, SECRET, BASIC, "Authorization: Basic"]) {
    expect(everything).not.toContain(secret);
  }
});
