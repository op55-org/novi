import { DatabaseSync } from "node:sqlite";
import {
  call,
  col,
  datasourceRoutes,
  lit,
  metadataRoutes,
  questionRoutes,
  runRoutes,
  type StructuredQuery,
} from "@novi/core";
import { expect, it } from "vitest";
import { buildSampleWorld, runError, runResult } from "./support/sample-world.ts";
import { tablesWithFields } from "./support/tables.ts";

it("retains a declared text-to-integer key, protects its name, and revives the saved question when repointed", async () => {
  const world = await buildSampleWorld();
  try {
    const { admin, analyst, ordersOnly, viewer } = world.clients;
    const db = new DatabaseSync(world.samplePath);
    try {
      db.exec(`CREATE TABLE accounts (id INTEGER PRIMARY KEY, code TEXT UNIQUE, label TEXT);
       INSERT INTO accounts VALUES (1, 'other', 'Another account'), (2, '01', 'The account');
       ALTER TABLE orders ADD COLUMN account_code TEXT REFERENCES accounts(id);
       UPDATE orders SET account_code='01' WHERE id=1;`);
    } finally {
      db.close();
    }
    const source = world.ids.source;
    await admin.ok(datasourceRoutes.sync, { params: { id: source } });
    await world.server.services.jobs.runDue();
    const field = (await tablesWithFields(admin, source))
      .find((t) => t.name === "orders")
      ?.fields.find((f) => f.name === "account_code");
    if (!field) throw Error();
    expect(field.foreignKey).toMatchObject({
      table: "accounts",
      column: "id",
      declaredBy: "database",
    });
    const query: StructuredQuery = {
      ...world.table("orders"),
      stages: [
        {
          fields: [col("label", { via: ["account_code"] })],
          filters: [call("=", [col("id"), lit(1)])],
        },
      ],
    };
    const bad = await runError(analyst, runRoutes.adHoc, { body: { query } });
    expect(bad.message).toMatch(/Account Code.*Accounts.*ID.*exactly.*data model/i);
    const repair = () =>
      admin.ok(metadataRoutes.updateField, {
        params: { id: field.id },
        body: { expected: field, foreignKey: { schema: null, table: "accounts", column: "code" } },
      });
    const repaired = await repair();
    const stale = await admin.call(metadataRoutes.updateField, {
      params: { id: field.id },
      // A client that does not send the field it saw cannot edit it.
      body: { foreignKey: null } as never,
    });
    expect.soft(stale.status).toBe(400);
    for (const change of [
      { foreignKey: null },
      { foreignKey: { schema: null, table: "accounts", column: "label" } },
      { reset: ["foreignKey" as const] },
      { description: "my edit" },
    ]) {
      const response = await admin.call(metadataRoutes.updateField, {
        params: { id: field.id },
        body: { expected: field, ...change },
      });
      expect.soft(response.status, JSON.stringify(change)).toBe(409);
    }
    const { id } = await analyst.ok(questionRoutes.create, {
      body: { name: "Lookup", query, collectionId: world.ids.shared },
    });
    const request = { params: { id }, body: { fresh: true } };
    expect((await runResult(viewer, runRoutes.question, request)).data).toEqual([["The account"]]);
    await admin.ok(metadataRoutes.updateField, {
      params: { id: field.id },
      body: { expected: repaired, reset: ["foreignKey"] },
    });
    expect((await runError(viewer, runRoutes.question, request)).message).toMatch(
      /Accounts.*exactly.*data model/i,
    );
    const denied = await runError(ordersOnly, runRoutes.question, request);
    expect(denied.message).toContain("Ask an administrator to check the data model");
    expect(JSON.stringify(denied)).not.toMatch(/accounts|account.code/i);
    const list = await ordersOnly.ok(metadataRoutes.tableList, {
      params: { id: source },
      query: { checkKeys: "true" },
    });
    expect(list.tables.find((t) => t.name === "orders")?.keyIssues).toEqual({
      fields: [],
      hidden: 1,
    });
    await repair();
    expect((await runResult(viewer, runRoutes.question, request)).data).toEqual([["The account"]]);
    for (const statement of [
      "ALTER TABLE accounts RENAME COLUMN code TO replacement",
      "ALTER TABLE accounts RENAME TO former_accounts",
    ]) {
      const writer = new DatabaseSync(world.samplePath);
      try {
        writer.exec(statement);
      } finally {
        writer.close();
      }
      await admin.ok(datasourceRoutes.sync, { params: { id: source } });
      await world.server.services.jobs.runDue();
      const gone = await runError(viewer, runRoutes.question, request);
      expect.soft(gone.message).toContain("Ask an administrator to check the data model");
      expect.soft(JSON.stringify(gone)).not.toMatch(/accounts|replacement/i);
      const visible = (await tablesWithFields(analyst, source)).find((t) => t.name === "orders");
      expect(visible?.fields.find((f) => f.id === field.id)?.foreignKey).toBeNull();
      const detail = await runError(admin, runRoutes.question, request);
      expect.soft(detail.message).toMatch(/accounts.*code.*missing/i);
    }
  } finally {
    await world.stop();
  }
}, 60000);
