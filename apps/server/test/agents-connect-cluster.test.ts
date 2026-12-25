import {
  type AgentScope,
  agentAppAdminRoutes,
  authRoutes,
  connectRoutes,
  newId,
  tokenRoutes,
} from "@novi/core";
import { and, eq, isNull } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  MAX_UNUSED_REGISTRATIONS,
  pruneApps,
  UNUSED_APP_MS,
} from "../src/agents/authorization/apps.ts";
import { accessTokens, agentClients, agentCodes, auditEvents } from "../src/db/schema.ts";
import { changeAgentSettings, turnOnAgents } from "./support/agents.ts";
import {
  allow,
  allowing,
  askedOf,
  CALLBACK,
  type Connected,
  codeFor,
  connectApp,
  connectedBy,
  endpointAnswers,
  pageRequest,
  refresh,
  refusal,
  register,
  registerApp,
  requestOf,
  SITE,
  trade,
  ways,
} from "./support/app-client.ts";
import { CLUSTER_DATABASES, type Cluster, type Person, startCluster } from "./support/cluster.ts";
import { testSession, watch } from "./support/postgres.ts";
import { TestClient } from "./support/server.ts";

/**
 * Connecting an app where several servers share one database: each step may
 * reach another server, a code is traded once whatever servers two trades
 * reach, two uses of a refresh token never leave two that live, and what
 * ends a connection on one ends it on every one, whatever another is in the
 * middle of. First as it comes, many at once; then on PGlite with one
 * server's statement held while another does the rest.
 */

const SERVERS = 3;
const ROUNDS = 8;

let cluster: Cluster;
const novi = (index: number) => {
  const server = cluster.servers[index % cluster.servers.length];
  if (!server) throw new Error("There is no such server.");
  return server.novi;
};
const started = (database: (typeof CLUSTER_DATABASES)[number], servers: number) =>
  startCluster({
    servers,
    database,
    env: { NOVI_SITE_URL: SITE },
    statementLimit: 4,
    delayMs: 5,
  });

/** How many connections of an app still stand, by their rows. */
const standing = (clientId: string) =>
  cluster.db.$count(
    accessTokens,
    and(eq(accessTokens.clientId, clientId), isNull(accessTokens.revokedAt)),
  );
const made = (clientId: string) =>
  cluster.db.$count(accessTokens, eq(accessTokens.clientId, clientId));

/** Each answer's status, with the protocol's error where it is one. */
const said = async (response: Response) => (response.status === 200 ? "200" : refusal(response));

/** A session of `email` begun now on server `index`. */
async function signedIn(index: number, email: string): Promise<TestClient> {
  const client = new TestClient(novi(index), { origin: SITE });
  await client.ok(authRoutes.signIn, { body: { email, password: "a good password" } });
  return client;
}

