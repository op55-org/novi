import { tokenRoutes } from "@novi/core";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { rateLimits } from "../src/db/schema.ts";
import { makeToken, rawMcp, turnOnAgents } from "./support/agents.ts";
import { CLUSTER_DATABASE, type Cluster, type Person, startCluster } from "./support/cluster.ts";

/**
 * The person's limit on requests a minute, across their tokens, held by
 * two servers on one database: a person with several tokens, or one who
 * makes and revokes tokens in a loop, gets no more requests a minute than
 * their own limit, each token stopping at its own first; and requests that
 * arrive at once are counted one at a time, which only a PostgreSQL server
 * shows, since PGlite runs one statement after another.
 */

/** Requests a minute: low enough that a token alone cannot reach the person's. */
const LIMIT = { token: 10, person: 25 };

const PERSON_REFUSAL = "Too many requests with this person's tokens in a minute.";
const TOKEN_REFUSAL = "Too many requests with this token in a minute.";

describe(`a person's request limit on two servers, on ${CLUSTER_DATABASE}`, () => {
  let cluster: Cluster;

  beforeAll(async () => {
    cluster = await startCluster({ servers: 2, database: CLUSTER_DATABASE, statementLimit: 4 });
    await turnOnAgents(cluster.client(0, "admin"), { requestsPerMinute: LIMIT });
  });

  afterAll(() => cluster?.stop());

  /**
   * Sends `count` lists of tools with `secret`, one at a time, to each
   * server in turn; answers how many were answered, and each refusal's
   * words.
   */
  async function send(secret: string, count: number) {
    let answered = 0;
    const refusals: string[] = [];
    for (let index = 0; index < count; index++) {
      const novi = cluster.servers[index % 2]?.novi;
      if (!novi) throw new Error("The cluster has no such server.");
      const answer = await rawMcp(novi, {
        body: { jsonrpc: "2.0", id: index + 1, method: "tools/list" },
        headers: { authorization: `Bearer ${secret}`, "mcp-protocol-version": "2025-11-25" },
      });
      const text = await answer.text();
      if (answer.status === 200) answered++;
      else {
        expect(answer.status).toBe(429);
        refusals.push(text.split(" Wait")[0] ?? text);
      }
    }
    return { answered, refusals };
  }

  it("counts a person's requests across their tokens", async () => {
    const tokens = await Promise.all([1, 2, 3].map(() => makeToken(cluster.client(0, "emea"), [])));
    const sent = [];
    for (const token of tokens) sent.push(await send(token.secret, 15));
    // Each token stops at its own limit, and the third at what the person has left.
    expect(sent.map((each) => each.answered)).toEqual([
      LIMIT.token,
      LIMIT.token,
      LIMIT.person - 2 * LIMIT.token,
    ]);
    expect(sent[0]?.refusals).toEqual(Array(5).fill(TOKEN_REFUSAL));
    // A request the person's limit refuses stays counted on the token's.
    expect(sent[2]?.refusals).toEqual([
      ...Array(5).fill(PERSON_REFUSAL),
      ...Array(5).fill(TOKEN_REFUSAL),
    ]);
    // A new token of theirs is refused from its first request.
    const fresh = await makeToken(cluster.client(1, "emea"), []);
    expect(await send(fresh.secret, 3)).toEqual({
      answered: 0,
      refusals: Array(3).fill(PERSON_REFUSAL),
    });
  });

  it("answers exactly the token's limit of the requests that cross it at once", async () => {
    const { secret } = await makeToken(cluster.client(0, "analyst"), []);
    expect((await send(secret, 1)).answered).toBe(1);
    // The minute counted so far lasts until the test ends, however long the requests take.
    await cluster.db.update(rateLimits).set({ windowStart: sql`now() + interval '1 hour'` });
    // Each finds the limit not reached before any of the others is counted.
    const sent = await Promise.all(Array.from({ length: 4 * LIMIT.token }, () => send(secret, 1)));
    expect(sent.reduce((sum, each) => sum + each.answered, 0)).toBe(LIMIT.token - 1);
    expect(new Set(sent.flatMap((each) => each.refusals))).toEqual(new Set([TOKEN_REFUSAL]));
  });

  it("counts tokens made and revoked in a loop as the person's", async () => {
    const person: Person = "apac";
    let answered = 0;
    for (let round = 0; round < 5; round++) {
      const token = await makeToken(cluster.client(round % 2, person), []);
      answered += (await send(token.secret, LIMIT.token)).answered;
      await cluster.client(round % 2, person).ok(tokenRoutes.revoke, {
        params: { id: token.id },
      });
    }
    expect(answered).toBe(LIMIT.person);
  });
});
