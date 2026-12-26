import { setTimeout as tick } from "node:timers/promises";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import {
  call,
  col,
  DOWNLOAD_ID_HEADER,
  type Join,
  runRoutes,
  type StructuredQuery,
} from "@novi/core";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { queryExecutions } from "../src/db/schema.ts";
import { PIECE_BYTES } from "../src/pipeline/stream.ts";
import { buildCombinedWorld, type CombinedWorld } from "./support/combined-world.ts";
import { NOTHING, nothingHeld } from "./support/held.ts";
import { createHolds, type Holds } from "./support/holds.ts";
import { rawRequest, runResult } from "./support/sample-world.ts";
import { waitFor } from "./support/waiting.ts";

/**
 * A combined download's answer is held as a result is bounded: counted at
 * what it costs held, as it grows, as its person's, within half of the
 * server's result memory for one person, with everything else they hold,
 * their running statements' results included; and every download ends at
 * its time limit, its file read to the last byte or broken.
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

/** Waits, in rounds the test's own clock does not hold, until `ready`. */
async function inTurns(ready: () => boolean): Promise<void> {
  for (let round = 0; !ready(); round++) {
    if (round === 3_000) throw new Error("It never came.");
    await tick(5);
  }
}

/** Customers of Shop copy with their numbers of Shop: the small input first, one row a number. */
const numbersOfCustomers = (world: CombinedWorld): StructuredQuery => ({
  ...world.table("copy", "customers"),
  stages: [
    {
      joins: [
        {
          alias: "n",
          strategy: "inner",
          source: world.joined("shop", "numbers"),
          on: call("=", [col("id"), col("customer_id", { join: "n" })]),
        },
      ],
      fields: [col("name"), col("id", { join: "n" }), col("label", { join: "n" })],
      orderBy: [{ by: col("id", { join: "n" }), direction: "asc" }],
    },
  ],
});

describe("one person's combined downloads", () => {
  let world: CombinedWorld;
  /** A result holds at most 1 MB; the server 8.2 MB, so one person keeps at most 4.1 MB. */
  const RESULT = 1_000_000;
  const SHARE = 4_100_000;
  /** How long a run waits for room: less than its time limit. */
  const WAIT_MS = 60_000;
  let builder: string;
  const readers: ReadableStreamDefaultReader<Uint8Array>[] = [];
  /** What the builder held once each of the downloads was open. */
  const held: number[] = [];
  beforeAll(async () => {
    world = await buildCombinedWorld({
      numbers: 5_000,
      // One input at a time, so what the person keeps while a download runs is the same each time.
      runLimits: {
        maxResultBytes: RESULT,
        heldResultBytes: 2 * SHARE,
        // A tenth of a result, so a result's growing, not its first grant, meets the share.
        resultGrantBytes: RESULT / 10,
        queueWaitMs: WAIT_MS,
        perUser: 1,
      },
    });
    builder = (await world.clients.builder.me()).user.id;
    // Five downloads they read a little of and then leave.
    for (let at = 1; at <= 5; at++) {
      const { status, body } = await download(world, numbersOfCustomers(world));
      expect(status).toBe(200);
      held.push(world.server.services.pipeline.memory.heldBy(builder));
      const reader = (body as ReadableStream<Uint8Array>).getReader();
      await reader.read();
      readers.push(reader);
    }
  });
  afterAll(() => world?.stop());
  afterEach(() => {
    vi.useRealTimers();
  });

  /** Holds the clock waits end by, so what the test does meanwhile takes nothing from them. */
  const holdWaits = () => {
    vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
  };

  it("keep at most their share", async () => {
    // What one held answer of 4,286 rows is counted at. While a download runs, its person keeps
    // what they kept before, and the inputs' values as they grow, then the answer as it grows:
    // four answers and a fifth's inputs, then its answer, fit 4.1 MB; five answers and a sixth's
    // do not.
    const [one = 0] = held;
    expect(one).toBeGreaterThan(SHARE / 6);
    expect(one).toBeLessThan(SHARE / 5);
    expect(held).toEqual([1, 2, 3, 4, 5].map((downloads) => downloads * one));
    expect(world.server.services.pipeline.memory.heldBy(builder)).toBe(5 * one);
  });

  it("leave their own next question waiting, refused in words of its own, and serve another person at once", async () => {
    const { memory } = world.server.services.pipeline;
    holdWaits();
    let theirsAnswered = false;
    const theirs = rawRequest(world.server, world.clients.builder, runRoutes.adHoc, {
      body: { query: numbersOfCustomers(world) },
    })
      .then((response) => response.text())
      .then((text) => {
        theirsAnswered = true;
        return text;
      });
    await waitFor(
      () => memory.waiting === 1 && memory.growing === 1,
      "the builder's question to wait for their share",
    );
    // A question of its own: one the same as theirs would share their execution, and wait on it.
    const other = await runResult(world.clients.analyst, runRoutes.adHoc, {
      body: { query: world.table("shop", "customers") },
    });
    expect({ rows: other.rowCount, theirsAnswered }).toEqual({ rows: 6, theirsAnswered: false });
    vi.advanceTimersByTime(WAIT_MS);
    const refusal = (await theirs)
      .split("\n")
      .filter((line) => line.trim() !== "")
      .map((line) => JSON.parse(line) as { type: string; error?: unknown })
      .find((event) => event.type === "error");
    expect(refusal?.error).toMatchObject({ code: "rate-limited", message: OWN_SHARE });
  });

  it("refuse a sixth in the same words, and hold nothing once closed", async () => {
    const { memory } = world.server.services.pipeline;
    holdWaits();
    const asked = download(world, numbersOfCustomers(world));
    await waitFor(() => memory.waiting === 1, "the sixth download to wait for their share");
    vi.advanceTimersByTime(WAIT_MS);
    const sixth = await asked;
    vi.useRealTimers();
    expect(sixth.status).toBe(429);
    expect(((await sixth.json()) as { error: unknown }).error).toMatchObject({
      code: "rate-limited",
      message: OWN_SHARE,
    });
    for (const reader of readers) await reader.cancel();
    expect(await nothingHeld(world.server, [builder])).toEqual(NOTHING);
  });
});

