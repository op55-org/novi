import { DatabaseSync } from "node:sqlite";
import { col, runRoutes } from "@novi/core";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { queueSync } from "../src/datasources/sync.ts";
import { tables } from "../src/db/schema.ts";
import { profileDatasource } from "../src/pipeline/profile.ts";
import { buildSampleWorld, runResult, type SampleWorld } from "./support/sample-world.ts";

/**
 * Some rows: a question whose last step has no sort takes some rows under
 * the most a result holds, which the engine may stop at. Opening a table,
 * profiling's sample, and value lists are such steps: their statements
 * carry no sort but the one the engine reads a table in for nothing (an
 * integer key, SQLite's rowid), and an answer cut short says what its rows
 * are some of.
 */

let world: SampleWorld;
/** The statements each kind of run sent to the data source, in order. */
const statements: { kind: string; text: string }[] = [];
beforeAll(async () => {
  world = await buildSampleWorld();
  // A table without a key: its rows have no order at all.
  const writer = new DatabaseSync(world.samplePath);
  try {
    writer.exec(
      "CREATE TABLE readings (sensor TEXT, value REAL); WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < 2999) INSERT INTO readings SELECT 's' || (i % 7), i / 4.0 FROM n; ANALYZE",
    );
  } finally {
    writer.close();
  }
  await queueSync(world.server.services, world.server.services.db, world.ids.source);
  await world.server.services.jobs.runDue();
  world.server.services.pipeline.hooks.add("afterCompile", (view) => {
    statements.push({ kind: view.kind, text: view.statement.text });
    return undefined;
  });
}, 120_000);
afterAll(() => world?.stop());

/** Its row estimate, as sync found it in the engine's statistics. */
const estimateOf = async (name: string) => {
  const [row] = await world.server.services.db
    .select({ rowEstimate: tables.rowEstimate })
    .from(tables)
    .where(and(eq(tables.datasourceId, world.ids.source), eq(tables.name, name)));
  return row?.rowEstimate ?? null;
};

/** The order a statement's last select writes, or null for none. */
const lastOrder = (text: string) => /\nORDER BY ([^\n]*)\nLIMIT \d+$/.exec(text)?.[1] ?? null;

describe("a table opened", () => {
  it("is some rows: in the order its key is read for nothing, or none, and says of how many", async () => {
    statements.length = 0;
    const orders = await runResult(world.clients.builder, runRoutes.adHoc, {
      body: { query: { ...world.table("orders"), stages: [{}] } },
    });
    const estimate = await estimateOf("orders");
    expect(estimate).toBeGreaterThan(2000);
    expect(orders).toMatchObject({ truncated: true, rowCount: 2000, someRows: { of: estimate } });
    // SQLite reads an integer key as its rowid: in order, stopping at the limit.
    expect(lastOrder(statements.at(-1)?.text ?? "")).toMatch(/^t\d+\."id" ASC$/);

    const readings = await runResult(world.clients.builder, runRoutes.adHoc, {
      body: { query: { ...world.table("readings"), stages: [{}] } },
    });
    expect(readings).toMatchObject({ truncated: true, someRows: { of: 3000 } });
    expect(statements.at(-1)?.text).not.toMatch(/ORDER BY/);
  });

  it("says no count where a row policy narrows the table, or where a filter does", async () => {
    const regional = await runResult(world.clients.regional, runRoutes.adHoc, {
      body: { query: { ...world.table("orders"), stages: [{}] } },
    });
    expect(regional.someRows).toEqual({ of: null });
    const filtered = await runResult(world.clients.builder, runRoutes.adHoc, {
      body: {
        query: {
          ...world.table("readings"),
          stages: [{ filters: [{ type: "call", fn: "not-null", args: [col("value")] }] }],
        },
      },
    });
    expect(filtered).toMatchObject({ truncated: true, someRows: { of: null } });
  });

  it("sorted by a person, is the first rows in that order, and says nothing of some rows", async () => {
    statements.length = 0;
    const sorted = await runResult(world.clients.builder, runRoutes.adHoc, {
      body: {
        query: {
          ...world.table("readings"),
          stages: [{ orderBy: [{ by: col("value"), direction: "desc" }] }],
        },
      },
    });
    expect(sorted.truncated).toBe(true);
    expect(sorted.someRows).toBeUndefined();
    expect(lastOrder(statements.at(-1)?.text ?? "")).toMatch(/value/);
  });
});

describe("profiling", () => {
  it("samples some rows, with no sort but the one the engine reads a table in for nothing", async () => {
    statements.length = 0;
    await world.server.services.db.update(tables).set({ profiledAt: null });
    await profileDatasource(world.server.services, world.ids.source);
    const samples = statements.filter(
      (each) => each.kind === "profile" && /\nLIMIT 10000\)/.test(each.text),
    );
    expect(samples.length).toBeGreaterThan(0);
    for (const { text } of samples) {
      const inner = /\(SELECT [\s\S]*?\nLIMIT 10000\)/.exec(text)?.[0] ?? "";
      expect(inner).not.toBe("");
      const order = /\nORDER BY ([^\n]*)\n/.exec(inner)?.[1];
      // Only an integer key, which SQLite reads in order as its rowid.
      if (order !== undefined) expect(order).toMatch(/^t\d+\."id" ASC$/);
    }
    // The table without a key is sampled with no sort at all.
    expect(
      samples.some((each) => /"readings"/.test(each.text) && !/ORDER BY/.test(each.text)),
    ).toBe(true);
  });
});
