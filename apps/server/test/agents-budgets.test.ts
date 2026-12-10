import type { Client } from "@modelcontextprotocol/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { BUDGET_WINDOW_MS } from "../src/agents/budgets.ts";
import type { Clock } from "../src/platform/clock.ts";
import { connect, makeToken, structured, turnOnAgents } from "./support/agents.ts";
import { CLUSTER_DATABASES, type Cluster, startCluster } from "./support/cluster.ts";

/**
 * A day's budget held by two servers on one database: its last call is
 * passed once however many servers ask for it at the same moment, and its
 * day begins and ends on the database's clock, so a server whose own clock
 * is ahead or behind neither renews a budget early nor says when it renews
 * wrongly.
 */

const TOKEN_CALLS = 5;

for (const kind of CLUSTER_DATABASES) {
  describe(`a budget on two servers on ${kind}`, () => {
    let cluster: Cluster;
    const opened: Client[] = [];

    const on = async (server: number, secret: string) => {
      const novi = cluster.servers[server]?.novi;
      if (!novi) throw new Error("The cluster has no such server.");
      const client = await connect(novi, secret, { name: `Agent on ${server}` });
      opened.push(client);
      return client;
    };

    const listSources = async (client: Client) => {
      const result = await client.callTool({ name: "list_data_sources", arguments: {} });
      return { isError: result.isError === true, value: structured(result) };
    };

    beforeAll(async () => {
      cluster = await startCluster({ servers: 2, database: kind, statementLimit: 4, delayMs: 5 });
      await turnOnAgents(cluster.client(0, "admin"), {
        results: "rows",
        tokenBudget: {
          calls: TOKEN_CALLS,
          statements: 100,
          rows: 1_000_000,
          bytes: 100_000_000,
          bytesRead: null,
        },
        personBudget: {
          calls: 1_000,
          statements: 1_000,
          rows: 1_000_000,
          bytes: 100_000_000,
          bytesRead: null,
        },
      });
    }, 120_000);

    afterAll(async () => {
      for (const client of opened) await client.close().catch(() => undefined);
      await cluster?.stop();
    });

    it("passes its last call once, however many servers ask at the same moment", async () => {
      const token = await makeToken(cluster.client(0, "analyst"), []);
      const clients = [await on(0, token.secret), await on(1, token.secret)];
      const answers = await Promise.all(
        Array.from({ length: 4 * TOKEN_CALLS }, (_, index) =>
          listSources(clients[index % 2] as Client),
        ),
      );
      expect(answers.filter((answer) => !answer.isError)).toHaveLength(TOKEN_CALLS);
      for (const refused of answers.filter((answer) => answer.isError)) {
        expect(refused.value).toMatchObject({ error: { code: "rate-limited" } });
      }
    });

    it("begins and ends its day on the database's clock, whatever a server's own clock says", async () => {
      const token = await makeToken(cluster.client(0, "emea"), []);
      const [first, second] = [await on(0, token.secret), await on(1, token.secret)];
      for (let call = 0; call < TOKEN_CALLS; call++) {
        expect((await listSources(first)).isError).toBe(false);
      }
      // The second server's clock runs a day and an hour ahead of everyone else's.
      const services = cluster.servers[1]?.novi.services;
      if (!services) throw new Error("The cluster has no second server.");
      const own: Clock = services.clock;
      services.clock = { now: () => new Date(own.now().getTime() + BUDGET_WINDOW_MS + 3_600_000) };
      try {
        const refused = await listSources(second);
        expect(refused.value).toMatchObject({ error: { code: "rate-limited" } });
        const error = (refused.value as { error: { message: string; retryAfterSeconds: number } })
          .error;
        // Its day began moments ago on the database's clock: it renews in about a day.
        expect(error.retryAfterSeconds).toBeGreaterThan(BUDGET_WINDOW_MS / 1000 - 600);
        expect(error.retryAfterSeconds).toBeLessThanOrEqual(BUDGET_WINDOW_MS / 1000);
        expect(error.message).toMatch(/renews in 24 hours/);
      } finally {
        services.clock = own;
      }
      expect((await listSources(first)).isError).toBe(true);
    });
  });
}
