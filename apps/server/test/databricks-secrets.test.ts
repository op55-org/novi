import { datasourceRoutes, type NativeQuery, runRoutes } from "@novi/core";
import { afterAll, beforeAll, expect, it } from "vitest";
import { dataSources } from "../src/db/schema.ts";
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
 * database's own words, to a sync's saved status, and to the server's log.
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

it("keeps no credential in a sync's saved status, where a name of the workspace's holds one", async () => {
  workspace.statement = () => result([["it", "STRING"]], [["main"]]);
  const { id } = await admin.ok(datasourceRoutes.create, {
    body: {
      name: "Lakehouse, one catalog",
      engine: "databricks",
      settings: { ...workspace.settings, catalogs: "main" },
      schemas: [`dev.${SECRET}`],
      access: "query",
      profiling: false,
    },
  });
  await server.services.jobs.runDue();
  const { sync } = await admin.ok(datasourceRoutes.get, { params: { id } });
  expect(sync.lastError).toMatch(/The schema “dev\.\[hidden\]” is not in the catalogs/);
  expect(JSON.stringify([sync, server.logs.lines])).not.toContain(SECRET);
});

it("saves no secret too short to be hidden, and repeats none", async () => {
  const { settings } = workspace;
  const add = (own: object) => ({
    body: {
      name: "Lakehouse, short",
      engine: "databricks",
      settings: { ...settings, ...own },
      access: "query" as const,
      profiling: false,
    },
  });
  const saved = await admin.ok(datasourceRoutes.create, {
    body: { ...add({}).body, name: "Lakehouse, long" },
  });
  const kept = () =>
    server.services.db
      .select({ id: dataSources.id, settings: dataSources.settings, secrets: dataSources.secrets })
      .from(dataSources)
      .orderBy(dataSources.id);
  const stored = await kept();
  const token = { signIn: "token", clientId: null, clientSecret: null };
  for (const [own, field, label] of [
    [{ clientSecret: "Q7Z" }, "clientSecret", "Client secret"],
    [{ clientSecret: "  Q7Z  " }, "clientSecret", "Client secret"],
    [{ ...token, token: "Q7Z" }, "token", "Access token"],
  ] as const) {
    const sent = { ...settings, ...own };
    for (const refused of [
      await admin.fails(datasourceRoutes.create, add(own), "invalid-request"),
      await admin.fails(
        datasourceRoutes.test,
        { body: { engine: "databricks", settings: sent } },
        "invalid-request",
      ),
      await admin.fails(
        datasourceRoutes.update,
        {
          params: { id: saved.id },
          body: { settings: sent, settingsVersion: saved.settingsVersion },
        },
        "invalid-request",
      ),
    ]) {
      expect(refused.message).toBe(
        `${label} is too short: it has at least 4 characters. Copy all of it.`,
      );
      expect(refused.details).toEqual({ field });
    }
  }
  expect(await kept()).toEqual(stored);
  expect(JSON.stringify(server.logs.lines)).not.toContain("Q7Z");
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
  // One that gives the secret itself as its code, which is written as a code is.
  const own = "SECRETEXAMPLE42";
  workspace.signIn = { status: 401, body: { error: own, error_description: own } };
  const typed = { ...settings, clientSecret: own };
  const echoed = await admin.fails(
    datasourceRoutes.test,
    { body: { engine: "databricks", settings: typed } },
    "datasource-unavailable",
  );
  expect(echoed.details).toEqual({ databaseCode: "401" });
  expect(JSON.stringify([echoed, server.logs.lines])).not.toContain(own);

  const everything = JSON.stringify([said, server.logs.lines]);
  for (const secret of [TOKEN, SECRET, BASIC, "Authorization: Basic"]) {
    expect(everything).not.toContain(secret);
  }
});
