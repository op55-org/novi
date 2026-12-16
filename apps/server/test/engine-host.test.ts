import { call, col, publicLinkRoutes, type Query, questionRoutes, runRoutes } from "@novi/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildCombinedWorld, type CombinedWorld } from "./support/combined-world.ts";
import { expectEngineWait, killOn } from "./support/engine-host.ts";
import { NOTHING, nothingHeld } from "./support/held.ts";
import { createHolds } from "./support/holds.ts";
import { sharing } from "./support/public-links.ts";
import { rawRequest, runError, runResult } from "./support/sample-world.ts";

let world: CombinedWorld;
const holds = createHolds();
let people: string[];
beforeAll(async () => {
  world = await buildCombinedWorld({ holds });
  people = await Promise.all(
    [world.clients.admin, world.clients.analyst].map(async (client) => (await client.me()).user.id),
  );
}, 120_000);
afterAll(() => world?.stop());

const sql = (datasourceId: string, text: string): Query => ({
  version: 1,
  type: "native",
  language: "sql",
  datasourceId,
  text,
  tags: [],
});
const run = (query: Query) => runResult(world.clients.admin, runRoutes.adHoc, { body: { query } });
const failure = (query: Query) =>
  runError(world.clients.admin, runRoutes.adHoc, { body: { query } });
const restart = {
  code: "query-failed",
  message: expect.stringMatching(/engine was restarted.*Run the question again/),
};

async function free() {
  expect(await nothingHeld(world.server, people)).toEqual(NOTHING);
  for (const id of [world.ids.shop, world.ids.copy, world.ids.ledger]) {
    expect(world.server.services.pipeline.gate.running(`source:${id}`)).toBe(0);
  }
}

