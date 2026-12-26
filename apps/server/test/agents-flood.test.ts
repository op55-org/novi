import { AsyncLocalStorage } from "node:async_hooks";
import { meRoutes } from "@novi/core";
import { count, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agentUsage, auditEvents, rateLimits } from "../src/db/schema.ts";
import { makeToken, rawMcp, turnOnAgents } from "./support/agents.ts";
import { CLUSTER_DATABASES, type Cluster, startCluster } from "./support/cluster.ts";

/**
 * One token flooding the endpoint, as the security review did: tool calls
 * once its budget is spent, lists of tools, and batches, many at a time.
 * Past its requests a minute every request is refused before anything else
 * is done for it, on three reads and no write; a batch is refused whole; a
 * spent budget's refusals are recorded once; and other people are answered
 * meanwhile. On PGlite, where a server's statements are seen, and on
 * PostgreSQL.
 */

/** Requests a minute for the token, and its person, in these tests. */
const LIMIT = { token: 40, person: 80 };
const BUDGET = { calls: 5, statements: 10, rows: 1_000, bytes: 10_000_000, bytesRead: null };
/** Requests in the flood. */
const FLOOD = 480;

const call = (id: number) => ({
  jsonrpc: "2.0",
  id,
  method: "tools/call",
  params: { name: "list_data_sources", arguments: {} },
});
const list = (id: number) => ({ jsonrpc: "2.0", id, method: "tools/list" });

/** The table a statement reads first, or the statement where it does anything but read. */
const readsOf = (text: string) => /^select .*? from "(\w+)"/s.exec(text)?.[1] ?? text;

for (const kind of CLUSTER_DATABASES) {
  describe(`one token flooding the endpoint, on ${kind}`, () => {
    let cluster: Cluster;

    beforeAll(async () => {
      cluster = await startCluster({ servers: 1, database: kind, statementLimit: 4 });
      await turnOnAgents(cluster.client(0, "admin"), {
        requestsPerMinute: LIMIT,
        tokenBudget: BUDGET,
      });
    });

    afterAll(() => cluster?.stop());

    /** The rows the endpoint may write, by table. */
    const rows = async () => {
      const [audited] = await cluster.db
        .select({ n: count() })
        .from(auditEvents)
        .where(eq(auditEvents.action, "agent.call"));
      const [limits] = await cluster.db.select({ n: count() }).from(rateLimits);
      const usage = await cluster.db.select().from(agentUsage);
      return {
        audited: audited?.n ?? 0,
        limits: limits?.n ?? 0,
        calls: usage.reduce((sum, row) => sum + row.calls, 0),
      };
    };

    it("refuses past its limit before any work, counts nothing more, and answers others meanwhile", async () => {
      const token = await makeToken(cluster.client(0, "analyst"), []);
      const novi = cluster.servers[0]?.novi;
      if (!novi) throw new Error("The cluster has no server.");
      const send = (body: unknown) =>
        rawMcp(novi, {
          body,
          headers: {
            authorization: `Bearer ${token.secret}`,
            "mcp-protocol-version": "2025-11-25",
          },
        });

      // The budget's five calls, and a sixth that it refuses, recorded as the first refusal.
      const start = await rows();
      for (let id = 1; id <= BUDGET.calls + 1; id++) {
        const answer = await send(call(id));
        expect(answer.status).toBe(200);
        await answer.text();
      }
      const before = await rows();
      expect(before.audited - start.audited).toBe(BUDGET.calls + 1);
      // The minute counted so far lasts until the test ends, however long the flood takes.
      await cluster.db.update(rateLimits).set({ windowStart: sql`now() + interval '1 hour'` });

      // 16 at a time: single calls, single lists, and batches of 100 lists.
      const statuses = new Map<string, number>();
      const kinds = {
        call: () => call(1),
        list: () => list(1),
        batch: () => Array.from({ length: 100 }, (_, index) => list(index + 1)),
      };
      const names = Object.keys(kinds) as (keyof typeof kinds)[];
      let sent = 0;
      let answered = 0;
      let flooding = true;
      const worker = async () => {
        while (sent < FLOOD) {
          const name = names[sent % names.length] ?? "call";
          sent++;
          const answer = await send(kinds[name]());
          await answer.arrayBuffer();
          answered++;
          const key = `${name} ${answer.status}`;
          statuses.set(key, (statuses.get(key) ?? 0) + 1);
        }
      };
      const total = (status: number) =>
        names.reduce((sum, name) => sum + (statuses.get(`${name} ${status}`) ?? 0), 0);
      // Another person asks all the while, one request after another. How far the flood had come at
      // each of their answers, in its own answers and not in time, which a busy machine stretches.
      const cameAt: number[] = [];
      const watcher = (async () => {
        while (flooding) {
          await cluster.client(0, "admin").ok(meRoutes.get, {});
          cameAt.push(answered);
        }
      })();
      await Promise.all(Array.from({ length: 16 }, worker));
      flooding = false;
      await watcher;
      const after = await rows();

      // Counted: the six calls before, and the first requests of the flood up to the limit.
      const counted = LIMIT.token - (BUDGET.calls + 1);
      expect(total(429)).toBe(FLOOD - counted);
      // Of those counted, each batch is refused whole; the rest are answered.
      expect(total(200) + total(400)).toBe(counted);
      expect(statuses.get("batch 200")).toBeUndefined();
      expect(statuses.get("call 400") ?? 0).toBe(0);
      expect(statuses.get("list 400") ?? 0).toBe(0);
      // The spent budget's refusals: recorded once in its window, before; counted no further.
      expect(after.audited).toBe(before.audited);
      expect(after.calls).toBe(before.calls);
      // The token's and person's counters for the minute, and the note of the first refusal.
      expect(after.limits - before.limits).toBeLessThanOrEqual(3);
      // Others were answered during every quarter of the flood, not once it was over.
      const quarter = FLOOD / 4;
      const during = [0, 1, 2, 3].map(
        (n) => cameAt.filter((at) => at > n * quarter && at < (n + 1) * quarter).length,
      );
      expect(
        during.filter((answers) => answers === 0),
        `the others' answers in each quarter: ${during}`,
      ).toEqual([]);

      // What refusing one costs, of each kind: whether agents may connect is read, its token, and
      // the token's count, and that is all.
      // Its own statements alone: the server's heartbeats and other work of its own go on meanwhile.
      if (kind === "pglite") {
        const request = new AsyncLocalStorage<string[]>();
        cluster.servers[0]?.stage.hold((text) => {
          request.getStore()?.push(text);
          return false;
        });
        for (const name of names) {
          const statements: string[] = [];
          const answer = await request.run(statements, () => send(kinds[name]()));
          expect({ name, status: answer.status }).toEqual({ name, status: 429 });
          expect({ name, sent: statements.map(readsOf) }).toEqual({
            name,
            sent: ["settings", "access_tokens", "rate_limits"],
          });
        }
      }
    });
  });
}
