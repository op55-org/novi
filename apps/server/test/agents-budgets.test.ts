import type { Client } from "@modelcontextprotocol/client";
import { meRoutes } from "@novi/core";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { BUDGET_WINDOW_MS } from "../src/agents/budgets.ts";
import { agentUsage } from "../src/db/schema.ts";
import type { Clock } from "../src/platform/clock.ts";
import { connect, makeToken, structured, turnOnAgents } from "./support/agents.ts";
import { CLUSTER_DATABASES, type Cluster, type Person, startCluster } from "./support/cluster.ts";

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

/** Statements a day in the tests below: few, so calls at once would pass them if they could. */
const STATEMENTS = { token: 3, person: 5 };

for (const kind of CLUSTER_DATABASES) {
  describe(`a budget of statements on two servers on ${kind}`, () => {
    let cluster: Cluster;
    const opened: Client[] = [];

    beforeAll(async () => {
      cluster = await startCluster({ servers: 2, database: kind, statementLimit: 4, delayMs: 5 });
      const plenty = { calls: 1_000, rows: 1_000_000, bytes: 100_000_000, bytesRead: null };
      await turnOnAgents(cluster.client(0, "admin"), {
        results: "rows",
        tokenBudget: { ...plenty, statements: STATEMENTS.token },
        personBudget: { ...plenty, statements: STATEMENTS.person },
      });
    }, 120_000);

    afterAll(async () => {
      for (const client of opened) await client.close().catch(() => undefined);
      await cluster?.stop();
    });

    /** Clients of `person`'s new token on each server. */
    const clientsOf = async (person: Person) => {
      const token = await makeToken(cluster.client(0, person), ["data:read"]);
      const clients: Client[] = [];
      for (const server of [0, 1]) {
        const novi = cluster.servers[server]?.novi;
        if (!novi) throw new Error("The cluster has no such server.");
        const client = await connect(novi, token.secret, { name: `Agent on ${server}` });
        opened.push(client);
        clients.push(client);
      }
      return { token, clients };
    };

    /** `count` run_query calls at once, spread over `clients`; what each answered. */
    const runAtOnce = (clients: readonly Client[], count: number) =>
      Promise.all(
        Array.from({ length: count }, async (_, index) => {
          const client = clients[index % clients.length] as Client;
          const result = await client.callTool({
            name: "run_query",
            arguments: { query: cluster.byRegion() },
          });
          return { isError: result.isError === true, value: structured(result) };
        }),
      );

    const statementsOf = async (key: string) =>
      (
        await cluster.db
          .select({ statements: agentUsage.statements })
          .from(agentUsage)
          .where(eq(agentUsage.key, key))
      )[0]?.statements;

    it("runs no more statements than the token's budget holds, however many calls ask at once", async () => {
      const { token, clients } = await clientsOf("analyst");
      const received = cluster.source.received.length;
      const answers = await runAtOnce(clients, 60);
      expect(answers.filter((answer) => !answer.isError)).toHaveLength(STATEMENTS.token);
      for (const refused of answers.filter((answer) => answer.isError)) {
        expect(refused.value).toMatchObject({
          error: {
            code: "rate-limited",
            message: expect.stringMatching(
              /^This token's budget of queries for the day is spent\./,
            ),
          },
        });
      }
      expect(await statementsOf(`token:${token.id}`)).toBe(STATEMENTS.token);
      expect(cluster.source.received.length - received).toBeLessThanOrEqual(STATEMENTS.token);
    });

    it("runs no more statements than the person's budget holds, across their tokens", async () => {
      const tokens = [await clientsOf("emea"), await clientsOf("emea"), await clientsOf("emea")];
      const answers = await runAtOnce(
        tokens.flatMap((each) => each.clients),
        30,
      );
      expect(answers.filter((answer) => !answer.isError)).toHaveLength(STATEMENTS.person);
      for (const refused of answers.filter((answer) => answer.isError)) {
        expect(refused.value).toMatchObject({ error: { code: "rate-limited" } });
      }
      const me = await cluster.client(0, "emea").ok(meRoutes.get, {});
      expect(await statementsOf(`person:${me.user.id}`)).toBe(STATEMENTS.person);
    });
  });
}
