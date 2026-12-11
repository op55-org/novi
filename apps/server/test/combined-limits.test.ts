import { existsSync } from "node:fs";
import { join as joinPath } from "node:path";
import {
  call,
  col,
  dashboardRoutes,
  type Join,
  newId,
  type Parameter,
  questionRoutes,
  runRoutes,
  type StructuredQuery,
} from "@novi/core";
import { tooManyInputs } from "@novi/query";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { queryExecutionInputs } from "../src/db/schema.ts";
import {
  buildCombinedWorld,
  type CombinedWorld,
  rowsOf,
  type SourceName,
} from "./support/combined-world.ts";
import { rawRequest, runError, runResult } from "./support/sample-world.ts";

/**
 * What a question over several data sources is held to: the cap on the
 * values its inputs hand over, the person's limit and turns, the cache,
 * the zones of times without one, and downloads.
 */

const join = (
  world: CombinedWorld,
  alias: string,
  source: SourceName,
  table: string,
  on: [string, string],
): Join => ({
  alias,
  strategy: "left",
  source: world.joined(source, table),
  on: call("=", [col(on[0]), col(on[1], { join: alias })]),
});

/** Orders of Shop with the accounts of Ledger: inputs of 14 values (7 × 2) and 10 (5 × 2). */
const withAccounts = (world: CombinedWorld): StructuredQuery => ({
  ...world.table("shop", "orders"),
  stages: [
    {
      joins: [join(world, "a", "ledger", "accounts", ["customer_id", "customer_id"])],
      fields: [col("id"), col("tier", { join: "a" })],
    },
  ],
});

/** Orders of Shop joined with four tables of other sources, or of its own after them: five inputs. */
const fiveInputs = (world: CombinedWorld, above: number): StructuredQuery => ({
  ...world.table("shop", "orders"),
  stages: [
    {
      joins: [
        join(world, "c", "copy", "customers", ["customer_id", "id"]),
        join(world, "a", "ledger", "accounts", ["customer_id", "customer_id"]),
        join(world, "n", "ledger", "notes", ["customer_id", "customer_id"]),
        {
          alias: "s",
          strategy: "left",
          source: { type: "table", schema: null, table: "customers" },
          on: call("=", [col("customer_id"), col("id", { join: "s" })]),
        },
      ],
      filters: [call(">", [col("id"), { type: "literal", value: above }])],
      fields: [
        col("id"),
        col("name", { join: "c" }),
        col("tier", { join: "a" }),
        col("note", { join: "n" }),
        col("country", { join: "s" }),
      ],
    },
  ],
});