describe("losing an engine during a request", { timeout: 60_000 }, () => {
  it("reports an engine end during public review and keeps the unchanged SQL outputs", async () => {
    const { admin } = world.clients;
    await sharing(admin);
    const { id } = await admin.ok(questionRoutes.create, {
      body: {
        name: "Ledger balance",
        collectionId: world.ids.shared,
        query: sql(world.ids.ledger, "SELECT 3 AS units"),
      },
    });
    const request = { body: { kind: "question" as const, id } };
    const before = await admin.ok(publicLinkRoutes.preview, request);
    const error = await killOn("duckdb/engine.ts", 1, () =>
      admin.fails(publicLinkRoutes.preview, request, "query-failed"),
    );
    expect(error).toMatchObject(restart);
    await free();
    expect(await admin.ok(publicLinkRoutes.preview, request)).toEqual(before);
    await free();
  });

  it("reports an engine end during a saved question’s column check and runs the unchanged question again", async () => {
    const { admin } = world.clients;
    const { id } = await admin.ok(questionRoutes.create, {
      body: {
        name: "Doubles",
        collectionId: world.ids.shared,
        query: sql(world.ids.ledger, "SELECT 1 AS x, 2 AS x"),
      },
    });
    const result = await runResult(admin, runRoutes.question, { params: { id }, body: {} });
    const second = result.columns[1];
    if (!second) throw Error("Missing second output");
    expect(second.reportedName).toBe("x");
    const query: Query = {
      ...world.table("ledger", "accounts"),
      source: { type: "question", questionId: id },
      stages: [{ fields: [col(second.name)] }],
    };
    expect(await killOn("duckdb/engine.ts", 1, () => failure(query))).toMatchObject(restart);
    await free();
    expect((await run(query)).data).toEqual([[2]]);
    await free();
  });

  it.each([
    ["shop", "SELECT replace(hex(zeroblob(300000000)), '0', 'x')"],
    ["ledger", "SELECT CAST(repeat('x', 560000000) AS INTEGER)"],
  ] as const)(
    "contains a binding failure on %s while another person has a cursor open",
    async (source, text) => {
      const id = world.ids[source];
      const held = holds.hold({ at: "rows", text: /neighbour/ });
      const other = runResult(world.clients.analyst, runRoutes.adHoc, {
        body: { query: sql(world.ids.copy, "SELECT id AS neighbour FROM orders") },
      });
      try {
        await held.reached;
        expect(await failure(sql(id, text))).toMatchObject(restart);
        expect((await run(sql(id, "SELECT 1 AS one"))).rowCount).toBe(1);
      } finally {
        held.release();
        // A later case can ask the same question. Never leave it joined to this run.
        expect((await other).rowCount).toBe(7);
        await free();
      }
    },
  );

  it("ends a result with an error after a batch, releases everything and answers again", async () => {
    const query = sql(world.ids.ledger, "SELECT i FROM range(8000) t(i)");
    expect(await killOn("duckdb/engine.ts", 2, () => failure(query))).toMatchObject(restart);
    await free();
    expect((await run(query)).rowCount).toBe(8000);
    await free();
  });

  it("writes an engine's end to the log with its data source and never a statement", async () => {
    const before = world.server.logs.lines.length;
    const query = sql(world.ids.ledger, "SELECT i AS written_nowhere FROM range(8000) t(i)");
    expect(await killOn("duckdb/engine.ts", 2, () => failure(query))).toMatchObject(restart);
    const written = world.server.logs.lines
      .slice(before)
      .filter((line) => /engine process ended/.test(String(line.msg)));
    expect(written).toEqual([
      expect.objectContaining({
        level: "warn",
        datasourceId: world.ids.ledger,
        cause: "ended",
        code: null,
        signal: "SIGKILL",
        waiting: 1,
      }),
    ]);
    expect(JSON.stringify(world.server.logs.lines.slice(before))).not.toMatch(
      /written_nowhere|range\(8000\)/,
    );
    await free();
  });

  it("breaks a download after writing rows and frees its place for the next", async () => {
    const query = sql(
      world.ids.shop,
      "WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM c WHERE x<20000) SELECT x FROM c",
    );
    const download = () =>
      rawRequest(world.server, world.clients.admin, runRoutes.downloadAdHoc, {
        body: { query, format: "csv" },
      });
    await killOn("sqlite/engine.ts", 3, async () => {
      const file = await download();
      expect(file.status).toBe(200);
      await expect(file.text()).rejects.toMatchObject(restart);
    });
    await free();
    expect(await (await download()).text()).toContain("20000\r\n");
    await free();
  });

  it("says when a combined question ran out of time waiting for an input's engine", async () => {
    const { admin, analyst, builder } = world.clients;
    const accounts = world.table("ledgerCopy", "accounts");
    for (const client of [admin, analyst, builder]) {
      const error = await killOn("duckdb/engine.ts", 1, () =>
        runError(client, runRoutes.adHoc, { body: { query: accounts, fresh: true } }),
      );
      expect(error.code).toBe("query-failed");
    }
    const held = [admin, analyst].map((client, i) => {
      const hold = holds.hold({ at: "rows", text: new RegExp(`held_${i}`) });
      const query = sql(world.ids.ledgerCopy, `SELECT 1 AS held_${i}`);
      return { hold, answer: runResult(client, runRoutes.adHoc, { body: { query } }) };
    });
    try {
      await Promise.all(held.map(({ hold }) => hold.reached));
      await expectEngineWait(world.server, builder, {
        ...world.table("shop", "orders"),
        stages: [
          {
            joins: [
              {
                alias: "a",
                strategy: "left",
                source: world.joined("ledgerCopy", "accounts"),
                on: call("=", [col("customer_id"), col("customer_id", { join: "a" })]),
              },
            ],
            fields: [col("id"), col("tier", { join: "a" })],
          },
        ],
      });
    } finally {
      for (const { hold } of held) hold.release();
      await Promise.all(held.map(({ answer }) => answer));
    }
  });

  it("releases both inputs and the combining database when its cursor dies", async () => {
    const query: Query = {
      ...world.table("shop", "orders"),
      stages: [
        {
          joins: [
            {
              alias: "c",
              strategy: "left",
              source: world.joined("copy", "customers"),
              on: call("=", [col("customer_id"), col("id", { join: "c" })]),
            },
          ],
          aggregations: [{ name: "n", expr: call("count", []) }],
        },
      ],
    };
    expect(await killOn("duckdb/combining.ts", 1, () => failure(query))).toMatchObject(restart);
    expect(world.server.logs.lines).toContainEqual(
      expect.objectContaining({
        level: "warn",
        msg: "An engine process ended while combining data sources.",
        signal: "SIGKILL",
      }),
    );
    await free();
    expect(holds.seen.opened).toBe(holds.seen.closed);
    expect((await run(query)).rowCount).toBe(1);
    await free();
  });
});
