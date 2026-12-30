import {
  groupRoutes,
  newId,
  questionRoutes,
  REPORT_LIMITS,
  subscriptionRoutes as routes,
  runRoutes,
  type SubscriptionSpec,
} from "@novi/core";
import { eq } from "drizzle-orm";
import { expect, it } from "vitest";
import { accessFor } from "../src/access/checker.ts";
import { maySubscribe, reportSubject } from "../src/access/subscriptions.ts";
import { emailMessage } from "../src/channels/email-message.ts";
import {
  auditEvents,
  dataSources,
  deliveries,
  memberships,
  queryExecutions,
  questions,
  subscriptionStops,
  subscriptions,
  users,
} from "../src/db/schema.ts";
import { isAdministrator, loadUserSubject, type UserSubject } from "../src/identity/subject.ts";
import { createSecretBox } from "../src/platform/secret-box.ts";
import { hashToken } from "../src/platform/tokens.ts";
import { reportMessage } from "../src/subscriptions/message.ts";
import { Pictures } from "../src/subscriptions/pictures.ts";
import { dueSubscriptions } from "../src/subscriptions/schedule.ts";
import { sampleWorld } from "./support/sample-copies.ts";
import { runEvents } from "./support/sample-world.ts";
import { PATIENT_DRAWING } from "./support/server.ts";
import { smtpServer } from "./support/smtp.ts";
import { confirmed } from "./support/subscribing.ts";

const user: UserSubject = {
  type: "user",
  userId: newId(),
  name: "Reader",
  email: "r@example.org",
  isAdmin: false,
  sessionId: null,
  personalCollectionId: newId(),
  groupIds: new Set(),
  attributes: {},
  invocation: null,
};
const admin = { ...user, userId: newId(), isAdmin: true };
const report = reportSubject(admin, newId(), { kind: "question", id: newId() }, new Map());
const agent = { ...admin, invocation: {} as NonNullable<UserSubject["invocation"]> };
it.each([
  [user, "self", { level: "view" }, true],
  [user, "self", { level: "none" }, false],
  [user, "others", { level: "view" }, false],
  [user, "others", { level: "edit" }, true],
  [user, "manage", { ownerId: user.userId }, true],
  [user, "manage", { ownerId: admin.userId }, false],
  [admin, "manage", { ownerId: user.userId }, true],
  [user, "receive", { recipient: false }, false],
  [user, "receive", { recipient: true }, true],
  [agent, "admin", {}, false],
  [agent, "self", { level: "edit" }, false],
  [agent, "others", { level: "edit" }, false],
  [agent, "manage", { ownerId: agent.userId }, false],
  [agent, "receive", { recipient: true }, false],
  [report, "manage", { ownerId: report.userId }, false],
  [report, "admin", {}, false],
] as const)("subscription access %#", (person, action, facts, expected) =>
  expect(maySubscribe(person, action, facts)).toBe(expected),
);

