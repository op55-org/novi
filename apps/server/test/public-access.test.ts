import {
  ADMIN_GROUP_ID,
  AGENT_SCOPES,
  activityRoutes,
  CLOSED_LINK,
  publicLinkRoutes as manage,
  newId,
  questionRoutes,
  ROOT_COLLECTION_ID,
  visitorRoutes as visit,
} from "@novi/core";
import { and, eq, like, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mayManageLinks, openPublicLink, VISITOR_LIMITS } from "../src/access/public-links.ts";
import {
  auditEvents,
  memberships,
  publicLinks,
  questions,
  rateLimits,
  users,
} from "../src/db/schema.ts";
import { loadUserSubject, type Subject } from "../src/identity/subject.ts";
import { CLUSTER_DATABASES, type Cluster, startCluster } from "./support/cluster.ts";
import { run } from "./support/cluster-runs.ts";
import { answer, makeLink, sharing } from "./support/public-links.ts";
import { TestClient } from "./support/server.ts";
import { opening } from "./support/waiting.ts";

for (const database of CLUSTER_DATABASES)
  describe(`public access on ${database}`, () => {
    let on: Cluster;
    let admin: TestClient;
    let maker: string;
    let target: { kind: "question"; id: string };
    let link: Awaited<ReturnType<typeof makeLink>>;
    function server(i: number) {
      const server = on.servers[i];
      if (!server) throw new Error("Missing server");
      return server;
    }
    const visitor = (i: number) => new TestClient(server(i).novi);
    beforeAll(async () => {
      on = await startCluster({
        servers: 2,
        database,
        statementLimit: 6,
        delayMs: 5,
        runLimits: {
          perUser: 1,
          userTurnQueueLength: 0,
          queueWaitMs: 1000,
          resultGrantBytes: 256 * 1024,
        },
      });
      admin = on.client(0, "admin");
      maker = (await admin.me()).user.id;
      const { id } = await admin.ok(questionRoutes.create, {
        body: { name: "Orders by region", collectionId: ROOT_COLLECTION_ID, query: on.byRegion() },
      });
      target = { kind: "question", id };
      expect(await admin.ok(manage.allowed, {})).toEqual({ allowed: false });
      await admin.fails(manage.preview, { body: target }, "forbidden");
      await sharing(admin);
      link = await makeLink(admin, target);
    });
    afterAll(async () => on?.stop());

    it("only a signed-in administrator may manage links and the settings", async () => {
      const person = await loadUserSubject(on.db, maker, null);
      if (!person) throw new Error("Missing administrator");
      const agent = {
        ...person,
        invocation: {
          tokenId: newId(),
          client: { kind: "personal" as const, id: newId(), name: null },
          scopes: new Set(AGENT_SCOPES),
          dataSourceIds: null,
          collectionIds: null,
          tool: null,
        },
      };
      const { subject } = await openPublicLink(server(0).novi.services, link.token, null);
      const cases: [string, Subject | null, boolean][] = [
        ["visitor", null, false],
        ["viewer", { ...person, isAdmin: false, groupIds: new Set<string>() }, false],
        [
          "editor",
          await loadUserSubject(on.db, (await on.client(0, "analyst").me()).user.id, null),
          false,
        ],
        ["administrator", person, true],
        ["agent", agent, false],
        ["link", subject, false],
      ];
      for (const [who, actor, allowed] of cases) {
        for (const action of [
          "make",
          "publish",
          "list",
          "address",
          "take-over",
          "stop",
          "switch",
          "frames",
        ] as const) {
          expect(mayManageLinks(actor, action, true), `${who} ${action}`).toBe(allowed);
          expect(mayManageLinks(actor, action, false), `${who} ${action}`).toBe(
            allowed && ["switch", "frames"].includes(action),
          );
        }
      }
      await on.client(0, "analyst").fails(manage.list, { query: {} }, "forbidden");
    });
    it("holds the switch and frame sites to one revision on both servers", async () => {
      const { revision, ...settings } = await admin.ok(manage.settings, {});
      const saved = await admin.ok(manage.configure, {
        body: { ...settings, revision, origins: ["https://example.org"] },
      });
      const another = on.client(1, "admin");
      await another.fails(
        manage.configure,
        { body: { ...settings, revision, enabled: false } },
        "conflict",
      );
      expect(await another.ok(manage.settings, {})).toEqual(saved);
      await admin.fails(
        manage.make,
        {
          body: {
            target,
            revision: link.preview.revision,
            seal: link.preview.seal,
            ends: "2000-01-01",
            label: "Expired",
            lifetime: 60,
          },
        },
        "invalid-request",
      );
    });

    it("shares one public answer across servers", async () => {
      const page = await visitor(0).ok(visit.page, {}, link.options);
      const before = on.source.received.length;
      for (let i = 0; i < 4; i++) {
        const result = await answer(
          visitor(i % 2),
          link,
          page.publicationId,
          page.cards[0]?.id ?? "",
        );
        expect(result).toMatchObject({ fromCache: i > 0 });
      }
      expect(on.source.received.length - before).toBe(1);
    });
    it("keeps the link's turn separate from the maker's", async () => {
      const page = await visitor(0).ok(visit.page, {}, link.options);
      const { hooks, turns } = server(0).novi.services.pipeline;
      const arrived = opening();
      const resume = opening();
      // Pause only this question. Holding a rebalance's metadata read
      // would also block the maker's request on PGlite.
      hooks.add("afterAuthorize", async (view) => {
        if (view.questionId !== target.id) return;
        arrived.open();
        await resume.promise;
      });
      const pending = answer(visitor(0), link, page.publicationId, page.cards[0]?.id ?? "");
      try {
        await Promise.race([arrived.promise, pending]);
        expect(turns.holding(`link:${link.id}`)).toBe(1);
        expect(turns.holding(maker)).toBe(0);
        expect((await run(on, 0, "admin", on.byRegion())).error).toBeNull();
      } finally {
        resume.open();
        await pending;
      }
    });

    it("charges the link for its first grant and growth, and reports Busy for a full share or turn", async () => {
      const { memory, turns, limits } = server(0).novi.services.pipeline;
      const { id } = await admin.ok(questionRoutes.create, {
        body: {
          name: "A wide answer",
          collectionId: ROOT_COLLECTION_ID,
          query: on.native("select 'wide' as n"),
        },
      });
      const wide = await makeLink(admin, { kind: "question", id });
      const guest = visitor(0);
      const page = await guest.ok(visit.page, {}, wide.options);
      const read = () => answer(guest, wide, page.publicationId, page.cards[0]?.id ?? "");
      const person = `link:${wide.id}`;
      const signal = new AbortController().signal;
      const busy = "Busy. Try again in a moment.";
      const turn = await turns.take(person, signal);
      try {
        expect(await read()).toBe(busy);
      } finally {
        turn.end();
      }

      // Half the server is one person's share. There is still room for the publisher.
      const full = await memory.reserve(person, limits.heldResultBytes / 2, signal);
      const before = on.source.gaveBack;
      try {
        expect(await read()).toBe(busy);
        expect(on.source.gaveBack).toBeGreaterThan(before);
        expect((await run(on, 0, "admin", on.native("select 'publisher' as n"))).error).toBeNull();
      } finally {
        full.release();
      }

      const grants: number[] = [];
      const publisher: number[] = [];
      on.source.hold = () => {
        grants.push(memory.heldBy(person));
        return null;
      };
      on.source.large = () => ({ batches: 3, bytes: limits.resultGrantBytes, way: "ask" });
      on.source.onBatch = () => {
        grants.push(memory.heldBy(person));
        publisher.push(memory.heldBy(maker));
      };
      try {
        expect(await read()).toMatchObject({ rowCount: 3 });
        expect(grants[0]).toBe(limits.resultGrantBytes);
        expect(Math.max(...grants)).toBeGreaterThan(limits.resultGrantBytes);
        expect(publisher).toEqual([0, 0, 0]);
        expect(memory.heldBy(person)).toBe(0);
      } finally {
        on.source.hold = undefined;
        on.source.large = undefined;
        on.source.onBatch = undefined;
      }
    });

    it.each(["address", "link", "miss"] as const)(
      "shares the %s budget, including the last permitted attempt",
      async (kind) => {
        const read = (i: number) =>
          visitor(i).call(visit.page, {}, kind === "miss" ? {} : link.options);
        const expected = kind === "miss" ? 404 : 200;
        expect((await read(0)).status).toBe(expected);
        const where = like(rateLimits.key, `public-${kind}:%`);
        await on.db
          .update(rateLimits)
          .set({ count: VISITOR_LIMITS[kind] - 1 })
          .where(where);
        try {
          expect((await read(0)).status).toBe(expected);
          const refusal = await read(1);
          expect(refusal.status).toBe(429);
          expect(Number(refusal.headers.get("retry-after"))).toBeGreaterThan(0);
          expect(JSON.stringify(refusal.body)).toContain("Try again in");
        } finally {
          await on.db.delete(rateLimits).where(where);
        }
      },
    );

    it("answers all three routes alike for every way a link closes, including after a takeover on another server", async () => {
      const guest = visitor(1);
      const page = await guest.ok(visit.page, {}, link.options);
      const common = { publicationId: page.publicationId, parameters: {} };
      const check = async (options = link.options) => {
        const responses = [
          await guest.call(visit.page, {}, options),
          await guest.call(
            visit.run,
            { body: { ...common, cardId: page.cards[0]?.id ?? "" } },
            options,
          ),
          await guest.call(visit.values, { body: { ...common, filterId: "region" } }, options),
        ];
        for (const response of responses) {
          expect(response.status).toBe(404);
          expect(response.body).toEqual({ error: { code: "not-found", message: CLOSED_LINK } });
          expect(response.headers.get("cache-control")).toBe("no-store");
          expect(response.headers.get("x-robots-tag")).toBe("noindex, nofollow");
          expect(response.headers.get("referrer-policy")).toBe("no-referrer");
        }
      };
      // Compare database work, not clock time. Stop observing at the rate counter
      // so unrelated heartbeats cannot affect either trace.
      const lookups = async (token: string) => {
        const trace: string[] = [];
        const stage = server(0).stage.hold((text) => {
          // Every table a statement reads: one can read several.
          const tables = text.matchAll(
            /from "(settings|public_links|users|memberships|questions|dashboards|collections|sessions)"/gi,
          );
          trace.push(...[...tables].flatMap(([, table]) => table ?? []));
          return text.includes('insert into "rate_limits"');
        });
        stage.release();
        await admin.fails(visit.page, {}, "not-found", { headers: { "x-novi-link": token } });
        return trace;
      };
      const malformed = database === "pglite" ? await lookups("wrong-shape") : null;
      await check({ headers: { "x-novi-link": "bad" } });
      await check({ headers: { "x-novi-link": `${link.token}a` } });
      await sharing(admin, false);
      if (malformed) {
        expect(malformed).toEqual(
          expect.arrayContaining([
            "settings",
            "public_links",
            "users",
            "memberships",
            "questions",
            "dashboards",
          ]),
        );
        expect(malformed).not.toContain("sessions");
        expect(await lookups(link.token)).toEqual(malformed);
      }
      await check();
      await sharing(admin);
      await on.db
        .update(publicLinks)
        .set({ ends: "2001-01-01" })
        .where(eq(publicLinks.id, link.id));
      await check();
      await on.db.update(publicLinks).set({ ends: null }).where(eq(publicLinks.id, link.id));
      await on.db
        .update(questions)
        .set({ archivedAt: new Date() })
        .where(eq(questions.id, target.id));
      await check();
      await on.db.update(questions).set({ archivedAt: null }).where(eq(questions.id, target.id));
      const next = on.client(0, "analyst");
      const userId = (await next.me()).user.id;
      await on.db
        .insert(memberships)
        .values({ groupId: ADMIN_GROUP_ID, userId, origin: "manual", createdAt: new Date() });
      await on.db.update(users).set({ active: false }).where(eq(users.id, maker));
      await check();
      expect(
        (await next.ok(manage.list, { query: {} })).links.find((row) => row.id === link.id)?.state,
      ).toBe("deactivated");
      // Its publisher's link works again once they are reactivated, as the confirmation says.
      await on.db.update(users).set({ active: true }).where(eq(users.id, maker));
      expect(
        (await next.ok(manage.list, { query: {} })).links.find((row) => row.id === link.id)?.state,
      ).toBe("works");
      await on.db
        .delete(memberships)
        .where(and(eq(memberships.userId, maker), eq(memberships.groupId, ADMIN_GROUP_ID)));
      await check();
      expect(
        (await next.ok(manage.list, { query: {} })).links.find((row) => row.id === link.id)?.state,
      ).toBe("demoted");
      const { revision, seal } = await next.ok(manage.preview, {
        body: { ...target, linkId: link.id },
      });
      const params = { id: link.id };
      await next.ok(manage.takeOver, { params, body: { target, revision, seal, linkRevision: 1 } });
      expect((await guest.ok(visit.page, {}, link.options)).publicationId).not.toBe(
        page.publicationId,
      );
      await next.ok(manage.stop, { params, body: { linkRevision: 2 } });
      await check();
      const events = await on.db.select().from(auditEvents);
      expect(events.map((e) => e.action)).toEqual(
        expect.arrayContaining(["public-link.create", "public-link.take-over", "public-link.stop"]),
      );
      const records = events.filter(
        (e) => e.details.linkId === link.id && e.action !== "public-link.copy",
      );
      expect(records.map((e) => e.details.reference)).toEqual([
        link.reference,
        link.reference,
        link.reference,
      ]);
      // The audit log is immutable. A record that holds only the opaque id
      // still names the same address on the administrator's activity page.
      await on.db
        .update(auditEvents)
        .set({ details: sql`${auditEvents.details}-'reference'` })
        .where(eq(auditEvents.action, "public-link.create"));
      const activity = await next.ok(activityRoutes.list, {
        query: { kind: "public-link.create" },
      });
      expect(activity.events.find((e) => e.details.linkId === link.id)?.details.reference).toBe(
        link.reference,
      );
      for (const output of [events, ...on.servers.map((s) => s.logs.lines)])
        expect(JSON.stringify(output).includes(link.token)).toBe(false);
    });
  });
