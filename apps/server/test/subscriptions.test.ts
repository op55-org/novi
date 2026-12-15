import { newId, subscriptionRoutes as routes, type SubscriptionSpec } from "@novi/core";
import { eq } from "drizzle-orm";
import { expect, it } from "vitest";
import { accessFor } from "../src/access/checker.ts";
import { maySubscribe, reportSubject } from "../src/access/subscriptions.ts";
import { deliveries, queryExecutions, subscriptionStops, subscriptions } from "../src/db/schema.ts";
import { isAdministrator, loadUserSubject, type UserSubject } from "../src/identity/subject.ts";
import { dueSubscriptions } from "../src/subscriptions/schedule.ts";
import { buildSampleWorld } from "./support/sample-world.ts";
import { smtpServer } from "./support/smtp.ts";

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

it("reads dashboard cards per recipient, deduplicates, records denials, stops and undoes by bearer", async () => {
  const world = await buildSampleWorld();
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
    expect((await admin.call(routes.save, { body: { edit: null, spec } })).status).toBe(400);
    await admin.ok(routes.test, {
      body: {
        id: channel.id,
        revision: 0,
        value: { host: "127.0.0.1", security: "plain", port: relay.port, from: "novi@example.org" },
      },
    });
    expect((await viewer.call(routes.save, { body: { edit: null, spec } })).status).toBe(403);
    const { id } = await admin.ok(routes.save, { body: { edit: null, spec } });
    const action = { params: { id }, body: { action: "send" as const, revision: 1 } };
    expect((await viewer.call(routes.change, action)).status).toBe(404);
    await admin.ok(routes.change, action);
    await services.jobs.runDue();
    const [row] = await admin.ok(routes.list, {});
    expect(row?.result).toContain("3 of 4 sent");
    expect(relay.messages).toHaveLength(4);
    expect(relay.messages[1]).toMatch(/Content-Type: image\/png/i);
    const mail = relay.messages.find((m) => m.includes("List-Unsubscribe:"));
    const token = mail?.replace(/\r\n\s/g, "").match(/token=([\w-]+)/)?.[1];
    if (!token) throw new Error("Missing unsubscribe header");
    const receipts = await services.db.select().from(deliveries);
    expect(receipts.every((r) => r.finishedAt !== null)).toBe(true);
    expect(JSON.stringify(receipts)).not.toContain(token);
    expect(mail).toContain("List-Unsubscribe-Post: List-Unsubscribe=One-Click");
    const stopped = await server.client().ok(routes.unsubscribe, { body: { token, undo: false } });
    expect(stopped.canUndo).toBe(false);
    const [stop] = await services.db.select().from(subscriptionStops);
    const client = [admin, regional, viewer][people.indexOf(stop?.userId ?? "")];
    if (!client) throw new Error();
    expect(
      (await server.client().call(routes.unsubscribe, { body: { token, undo: true } })).status,
    ).toBe(404);
    await client.ok(routes.unsubscribe, { body: { token, undo: true } });
    expect(await services.db.select().from(subscriptionStops)).toHaveLength(0);
    const response = await server.app.request(`/unsubscribe?token=${token}`, {
      method: "POST",
      body: new URLSearchParams({ "List-Unsubscribe": "One-Click" }),
    });
    expect(response.status).toBe(204);
    expect(await services.db.select().from(subscriptionStops)).toHaveLength(1);
    const reader = await loadUserSubject(services.db, (await admin.me()).user.id, null);
    if (!reader) throw new Error();
    const narrowed = reportSubject(reader, id, spec.item, new Map());
    expect(isAdministrator(narrowed)).toBe(false);
    expect(() => accessFor(services, narrowed).requireReportRun("ad-hoc", "composed")).toThrow();
    const runs = await services.db
      .select()
      .from(queryExecutions)
      .where(eq(queryExecutions.context, "subscription"));
    expect(runs.some((r) => r.cacheHit)).toBe(true);
    expect(runs.some((r) => r.userId === people[1])).toBe(true);
    server.clock.advance(5 * 60_000);
    await dueSubscriptions(services);
    await dueSubscriptions(services);
    await services.jobs.runDue();
    expect(relay.messages).toHaveLength(6);
    await admin.ok(routes.change, { params: { id }, body: { action: "pause", revision: 1 } });
    expect((await admin.call(routes.change, action)).status).toBe(409);
    expect((await services.db.select().from(subscriptions))[0]?.paused).toBe(true);
  } finally {
    relay.close();
    await world.stop();
  }
}, 60000);
