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
import { expect, it, vi } from "vitest";
import {
  collections,
  dataGrants,
  deliveries,
  jobs,
  questions,
  sendings,
  subscriptions,
} from "../src/db/schema.ts";
import { Pictures } from "../src/subscriptions/pictures.ts";
import { dueSubscriptions } from "../src/subscriptions/schedule.ts";
import { CLUSTER_DATABASES, type Cluster, startCluster } from "./support/cluster.ts";
import "./support/drawing.ts";
import { changePerson, manualClock, TestClient } from "./support/server.ts";
import { smtpServer } from "./support/smtp.ts";
import { confirmed } from "./support/subscribing.ts";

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
  const { id } = await admin.ok(routes.save, await confirmed(admin, null, spec));
  return { id, spec };
}

it.each(
  CLUSTER_DATABASES.flatMap((database) =>
    ["stopped", "suspended"].map((state) => ({ database, state })),
  ),
)(
  "queues once, resumes after a server is $state during a handoff and leaves that copy unconfirmed on $database",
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
        // Dead with the relay's answer on its way, it will never write that down.
        await c.kill(0);
        release.resolve();
      }
      await c.db
        .update(jobs)
        .set({ leaseExpiresAt: new Date(0) })
        .where(eq(jobs.kind, "subscription"));
      await b.jobs.runDue();
      release.resolve();
      if (state === "suspended") await sending;
      expect((await c.db.select().from(subscriptions))[0]?.result).toBe(
        "3 of 4 sent. 1 not confirmed. A message may have arrived.",
      );
      const receipts = await c.db.select().from(deliveries);
      expect(receipts.map((r) => r.outcome).sort()).toEqual(["sent", "sent", "sent", "unknown"]);
      expect(receipts.every((r) => r.finishedAt !== null)).toBe(true);
      // The relay took that copy, and nobody gets a second one.
      const sent = relay.messages.slice(1).map((m) => m.match(/^Message-ID: (.+)$/im)?.[1]);
      expect(sent).toHaveLength(4);
      expect(new Set(sent).size).toBe(4);
    } finally {
      release.resolve();
      relay.close();
      await c.stop();
    }
  },
);

it("runs once for six equal grants and six times for six policy values", async () => {
  const c = await startCluster({ servers: 1, statementLimit: 4, delayMs: 1 });
  const relay = await smtpServer();
  try {
    const admin = c.client(0, "admin");
    const { groups } = await admin.ok(groupRoutes.list, {});
    const create = async (name: string) => {
      const group = groups.find((g) => g.name === name);
      if (!group) throw new Error();
      const people = [];
      for (let i = 0; i < 6; i++) {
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
    const regional = { ...spec, people: await create("Regional") };
    await admin.ok(routes.save, await confirmed(admin, { id, revision: 1 }, regional));
    expect(await run(2)).toBe(6);
    expect(relay.messages).toHaveLength(13);
    const fewer = { ...spec, people: spec.people.slice(1), csv: true };
    await admin.ok(routes.save, await confirmed(admin, { id, revision: 2 }, fewer));
    // The interactive and full-download statements have different limits.
    expect(await run(3)).toBe(2);
    expect(relay.messages.slice(13).every((m) => m.includes("answer.csv"))).toBe(true);
  } finally {
    relay.close();
    await c.stop();
  }
});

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
      const daily = { ...spec, schedule };
      await admin.ok(routes.save, await confirmed(admin, { id, revision: 1 }, daily));
      clock.advance(50000);
      const { revision } = await admin.ok(settingsRoutes.get, {});
      await admin.ok(settingsRoutes.update, { body: { revision, reportTimeZone: "Asia/Kolkata" } });
      const { nextAt } = await c
        .client(1, "admin")
        .ok(routes.preview, { body: { schedule, edit: id } });
      clock.advance(20000);
      await Promise.all([dueSubscriptions(a), dueSubscriptions(b)]);
      expect(await c.db.select().from(sendings)).toMatchObject([{ dueAt: new Date(nextAt) }]);
    } finally {
      relay.close();
      await c.stop();
    }
  },
);

