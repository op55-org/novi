import type { Client } from "@modelcontextprotocol/client";
import { tokenRoutes } from "@novi/core";
import { and, eq, isNotNull } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agentUsage, auditEvents, queryExecutions } from "../src/db/schema.ts";
import {
  changeAgentSettings,
  connect,
  initializeMessage,
  makeToken,
  rawMcp,
  structured,
  turnOnAgents,
} from "./support/agents.ts";
import { CLUSTER_DATABASES, type Cluster, startCluster } from "./support/cluster.ts";

/**
 * Tokens and budgets across servers: a token made on one server works on
 * another and is refused on every one once revoked; budgets count every
 * server's calls together; turning agents off holds everywhere at once.
 * Each call is recorded with its token, client, and tool, and no log holds
 * a token's text, a statement's values, or a row.
 */

for (const kind of CLUSTER_DATABASES) {
  describe(`two servers on ${kind}`, () => {
    let cluster: Cluster;
    const opened: Client[] = [];

    /** A client connected to `server` with `secret`, closed after the suite. */
    const on = async (server: number, secret: string) => {
      const client = await connect(cluster.servers[server]?.novi ?? never(), secret, {
        name: `Agent on ${server}`,
      });
      opened.push(client);
      return client;
    };

    const callTool = async (client: Client, name: string, args: Record<string, unknown> = {}) => {
      const result = await client.callTool({ name, arguments: args });
      return { isError: result.isError === true, value: structured(result) };
    };

    beforeAll(async () => {
      cluster = await startCluster({ servers: 2, database: kind, statementLimit: 4, delayMs: 5 });
      await turnOnAgents(cluster.client(0, "admin"), {
        results: "rows",
        tokenBudget: { calls: 4, statements: 2, rows: 1_000, bytes: 10_000_000, bytesRead: null },
        personBudget: { calls: 6, statements: 3, rows: 1_000, bytes: 10_000_000, bytesRead: null },
      });
    }, 120_000);

    afterAll(async () => {
      for (const client of opened) await client.close().catch(() => undefined);
      await cluster?.stop();
    });

    it("counts a token's calls on every server together", async () => {
      const token = await makeToken(cluster.client(0, "analyst"), []);
      const [first, second] = [await on(0, token.secret), await on(1, token.secret)];
      for (const client of [first, second, first, second]) {
        expect((await callTool(client, "list_data_sources")).isError).toBe(false);
      }
      const refused = await callTool(second, "list_data_sources");
      expect(refused).toMatchObject({
        isError: true,
        value: { error: { code: "rate-limited", retryAfterSeconds: expect.any(Number) } },
      });
      expect((refused.value as { error: { message: string } }).error.message).toMatch(
        /token's budget of tool calls/,
      );
    });

    it("counts a person's tokens together", async () => {
      // The analyst's first token's four calls counted for them too (its refused fifth counted
      // against the token alone): two more are left them, on any token.
      const token = await makeToken(cluster.client(1, "analyst"), []);
      const client = await on(1, token.secret);
      for (let call = 0; call < 2; call++) {
        expect((await callTool(client, "list_data_sources")).isError).toBe(false);
      }
      const refused = await callTool(client, "list_data_sources");
      expect(refused.value).toMatchObject({ error: { code: "rate-limited" } });
      expect((refused.value as { error: { message: string } }).error.message).toMatch(
        /Your budget of tool calls/,
      );
    });

    it("refuses a statement past the budget before it reaches the data source", async () => {
      const token = await makeToken(cluster.client(0, "emea"), ["data:read"]);
      const [first, second] = [await on(0, token.secret), await on(1, token.secret)];
      expect((await callTool(first, "run_query", { query: cluster.byRegion() })).isError).toBe(
        false,
      );
      expect((await callTool(second, "run_query", { query: cluster.byRegion() })).isError).toBe(
        false,
      );
      const received = cluster.source.received.length;
      const refused = await callTool(first, "run_query", { query: cluster.byRegion() });
      expect(refused.value).toMatchObject({ error: { code: "rate-limited" } });
      expect(cluster.source.received.length).toBe(received);
      // Metadata is still theirs.
      expect((await callTool(second, "list_data_sources")).isError).toBe(false);
    });

    it("renews a budget when its day is over", async () => {
      const token = await makeToken(cluster.client(0, "apac"), []);
      const client = await on(0, token.secret);
      for (let call = 0; call < 4; call++) await callTool(client, "list_data_sources");
      expect((await callTool(client, "list_data_sources")).isError).toBe(true);
      await cluster.db
        .update(agentUsage)
        .set({ windowStart: new Date(Date.now() - 25 * 60 * 60_000) })
        .where(eq(agentUsage.key, `token:${token.id}`));
      expect((await callTool(client, "list_data_sources")).isError).toBe(false);
    });

    it("records each call with its token, client, and tool, and each statement too", async () => {
      const events = await cluster.db
        .select()
        .from(auditEvents)
        .where(and(eq(auditEvents.action, "agent.call"), isNotNull(auditEvents.agentTokenId)));
      expect(events.length).toBeGreaterThan(0);
      expect(events.some((event) => event.agentTool === "run_query")).toBe(true);
      expect(events.every((event) => event.agentClient?.startsWith("Agent on ") ?? false)).toBe(
        true,
      );
      const executions = await cluster.db
        .select()
        .from(queryExecutions)
        .where(isNotNull(queryExecutions.agentTokenId));
      expect(executions.length).toBeGreaterThanOrEqual(2);
      expect(executions.every((execution) => execution.agentTool === "run_query")).toBe(true);
    });

    it("refuses a token revoked on another server at its next request", async () => {
      const token = await makeToken(cluster.client(0, "admin"), []);
      const client = await on(1, token.secret);
      expect((await callTool(client, "find_content", { words: "x" })).isError).toBe(false);
      await cluster.client(0, "admin").ok(tokenRoutes.revoke, { params: { id: token.id } });
      const response = await rawMcp(cluster.servers[1]?.novi ?? never(), {
        body: initializeMessage(),
        headers: { authorization: `Bearer ${token.secret}` },
      });
      expect(response.status).toBe(401);
    });

    it("turns off on every server at once", async () => {
      const token = await makeToken(cluster.client(0, "admin"), []);
      await changeAgentSettings(cluster.client(0, "admin"), { enabled: false });
      try {
        const response = await rawMcp(cluster.servers[1]?.novi ?? never(), {
          body: initializeMessage(),
          headers: { authorization: `Bearer ${token.secret}` },
        });
        expect(response.status).toBe(404);
      } finally {
        await changeAgentSettings(cluster.client(0, "admin"), { enabled: true });
      }
    });

    it("logs no token text, statement values, or rows", () => {
      for (const server of cluster.servers) {
        const text = JSON.stringify(server.logs.lines);
        expect(text).not.toMatch(/novi_pat_/);
        expect(text).not.toContain("EMEA");
      }
    });
  });
}

function never(): never {
  throw new Error("The cluster has no such server.");
}