describe("a combined download's file", () => {
  let world: CombinedWorld;
  beforeAll(async () => {
    world = await buildCombinedWorld({ numbers: 5_000 });
  });
  afterAll(() => world?.stop());

  it("is queued a piece at a time, and its answer is held until the client has taken its last piece", async () => {
    const { memory } = world.server.services.pipeline;
    const builder = (await world.clients.builder.me()).user.id;
    const response = await download(world, withNames(world));
    expect(response.status).toBe(200);
    const reader = (response.body as ReadableStream<Uint8Array>).getReader();
    const read = { pieces: 0, largest: 0 };
    /** What the person held as each piece was taken: their answer, until the last. */
    const heldAt: number[] = [];
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      read.pieces++;
      read.largest = Math.max(read.largest, value.byteLength);
      heldAt.push(memory.heldBy(builder));
    }
    expect({
      many: read.pieces > 4,
      withinPiece: read.largest <= PIECE_BYTES,
      releasedEarly: heldAt.slice(0, -1).filter((held) => held === 0).length,
    }).toEqual({ many: true, withinPiece: true, releasedEarly: 0 });
    expect(await nothingHeld(world.server, [builder])).toEqual(NOTHING);
  });
});

describe("one person's statements, on the default limits", () => {
  let world: CombinedWorld;
  let holds: Holds;
  beforeAll(async () => {
    holds = createHolds();
    world = await buildCombinedWorld({ holds });
  });
  afterAll(() => world?.stop());

  it("run as many at once as their places let, each holding its first grant as theirs once it has a connection", async () => {
    const { memory, limits } = world.server.services.pipeline;
    const builder = (await world.clients.builder.me()).user.id;
    expect(limits.perUser).toBe(4);
    // Shop's two connections (SQLite's default), each held at its statement's first rows.
    const connections = 2;
    const held = Array.from({ length: connections }, () =>
      holds.hold({ at: "rows", text: /"orders"/ }),
    );
    // Four different statements, so none shares another's execution.
    const runs = Array.from({ length: limits.perUser }, (_, at) =>
      runResult(world.clients.builder, runRoutes.adHoc, {
        body: {
          query: {
            ...world.table("shop", "orders"),
            stages: [{ filters: [call(">", [col("id"), { type: "literal", value: -at }])] }],
          },
        },
      }),
    );
    for (const each of held) await each.reached;
    // Two first grants are held, each the person's; the two waiting for a connection hold none.
    expect({ held: memory.held, theirs: memory.heldBy(builder), waiting: memory.waiting }).toEqual({
      held: connections * limits.resultGrantBytes,
      theirs: connections * limits.resultGrantBytes,
      waiting: 0,
    });
    for (const each of held) each.release();
    for (const result of await Promise.all(runs)) expect(result.rowCount).toBe(7);
    expect(await nothingHeld(world.server, [builder])).toEqual(NOTHING);
  });
});