for (const kind of CLUSTER_DATABASES) {
  describe(`${SERVERS} servers on ${kind}`, () => {
    beforeAll(async () => {
      cluster = await started(kind, SERVERS);
      await turnOnAgents(cluster.client(0, "admin"));
    }, 120_000);
    afterAll(async () => {
      await cluster?.stop();
    });

    it("take each step of one flow, whichever it reaches", async () => {
      const clientId = await registerApp(novi(0));
      const { query, verifier } = requestOf(clientId);
      const { ticket } = await askedOf(novi(1), cluster.client(1, "analyst"), query);
      const back = await allow(cluster.client(2, "analyst"), ticket);
      const code = back.searchParams.get("code") ?? "";
      const held = await connectedBy(clientId, await trade(novi(0), { clientId, code, verifier }));
      expect(await endpointAnswers(novi(1), held.access)).toBe(200);
      const next = await connectedBy(clientId, await refresh(novi(2), held));
      // The access token before it ends on every server, not when it would have run out.
      expect(await endpointAnswers(novi(0), held.access)).toBe(401);
      expect(await endpointAnswers(novi(0), next.access)).toBe(200);
      const [token] = (await cluster.client(0, "analyst").ok(tokenRoutes.list, {})).tokens;
      await cluster
        .client(1, "analyst")
        .ok(tokenRoutes.revoke, { params: { id: token?.id ?? "" } });
      expect(await endpointAnswers(novi(2), next.access)).toBe(401);
      expect(await said(await refresh(novi(0), next))).toBe("400 invalid_grant");
    });

    it("trade one code once, however many ask at once, and its other uses end it", async () => {
      const coded = await codeFor(
        novi(0),
        cluster.client(0, "analyst"),
        await registerApp(novi(0)),
      );
      const responses = await Promise.all(
        Array.from({ length: ROUNDS }, (_, at) => trade(novi(at), coded)),
      );
      const [won, ...others] = responses.filter((response) => response.status === 200);
      expect(others).toEqual([]);
      const held = await connectedBy(coded.clientId, won ?? new Response(null, { status: 500 }));
      for (const response of responses.filter((each) => each !== won)) {
        expect(await said(response)).toBe("400 invalid_grant");
      }
      expect(await made(coded.clientId)).toBe(1);
      expect(await standing(coded.clientId)).toBe(0);
      for (let at = 0; at < SERVERS; at++) {
        expect(await endpointAnswers(novi(at), held.access)).toBe(401);
      }
    });

    it("trade one refresh token once, however many ask at once, and leave none that lives", async () => {
      const held = await connectApp(novi(0), cluster.client(0, "analyst"));
      const responses = await Promise.all(
        Array.from({ length: ROUNDS }, (_, at) => refresh(novi(at), held)),
      );
      const [won, ...others] = responses.filter((response) => response.status === 200);
      expect(others).toEqual([]);
      const next = await connectedBy(held.clientId, won ?? new Response(null, { status: 500 }));
      expect(await standing(held.clientId)).toBe(0);
      expect(await made(held.clientId)).toBe(1);
      for (const each of [held, next]) {
        expect(await endpointAnswers(novi(1), each.access)).toBe(401);
        expect(await said(await refresh(novi(2), each))).toBe("400 invalid_grant");
      }
    });

    it("end a connection when a refresh token used on one comes back on another", async () => {
      const held = await connectApp(novi(0), cluster.client(0, "analyst"));
      const next = await connectedBy(held.clientId, await refresh(novi(0), held));
      expect(await endpointAnswers(novi(2), next.access)).toBe(200);
      expect(await said(await refresh(novi(1), held))).toBe("400 invalid_grant");
      expect(await endpointAnswers(novi(2), next.access)).toBe(401);
      expect(await said(await refresh(novi(0), next))).toBe("400 invalid_grant");
    });

    it("keep one answer to one question, given on each at once", async () => {
      const clientId = await registerApp(novi(0));
      const { ticket } = await askedOf(
        novi(0),
        cluster.client(0, "analyst"),
        requestOf(clientId).query,
      );
      const statuses = await Promise.all(
        Array.from({ length: SERVERS }, async (_, at) => {
          const person = cluster.client(at, "analyst");
          const body = { ticket, allow: allowing(person) };
          return (await person.call(connectRoutes.answer, { body })).status;
        }),
      );
      expect(statuses.sort()).toEqual([200, 409, 409]);
      expect(await cluster.db.$count(agentCodes, eq(agentCodes.clientId, clientId))).toBe(1);
    });

    it("leave an app one connection when its person allows it in a tab on each at once", async () => {
      const clientId = await registerApp(novi(0));
      const at = Array.from({ length: SERVERS }, (_, index) => index);
      let held: Connected | null = null;
      for (let round = 0; round < ROUNDS; round++) {
        // The first round finds nothing connected, and each after it what the one before left.
        const tabs = await Promise.all(
          at.map(async (index) => {
            const person = cluster.client(index, "analyst");
            const { query, verifier } = requestOf(clientId);
            const { ticket, connected } = await askedOf(novi(index), person, query);
            expect(connected === null).toBe(held === null);
            return { person, ticket, verifier };
          }),
        );
        // Each tab's app trades the moment it is allowed, so an answer may find a connection
        // its page did not show: that one is told to look again.
        const traded = await Promise.all(
          tabs.map(async ({ person, ticket, verifier }, index) => {
            const body = { ticket, allow: allowing(person) };
            const answer = await person.call(connectRoutes.answer, { body });
            if (answer.status !== 200) return answer.status;
            const { location } = answer.body as { location: string };
            const code = new URL(location).searchParams.get("code") ?? "";
            return trade(novi(index), { clientId, code, verifier });
          }),
        );
        expect(await standing(clientId)).toBe(1);
        const next: Connected[] = [];
        for (const each of traded) {
          if (typeof each === "number") expect(each).toBe(409);
          else if (each.status === 200) next.push(await connectedBy(clientId, each));
          else expect(await said(each)).toBe("400 invalid_grant");
        }
        expect(next).toHaveLength(1);
        for (const index of at) {
          expect(await endpointAnswers(novi(index), next[0]?.access ?? "")).toBe(200);
          if (held) expect(await endpointAnswers(novi(index), held.access)).toBe(401);
        }
        if (held) expect(await said(await refresh(novi(round), held))).toBe("400 invalid_grant");
        held = next[0] ?? null;
      }
    });

    it("leave nothing of an earlier connection its app refreshes as its person allows it anew", async () => {
      let held = await connectApp(novi(0), cluster.client(0, "analyst"));
      const { clientId } = held;
      for (let round = 0; round < ROUNDS; round++) {
        const person = cluster.client(round % SERVERS, "analyst");
        const { query, verifier } = requestOf(clientId);
        const { ticket } = await askedOf(novi(round), person, query);
        const [refreshed, back] = await Promise.all([
          refresh(novi(round + 1), held),
          allow(person, ticket),
        ]);
        expect(await standing(clientId)).toBe(0);
        expect(await endpointAnswers(novi(round), held.access)).toBe(401);
        if (refreshed.status === 200) {
          const late = await connectedBy(clientId, refreshed);
          expect(await endpointAnswers(novi(round), late.access)).toBe(401);
          expect(await said(await refresh(novi(round), late))).toBe("400 invalid_grant");
        } else {
          expect(await said(refreshed)).toBe("400 invalid_grant");
        }
        const code = back.searchParams.get("code") ?? "";
        held = await connectedBy(clientId, await trade(novi(round), { clientId, code, verifier }));
      }
      expect(await standing(clientId)).toBe(1);
    });

    it("leave nothing that works when a person signs out everywhere as a code is traded", async () => {
      const clientId = await registerApp(novi(0));
      for (let round = 0; round < ROUNDS; round++) {
        const emea = await signedIn(round, "emea@example.com");
        const coded = await codeFor(novi(round), emea, clientId);
        const [traded] = await Promise.all([
          trade(novi(round + 1), coded),
          emea.ok(authRoutes.signOutEverywhere, { body: {} }),
        ]);
        expect(["200", "400 invalid_grant"]).toContain(await said(traded.clone()));
        expect(await standing(clientId)).toBe(0);
        if (traded.status === 200) {
          const held = await connectedBy(clientId, traded);
          expect(await endpointAnswers(novi(round), held.access)).toBe(401);
        }
      }
    });

    // On PGlite a transaction keeps every other out, so nothing comes in the middle of one.
    it.runIf(kind === "postgres")(
      "leave no code to trade when a person signs out everywhere as they allow an app",
      async () => {
        const session = await testSession(cluster.url ?? "");
        try {
          const clientId = await registerApp(novi(0));
          const elsewhere = await signedIn(1, "emea@example.com");
          const emea = await signedIn(0, "emea@example.com");
          const { query, verifier } = requestOf(clientId);
          const { ticket } = await askedOf(novi(0), emea, query);
          // Their answer waits for the app's row, held here, before its code is written.
          await session.query("begin");
          await session.query("select 1 from agent_clients where id = $1 for update", [clientId]);
          const allowed = watch(allow(emea, ticket));
          expect(await session.settledOrWaiting(allowed.settled, 1)).toBe(false);
          const out = watch(elsewhere.ok(authRoutes.signOutEverywhere, { body: {} }));
          await session.settledOrWaiting(out.settled, 2);
          await session.query("commit");
          const code = (await allowed.promise).searchParams.get("code") ?? "";
          expect(code).not.toBe("");
          await out.promise;
          // Back again, so nothing but the code itself is in the way.
          await signedIn(1, "emea@example.com");
          const traded = await trade(novi(1), { clientId, code, verifier });
          expect(await said(traded)).toBe("400 invalid_grant");
          expect(await made(clientId)).toBe(0);
        } finally {
          await session.end();
        }
      },
    );

    it.runIf(kind === "postgres")(
      "keep an app someone is allowing as those nobody uses are deleted",
      async () => {
        const session = await testSession(cluster.url ?? "");
        try {
          const clientId = await registerApp(novi(0));
          await cluster.db
            .update(agentClients)
            .set({ createdAt: new Date(Date.now() - 2 * UNUSED_APP_MS) })
            .where(eq(agentClients.id, clientId));
          const person = cluster.client(0, "analyst");
          const { query, verifier } = requestOf(clientId);
          const { ticket } = await askedOf(novi(0), person, query);
          // Their answer has found the app, and waits to write its code.
          await session.query("begin");
          await session.query("lock table agent_codes in share mode");
          const allowed = watch(allow(person, ticket));
          expect(await session.settledOrWaiting(allowed.settled, 1)).toBe(false);
          const pruning = watch(pruneApps(novi(1).services));
          await session.settledOrWaiting(pruning.settled, 2);
          await session.query("commit");
          await pruning.promise;
          const code = (await allowed.promise).searchParams.get("code") ?? "";
          expect(await said(await trade(novi(1), { clientId, code, verifier }))).toBe("200");
        } finally {
          await session.end();
        }
      },
    );

    it("leave a connection ended when it is refreshed as its person ends it", async () => {
      const clientId = await registerApp(novi(0));
      const apac = cluster.client(0, "apac");
      for (let round = 0; round < ROUNDS; round++) {
        const held = await connectApp(novi(round), apac, { clientId });
        const [token] = (await apac.ok(tokenRoutes.list, {})).tokens;
        const [refreshed] = await Promise.all([
          refresh(novi(round + 1), held),
          apac.ok(tokenRoutes.revoke, { params: { id: token?.id ?? "" } }),
        ]);
        expect(["200", "400 invalid_grant"]).toContain(await said(refreshed.clone()));
        expect(await standing(clientId)).toBe(0);
      }
    });

    it("leave nothing of an app removed as someone allows it", async () => {
      const admin = cluster.client(0, "admin");
      for (let round = 0; round < ROUNDS; round++) {
        const { app } = await admin.ok(agentAppAdminRoutes.create, {
          body: { name: "Brief", addresses: [CALLBACK], secret: false },
        });
        const person = cluster.client((round + 1) % SERVERS, "analyst");
        const { ticket } = await askedOf(novi(round), person, requestOf(app.id).query);
        const [answered] = await Promise.all([
          person.call(connectRoutes.answer, { body: { ticket, allow: allowing(person) } }),
          admin.ok(agentAppAdminRoutes.remove, { params: { id: app.id } }),
        ]);
        expect([200, 404]).toContain(answered.status);
        expect(await cluster.db.$count(agentCodes, eq(agentCodes.clientId, app.id))).toBe(0);
      }
    });

    it("count the apps strangers register together", async () => {
      const room = 5;
      await cluster.db.delete(agentClients).where(eq(agentClients.kind, "dynamic"));
      const now = new Date();
      await cluster.db.insert(agentClients).values(
        Array.from({ length: MAX_UNUSED_REGISTRATIONS - room }, () => ({
          id: newId(),
          kind: "dynamic" as const,
          name: "Stranger",
          redirectUris: [CALLBACK],
          refreshes: false,
          createdAt: now,
        })),
      );
      const statuses = await Promise.all(
        Array.from({ length: room * SERVERS }, async (_, at) => (await register(novi(at))).status),
      );
      expect(statuses.filter((status) => status === 201)).toHaveLength(room);
      expect(statuses.filter((status) => status === 503)).toHaveLength(room * (SERVERS - 1));
      await cluster.db.delete(agentClients).where(eq(agentClients.kind, "dynamic"));
    });

    it("refuse on every one what an administrator turned off on one", async () => {
      const held = await connectApp(novi(0), cluster.client(0, "analyst"));
      const admin = cluster.client(0, "admin");
      await changeAgentSettings(admin, ways(true, false));
      for (let at = 0; at < SERVERS; at++) {
        expect(await endpointAnswers(novi(at), held.access)).toBe(401);
        expect((await register(novi(at))).status).toBe(404);
        expect(await said(await refresh(novi(at), held))).toBe("401 invalid_client");
      }
      await changeAgentSettings(admin, ways(true, true));
      expect(await endpointAnswers(novi(2), held.access)).toBe(200);
    });
  });
}