it("reads dashboard cards per recipient, deduplicates, records denials, stops by bearer and undoes only as the recipient", async () => {
  const world = await sampleWorld();
  const relay = await smtpServer();
  try {
    const { server, clients, ids } = world;
    const { services } = server;
    const { admin, regional, viewer, nobody } = clients;
    const [channel] = await admin.ok(routes.channels, {});
    if (!channel) throw new Error();
    const people = await Promise.all(
      [admin, regional, viewer, nobody].map(async (c) => (await c.me()).user.id),
    );
    const spec: SubscriptionSpec = {
      version: 1,
      item: { kind: "dashboard", id: ids.dashboard },
      channel: channel.id,
      tabId: null,
      parameters: { status: "Paid" },
      people,
      groups: [],
      csv: false,
      schedule: { frequency: "hourly", minute: 5 },
    };
    expect((await admin.call(routes.save, await confirmed(admin, null, spec))).status).toBe(400);
    await admin.ok(routes.test, {
      body: {
        id: channel.id,
        revision: 0,
        value: { host: "127.0.0.1", security: "plain", port: relay.port, from: "novi@example.org" },
      },
    });
    expect((await viewer.call(routes.save, await confirmed(viewer, null, spec))).status).toBe(403);
    const { id } = await admin.ok(routes.save, await confirmed(admin, null, spec));
    const action = { params: { id }, body: { action: "send" as const, revision: 1 } };
    expect((await viewer.call(routes.change, action)).status).toBe(404);
    // A page shown moments before keeps the answers the email is about.
    await services.db
      .update(dataSources)
      .set({ cacheTtlSeconds: 300 })
      .where(eq(dataSources.id, ids.source));
    const open = () =>
      runEvents(admin, runRoutes.dashboard, {
        params: { id: ids.dashboard },
        body: { cardIds: [ids.cards.byStatus], parameters: spec.parameters },
      });
    await open();
    expect((await open()).find((event) => event.type === "result")).toMatchObject({
      result: { fromCache: true },
    });
    await admin.ok(routes.change, action);
    await services.jobs.runDue();
    const [row] = (await admin.ok(routes.list, { query: {} })).subscriptions;
    expect(row?.result).toContain("3 of 4 sent");
    expect((await viewer.ok(routes.list, { query: {} })).subscriptions).toMatchObject([
      { result: "Sent", editable: false, manage: false, recipients: 1 },
    ]);
    expect((await nobody.ok(routes.list, { query: {} })).subscriptions).toEqual([]);
    expect(relay.messages).toHaveLength(4);
    expect(relay.messages[1]).toMatch(/Content-Type: image\/png/i);
    const receipts = await services.db.select().from(deliveries);
    const delivery = receipts[0];
    if (!delivery) throw new Error();
    const token = Buffer.from(services.secrets.digest("unsubscribe", delivery.id), "hex").toString(
      "base64url",
    );
    expect(Buffer.from(token, "base64url")).toHaveLength(32);
    expect(delivery.tokenHash).toBe(hashToken(token));
    expect(relay.messages.some((m) => m.replaceAll("=\r\n", "").includes(token))).toBe(true);
    expect(receipts.every((r) => r.finishedAt !== null)).toBe(true);
    expect(JSON.stringify(receipts)).not.toContain(token);
    expect(relay.messages.join("")).not.toContain("List-Unsubscribe");
    const original = services.secrets;
    services.secrets = createSecretBox([Buffer.alloc(32, 0x39)]);
    const stopped = await server.client().ok(routes.unsubscribe, { body: { token, undo: false } });
    services.secrets = original;
    expect(stopped).toEqual({ name: "dashboard", canUndo: false });
    const [stop] = await services.db.select().from(subscriptionStops);
    const client = [admin, regional, viewer][people.indexOf(stop?.userId ?? "")];
    if (!client) throw new Error();
    expect(
      (await server.client().call(routes.unsubscribe, { body: { token, undo: true } })).status,
    ).toBe(404);
    const other = client === admin ? viewer : admin;
    await other.fails(routes.unsubscribe, { body: { token, undo: true } }, "not-found");
    await client.ok(routes.unsubscribe, { body: { token, undo: true } });
    expect(await services.db.select().from(subscriptionStops)).toHaveLength(0);
    const response = await server.app.request(`/unsubscribe?token=${token}`, {
      method: "POST",
      body: new URLSearchParams({ "List-Unsubscribe": "One-Click" }),
    });
    expect(response.status).toBe(204);
    expect(JSON.stringify(server.logs.lines)).not.toContain(token);
    expect(await services.db.select().from(subscriptionStops)).toHaveLength(1);
    const reader = await loadUserSubject(services.db, (await admin.me()).user.id, null);
    if (!reader) throw new Error();
    const revisions = new Map([[ids.questions.byStatus, 1]]);
    const narrowed = reportSubject(reader, id, spec.item, revisions);
    revisions.set(ids.questions.finance, 1);
    const check = accessFor(services, narrowed);
    expect(() =>
      check.requireReportRun("subscription", "saved", ids.questions.byStatus, ids.dashboard, 1),
    ).not.toThrow();
    expect(() =>
      check.requireReportRun("subscription", "saved", ids.questions.byStatus, ids.dashboard, 2),
    ).toThrow();
    expect(() =>
      check.requireReportRun("subscription", "saved", ids.questions.finance, ids.dashboard, 1),
    ).toThrow();
    expect(isAdministrator(narrowed)).toBe(false);
    expect(() =>
      accessFor(services, narrowed).requireReportItem("question", ids.questions.byStatus),
    ).toThrow();
    expect(() => accessFor(services, narrowed).requireReportItem("dashboard", newId())).toThrow();
    expect(() => accessFor(services, narrowed).requireReportRun("ad-hoc", "composed")).toThrow();
    const runs = await services.db
      .select()
      .from(queryExecutions)
      .where(eq(queryExecutions.context, "subscription"));
    expect(runs.some((r) => r.cacheHit)).toBe(true);
    // The recipients share a sending's answers, and none a page kept: the first asked the source.
    const own = runs.filter(
      (r) =>
        r.questionId === ids.questions.byStatus && [people[0], people[2]].includes(r.userId ?? ""),
    );
    expect(own.filter((r) => !r.cacheHit)).not.toHaveLength(0);
    expect(runs.some((r) => r.userId === people[1])).toBe(true);
    server.clock.advance(5 * 60_000);
    await dueSubscriptions(services);
    await dueSubscriptions(services);
    await services.jobs.runDue();
    expect(relay.messages).toHaveLength(6);
    await admin.ok(routes.change, { params: { id }, body: { action: "pause", revision: 1 } });
    expect((await admin.call(routes.change, action)).status).toBe(409);
    expect((await services.db.select().from(subscriptions))[0]?.paused).toBe(true);
    await admin.ok(routes.change, { params: { id }, body: { action: "stop", revision: 2 } });
    await client.fails(routes.unsubscribe, { body: { token, undo: false } }, "not-found");
  } finally {
    relay.close();
    await world.stop();
  }
});