describe("a download's time limit", () => {
  let world: CombinedWorld;
  /** Shorter than a client may read nothing (`stallMs`), so what breaks a file here is its time. */
  const LIMIT_MS = 20_000;
  beforeAll(async () => {
    world = await buildCombinedWorld({
      numbers: 5_000,
      runLimits: { downloadTimeoutMs: LIMIT_MS },
    });
    expect(world.server.services.pipeline.limits.stallMs).toBeGreaterThan(LIMIT_MS);
  });
  afterAll(() => world?.stop());
  // The clock stands still but where a test moves it, so what the run and its file take
  // of the machine takes nothing from their time.
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  /** Reads the file's first piece, moves the clock by `ms`, and reads on: its text, or how it broke. */
  async function readAfter(response: Response, ms: number) {
    const reader = (response.body as ReadableStream<Uint8Array>).getReader();
    const pieces: Uint8Array[] = [];
    const first = await reader.read();
    if (first.value) pieces.push(first.value);
    vi.advanceTimersByTime(ms);
    for (;;) {
      try {
        const { value, done } = await reader.read();
        if (done) return { text: Buffer.concat(pieces).toString("utf8"), broke: null };
        pieces.push(value);
      } catch (error) {
        return { text: null, broke: (error as { code?: string }).code ?? String(error) };
      }
    }
  }

  /** The error a download was recorded with, as it stands once its file has ended or broken. */
  async function recorded(response: Response): Promise<string | null | undefined> {
    const [run] = await world.server.services.db
      .select({ error: queryExecutions.errorCode })
      .from(queryExecutions)
      .where(eq(queryExecutions.id, response.headers.get(DOWNLOAD_ID_HEADER) ?? ""));
    return run?.error;
  }

  it("breaks a combined download's file not read whole by then, and gives back what it held", async () => {
    const builder = (await world.clients.builder.me()).user.id;
    const response = await download(world, withNames(world));
    expect(response.status).toBe(200);
    expect(await readAfter(response, LIMIT_MS)).toEqual({ text: null, broke: "query-timeout" });
    expect(await recorded(response)).toBe("query-timeout");
    vi.useRealTimers();
    expect(await nothingHeld(world.server, [builder])).toEqual(NOTHING);
  });

  it("breaks a file of one source whose statement has ended, its rows waiting to be read", async () => {
    // About 170 kB: every row is in the file's queue at once, and the statement has ended.
    const query: StructuredQuery = {
      ...world.table("shop", "numbers"),
      stages: [{ fields: [col("label")], limit: 2_000 }],
    };
    const builder = (await world.clients.builder.me()).user.id;
    const response = await download(world, query);
    expect(response.status).toBe(200);
    await inTurns(() => world.server.services.pipeline.gate.running(`user:${builder}`) === 0);
    expect(await readAfter(response, LIMIT_MS)).toEqual({ text: null, broke: "query-timeout" });
    vi.useRealTimers();
    expect(await nothingHeld(world.server, [builder])).toMatchObject({ memory: 0, places: 0 });
  });

  it("writes whole a file whose last byte is read in time, however late that is", async () => {
    const response = await download(world, withNames(world));
    expect(response.status).toBe(200);
    const { text, broke } = await readAfter(response, LIMIT_MS - 1);
    // Its time passes once it has ended, and breaks nothing.
    vi.advanceTimersByTime(1);
    expect(broke).toBeNull();
    expect(text?.split("\r\n").slice(0, -1)).toHaveLength(5_001);
    expect(await recorded(response)).toBeNull();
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
  });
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
