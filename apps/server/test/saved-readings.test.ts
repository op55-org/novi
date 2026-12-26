import { type Connection, type Driver, type DriverValue, duckdbDriver } from "@novi/connectors";
import { call, col, runRoutes, type StructuredQuery } from "@novi/core";
import { afterAll, beforeAll, expect, it } from "vitest";
import { buildCombinedWorld, type CombinedWorld, rowsOf } from "./support/combined-world.ts";
import { runResult } from "./support/sample-world.ts";

// A result saved by a server whose driver read values another way, met by
// one whose driver reads them as this release does: both on one store, as
// an upgrade leaves them. The older driver lost one leading U+FEFF of a
// text and declared no revision of its reading.

const once = (value: DriverValue) =>
  typeof value === "string" && value.startsWith("﻿") ? value.slice(1) : value;

/** DuckDB's driver, and the driver before it while `older` is set. */
function upgrading() {
  const now = duckdbDriver();
  const reads = { older: true };
  const driver: Driver = {
    ...now,
    get readingRevision() {
      return reads.older ? undefined : now.readingRevision;
    },
    async connect(config, context): Promise<Connection> {
      const connection = await now.connect(config, context);
      return {
        test: () => connection.test(),
        introspect: (options) => connection.introspect(options),
        close: () => connection.close(),
        async run(request, options) {
          const handle = await connection.run(request, options);
          if (!reads.older) return handle;
          return {
            ...handle,
            batches: {
              [Symbol.asyncIterator]() {
                const rows = handle.batches[Symbol.asyncIterator]();
                return {
                  async next() {
                    const next = await rows.next();
                    return next.done ? next : { value: next.value.map((row) => row.map(once)) };
                  },
                  return: async (value) =>
                    (await rows.return?.(value)) ?? {
                      done: true,
                      value: { complete: false, cut: "stopped" },
                    },
                };
              },
            },
          };
        },
      };
    },
  };
  return { driver, reads };
}

const engine = upgrading();
let world: CombinedWorld;
beforeAll(async () => {
  world = await buildCombinedWorld({
    duckdb: engine.driver,
    cacheTtlSeconds: 3600,
    ledgerSql: `
      CREATE TABLE codes(id INTEGER, code VARCHAR);
      INSERT INTO codes VALUES (1, chr(65279) || chr(65279) || 'GB');
      CREATE TABLE labels(label VARCHAR, code VARCHAR);
      INSERT INTO labels VALUES
        ('foreign', chr(65279) || 'GB'), ('same', chr(65279) || chr(65279) || 'GB');`,
  });
}, 60_000);
afterAll(() => world?.stop());

const answer = async (query: StructuredQuery, fresh = false) =>
  rowsOf(await runResult(world.clients.admin, runRoutes.adHoc, { body: { query, fresh } }));

it("reads a statement again where its saved result was read another way", async () => {
  const query = { ...world.table("ledger", "codes"), stages: [{ fields: [col("code")] }] };
  engine.reads.older = true;
  expect(await answer(query, true)).toEqual([["﻿GB"]]);
  engine.reads.older = false;
  expect(await answer(query)).toEqual([["﻿﻿GB"]]);
  // The answer read before stays known by the reading it was read under.
  engine.reads.older = true;
  expect(await answer(query)).toEqual([["﻿GB"]]);
});

it("never combines an input saved under one reading with one read under another", async () => {
  const query: StructuredQuery = {
    ...world.table("ledger", "codes"),
    stages: [
      {
        joins: [
          {
            source: world.joined("ledgerCopy", "labels"),
            alias: "l",
            strategy: "left",
            on: call("=", [col("code"), col("code", { join: "l" })]),
          },
        ],
        fields: [col("code"), col("label", { join: "l" })],
      },
    ],
  };
  const { cache } = world.server.services.pipeline;
  // One input's saved values outlive the other's, whichever side it is.
  for (const expired of [world.ids.ledgerCopy, world.ids.ledger]) {
    engine.reads.older = true;
    expect(await answer(query, true)).toEqual([["﻿GB", "same"]]);
    engine.reads.older = false;
    await cache.forget(expired);
    expect.soft(await answer(query)).toEqual([["﻿﻿GB", "same"]]);
    expect.soft(await answer(query)).toEqual([["﻿﻿GB", "same"]]);
  }
});
