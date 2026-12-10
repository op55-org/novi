import type { Client } from "@modelcontextprotocol/client";
import { call, col, lit } from "@novi/core";
import { afterEach, describe, expect, it } from "vitest";
import { connect, makeToken, structured, turnOnAgents } from "./support/agents.ts";
import { CLUSTER_DATABASES, type Cluster, startCluster } from "./support/cluster.ts";
import { opening, waitFor } from "./support/cluster-runs.ts";

/**
 * Agents' runs in the pipeline several servers share: a run asked through
 * a token takes a place and a turn like any other, and one cut by its
 * server stopping tells the agent what it tells a page.
 */

let cluster: Cluster | null = null;
const opened: Client[] = [];
afterEach(async () => {
  for (const client of opened.splice(0)) await client.close().catch(() => undefined);
  await cluster?.stop();
  cluster = null;
});

const BUDGET = {
  calls: 1_000,
  statements: 1_000,
  rows: 100_000,
  bytes: 100_000_000,
  bytesRead: null,
};

/** A cluster with agents on, and a client on each server for one token of the analyst's. */
async function withAgents(options: {
  database: (typeof CLUSTER_DATABASES)[number];
  statementLimit: number;
}) {
  cluster = await startCluster({ servers: 2, delayMs: 20, ...options });
  const on = cluster;
  await turnOnAgents(on.client(0, "admin"), {
    results: "rows",
    tokenBudget: BUDGET,
    personBudget: BUDGET,
  });
  const token = await makeToken(on.client(0, "analyst"), ["data:read"]);
  const clients: Client[] = [];
  for (const server of on.servers) {
    const client = await connect(server.novi, token.secret, { name: "Agent" });
    opened.push(client);
    clients.push(client);
  }
  /** Orders by region, of one region each: a statement of its own for each `region`. */
  const runQuery = async (client: Client | undefined, region: string) => {
    const query = on.byRegion();
    const result = await (client as Client).callTool({
      name: "run_query",
      arguments: {
        query: {
          ...query,
          stages: [
            {
              ...query.stages[0],
              filters: [call("=", [col("region"), lit(region)])],
            },
          ],
        },
      },
    });
    return { isError: result.isError === true, value: structured(result) };
  };
  return { on, clients, runQuery };
}

for (const database of CLUSTER_DATABASES) {
  describe(`agents on two servers on ${database}`, () => {
    it("take a place and a turn like any run: the limit holds for runs through tokens", {
      timeout: 120_000,
    }, async () => {
      const LIMIT = 2;
      const { on, clients, runQuery } = await withAgents({ database, statementLimit: LIMIT });
      // Statements wait at the source until every call is waiting for one or for a place.
      const gate = opening();
      on.source.hold = () => gate.promise;
      const calls = Array.from({ length: 12 }, (_, index) =>
        runQuery(clients[index % 2], `region ${index}`),
      );
      await waitFor(() => on.source.running === LIMIT, 60_000);
      const runningThen = on.source.running;
      gate.open();
      const answers = await Promise.all(calls);
      expect(answers.filter((answer) => answer.isError).map((answer) => answer.value)).toEqual([]);
      expect(runningThen).toBe(LIMIT);
      expect(on.source.received).toHaveLength(12);
      expect(on.source.peak).toBeLessThanOrEqual(LIMIT);
    });

    it("hear from a run cut by its server stopping that it is restarting, and to run it again", {
      timeout: 60_000,
    }, async () => {
      const { on, clients, runQuery } = await withAgents({ database, statementLimit: 2 });
      const gate = opening();
      on.source.hold = () => gate.promise;
      const asked = runQuery(clients[0], "cut");
      await waitFor(() => on.source.running === 1);
      // The first step of stopping: what runs is cancelled.
      on.servers[0]?.novi.cancel();
      const answer = await asked;
      gate.open();
      expect(answer).toMatchObject({
        isError: true,
        value: {
          error: {
            code: "query-cancelled",
            message: "Novi's server is restarting, which stopped this query. Run it again.",
            retryAfterSeconds: 2,
          },
        },
      });
    });
  });
}
