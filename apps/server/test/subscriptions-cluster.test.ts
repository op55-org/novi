import {
  authRoutes,
  groupRoutes,
  questionRoutes,
  ROOT_COLLECTION_ID,
  subscriptionRoutes as routes,
  settingsRoutes,
  userRoutes,
} from "@novi/core";
import { eq } from "drizzle-orm";
import { expect, it } from "vitest";
import { deliveries, jobs, sendings, subscriptions } from "../src/db/schema.ts";
import { dueSubscriptions } from "../src/subscriptions/schedule.ts";
import { CLUSTER_DATABASES, type Cluster, startCluster } from "./support/cluster.ts";
import { manualClock, TestClient } from "./support/server.ts";
import { smtpServer } from "./support/smtp.ts";

function gate() {
  let resolve = () => {};
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function prepare(c: Cluster, port: number, people: string[]) {
  const admin = c.client(0, "admin");
  const [channel] = await admin.ok(routes.channels, {});
  if (!channel) throw new Error();
  await admin.ok(routes.test, {
    body: {
      id: channel.id,
      revision: 0,
      value: { host: "127.0.0.1", port, security: "plain", from: "novi@example.org" },
    },
  });
  const q = await admin.ok(questionRoutes.create, {
    body: {
      collectionId: ROOT_COLLECTION_ID,
      name: "Regions",
      query: c.byRegion(),
      visualization: { type: "table", settings: {} },
    },
  });
  const spec = {
    version: 1 as const,
    channel: channel.id,
    item: { kind: "question" as const, id: q.id },
    csv: false,
    tabId: null,
    parameters: {},
    schedule: { frequency: "hourly" as const, minute: 0 },
    people,
    groups: [],
  };
  const { id } = await admin.ok(routes.save, { body: { edit: null, spec } });
  return { id, spec };
}

it.each(
  CLUSTER_DATABASES.flatMap((database) =>
    ["stopped", "suspended"].map((state) => ({ database, state })),
  ),
)(
  "queues once and resumes after a server is $state during a handoff on $database",
  async ({ database, state }) => {
    const c = await startCluster({ servers: 2, database, statementLimit: 4, delayMs: 1 });
    const handed = gate();
    const release = gate();
    let reports = 0;
    const relay = await smtpServer({
      received: async (mail) => {
        if (!mail.includes("Subject: Test from Novi") && ++reports === 2) {
          handed.resolve();
          await release.promise;
        }
      },
    });
    try {
      const [a, b] = c.servers.map((s) => s.novi.services);
      if (!a || !b) throw new Error();
      const ids = await Promise.all(
        (["admin", "analyst", "emea", "apac"] as const).map(
          async (p) => (await c.client(0, p).me()).user.id,
        ),
      );
      const { id } = await prepare(c, relay.port, ids);
      const due = () =>
        c.db
          .update(subscriptions)
          .set({ nextAt: new Date(Date.now() - 60000) })
          .where(eq(subscriptions.id, id));
      await due();
      const hold =
        database === "pglite"
          ? c.servers[0]?.stage.hold((text) => text.includes('from "subscriptions"'))
          : undefined;
      const first = dueSubscriptions(a);
      if (hold) {
        await hold.reached;
        await dueSubscriptions(b);
        hold.release();
        await first;
      } else await Promise.all([first, dueSubscriptions(b)]);
      expect(await c.db.select().from(jobs).where(eq(jobs.kind, "subscription"))).toHaveLength(1);
      const sending = a.jobs.runNext().catch(() => false);
      await Promise.race([
        handed.promise,
        sending.then(() => {
          throw new Error("Did not hand off two reports.");
        }),
      ]);
      await due();
      await dueSubscriptions(b);
      expect((await c.db.select().from(subscriptions))[0]?.result).toContain("Skipped");
      if (state === "stopped") {
        await c.kill(0);
        release.resolve();
        await sending;
      }
      await c.db
        .update(jobs)
        .set({ leaseExpiresAt: new Date(0) })
        .where(eq(jobs.kind, "subscription"));
      await b.jobs.runDue();
      release.resolve();
      await sending;
      expect((await c.db.select().from(subscriptions))[0]?.result).toBe("Sent");
      const receipts = await c.db.select().from(deliveries);
      expect(receipts).toHaveLength(4);
      expect(receipts.every((r) => r.finishedAt !== null)).toBe(true);
      const sent = relay.messages.slice(1).map((m) => m.match(/^Message-ID: (.+)$/im)?.[1]);
      expect(sent).toHaveLength(5);
      expect(new Set(sent).size).toBe(4);
      expect(sent[1]).toBe(sent[2]);
      expect(sent.filter((m) => m === sent[0])).toHaveLength(1);
    } finally {
      release.resolve();
      relay.close();
      await c.stop();
    }
  },
  120000,
);

it("runs once for forty equal grants and forty times for forty policy values", async () => {
  const c = await startCluster({ servers: 1, statementLimit: 4, delayMs: 1 });
  const relay = await smtpServer();
  try {
    const admin = c.client(0, "admin");
    const { groups } = await admin.ok(groupRoutes.list, {});
    const create = async (name: string) => {
      const group = groups.find((g) => g.name === name);
      if (!group) throw new Error();
      const people = [];
      for (let i = 0; i < 40; i++) {
        const { user, invitation } = await admin.ok(userRoutes.create, {
          body: {
            name: `${name} Reader ${i}`,
            email: `${name}${i}@example.org`,
            groupIds: [group.id],
            attributes: { region: String(i) },
          },
        });
        const server = c.servers[0];
        if (!server) throw new Error();
        await new TestClient(server.novi).ok(authRoutes.completeLink, {
          body: { token: invitation?.url.split("#token=")[1] ?? "", password: "a good password" },
        });
        people.push(user.id);
      }
      return people;
    };
    const { id, spec } = await prepare(c, relay.port, await create("Analysts"));
    const run = async (revision: number) => {
      c.source.received.length = 0;
      await admin.ok(routes.change, { params: { id }, body: { revision, action: "send" } });
      await c.servers[0]?.novi.services.jobs.runDue();
      expect((await admin.ok(routes.list, { query: {} })).subscriptions[0]?.result).toBe("Sent");
      return c.source.received.length;
    };
    expect(await run(1)).toBe(1);
    await admin.ok(routes.save, {
      body: { edit: { id, revision: 1 }, spec: { ...spec, people: await create("Regional") } },
    });
    expect(await run(2)).toBe(40);
    expect(relay.messages).toHaveLength(81);
    await admin.ok(routes.save, {
      body: {
        edit: { id, revision: 2 },
        spec: { ...spec, people: spec.people.slice(1), csv: true },
      },
    });
    // The interactive and full-download statements have different limits.
    expect(await run(3)).toBe(2);
    expect(relay.messages.slice(81).every((m) => m.includes("answer.csv"))).toBe(true);
  } finally {
    relay.close();
    await c.stop();
  }
}, 120000);

it.each(CLUSTER_DATABASES)(
  "two servers queue one occurrence across a zone change on %s",
  async (database) => {
    const c = await startCluster({ servers: 2, database, statementLimit: 4, delayMs: 1 });
    const relay = await smtpServer();
    try {
      const [a, b] = c.servers.map((s) => s.novi.services);
      if (!a || !b) throw new Error();
      const clock = manualClock();
      a.clock = b.clock = clock;
      const admin = c.client(0, "admin");
      const { id, spec } = await prepare(c, relay.port, [(await admin.me()).user.id]);
      const schedule = { frequency: "daily" as const, hour: 14, minute: 31 };
      await admin.ok(routes.save, {
        body: { edit: { id, revision: 1 }, spec: { ...spec, schedule } },
      });
      clock.advance(50000);
      const { revision } = await admin.ok(settingsRoutes.get, {});
      await admin.ok(settingsRoutes.update, { body: { revision, reportTimeZone: "Asia/Kolkata" } });
      const { nextAt } = await c.client(1, "admin").ok(routes.preview, { body: schedule });
      clock.advance(20000);
      await Promise.all([dueSubscriptions(a), dueSubscriptions(b)]);
      expect(await c.db.select().from(sendings)).toMatchObject([{ dueAt: new Date(nextAt) }]);
    } finally {
      relay.close();
      await c.stop();
    }
  },
  60000,
);
