import { SQL_LANGUAGE } from "@novi/core";
import { expect, it } from "vitest";
import { hostedDriver, sqliteDriver } from "../src/index.ts";
import * as duckdb from "./engines/duckdb.ts";
import * as sqlite from "./engines/sqlite.ts";
import { TEST_RUN } from "./support/run-id.ts";

it.each([
  ["sqlite", sqlite, "SELECT hex(zeroblob(8388608)) UNION ALL SELECT 'last'"],
  ["duckdb", duckdb, "SELECT repeat('x', 16777216) UNION ALL SELECT 'last'"],
] as const)(
  "lets go of %s's first batch while the cursor stays open",
  { timeout: 30_000 },
  async (engine, fixture, text) => {
    const driver = hostedDriver(sqliteDriver(), {
      entry: new URL("./support/host-memory.ts", import.meta.url),
      languages: [SQL_LANGUAGE],
      configure: () => ({}),
    });
    const connection = await driver.connect({ engine, path: fixture.path }, fixture.context);
    const heap = async () => Number((await connection.test()).version);
    try {
      const before = await heap();
      const handle = await connection.run(
        { kind: "sql", text, params: [] },
        { runId: TEST_RUN, timeoutMs: 20_000, signal: new AbortController().signal },
      );
      const rows = handle.batches[Symbol.asyncIterator]();
      const full = await heap();
      expect(full - before).toBeGreaterThan(15 * 1024 * 1024);
      expect((await rows.next()).done).toBe(false);
      const after = await heap();

      expect(await rows.next()).toEqual({ done: false, value: [["last"]] });
      expect(full - after).toBeGreaterThan(14 * 1024 * 1024);
      expect((await rows.next()).done).toBe(true);
    } finally {
      await connection.close();
    }
  },
);