describe("two servers on PGlite, one held in the middle", () => {
  beforeAll(async () => {
    cluster = await started("pglite", 2);
    await turnOnAgents(cluster.client(0, "admin"));
  }, 120_000);
  afterAll(async () => {
    await cluster?.stop();
  });

  /** Holds the next transaction server 0 begins in one of the authorization server's files. */
  const heldAt = (file: "codes.ts" | "connect.ts") =>
    stageOf(0).hold(
      (text, where) => text === "begin" && where.includes(`agents/authorization/${file}`),
    );
  /** Holds server 0's statement that replaces a refresh token. */
  const heldRotation = () =>
    stageOf(0).hold((text) => /^update "access_tokens" set .*"refresh_hash" = /i.test(text));
  const stageOf = (index: number) => {
    const server = cluster.servers[index];
    if (!server) throw new Error("There is no such server.");
    return server.stage;
  };
  const connection = (person: Person, scopes: AgentScope[] = []) =>
    connectApp(novi(1), cluster.client(1, person), { choices: { scopes } });
  /** Why a connection's token was revoked, each time it was. */
  const endings = async (clientId: string) => {
    const [row] = await cluster.db
      .select({ id: accessTokens.id })
      .from(accessTokens)
      .where(eq(accessTokens.clientId, clientId));
    return cluster.db
      .select({ by: auditEvents.actorType, details: auditEvents.details })
      .from(auditEvents)
      .where(and(eq(auditEvents.entityId, row?.id ?? ""), eq(auditEvents.action, "token.revoke")));
  };

  it("gives a code found unused to one alone, and ends it for the other's use", async () => {
    const coded = await codeFor(novi(1), cluster.client(1, "analyst"), await registerApp(novi(1)));
    const held = heldAt("codes.ts");
    const late = trade(novi(0), coded);
    await held.reached;
    const first = await connectedBy(coded.clientId, await trade(novi(1), coded));
    expect(await endpointAnswers(novi(1), first.access)).toBe(200);
    held.release();
    expect(await said(await late)).toBe("400 invalid_grant");
    expect(await made(coded.clientId)).toBe(1);
    expect(await endpointAnswers(novi(1), first.access)).toBe(401);
    expect(await endings(coded.clientId)).toMatchObject([
      { by: "system", details: { reused: "code" } },
    ]);
  });

  it("replaces a refresh token found current once, and ends both for the second", async () => {
    const connected = await connection("analyst");
    const held = heldRotation();
    const late = refresh(novi(0), connected);
    await held.reached;
    const first = await connectedBy(connected.clientId, await refresh(novi(1), connected));
    held.release();
    expect(await said(await late)).toBe("400 invalid_grant");
    expect(await standing(connected.clientId)).toBe(0);
    expect(await endpointAnswers(novi(1), first.access)).toBe(401);
    expect(await said(await refresh(novi(1), first))).toBe("400 invalid_grant");
    expect(await endings(connected.clientId)).toMatchObject([
      { by: "system", details: { reused: "refresh-token" } },
    ]);
  });

  it("does not bring back a connection its person ended meanwhile, nor call it a second use", async () => {
    const connected = await connection("analyst");
    const held = heldRotation();
    const late = refresh(novi(0), connected);
    await held.reached;
    const person = cluster.client(1, "analyst");
    const [token] = (await person.ok(tokenRoutes.list, {})).tokens;
    await person.ok(tokenRoutes.revoke, { params: { id: token?.id ?? "" } });
    held.release();
    expect(await said(await late)).toBe("400 invalid_grant");
    expect(await standing(connected.clientId)).toBe(0);
    const events = await endings(connected.clientId);
    expect(events).toHaveLength(1);
    expect(events[0]?.by).toBe("user");
    expect(events[0]?.details).not.toHaveProperty("reused");
  });

  it("gives nothing for a code its person took back by signing out everywhere", async () => {
    const emea = await signedIn(1, "emea@example.com");
    const coded = await codeFor(novi(1), emea, await registerApp(novi(1)));
    const held = heldAt("codes.ts");
    const late = trade(novi(0), coded);
    await held.reached;
    await emea.ok(authRoutes.signOutEverywhere, { body: {} });
    await signedIn(1, "emea@example.com");
    held.release();
    expect(await said(await late)).toBe("400 invalid_grant");
    expect(await made(coded.clientId)).toBe(0);
  });

  it("allows nothing to an app removed after its answer was judged", async () => {
    const admin = cluster.client(1, "admin");
    const { app } = await admin.ok(agentAppAdminRoutes.create, {
      body: { name: "Brief", addresses: [CALLBACK], secret: false },
    });
    const person = cluster.client(0, "analyst");
    const request = await pageRequest(novi(0), requestOf(app.id).query);
    const question = await person.ok(connectRoutes.read, { body: { request } });
    if (question.state !== "ask") throw new Error("It was not asked of the person.");
    const held = heldAt("connect.ts");
    const late = person.call(connectRoutes.answer, {
      body: { ticket: question.ticket, allow: allowing(person) },
    });
    await held.reached;
    await admin.ok(agentAppAdminRoutes.remove, { params: { id: app.id } });
    held.release();
    expect((await late).status).toBe(404);
    expect(await cluster.db.$count(agentCodes, eq(agentCodes.clientId, app.id))).toBe(0);
  });
});