const changes = ["group", "grant", "policy", "attribute", "deactivate", "move"] as const;
// Every step is held, so a real PostgreSQL has no order of its own to add: there, one change of
// who may read, and one of what they read, at the attempt two servers have a part in.
it.each([
  ...["first", "retry", "takeover"].flatMap((attempt) =>
    changes.map((change) => ({ database: "pglite" as const, attempt, change })),
  ),
  ...(["group", "policy"] as const).flatMap((change) =>
    CLUSTER_DATABASES.filter((database) => database === "postgres").map((database) => ({
      database,
      attempt: "takeover",
      change,
    })),
  ),
])(
  "discards rows after changing $change before $attempt on $database",
  async ({ database, attempt, change }) => {
    const c = await startCluster({ servers: 2, database, statementLimit: 4, delayMs: 1 });
    const held = gate(),
      release = gate(),
      again = gate(),
      resume = gate();
    const options: Parameters<typeof smtpServer>[0] = {};
    const relay = await smtpServer(options);
    const original = Pictures.prototype.answer;
    const spy = vi.spyOn(Pictures.prototype, "answer");
    try {
      const [a, b] = c.servers.map((s) => s.novi.services);
      if (!a || !b) throw new Error();
      const admin = c.client(0, "admin");
      const reader = (await c.client(0, "emea").me()).user.id;
      const { id, spec } = await prepare(c, relay.port, [reader]);
      const [grant] = await c.db.select().from(dataGrants).where(eq(dataGrants.scope, "table"));
      if (!grant?.rowPolicy) throw new Error();
      if (change === "policy")
        await c.db.update(dataGrants).set({ rowPolicy: null }).where(eq(dataGrants.id, grant.id));
      let readings = 0;
      spy.mockImplementation(async function (this: Pictures, input) {
        const result = await original.call(this, input);
        readings++;
        if ((attempt === "first" && readings === 1) || (attempt === "takeover" && readings === 3)) {
          held.resolve();
          await release.promise;
        }
        // The first server wrote down that the relay never answered, and is lost before its retry.
        if (attempt === "takeover" && readings === 2) {
          again.resolve();
          await resume.promise;
        }
        return result;
      });
      options.received = async () => {
        if (relay.messages.length !== 2 || attempt !== "retry") return;
        held.resolve();
        await release.promise;
      };
      options.dropAnswer = attempt !== "first";
      await admin.ok(routes.change, { params: { id }, body: { action: "send", revision: 1 } });
      const first = a.jobs.runNext();
      const ended = () => {
        throw new Error("Sending ended before the reading was held.");
      };
      if (attempt === "takeover") {
        await Promise.race([again.promise, first.then(ended)]);
        await c.db
          .update(jobs)
          .set({ leaseExpiresAt: new Date(0) })
          .where(eq(jobs.kind, "subscription"));
      }
      const sending = attempt === "takeover" ? b.jobs.runDue() : first;
      await Promise.race([held.promise, sending.then(ended)]);
      switch (change) {
        case "group":
          await changePerson(admin, reader, { groupIds: [] });
          break;
        case "grant":
          await c.db.delete(dataGrants).where(eq(dataGrants.id, grant.id));
          break;
        case "policy":
          await c.db
            .update(dataGrants)
            .set({ rowPolicy: grant.rowPolicy })
            .where(eq(dataGrants.id, grant.id));
          break;
        case "attribute":
          await changePerson(admin, reader, { attributes: { region: "WEST" } });
          break;
        case "deactivate":
          await changePerson(admin, reader, { active: false });
          break;
        case "move": {
          const [privateHome] = await c.db
            .select()
            .from(collections)
            .where(eq(collections.ownerId, (await admin.me()).user.id));
          if (!privateHome) throw new Error();
          await c.db
            .update(questions)
            .set({ collectionId: privateHome.id })
            .where(eq(questions.id, spec.item.id));
        }
      }
      const before = relay.messages.length;
      release.resolve();
      await sending;
      resume.resolve();
      await first;
      const copies = relay.messages.slice(before);
      if (change === "policy" || change === "attribute") {
        expect(copies).toHaveLength(1);
        expect(copies[0]).toContain(change === "policy" ? "EMEA" : "WEST");
        if (change === "attribute") expect(copies[0]).not.toContain("EMEA");
      } else expect(copies.length).toBe(0);
    } finally {
      release.resolve();
      resume.resolve();
      spy.mockRestore();
      relay.close();
      await c.stop();
    }
  },
);

it("waits for the shared minute before reading any rows", async () => {
  const c = await startCluster({ servers: 1, statementLimit: 2, delayMs: 1 });
  const relay = await smtpServer();
  try {
    const [server] = c.servers;
    if (!server) throw new Error();
    const admin = c.client(0, "admin");
    const { id } = await prepare(c, relay.port, [(await admin.me()).user.id]);
    await admin.ok(routes.change, { params: { id }, body: { revision: 1, action: "send" } });
    const place = server.stage.hold((text) => text.includes('insert into "rate_limits"'));
    const sending = server.novi.services.jobs.runNext();
    try {
      await Promise.race([
        place.reached,
        sending.then(() => {
          throw new Error("Missing minute allowance");
        }),
      ]);
      expect(c.source.received.length).toBe(0);
    } finally {
      place.release();
      await sending;
    }
    expect(relay.messages).toHaveLength(2);
  } finally {
    relay.close();
    await c.stop();
  }
});