it("protects headers and markup, escapes formula cells, and never attaches a partial download", async () => {
  const world = await sampleWorld();
  try {
    const {
      server: { services },
      ids,
      clients: { admin },
    } = world;
    const [channel] = await admin.ok(routes.channels, {});
    const person = await loadUserSubject(services.db, (await admin.me()).user.id, null);
    if (!channel || !person) throw new Error();
    const make = async (text: string) => {
      const q = await admin.ok(questionRoutes.create, {
        body: {
          collectionId: ids.shared,
          name: "Results <i>",
          query: world.native(text),
          visualization: { type: "table", settings: {} },
        },
      });
      const spec: SubscriptionSpec = {
        version: 1,
        item: { kind: "question", id: q.id },
        channel: channel.id,
        tabId: null,
        parameters: {},
        people: [person.userId],
        groups: [],
        csv: true,
        schedule: { frequency: "daily", hour: 7, minute: 5 },
      };
      const { signal } = new AbortController();
      const pictures = new Pictures(signal, { limits: PATIENT_DRAWING });
      try {
        const { report } = await reportMessage(
          services,
          person,
          spec,
          "<script>owner</script>",
          newId(),
          Date.now(),
          signal,
          pictures,
        );
        return (
          report &&
          emailMessage(
            { report, id: newId(), token: "token", origin: services.config.site.origin },
            "reports@example.org",
          )
        );
      } finally {
        await pictures.close();
      }
    };
    const message = await make(`SELECT '=1+1' AS "=formula", '<img src=x onerror=1>' AS "value"`);
    expect(message?.subject).toContain("Results");
    expect(message?.subject).not.toMatch(/[\r\n]/);
    expect(message?.html).not.toMatch(/<script|<img|<i>/);
    expect(message?.html).toContain("&lt;img");
    expect(message?.files[0]?.content.toString()).toContain("'=1+1");
    expect(message?.files[0]?.content.toString()).toContain("'=formula");
    const { limits } = services.pipeline;
    const before = { ...limits };
    // Whatever cut a file, a part of it is not attached.
    for (const limit of [
      { downloadMaxBytes: 100 },
      { downloadMaxRowBytes: 50 },
      { downloadMaxRows: 1 },
    ]) {
      Object.assign(limits, before, limit);
      const limited = await make(
        "select printf('%030d', 1) as text union all select printf('%090d', 2)",
      );
      expect(limited?.files).toHaveLength(0);
      expect(limited?.text).toContain("could not be attached");
    }
    const empty = await make("select 1 as number where false");
    expect(empty?.text).toContain("No rows match");
  } finally {
    await world.stop();
  }
});

