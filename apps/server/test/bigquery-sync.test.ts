import { bigqueryDriver } from "@novi/connectors";
import { datasourceRoutes, EVERYONE_GROUP_ID, permissionRoutes } from "@novi/core";
import { bigquery } from "@novi/sql";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  BigqueryStandIn,
  type JsonObject,
  refusalBody,
  type Seen,
  type WireField,
} from "../../../packages/connectors/test/support/bigquery-standin.ts";
import { syncDatasource } from "../src/datasources/sync.ts";
import { dataSources, jobs, tables } from "../src/db/schema.ts";
import { createTestServer, type TestClient, type TestServer } from "./support/server.ts";
import { tablesWithFields } from "./support/tables.ts";

/**
 * What a sync of BigQuery keeps and tells of what the service says, against
 * the stand-in for its REST API on this machine: nothing here goes to
 * Google.
 */

let service: BigqueryStandIn;
let server: TestServer;
let admin: TestClient;

const id: WireField = { name: "id", type: "INTEGER" };
const status: WireField = { name: "status", type: "STRING" };

beforeAll(async () => {
  service = await new BigqueryStandIn().start();
  service.answers("SELECT 1 AS one", { schema: [{ name: "one", type: "INTEGER" }], rows: [["1"]] });
  server = await createTestServer({
    engines: [{ driver: bigqueryDriver({ plainHttp: { port: service.port } }), dialect: bigquery }],
  });
  admin = await server.setupAdmin();
});
afterAll(async () => {
  await server.stop();
  await service.stop();
});
beforeEach(() => {
  service.projects["novi-test"] = {
    sales: { tables: { orders: { schema: [id, status] }, returns: { schema: [id] } } },
    web: { tables: { visits: { schema: [id] } } },
  };
});

async function addSource(name: string): Promise<string> {
  const source = await admin.ok(datasourceRoutes.create, {
    body: { name, engine: "bigquery", settings: { key: service.key() }, access: "query" },
  });
  await server.services.db.delete(jobs);
  return source.id;
}

const shown = async (source: string) =>
  (await admin.ok(datasourceRoutes.get, { params: { id: source } })).sync;

/** Everything of a source's state as it is stored, but the place its listing goes on from. */
async function stored(source: string): Promise<string> {
  const [row] = await server.services.db
    .select({ error: dataSources.lastSyncError, progress: dataSources.syncProgress })
    .from(dataSources)
    .where(eq(dataSources.id, source));
  const found = await server.services.db
    .select({ found: tables.found })
    .from(tables)
    .where(eq(tables.datasourceId, source));
  const { through: _through, ...progress } = row?.progress ?? { through: null };
  return JSON.stringify([row?.error, progress, found]);
}

const isTable = (name: string) => (seen: Seen) =>
  seen.path.endsWith(`/tables/${encodeURIComponent(name)}`);

