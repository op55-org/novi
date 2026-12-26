import { startSqlServer } from "@novi/connectors/test/sqlserver-standin";
import { datasourceRoutes } from "@novi/core";
import { eq } from "drizzle-orm";
import { afterAll, expect, it } from "vitest";
import { syncDatasource } from "../src/datasources/sync.ts";
import { dataSources } from "../src/db/schema.ts";
import { builtinEngines } from "../src/engines.ts";
import { createTestServer } from "./support/server.ts";

/**
 * A SQL Server that sends Novi on to a host whose name holds the source's
 * password: the refusal names the host, and what a sync ended with is kept
 * and shown to administrators. The servers are stand-ins that speak TDS.
 */

const PASSWORD = "secret-password";
const closing: (() => Promise<unknown>)[] = [];
afterAll(async () => {
  for (const close of closing.reverse()) await close();
});

it("keeps, answers, and logs a refusal to be sent on without the source's password in it", async () => {
  const elsewhere = await startSqlServer();
  closing.push(() => elsewhere.stop());
  const own = await startSqlServer({
    sendsOnTo: { host: `${PASSWORD}.other.test`, port: elsewhere.port },
  });
  closing.push(() => own.stop());
  const server = await createTestServer({
    engines: builtinEngines().filter(({ driver }) => driver.id === "sqlserver"),
  });
  closing.push(() => server.stop());
  const admin = await server.setupAdmin();
  const settings = {
    host: "sales.db.test",
    port: own.port,
    database: "shop",
    user: "novi_reader",
    password: PASSWORD,
    tls: "require",
  };
  const refusal = "sent Novi on to “[hidden].other.test”";

  const { id } = await admin.ok(datasourceRoutes.create, {
    body: { name: "Shop", engine: "sqlserver", settings, access: "query" },
  });
  const unsaved = await admin.fails(
    datasourceRoutes.test,
    { body: { engine: "sqlserver", settings } },
    "forbidden",
  );
  const saved = await admin.fails(datasourceRoutes.testSaved, { params: { id } }, "forbidden");
  await expect(syncDatasource(server.services, id)).rejects.toThrow(refusal);
  const [stored] = await server.services.db
    .select()
    .from(dataSources)
    .where(eq(dataSources.id, id));
  const shown = await admin.ok(datasourceRoutes.get, { params: { id } });

  expect(unsaved.message).toContain(refusal);
  expect(saved.message).toContain(refusal);
  expect(stored).toMatchObject({
    syncStatus: "failed",
    lastSyncError: expect.stringContaining(refusal),
  });
  expect(shown.sync).toMatchObject({
    status: "failed",
    lastError: expect.stringContaining(refusal),
  });
  const everything = JSON.stringify([unsaved, saved, stored, shown, server.logs.lines]);
  expect(everything).not.toContain(PASSWORD);
  expect(own.logins).toHaveLength(3);
  expect(elsewhere.logins).toHaveLength(0);
});
