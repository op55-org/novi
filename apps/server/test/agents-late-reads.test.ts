import type { Client } from "@modelcontextprotocol/client";
import type { Driver, RunRead } from "@novi/connectors";
import { call, datasourceRoutes } from "@novi/core";
import { postgres } from "@novi/sql";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { agentUsage, queryExecutions } from "../src/db/schema.ts";
import { connect, makeToken, turnOnAgents } from "./support/agents.ts";
import { countingState, createCountingDriver } from "./support/counting-driver.ts";
import { createTestServer, type TestClient, type TestServer } from "./support/server.ts";

/**
 * What an agent's call is charged for what its statement read, by a data
 * source that bills by it and says it when it can: with the rows, only
 * after the call ended, or in parts.
 */

const state = countingState(5);
/** What the last statement's reader is told what it read by. */
let report: (read: RunRead) => void = () => undefined;
/** Called as each statement starts. */
let starting: () => void = () => undefined;

function meteredDriver(): Driver {
  const plain = createCountingDriver(state, "metered");
  return {
    ...plain,
    capabilities: { ...plain.capabilities, billsByRead: true },
    async connect(config, context) {
      const connection = await plain.connect(config, context);
      return {
        ...connection,
        run(request, options) {
          report = (read) => options.reportRead?.(read);
          starting();
          return connection.run(request, options);
        },
      };
    },
  };
}

const billed = (billedBytes: number, final = true): RunRead => ({
  rows: null,
  bytes: 1,
  billedBytes,
  final,
});

let server: TestServer;
let admin: TestClient;
let client: Client;
let tokenId: string;
let datasourceId: string;
let asked = 0;

beforeAll(async () => {
  server = await createTestServer({ engines: [{ driver: meteredDriver(), dialect: postgres }] });
  admin = await server.setupAdmin();
  const created = await admin.ok(datasourceRoutes.create, {
    body: {
      name: "Warehouse",
      engine: "metered",
      settings: { host: "warehouse" },
      access: "query",
      profiling: false,
    },
  });
  datasourceId = created.id;
  await server.services.jobs.runDue();
  await turnOnAgents(admin, { results: "rows" });
});

beforeEach(async () => {
  starting = () => undefined;
  state.fails = undefined;
  const token = await makeToken(admin, ["data:read"]);
  tokenId = token.id;
  client = await connect(server, token.secret);
});

afterAll(async () => {
  await server?.stop();
});

/** Asks a question the cache has not answered. */
const ask = () =>
  client.callTool({
    name: "run_query",
    arguments: {
      query: {
        type: "structured",
        version: 1,
        datasourceId,
        source: { type: "table", schema: "public", table: "orders" },
        stages: [{ aggregations: [{ name: "count", expr: call("count", []) }], limit: ++asked }],
      },
    },
  });

const charged = async () => {
  const [row] = await server.services.db
    .select({ bytesRead: agentUsage.bytesRead })
    .from(agentUsage)
    .where(eq(agentUsage.key, `token:${tokenId}`));
  return row?.bytesRead ?? 0;
};

async function until(check: () => Promise<boolean>): Promise<void> {
  for (let waited = 0; !(await check()); waited += 20) {
    if (waited > 5000) throw new Error("It did not come about in time.");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

describe("what an agent's call is charged for what it read", () => {
  it("is what its data source billed, said with the rows", async () => {
    starting = () => report(billed(5000));
    expect((await ask()).isError).not.toBe(true);
    expect(await charged()).toBe(5000);
  });

  it("is added once where it is said only after the call ended", async () => {
    expect((await ask()).isError).not.toBe(true);
    expect(await charged()).toBe(0);
    report(billed(7000));
    await until(async () => (await charged()) > 0);
    // Said again, it is no more.
    report(billed(7000));
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(await charged()).toBe(7000);
    const [run] = await server.services.db
      .select()
      .from(queryExecutions)
      .where(eq(queryExecutions.bytesBilled, 7000));
    expect(run).toMatchObject({ readFinal: true });
  });

  it("is what a later account adds to an earlier one", async () => {
    starting = () => report(billed(1000, false));
    await ask();
    expect(await charged()).toBe(1000);
    report(billed(9000));
    await until(async () => (await charged()) > 1000);
    expect(await charged()).toBe(9000);
  });

  it("is added for a statement that failed, too", async () => {
    state.fails = () => new Error("The engine failed.");
    expect((await ask()).isError).toBe(true);
    expect(await charged()).toBe(0);
    report(billed(3000));
    await until(async () => (await charged()) > 0);
    expect(await charged()).toBe(3000);
  });
});