describe("a sync of BigQuery", () => {
  it("tells and keeps no part of the key, whichever name or reason says one back", async () => {
    const key = JSON.parse(service.key()) as { private_key: string; private_key_id: string };
    const [, line = ""] = key.private_key.split("\n");
    expect(line).toHaveLength(64);
    const source = await addSource("Echoes");
    await syncDatasource(server.services, source);
    expect(await shown(source)).toMatchObject({ status: "ok", lastError: null });
    const secrets = { "the key's name": key.private_key_id, "a line of the key": line };
    for (const [what, secret] of Object.entries(secrets)) {
      // One table is named by it, and of one that is known it is the reason.
      const { sales } = service.projects["novi-test"] ?? {};
      if (sales === undefined) throw new Error("There is no dataset.");
      sales.tables = { ...sales.tables, [`t_${secret}`]: { schema: [id] } };
      const refused = (status: number, reason: string) => ({
        status,
        body: JSON.stringify(refusalBody(status, reason, `The key ${secret} may not read it.`)),
      });
      service.next(isTable(`t_${secret}`), refused(403, "accessDenied"));
      service.next(isTable("orders"), refused(400, "invalid"));
      server.logs.lines.length = 0;
      // A page at a time, so that how far it got is told on the way.
      let passes = 0;
      do {
        await syncDatasource(server.services, source, { limits: { budgetMs: 0 } });
        const told = JSON.stringify([
          await shown(source),
          await admin.ok(datasourceRoutes.list, {}),
          await tablesWithFields(admin, source),
        ]);
        expect(told, what).not.toContain(secret);
        expect(await stored(source), what).not.toContain(secret);
        passes += 1;
      } while ((await shown(source)).status !== "ok" && passes < 10);
      const { status: outcome, lastError } = await shown(source);
      expect({ what, outcome, lastError }).toEqual({
        what,
        outcome: "ok",
        lastError: expect.stringMatching(/^2 tables could not be read\./),
      });
      expect(lastError).toContain('"sales.t_[hidden]": The service account may not read this.');
      expect(lastError).toContain(
        '"sales.orders": BigQuery refused this: The key [hidden] may not read it.',
      );
      // A listing that fails tells no more of it.
      service.next((seen) => seen.path.endsWith("/datasets"), refused(400, "invalid"));
      await expect(syncDatasource(server.services, source)).rejects.toThrow(/\[hidden\]/);
      const failed = await shown(source);
      expect(failed.lastError).toContain("The key [hidden] may not read it.");
      expect(JSON.stringify(failed), what).not.toContain(secret);
      expect(await stored(source), what).not.toContain(secret);
      expect(JSON.stringify(server.logs.lines), what).not.toContain(secret);
      delete sales.tables[`t_${secret}`];
      await syncDatasource(server.services, source);
    }
  });

  it("keeps the fields and the grants of a table one of whose fields has no name or no type", async () => {
    const source = await addSource("Malformed");
    await syncDatasource(server.services, source);
    const described = async (name: string) => {
      const found = (await tablesWithFields(admin, source)).find((each) => each.name === name);
      if (found === undefined) throw new Error(`${name} is not listed.`);
      return found;
    };
    const before = await described("orders");
    const { revision, grants } = await admin.ok(permissionRoutes.data, { params: { id: source } });
    const own = {
      groupId: EVERYONE_GROUP_ID,
      datasourceId: source,
      scope: { kind: "table" as const, tableId: before.id },
      level: "none" as const,
    };
    await admin.ok(permissionRoutes.replaceData, {
      params: { id: source },
      body: { revision, grants: [...grants, own] },
    });
    const { sales, web } = service.projects["novi-test"] ?? {};
    if (sales === undefined || web === undefined) throw new Error("There is no dataset.");
    // Beside it a table changes, one goes, and one comes, in its dataset and after it.
    delete sales.tables.returns;
    sales.tables.refunds = { schema: [id] };
    web.tables.visits = { schema: [id, status] };
    for (const field of [{ type: "STRING" }, { name: "total" }, { name: "", type: "STRING" }]) {
      const asBefore = service.alters((body, seen) => {
        if (!isTable("orders")(seen)) return;
        body.schema = { fields: [id as unknown as JsonObject, field] };
      });
      await syncDatasource(server.services, source);
      asBefore();
      expect(await shown(source)).toMatchObject({
        status: "ok",
        lastError: expect.stringMatching(
          /^1 table could not be read\. What Novi had of it is kept.*"sales\.orders": BigQuery describes this table in a way Novi cannot read\. A field has no name or no type\.$/,
        ),
      });
      const after = await described("orders");
      expect(after).toMatchObject({ unread: true, fields: before.fields });
      expect((await described("visits")).fields.map(({ name }) => name)).toEqual(["id", "status"]);
      const active = await server.services.db
        .select({ name: tables.name, active: tables.active })
        .from(tables)
        .where(eq(tables.datasourceId, source));
      expect(Object.fromEntries(active.map((each) => [each.name, each.active]))).toEqual({
        orders: true,
        refunds: true,
        returns: false,
        visits: true,
      });
      const { grants: still } = await admin.ok(permissionRoutes.data, { params: { id: source } });
      expect(still).toContainEqual(expect.objectContaining(own));
    }
    await syncDatasource(server.services, source);
    expect(await shown(source)).toMatchObject({ status: "ok", lastError: null });
    expect(await described("orders")).not.toHaveProperty("unread");
  });

  it("takes no table for gone that a listing counts and does not name", async () => {
    const source = await addSource("Short");
    await syncDatasource(server.services, source);
    const asBefore = service.alters((body, seen) => {
      if (!seen.path.endsWith("/datasets/sales/tables")) return;
      body.tables = (body.tables as JsonObject[]).slice(0, 1);
      delete body.nextPageToken;
    });
    await expect(syncDatasource(server.services, source)).rejects.toThrow();
    asBefore();
    const active = await server.services.db
      .select({ name: tables.name, active: tables.active })
      .from(tables)
      .where(eq(tables.datasourceId, source));
    expect(active.map((each) => each.active)).toEqual([true, true, true]);
  });
});
