import { metadataRoutes } from "@novi/core";
import { expect, it } from "vitest";
import { startCluster } from "./support/cluster.ts";
import { readField, tablesWithFields } from "./support/tables.ts";

it("compares nested field settings as JSON values and explains the required snapshot", async () => {
  const on = await startCluster({ statementLimit: 2, servers: 1 });
  try {
    const admin = on.client(0, "admin");
    const field = (await tablesWithFields(admin, on.datasourceId))[0]?.fields[0];
    if (!field) throw Error();
    const params = { id: field.id };
    const display = { format: { style: "currency", currency: "USD", choices: [" 1", true, 2] } };
    const saved = await admin.ok(metadataRoutes.updateField, {
      params,
      body: { expected: field, display },
    });
    for (const choices of [
      [true, " 1", 2],
      ["1", true, 2],
      [" 1", true, "2"],
    ]) {
      const response = await admin.call(metadataRoutes.updateField, {
        params,
        body: {
          expected: { ...saved, display: { format: { ...display.format, choices } } },
          displayName: "Wrong",
        },
      });
      expect(response.status).toBe(409);
      expect(response.body).toMatchObject({ error: { details: { current: { display } } } });
    }
    const missing = await admin.call(metadataRoutes.updateField, {
      params,
      // @ts-expect-error A request missing its required snapshot.
      body: { displayName: "Name" },
    });
    expect.soft(missing.status).toBe(400);
    expect.soft(JSON.stringify(missing.body)).toMatch(/expected.*GET.*tables/i);
    const ok = await admin.call(metadataRoutes.updateField, {
      params,
      body: {
        expected: {
          ...saved,
          display: {
            format: { currency: "USD", choices: display.format.choices, style: "currency" },
          },
        },
        displayName: "Right",
      },
    });
    expect.soft(ok.status).toBe(200);
  } finally {
    await on.stop();
  }
}, 30000);

it("reads the field after a waiting writer obtains the source lock", async () => {
  const on = await startCluster({ statementLimit: 2, servers: 2, transactions: "interleaved" });
  try {
    const admin = on.client(0, "admin"),
      other = on.client(1, "admin");
    const field = (await tablesWithFields(admin, on.datasourceId))[0]?.fields[0];
    if (!field) throw Error();
    const params = { id: field.id };
    const update = on.servers[0]?.stage.hold((text) => text.startsWith('update "fields"'));
    const lock = on.servers[1]?.stage.hold((text) => text.includes("for no key update"));
    if (!update || !lock) throw Error();
    try {
      const first = admin.call(metadataRoutes.updateField, {
        params,
        body: { expected: field, displayName: "Winner" },
      });
      await update.reached;
      const waiting = other.call(metadataRoutes.updateField, {
        params,
        body: { expected: field, displayName: "Stale" },
      });
      await lock.reached;
      update.release();
      expect((await first).status).toBe(200);
      lock.release();
      const response = await waiting;
      expect(response.status).toBe(409);
      expect(response.body).toMatchObject({
        error: { details: { current: { displayName: "Winner" } } },
      });
      expect((await readField(admin, on.datasourceId, field.id)).displayName).toBe("Winner");
    } finally {
      update.release();
      lock.release();
    }
  } finally {
    await on.stop();
  }
}, 30000);
