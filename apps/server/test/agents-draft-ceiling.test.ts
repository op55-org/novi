import type { Client } from "@modelcontextprotocol/client";
import { draftRoutes, meRoutes, newId } from "@novi/core";
import { and, count, eq, isNull } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MAX_DRAFTS_WAITING } from "../src/agents/drafts.ts";
import { drafts } from "../src/db/schema.ts";
import { connect, makeToken, structured, turnOnAgents } from "./support/agents.ts";
import { CLUSTER_DATABASES, type Cluster, startCluster } from "./support/cluster.ts";

/**
 * A person has at most a hundred drafts they have not opened, across
 * their tokens and across servers: drafts saved at once on two servers do
 * not pass it, and opening one makes room for another.
 */

for (const kind of CLUSTER_DATABASES) {
  describe(`drafts waiting to be opened, on ${kind}`, () => {
    let cluster: Cluster;
    const agents: Client[] = [];

    beforeAll(async () => {
      cluster = await startCluster({ servers: 2, database: kind, statementLimit: 4 });
      await turnOnAgents(cluster.client(0, "admin"));
    }, 120_000);

    afterAll(async () => {
      for (const agent of agents) await agent.close();
      await cluster?.stop();
    });

    const waiting = async (userId: string) => {
      const [row] = await cluster.db
        .select({ n: count() })
        .from(drafts)
        .where(and(eq(drafts.userId, userId), isNull(drafts.openedAt)));
      return row?.n ?? 0;
    };

    it("stop at a hundred, though saved at once on two servers, and opening one makes room", async () => {
      const analyst = cluster.client(0, "analyst");
      const userId = (await analyst.ok(meRoutes.get, {})).user.id;
      // Two tokens of one person, one on each server.
      for (const server of [0, 1]) {
        const token = await makeToken(analyst, ["drafts:write"]);
        const novi = cluster.servers[server]?.novi;
        if (!novi) throw new Error("The cluster has too few servers.");
        agents.push(await connect(novi, token.secret));
      }
      // Five short of the ceiling, as earlier calls would have left them.
      const now = new Date();
      await cluster.db.insert(drafts).values(
        Array.from({ length: MAX_DRAFTS_WAITING - 5 }, () => ({
          id: newId(),
          userId,
          kind: "question" as const,
          document: { version: 1 },
          tool: "draft_question",
          createdAt: now,
          expiresAt: new Date(now.getTime() + 24 * 60 * 60_000),
        })),
      );

      const draft = (agent: Client | undefined, index: number) => {
        if (!agent) throw new Error("No agent.");
        return agent.callTool({
          name: "draft_question",
          arguments: { name: `At once ${index}`, query: cluster.byRegion() },
        });
      };
      const results = await Promise.all(
        Array.from({ length: 12 }, (_, index) => draft(agents[index % 2], index)),
      );
      const saved = results.filter((result) => !result.isError);
      const refused = results
        .filter((result) => result.isError)
        .map((result) => structured(result) as { error: { code: string; message: string } });
      expect(saved).toHaveLength(5);
      expect(refused).toHaveLength(7);
      for (const refusal of refused) {
        expect(refusal.error.code).toBe("conflict");
        expect(refusal.error.message).toMatch(
          /100 drafts they have not opened.*open or discard some.*account page in Novi \(http:\/\/[^)]*\/account\)/,
        );
      }
      expect(await waiting(userId)).toBe(MAX_DRAFTS_WAITING);

      // The person opens one: it no longer waits, and one more may be saved, and no more.
      const first = structured(saved[0] ?? { content: [] }) as { draft: { id: string } };
      await analyst.ok(draftRoutes.get, { params: { id: first.draft.id } });
      expect(await waiting(userId)).toBe(MAX_DRAFTS_WAITING - 1);
      expect((await draft(agents[1], 100)).isError).toBeFalsy();
      expect((await draft(agents[0], 101)).isError).toBe(true);
    });
  });
}