describe("the cap on the values a question's inputs hand over", () => {
  let world: CombinedWorld;
  beforeAll(async () => {
    world = await buildCombinedWorld({ runLimits: { combineValues: 20 } });
  }, 120_000);
  afterAll(() => world?.stop());

  it("refuses inputs that pass it together, naming each with its size", async () => {
    const error = await runError(world.clients.builder, runRoutes.adHoc, {
      body: { query: withAccounts(world) },
    });
    expect(error.code).toBe("query-too-large");
    const details = error.details as {
      limit: number;
      inputs: { name: string; source: string | null; values: number; ended: boolean }[];
    };
    expect(details.limit).toBe(20);
    expect(details.inputs.map((input) => [input.name, input.source])).toEqual([
      ["Orders", null],
      ["Accounts", "Ledger"],
    ]);
    expect(details.inputs.reduce((sum, input) => sum + input.values, 0)).toBeGreaterThan(20);
    expect(error.message).toMatch(
      /^Orders and Accounts from Ledger have more than 20 values to combine together: /,
    );
  });

  it("refuses an input that passes it alone, before it has all its rows", async () => {
    const query: StructuredQuery = {
      ...withAccounts(world),
      stages: [
        {
          joins: [join(world, "a", "ledger", "accounts", ["customer_id", "customer_id"])],
          fields: [col("id"), col("status"), col("total"), col("tier", { join: "a" })],
        },
      ],
    };
    const error = await runError(world.clients.builder, runRoutes.adHoc, { body: { query } });
    expect(error.code).toBe("query-too-large");
    expect(error.message).toBe(
      "Orders has more than 20 values to combine. Filter it, use fewer of its columns, or summarize it in a question of its own first; or ask an administrator to raise the limit.",
    );
    const db = world.server.services.db;
    // Each input's record says how it ended.
    const records = await db.select().from(queryExecutionInputs);
    expect(records.some((record) => record.errorCode === "query-too-large")).toBe(true);
    // Nothing of the refused run stays held: no place to combine, and the input's result
    // memory once its statement, stopped at the cap, has ended (soon after the refusal).
    const { memory, combining } = world.server.services.pipeline;
    expect(combining.taken).toBe(0);
    for (let round = 0; round < 500 && memory.held > 0; round++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(memory.held).toBe(0);
  });

  it("runs a question whose inputs are within it", async () => {
    const query: StructuredQuery = {
      ...world.table("shop", "orders"),
      stages: [
        {
          joins: [join(world, "a", "ledger", "accounts", ["customer_id", "customer_id"])],
          filters: [call("=", [col("status"), { type: "literal", value: "paid" }])],
          fields: [col("id"), col("tier", { join: "a" })],
          orderBy: [
            { by: col("id"), direction: "asc" },
            { by: col("tier", { join: "a" }), direction: "asc" },
          ],
        },
      ],
    };
    const result = await runResult(world.clients.builder, runRoutes.adHoc, { body: { query } });
    expect(rowsOf(result)).toEqual([
      [1, "gold"],
      [2, "gold"],
      [4, ""],
      [4, " gold "],
      [5, null],
      [7, null],
    ]);
  });

  it("lists no choices of a card whose cut is over it, and says the list could not be made", async () => {
    const { admin } = world.clients;
    const save = async (query: StructuredQuery) =>
      (
        await admin.ok(questionRoutes.create, {
          body: { name: "Orders", collectionId: world.ids.shared, query },
        })
      ).id;
    const combined = await save(withAccounts(world));
    const alone = await save(world.table("shop", "orders"));
    const status: Parameter = {
      id: "status",
      name: "Status",
      slug: "status",
      type: "text",
      values: { source: "targets" },
    };
    const target = { type: "column" as const, stage: 0, column: col("status") };
    const board = async (questionIds: string[]) => {
      const created = await admin.ok(dashboardRoutes.create, {
        body: { name: "Orders", collectionId: world.ids.shared },
      });
      await admin.ok(dashboardRoutes.save, {
        params: { id: created.id },
        body: {
          revision: created.revision,
          name: "Orders",
          description: null,
          parameters: [status],
          tabs: [],
          cards: questionIds.map((questionId, index) => ({
            id: newId(),
            tabId: null,
            kind: "question" as const,
            questionId,
            x: 0,
            y: index * 4,
            w: 6,
            h: 4,
            wiring: [{ parameterId: "status", target }],
          })),
        },
      });
      return created.id;
    };
    // The orders' input with the listed column: 7 rows of 3 values, past 20 alone.
    const over = await world.clients.builder.call(runRoutes.parameterValues, {
      params: { id: await board([combined]), parameterId: "status" },
      body: { parameters: {} },
    });
    expect(over.status).toBe(422);
    expect(JSON.stringify(over.body)).toContain(
      "Orders has more than 20 values to combine. Filter it, use fewer of its columns",
    );
    // Beside a card that lists, it is a list that could not be made, never a part shown as the whole.
    const beside = await world.clients.builder.ok(runRoutes.parameterValues, {
      params: { id: await board([combined, alone]), parameterId: "status" },
      body: { parameters: {} },
    });
    expect(beside).toMatchObject({ someFailed: true });
    expect(beside.values.map((value) => value.value)).toEqual(["open", "paid", "void"]);
    const { memory, combining } = world.server.services.pipeline;
    expect(combining.taken).toBe(0);
    for (let round = 0; round < 500 && memory.held > 0; round++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(memory.held).toBe(0);
  });
});

describe("a person's limit and turns", () => {
  /** A person whose limit is one, and one whose limit is four. */
  let one: CombinedWorld;
  let four: CombinedWorld;
  beforeAll(async () => {
    one = await buildCombinedWorld({ runLimits: { perUser: 1 } });
    four = await buildCombinedWorld({ runLimits: { perUser: 4 } });
  }, 120_000);
  afterAll(async () => {
    await one?.stop();
    await four?.stop();
  });

  /** Nothing of the person's is held or waited for. */
  async function settled(world: CombinedWorld) {
    const id = (await world.clients.builder.me()).user.id;
    const { turns, gate, combining } = world.server.services.pipeline;
    return {
      turnsHeld: turns.holding(id),
      turnsWaited: turns.waiting(id),
      placesHeld: gate.running(`user:${id}`),
      placesWaited: gate.waiting(`user:${id}`),
      combining: combining.taken,
    };
  }
  const nothing = { turnsHeld: 0, turnsWaited: 0, placesHeld: 0, placesWaited: 0, combining: 0 };

  it("runs a question of three inputs to its end with a limit of one, and two such at once", async () => {
    const three = (above: number): StructuredQuery => ({
      ...world3(one),
      stages: [
        {
          ...world3(one).stages[0],
          filters: [call(">", [col("id"), { type: "literal", value: above }])],
        },
      ],
    });
    const alone = await runResult(one.clients.builder, runRoutes.adHoc, {
      body: { query: three(0) },
    });
    expect(alone.rowCount).toBeGreaterThan(0);
    const [a, b] = await Promise.all([
      runResult(one.clients.builder, runRoutes.adHoc, { body: { query: three(0) } }),
      runResult(one.clients.builder, runRoutes.adHoc, { body: { query: three(-1) } }),
    ]);
    expect(rowsOf(a)).toEqual(rowsOf(alone));
    expect(rowsOf(b)).toEqual(rowsOf(alone));
    expect(await settled(one)).toEqual(nothing);
  });

  it("runs a question of five inputs to its end with a limit of four, and two such at once", async () => {
    const alone = await runResult(four.clients.builder, runRoutes.adHoc, {
      body: { query: fiveInputs(four, 0) },
    });
    expect(alone.rowCount).toBeGreaterThan(0);
    const [a, b] = await Promise.all([
      runResult(four.clients.builder, runRoutes.adHoc, { body: { query: fiveInputs(four, 0) } }),
      runResult(four.clients.builder, runRoutes.adHoc, { body: { query: fiveInputs(four, -1) } }),
    ]);
    expect(rowsOf(a)).toEqual(rowsOf(alone));
    expect(rowsOf(b)).toEqual(rowsOf(alone));
    const inputs = await four.server.services.db
      .select()
      .from(queryExecutionInputs)
      .where(eq(queryExecutionInputs.executionId, alone.runId));
    expect(inputs).toHaveLength(5);
    expect(await settled(four)).toEqual(nothing);
  });
});

/** Orders of Shop with the customers of Shop copy and the accounts of Ledger: three inputs. */
function world3(world: CombinedWorld): StructuredQuery {
  return {
    ...world.table("shop", "orders"),
    stages: [
      {
        joins: [
          join(world, "c", "copy", "customers", ["customer_id", "id"]),
          join(world, "a", "ledger", "accounts", ["customer_id", "customer_id"]),
        ],
        fields: [col("id"), col("name", { join: "c" }), col("tier", { join: "a" })],
      },
    ],
  };
}

describe("kept inputs, zones, and downloads", () => {
  let world: CombinedWorld;
  beforeAll(async () => {
    world = await buildCombinedWorld({ cacheTtlSeconds: 600 });
  }, 120_000);
  afterAll(() => world?.stop());

  it("reads its inputs from the cache when their sources keep results, and computes the rest again", async () => {
    const query = world3(world);
    const first = await runResult(world.clients.builder, runRoutes.adHoc, { body: { query } });
    const second = await runResult(world.clients.builder, runRoutes.adHoc, { body: { query } });
    expect(rowsOf(second)).toEqual(rowsOf(first));
    expect(first.fromCache).toBe(false);
    expect(second.fromCache).toBe(true);
    const hits = async (runId: string) =>
      (
        await world.server.services.db
          .select()
          .from(queryExecutionInputs)
          .where(eq(queryExecutionInputs.executionId, runId))
      )
        .sort((a, b) => a.position - b.position)
        .map((input) => input.cacheHit);
    expect(await hits(first.runId)).toEqual([false, false, false]);
    expect(await hits(second.runId)).toEqual([true, true, true]);
    // Another person's row policy is another input: nothing of the builder's is read by it.
    const regional = await runResult(world.clients.regional, runRoutes.adHoc, { body: { query } });
    expect(await hits(regional.runId)).toEqual([false, true, true]);
  });

  it("refuses to compute with times without a zone read in different zones, and passes them on", async () => {
    // Ledger reads its times without a zone in New York; its copy, in Paris.
    const compared: StructuredQuery = {
      ...world.table("ledger", "accounts"),
      stages: [
        {
          joins: [join(world, "b", "ledgerCopy", "accounts", ["customer_id", "customer_id"])],
          filters: [call(">", [col("opened"), col("opened", { join: "b" })])],
        },
      ],
    };
    const error = await runError(world.clients.builder, runRoutes.adHoc, {
      body: { query: compared },
    });
    expect(error.code).toBe("unsupported");
    expect(error.message).toBe(
      "Opened of Accounts and Opened of Accounts from Ledger copy are times without a time zone, read in different zones (America/New_York and Europe/Paris), so Novi cannot compute with them together. Set both data sources to the same time zone, or use a time with a zone.",
    );
    // Passed on, each is the instant its own source's answer gives.
    const passed = await runResult(world.clients.builder, runRoutes.adHoc, {
      body: {
        query: {
          ...compared,
          stages: [
            {
              joins: compared.stages[0]?.joins ?? [],
              filters: [call("=", [col("customer_id"), { type: "literal", value: 1 }])],
              fields: [col("opened"), col("opened", { join: "b" })],
            },
          ],
        },
      },
    });
    const own = async (source: "ledger" | "ledgerCopy") =>
      rowsOf(
        await runResult(world.clients.builder, runRoutes.adHoc, {
          body: {
            query: {
              ...world.table(source, "accounts"),
              stages: [
                {
                  filters: [call("=", [col("customer_id"), { type: "literal", value: 1 }])],
                  fields: [col("opened")],
                },
              ],
            },
          },
        }),
      )[0]?.[0];
    expect(rowsOf(passed)).toEqual([[await own("ledger"), await own("ledgerCopy")]]);
    // Six hours apart: the same reading on two clocks.
    expect(Number(await own("ledger")) - Number(await own("ledgerCopy"))).toBe(6 * 3_600_000);
  });

  it("runs a question of sixteen inputs, and refuses one of seventeen in the library's words", async () => {
    // Saved questions of Shop copy's customers, each its own input: one past each id.
    const customers = await Promise.all(
      Array.from({ length: 16 }, async (_, at) => {
        const saved = await world.clients.admin.ok(questionRoutes.create, {
          body: {
            name: `Customers past ${-at}`,
            collectionId: world.ids.shared,
            query: {
              ...world.table("copy", "customers"),
              stages: [{ filters: [call(">", [col("id"), { type: "literal", value: -at }])] }],
            },
          },
        });
        return saved.id;
      }),
    );
    /** Orders of Shop with the first `joins` of those questions: one input more than joins. */
    const joined = (joins: number): StructuredQuery => ({
      ...world.table("shop", "orders"),
      stages: [
        {
          joins: customers.slice(0, joins).map((questionId, at) => ({
            alias: `c${at}`,
            strategy: "left",
            source: { type: "question", questionId },
            on: call("=", [col("customer_id"), col("id", { join: `c${at}` })]),
          })),
          aggregations: [{ name: "n", expr: call("count", []) }],
        },
      ],
    });
    const sixteen = await runResult(world.clients.builder, runRoutes.adHoc, {
      body: { query: joined(15) },
    });
    expect(rowsOf(sixteen)).toEqual([[7]]);
    const error = await runError(world.clients.builder, runRoutes.adHoc, {
      body: { query: joined(16) },
    });
    expect({ code: error.code, message: error.message }).toEqual({
      code: "invalid-query",
      message:
        "This question combines 17 reads of its data sources, more than the 16 Novi combines in one question. Join the tables of one data source together in a question of that source first, then join that question here.",
    });
    expect(error.message).toBe(tooManyInputs(17));
  });

  it("is downloaded whole, as its answer reads", async () => {
    const query: StructuredQuery = {
      ...world3(world),
      stages: [
        {
          ...world3(world).stages[0],
          orderBy: [
            { by: col("id"), direction: "asc" },
            { by: col("tier", { join: "a" }), direction: "asc" },
          ],
        },
      ],
    };
    const response = await rawRequest(
      world.server,
      world.clients.builder,
      runRoutes.downloadAdHoc,
      {
        body: { query, format: "csv" },
      },
    );
    expect(response.status).toBe(200);
    const lines = (await response.text()).replace(/^﻿/, "").split("\r\n").slice(0, -1);
    const answer = await runResult(world.clients.builder, runRoutes.adHoc, { body: { query } });
    expect(lines).toHaveLength(answer.rowCount + 1);
    expect(lines[1]).toBe("1,Ada,gold");
  });
});

describe("a combined download", () => {
  let world: CombinedWorld;
  beforeAll(async () => {
    world = await buildCombinedWorld({
      numbers: 5_000,
      runLimits: { maxResultBytes: 2_000_000, queueWaitMs: 2_000 },
    });
  }, 120_000);
  afterAll(() => world?.stop());

  /**
   * Numbers of Shop with their customers of Shop copy: 5,000 rows, about
   * 600 kB as a result counts them, more than a download's stream queues.
   */
  const withNames = (): StructuredQuery => ({
    ...world.table("shop", "numbers"),
    stages: [
      {
        joins: [join(world, "c", "copy", "customers", ["customer_id", "id"])],
        fields: [col("id"), col("label"), col("name", { join: "c" })],
        orderBy: [{ by: col("id"), direction: "asc" }],
      },
    ],
  });
  /** Numbers of Shop with the numbers of Shop copy of the same customer: millions of rows. */
  const sameCustomer = (): StructuredQuery => ({
    ...world.table("shop", "numbers"),
    stages: [
      {
        joins: [join(world, "o", "copy", "numbers", ["customer_id", "customer_id"])],
        fields: [col("label"), col("label", { join: "o" })],
      },
    ],
  });

  it("holds no place to combine while nobody reads it, and another's question is served at once", async () => {
    const { combining, memory } = world.server.services.pipeline;
    const query = withNames();
    const unread = await Promise.all(
      [0, 1].map(() =>
        rawRequest(world.server, world.clients.builder, runRoutes.downloadAdHoc, {
          body: { query, format: "csv" },
        }),
      ),
    );
    expect(unread.map((response) => response.status)).toEqual([200, 200]);
    // Both answers are combined and held as results are, and neither holds a place to combine.
    expect(combining.taken).toBe(0);
    expect(memory.held).toBeGreaterThan(0);
    expect(memory.held).toBeLessThanOrEqual(2 * 2_000_000);
    const answer = await runResult(world.clients.analyst, runRoutes.adHoc, {
      body: { query: { ...query, stages: [{ ...query.stages[0], limit: 10 }] } },
    });
    expect(answer.rowCount).toBe(10);
    expect(combining.waiting).toBe(0);
    // Read at last, each is the whole answer; then nothing is held.
    for (const response of unread) {
      const lines = (await response.text())
        .replace(/^\uFEFF/, "")
        .split("\r\n")
        .slice(0, -1);
      expect(lines).toHaveLength(5_001);
      expect(lines[1]).toBe(`1,${"1".padStart(80, "0")},Bo`);
    }
    for (let round = 0; round < 500 && memory.held > 0; round++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(memory.held).toBe(0);
  });

  it("is refused when its answer is larger than one result may hold, and says what to do", async () => {
    const { combining, memory } = world.server.services.pipeline;
    const response = await rawRequest(
      world.server,
      world.clients.builder,
      runRoutes.downloadAdHoc,
      {
        body: { query: sameCustomer(), format: "csv" },
      },
    );
    expect(response.status).toBe(422);
    const body = (await response.json()) as { error: { code: string; message: string } };
    expect(body.error).toEqual({
      code: "query-too-large",
      message:
        "This combined question's answer is larger than Novi holds of one answer to download it. Filter or summarize the question, or download each data source's part as a question of its own.",
    });
    expect(combining.taken).toBe(0);
    for (let round = 0; round < 500 && memory.held > 0; round++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(memory.held).toBe(0);
  });
});

describe("the memory one combining step may use", () => {
  let world: CombinedWorld;
  beforeAll(async () => {
    world = await buildCombinedWorld({
      numbers: 5_000,
      // 4,000 rows of text of 5,000 characters: 20 MB, within what one input may hold.
      shopSql: `CREATE TABLE wide (id INTEGER PRIMARY KEY, customer_id INTEGER, body TEXT);
        INSERT INTO wide
        WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 4000)
        SELECT i, i % 7 + 1, replace(hex(zeroblob(5000)), '00', 'x') || i FROM n`,
      runLimits: { combineMemoryBytes: 16 * 1024 * 1024 },
    });
  }, 120_000);
  afterAll(() => world?.stop());

  const OUT_OF_MEMORY =
    "Combining these data sources needs more memory than Novi gives one question. Filter or summarize the largest of them in a question of its own first, then combine that.";

  /** What is left of a refused run: places to combine, and result memory once its inputs end. */
  async function left() {
    const { memory, combining } = world.server.services.pipeline;
    for (let round = 0; round < 500 && memory.held > 0; round++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    return { combining: combining.taken + combining.waiting, memory: memory.held };
  }

  it.each([
    [
      "an input of wide text",
      (): StructuredQuery => ({
        ...world.table("shop", "wide"),
        stages: [
          {
            joins: [join(world, "c", "copy", "customers", ["customer_id", "id"])],
            fields: [col("id"), col("body"), col("name", { join: "c" })],
          },
        ],
      }),
    ],
    [
      "a join that multiplies rows",
      (): StructuredQuery => ({
        ...world.table("shop", "numbers"),
        stages: [
          {
            joins: [join(world, "o", "copy", "numbers", ["customer_id", "customer_id"])],
            breakouts: [
              { name: "mine", expr: col("label") },
              { name: "theirs", expr: col("label", { join: "o" }) },
            ],
            aggregations: [{ name: "n", expr: call("count", []) }],
          },
        ],
      }),
    ],
  ])("refuses %s past it in words a person can act on, and writes no file", async (_, query) => {
    const spill = joinPath(process.cwd(), ".tmp");
    const before = existsSync(spill);
    const error = await runError(world.clients.builder, runRoutes.adHoc, {
      body: { query: query() },
    });
    expect({ code: error.code, message: error.message }).toEqual({
      code: "query-too-large",
      message: OUT_OF_MEMORY,
    });
    expect(existsSync(spill)).toBe(before);
    expect(await left()).toEqual({ combining: 0, memory: 0 });
  });
});
