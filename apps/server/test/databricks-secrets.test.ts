import { datasourceRoutes, type NativeQuery, runRoutes } from "@novi/core";
import { afterAll, beforeAll, expect, it } from "vitest";
import { builtinEngines } from "../src/engines.ts";
import {
  BASIC,
  DatabricksWorkspace,
  failed,
  result,
  SECRET,
  TOKEN,
} from "./support/databricks-workspace.ts";
import { runError } from "./support/sample-world.ts";
import { createTestServer, type TestClient, type TestServer } from "./support/server.ts";

/**
 * A Databricks workspace that repeats what Novi signs in with, in the
 * answer to a sign-in, in an error's code, and in a cell: through the whole
 * pipeline, to the person who may write SQL on the source and so sees the
 * database's own words, and to the server's log.
 */

let workspace: DatabricksWorkspace;
let server: TestServer;
let admin: TestClient;

beforeAll(async () => {
  workspace = await DatabricksWorkspace.start();
  server = await createTestServer({ engines: builtinEngines() });
  admin = await server.setupAdmin();
});

afterAll(async () => {
  await server?.stop();
  await workspace?.stop();
});

it("shows neither a person nor the log what the workspace repeats of a credential", async () => {
  workspace.statement = () => result([["it", "STRING"]], [[TOKEN]]);
  const { settings } = workspace;
  const created = await admin.ok(datasourceRoutes.create, {
    body: { name: "Lakehouse", engine: "databricks", settings, access: "query", profiling: false },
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
  workspace.statement = () => failed(TOKEN, `Bad ${TOKEN} ${SECRET}`, TOKEN);
  const refused = await ask("SELECT 1 AS one");
  // Someone who may write SQL sees the database's own words, without it.
  expect(refused.details).toMatchObject({ databaseMessage: "Bad [hidden] [hidden]" });
  said.push(refused);
  // A cell that is no time for it, and one that says a time without its offset.
  for (const value of [TOKEN, "2026-03-08 07:30:00"]) {
    workspace.statement = () => result([["it", "TIMESTAMP"]], [[value]]);
    said.push(await ask("SELECT now() AS at"));
  }
  // An answer to the sign-in that quotes its header. A statement refused as unauthorized signs in again.
  const echo = `Authorization: Basic ${BASIC}`;
  workspace.signIn = {
    status: 401,
    body: { error: "invalid_client", error_description: echo },
  };
  const again = await admin.fails(
    datasourceRoutes.test,
    { body: { engine: "databricks", settings } },
    "datasource-unavailable",
  );
  expect(again.message).toMatch(/refused the service principal/);
  said.push(again);

  const everything = JSON.stringify([said, server.logs.lines]);
  for (const secret of [TOKEN, SECRET, BASIC, "Authorization: Basic"]) {
    expect(everything).not.toContain(secret);
  }
});