it("expands groups at delivery, catches up once and distinguishes temporary pauses from repeated failures", async () => {
  const world = await sampleWorld();
  const options: { fail?: "sender" } = {};
  const relay = await smtpServer(options);
  try {
    const {
      server: { services, clock },
      clients: { admin, viewer, analyst },
      ids,
    } = world;
    const { db } = services;
    const [channel] = await admin.ok(routes.channels, {});
    if (!channel) throw new Error();
    await admin.ok(routes.test, {
      body: {
        id: channel.id,
        revision: 0,
        value: { host: "127.0.0.1", port: relay.port, security: "plain", from: "novi@example.org" },
      },
    });
    const owner = (await admin.me()).user.id;
    const group = await admin.ok(groupRoutes.create, { body: { name: "Report recipients" } });
    const spec: SubscriptionSpec = {
      version: 1,
      item: { kind: "question", id: ids.questions.byStatus },
      channel: channel.id,
      tabId: null,
      parameters: {},
      people: [owner],
      groups: [group.id],
      csv: false,
      schedule: { frequency: "daily", minute: 10, hour: 0 },
    };
    const { id } = await admin.ok(routes.save, await confirmed(admin, null, spec));
    const row = async () =>
      (await admin.ok(routes.all, { query: {} })).subscriptions.find((r) => r.id === id);
    const viewerId = (await viewer.me()).user.id;
    const analystId = (await analyst.me()).user.id;
    const add = (userId: string) =>
      db
        .insert(memberships)
        .values({ groupId: group.id, userId, origin: "manual", createdAt: clock.now() });
    await add(owner);
    await add(viewerId);
    expect((await row())?.recipients).toBe(2);
    expect((await viewer.ok(routes.list, { query: {} })).subscriptions).toHaveLength(1);
    await db
      .update(questions)
      .set({ archivedAt: clock.now() })
      .where(eq(questions.id, spec.item.id));
    expect((await row())?.paused).toMatch(/trash/);
    await db.update(questions).set({ archivedAt: null }).where(eq(questions.id, spec.item.id));
    await db.update(users).set({ active: false }).where(eq(users.id, owner));
    expect((await viewer.ok(routes.list, { query: {} })).subscriptions[0]?.paused).toMatch(
      /inactive/,
    );
    await db.update(users).set({ active: true }).where(eq(users.id, owner));
    expect((await row())?.paused).toBeNull();
    const [subscription] = await db.select().from(subscriptions);
    if (!subscription) throw new Error();
    const hour = 3600000;
    clock.advance(subscription.nextAt.getTime() - clock.now().getTime() + 6 * hour);
    await dueSubscriptions(services);
    expect((await row())?.result).toMatch(/Missed/);
    expect(relay.messages).toHaveLength(1);
    clock.advance(3 * 24 * hour - 1);
    await dueSubscriptions(services);
    await add(analystId);
    await viewer.ok(routes.change, { params: { id }, body: { action: "leave", revision: 1 } });
    await services.jobs.runDue();
    expect(relay.messages).toHaveLength(3);
    const receipts = await db.select().from(deliveries);
    expect(new Set(receipts.map((r) => r.userId))).toEqual(new Set([owner, analystId]));
    options.fail = "sender";
    for (let n = 0; n < 5; n++) {
      await admin.ok(routes.change, { params: { id }, body: { action: "send", revision: 1 } });
      await services.jobs.runDue();
    }
    const paused = await row();
    expect(paused?.paused).toMatch(/five/);
    expect(paused?.result).toMatch(/sender/);
    expect((await admin.ok(routes.options, { body: spec.item })).failure).toMatch(/administrator/);
    expect(JSON.stringify(world.server.logs.lines)).not.toContain("do-not-repeat");
    await admin.ok(routes.change, { params: { id }, body: { action: "resume", revision: 2 } });
    expect((await row())?.paused).toBeNull();
  } finally {
    relay.close();
    await world.stop();
  }
});

