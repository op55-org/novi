import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { call, col, type Join, runRoutes, type StructuredQuery } from "@novi/core";
import { desc, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { queryExecutions } from "../src/db/schema.ts";
import { buildCombinedWorld, type CombinedWorld } from "./support/combined-world.ts";
import { nothingHeld } from "./support/held.ts";
import { rawRequest, runResult } from "./support/sample-world.ts";

/**
 * A combined download's answer is held as a result is bounded: counted at
 * what it costs held, as its person's, within half of the server's result
 * memory for one person; and every download ends at its time limit, its
 * file read to the last byte or broken.
 */

const OWN_SHARE =
  "Your open results and downloads already hold as much of this server's memory as one person may. Let a download finish or cancel it, or close a dashboard or tab you no longer need, then try again.";

const join = (world: CombinedWorld, alias: string, table: string, on: [string, string]): Join => ({
  alias,
  strategy: "left",
  source: world.joined("copy", table),
  on: call("=", [col(on[0]), col(on[1], { join: alias })]),
});

/** Numbers of Shop with their customers of Shop copy: one row a number, ordered. */
const withNames = (world: CombinedWorld): StructuredQuery => ({
  ...world.table("shop", "numbers"),
  stages: [
    {
      joins: [join(world, "c", "customers", ["customer_id", "id"])],
      fields: [col("id"), col("label"), col("name", { join: "c" })],
      orderBy: [{ by: col("id"), direction: "asc" }],
    },
  ],
});

const download = (world: CombinedWorld, query: StructuredQuery) =>
  rawRequest(world.server, world.clients.builder, runRoutes.downloadAdHoc, {
    body: { query, format: "csv" },
  });

describe("one person's combined downloads", () => {
  let world: CombinedWorld;
  /** A result holds at most 1 MB; the server 10.8 MB, so one person 5.4 MB. */
  const RESULT = 1_000_000;
  const SHARE = 5_400_000;
  beforeAll(async () => {
    world = await buildCombinedWorld({
      numbers: 5_000,
      runLimits: { maxResultBytes: RESULT, heldResultBytes: 2 * SHARE, queueWaitMs: 4_000 },
    });
  }, 120_000);
  afterAll(() => world?.stop());

  it("hold at most their share, another person is served at once, and one past it is refused in words of their own", async () => {
    const { memory } = world.server.services.pipeline;
    const builder = (await world.clients.builder.me()).user.id;
    const first = await download(world, withNames(world));
    expect(first.status).toBe(200);
    // What one held answer of 5,000 rows is counted at. A download is admitted while what its
    // person holds and its inputs' and its answer's reservations (1 MB each at most, its larger
    // input kept meanwhile) fit 5.4 MB: four answers of 0.72 to 0.84 MB and two reservations do,
    // five answers and a reservation and the larger input do not.
    const one = memory.heldBy(builder);
    expect(one).toBeGreaterThan(720_000);
    expect(one).toBeLessThan(840_000);
    const open = [first];
    for (let at = 2; at <= 5; at++) {
      const next = await download(world, withNames(world));
      expect(next.status).toBe(200);
      open.push(next);
    }
    // Read a little of each, then nothing: five slow downloads.
    const readers = open.map((response) =>
      (response.body as ReadableStream<Uint8Array>).getReader(),
    );
    for (const reader of readers) await reader.read();
    expect(memory.heldBy(builder)).toBe(5 * one);

    let sixthAnswered = false;
    const sixth = download(world, withNames(world)).then((response) => {
      sixthAnswered = true;
      return response;
    });
    await waitUntil(() => memory.waiting > 0, "the sixth download to wait for its person's share");
    const other = await runResult(world.clients.analyst, runRoutes.adHoc, {
      body: { query: world.table("shop", "orders") },
    });
    expect({ rows: other.rowCount, sixthAnswered }).toEqual({ rows: 7, sixthAnswered: false });

    const refused = await sixth;
    expect(refused.status).toBe(429);
    expect(((await refused.json()) as { error: unknown }).error).toMatchObject({
      code: "rate-limited",
      message: OWN_SHARE,
    });
    for (const reader of readers) await reader.cancel();
    expect(await nothingHeld(world.server, [builder])).toEqual({
      executions: 0,
      combining: 0,
      memory: 0,
      memoryWaiting: 0,
      places: 0,
    });
  });
});

describe("a download's time limit", () => {
  let world: CombinedWorld;
  const LIMIT_MS = 1_000;
  beforeAll(async () => {
    world = await buildCombinedWorld({
      numbers: 5_000,
      runLimits: { downloadTimeoutMs: LIMIT_MS },
    });
  }, 120_000);
  afterAll(() => world?.stop());

  /** Reads the file's first piece, waits past its time limit, and reads on: how that ends. */
  async function readLate(response: Response) {
    const reader = (response.body as ReadableStream<Uint8Array>).getReader();
    await reader.read();
    await new Promise((resolve) => setTimeout(resolve, LIMIT_MS + 500));
    for (;;) {
      try {
        if ((await reader.read()).done) return "read whole";
      } catch (error) {
        return (error as { code?: string }).code ?? String(error);
      }
    }
  }

  /** The recorded error of the latest download, once it is recorded. */
  async function recorded(): Promise<string | null> {
    for (let round = 0; round < 400; round++) {
      const [last] = await world.server.services.db
        .select({ error: queryExecutions.errorCode })
        .from(queryExecutions)
        .where(eq(queryExecutions.context, "download"))
        .orderBy(desc(queryExecutions.startedAt))
        .limit(1);
      if (last?.error) return last.error;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    return null;
  }

  it("breaks a combined download's file not read whole by then, and gives back what it held", async () => {
    const response = await download(world, withNames(world));
    expect(response.status).toBe(200);
    expect(await readLate(response)).toBe("query-timeout");
    const builder = (await world.clients.builder.me()).user.id;
    expect(await nothingHeld(world.server, [builder])).toEqual({
      executions: 0,
      combining: 0,
      memory: 0,
      memoryWaiting: 0,
      places: 0,
    });
    expect(await recorded()).toBe("query-timeout");
  });

  it("breaks a file of one source whose statement has ended, its rows waiting to be read", async () => {
    // About 170 kB: every row is in the file's queue at once, and the statement has ended.
    const query: StructuredQuery = {
      ...world.table("shop", "numbers"),
      stages: [{ fields: [col("label")], limit: 2_000 }],
    };
    const response = await download(world, query);
    expect(response.status).toBe(200);
    expect(await readLate(response)).toBe("query-timeout");
    const builder = (await world.clients.builder.me()).user.id;
    expect(await nothingHeld(world.server, [builder])).toMatchObject({ memory: 0, places: 0 });
  });

  it("writes a file read in time whole", async () => {
    const response = await download(world, withNames(world));
    const lines = (await response.text()).replace(/^﻿/, "").split("\r\n").slice(0, -1);
    expect(lines).toHaveLength(5_001);
  });
});

describe("what a held answer costs", () => {
  let world: CombinedWorld;
  beforeAll(async () => {
    // Numbers of 2,700 rows joined on one of 7 customers: about a million rows; of 1,000, 143,000.
    world = await buildCombinedWorld({
      numbers: 2_700,
      shopSql: "CREATE TABLE few AS SELECT * FROM numbers WHERE id <= 1000",
    });
  }, 120_000);
  afterAll(() => world?.stop());

  setFlagsFromString("--expose-gc");
  const gc = runInNewContext("gc") as () => void;
  const heap = () => {
    gc();
    gc();
    return process.memoryUsage().heapUsed;
  };

  /** Shop's `table` with Shop copy's of the same customer, `fields` of each row. */
  const multiplied = (
    fields: StructuredQuery["stages"][number]["fields"],
    custom: StructuredQuery["stages"][number]["custom"] = [],
    table = "numbers",
  ): StructuredQuery => ({
    ...world.table("shop", table),
    stages: [
      {
        joins: [join(world, "b", table, ["customer_id", "customer_id"])],
        custom,
        fields,
      },
    ],
  });

  it.each([
    [
      "one true or false a row",
      () =>
        multiplied(
          [{ type: "custom", name: "x" }],
          [{ name: "x", expr: call("is-null", [col("id")]) }],
        ),
    ],
    ["one whole number a row", () => multiplied([col("id", { join: "b" })])],
    [
      "six short texts a row",
      () =>
        multiplied(
          [1, 2, 3, 4, 5, 6].map((n) => ({ type: "custom" as const, name: `t${n}` })),
          [1, 2, 3, 4, 5, 6].map((n) => ({
            name: `t${n}`,
            expr: call("concat", [
              call("to-text", [col("id")]),
              call("to-text", [col("id", { join: "b" })]),
            ]),
          })),
          "few",
        ),
    ],
  ])("is about what is counted, at most twice it: %s", async (_, query) => {
    const { memory } = world.server.services.pipeline;
    const before = heap();
    const response = await download(world, query());
    expect(response.status).toBe(200);
    const counted = memory.held;
    const gained = heap() - before;
    // Megabytes held, so the process's own movements are small beside them.
    expect(counted).toBeGreaterThan(5_000_000);
    expect(gained).toBeLessThanOrEqual(2 * counted);
    await response.body?.cancel();
    expect(await nothingHeld(world.server, [])).toMatchObject({ memory: 0 });
  });
});

async function waitUntil(check: () => boolean, what: string): Promise<void> {
  for (let round = 0; round < 2_000; round++) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`Timed out waiting for ${what}.`);
}