it("keeps ownership on an administrator's send, caps a person's schedules, and audits counts alone", async () => {
  const world = await sampleWorld();
  const relay = await smtpServer();
  try {
    const {
      server: { services },
      clients: { admin, viewer },
      ids,
    } = world;
    const [channel] = await admin.ok(routes.channels, {});
    if (!channel) throw new Error();
    const { user } = await viewer.me();
    const target = { kind: "question" as const, id: ids.questions.byStatus };
    expect(await viewer.ok(routes.status, {})).toEqual({ failed: [] });
    expect((await viewer.me()).delivery).toBe(false);
    expect((await viewer.ok(routes.options, { body: target })).others).toBe(false);
    const body = {
      id: channel.id,
      revision: 0,
      value: { host: "127.0.0.1", port: relay.port, from: "novi@example.org", security: "plain" },
    };
    expect((await viewer.call(routes.test, { body })).status).toBe(403);
    await admin.ok(routes.test, { body });
    expect((await viewer.me()).delivery).toBe(true);
    const spec: SubscriptionSpec = {
      version: 1,
      channel: channel.id,
      item: target,
      csv: false,
      tabId: null,
      schedule: { frequency: "weekly", days: [2], minute: 35, hour: 8 },
      parameters: {},
      people: [user.id],
      groups: [],
    };
    const save = async () => viewer.ok(routes.save, await confirmed(viewer, null, spec));
    const { id } = await save();
    for (let i = 1; i < REPORT_LIMITS.subscriptions; i++) await save();
    const full = await viewer.call(routes.save, await confirmed(viewer, null, spec));
    expect(full.status).toBe(400);
    expect(JSON.stringify(full.body)).toContain("Stop one");
    const owner = (await admin.ok(routes.all, { query: {} })).subscriptions.find(
      (r) => r.id === id,
    )?.owner;
    expect(owner?.id).toBe(user.id);
    await admin.ok(routes.change, { params: { id }, body: { action: "send", revision: 1 } });
    await services.jobs.runDue();
    const [event] = await services.db
      .select()
      .from(auditEvents)
      .where(eq(auditEvents.action, "subscription.send"));
    expect(event).toMatchObject({
      actorId: (await admin.me()).user.id,
      entityId: target.id,
      details: { recipients: 1, delivered: 1 },
    });
    expect(JSON.stringify([event, world.server.logs.lines])).not.toContain(user.email);
    expect(relay.messages).toHaveLength(2);
    await admin.ok(routes.change, { params: { id }, body: { action: "stop", revision: 1 } });
    expect(
      (await viewer.ok(routes.list, { query: {} })).subscriptions.some((row) => row.id === id),
    ).toBe(false);
    expect(await services.db.select().from(deliveries)).toHaveLength(1);
    await save();
  } finally {
    relay.close();
    await world.stop();
  }
});
