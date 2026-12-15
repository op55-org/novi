import {
  authRoutes,
  groupRoutes,
  newId,
  REPORT_LIMITS,
  subscriptionRoutes as routes,
  type SubscriptionSpec,
  userRoutes,
} from "@novi/core";
import { eq } from "drizzle-orm";
import { expect, it } from "vitest";
import { accessFor } from "../src/access/checker.ts";
import { reportSubject } from "../src/access/subscriptions.ts";
import { auditEvents, deliveries, questions, rateLimits } from "../src/db/schema.ts";
import { loadUserSubject } from "../src/identity/subject.ts";
import { dueSubscriptions } from "../src/subscriptions/schedule.ts";
import { buildSampleWorld } from "./support/sample-world.ts";
import { changePerson } from "./support/server.ts";
import { smtpServer } from "./support/smtp.ts";

async function setup() {
  const world = await buildSampleWorld();
  const {
    server,
    clients: { admin, analyst, viewer },
    ids,
  } = world;
  const { services, clock } = server;
  const { db, jobs } = services;
  const options: Parameters<typeof smtpServer>[0] = {};
  const relay = await smtpServer(options);
  const [channel] = await admin.ok(routes.channels, {});
  if (!channel) throw new Error();
  const settings = {
    id: channel.id,
    revision: 0,
    value: { host: "127.0.0.1", port: relay.port, from: "reports@example.org", security: "plain" },
  };
  await admin.ok(routes.test, { body: settings });
  const owner = (await admin.me()).user.id;
  const reader = (await viewer.me()).user.id;
  const spec: SubscriptionSpec = {
    version: 1,
    item: { kind: "question", id: ids.questions.byStatus },
    people: [owner, reader],
    groups: [],
    parameters: {},
    schedule: { frequency: "hourly", minute: 5 },
    tabId: null,
    csv: false,
    channel: channel.id,
  };
  const save = async (change: Partial<SubscriptionSpec> = {}, who = admin) =>
    (await who.ok(routes.save, { body: { edit: null, spec: { ...spec, ...change } } })).id;
  const send = async (id: string) => {
    await admin.ok(routes.change, { params: { id }, body: { action: "send", revision: 1 } });
    await jobs.runDue();
  };
  return {
    ...world,
    admin,
    analyst,
    viewer,
    services,
    clock,
    db,
    jobs,
    options,
    relay,
    settings,
    owner,
    reader,
    spec,
    save,
    send,
    async close() {
      relay.close();
      await world.stop();
    },
  };
}
function test(name: string, run: (w: Awaited<ReturnType<typeof setup>>) => Promise<void>) {
  it(name, async () => {
    const w = await setup();
    try {
      await run(w);
    } finally {
      await w.close();
    }
  }, 60000);
}

test("an invitation and a replacement address wait for sign-in", async ({
  admin,
  server,
  save,
  send,
  relay,
  settings,
  owner,
}) => {
  const { groups } = await admin.ok(groupRoutes.list, {});
  const group = groups.find((g) => g.name === "Viewers");
  if (!group) throw new Error();
  const { user, invitation } = await admin.ok(userRoutes.create, {
    body: { name: "Invited", email: "invited@example.org", groupIds: [group.id] },
  });
  const id = await save({ people: [user.id] });
  await send(id);
  expect(relay.messages).toHaveLength(1);
  await server.client().ok(authRoutes.completeLink, {
    body: { token: invitation?.url.split("#token=")[1] ?? "", password: "a good password" },
  });
  await send(id);
  expect(relay.messages).toHaveLength(2);
  const email = "new@example.org";
  await changePerson(admin, user.id, { email });
  await send(id);
  expect(relay.messages).toHaveLength(2);
  await server.client().ok(authRoutes.signIn, { body: { email, password: "a good password" } });
  await send(id);
  expect(relay.messages).toHaveLength(3);
  await changePerson(admin, owner, { email: "replacement@example.org" });
  expect((await admin.call(routes.test, { body: { ...settings, revision: 1 } })).status).toBe(403);
  expect(relay.messages).toHaveLength(3);
});

test("the report reader checks its values and the file request", async ({
  db,
  owner,
  spec,
  services,
}) => {
  const user = await loadUserSubject(db, owner, null);
  if (!user) throw new Error();
  const subject = reportSubject(user, newId(), spec.item, [[spec.item.id, 1]], spec);
  const checker = accessFor(services, subject);
  expect(() =>
    checker.requireReportRun("subscription", "saved", spec.item.id, undefined, 1, {
      another: "value",
    }),
  ).toThrow();
  expect(() =>
    checker.requireReportRun("subscription-csv", "saved", spec.item.id, undefined, 1, {}),
  ).toThrow();
});

test("completion settles the next due minute before any sweep", async ({
  options,
  clock,
  save,
  send,
  services,
  db,
  jobs,
  relay,
}) => {
  const id = await save();
  options.received = () => {
    clock.advance(6 * 60000);
  };
  await send(id);
  await dueSubscriptions(services);
  await jobs.runDue();
  expect(relay.messages).toHaveLength(3);
  const events = await db
    .select()
    .from(auditEvents)
    .where(eq(auditEvents.action, "subscription.send"));
  expect(events.some((e) => String(e.details.result).includes("Skipped"))).toBe(true);
});

test("waiting in the queue takes no time from delivery", async ({
  admin,
  clock,
  save,
  jobs,
  relay,
}) => {
  const id = await save();
  await admin.ok(routes.change, { params: { id }, body: { action: "send", revision: 1 } });
  clock.advance(REPORT_LIMITS.durationMs + 1);
  await jobs.runNext();
  expect(relay.messages).toHaveLength(3);
});

for (const change of ["edit", "stop", "pause"] as const)
  test(`keeps the first acceptance after ${change} during a handoff`, async ({
    admin,
    spec,
    save,
    send,
    options,
    db,
    owner,
    relay,
  }) => {
    const id = await save();
    options.received = async () => {
      if (change === "edit")
        await admin.ok(routes.save, { body: { edit: { id, revision: 1 }, spec } });
      else await admin.ok(routes.change, { params: { id }, body: { revision: 1, action: change } });
    };
    await send(id);
    expect(relay.messages).toHaveLength(2);
    const events = await db
      .select()
      .from(auditEvents)
      .where(eq(auditEvents.action, "subscription.send"));
    expect(events).toMatchObject([
      {
        actorId: owner,
        entityId: spec.item.id,
        details: {
          subscriptionId: id,
          delivered: 1,
          recipients: 2,
          ending: change === "stop" ? "stopped" : "changed",
        },
      },
    ]);
    expect(await db.select().from(deliveries)).toMatchObject([{ finishedAt: expect.any(Date) }]);
  });

test("each person reads a live edition over one connection", async ({
  save,
  send,
  spec,
  options,
  db,
  relay,
}) => {
  const id = await save();
  options.received = async () => {
    await db
      .update(questions)
      .set({ name: "Second edition" })
      .where(eq(questions.id, spec.item.id));
  };
  await send(id);
  expect(relay.messages[1]).not.toContain("Second edition");
  expect(relay.messages[2]).toContain("Second edition");
  expect(relay.connections).toBe(2);
});

test("a stopped recipient can join from Account and empty sendings never pause", async ({
  admin,
  reader,
  save,
  send,
  viewer,
  relay,
}) => {
  const id = await save({ people: [reader] });
  const act = (action: "leave" | "join") =>
    viewer.ok(routes.change, { params: { id }, body: { revision: 1, action } });
  await act("leave");
  for (let i = 0; i < 5; i++) await send(id);
  expect(await admin.ok(routes.all, {})).toMatchObject([
    { paused: null, result: expect.stringMatching(/nobody|no recipients left/i) },
  ]);
  expect(await viewer.ok(routes.list, {})).toMatchObject([{ receiving: false, stopped: true }]);
  await act("join");
  await send(id);
  expect(relay.messages).toHaveLength(2);
});

test("a full minute makes the sending wait and use the next window", async ({
  db,
  save,
  send,
  relay,
}) => {
  const id = await save();
  await db
    .update(rateLimits)
    .set({ count: REPORT_LIMITS.perMinute, windowStart: new Date(Date.now() - 59000) });
  await send(id);
  expect(relay.messages).toHaveLength(3);
});

test("retries an unconfirmed acceptance once with the same id and records uncertainty", async ({
  options,
  save,
  send,
  relay,
  admin,
  reader,
}) => {
  const id = await save({ people: [reader] });
  options.dropAnswer = true;
  await send(id);
  expect(relay.messages).toHaveLength(3);
  const sent = relay.messages.slice(1).map((m) => m.match(/^Message-ID: (.+)$/im)?.[1]);
  expect(new Set(sent).size).toBe(1);
  expect((await admin.ok(routes.all, {}))[0]?.result).toMatch(/may have arrived/i);
});

test("a non-admin owner gets totals only while Admin gets the reasons", async ({
  admin,
  analyst,
  save,
  send,
}) => {
  const { groups } = await admin.ok(groupRoutes.list, {});
  const team = groups.find((g) => g.name === "Analysts");
  if (!team) throw new Error();
  const id = await save({ people: [], groups: [team.id] }, analyst);
  await analyst.ok(routes.change, { params: { id }, body: { action: "leave", revision: 1 } });
  await send(id);
  const [mine] = await analyst.ok(routes.list, {});
  expect(mine?.result).toBe("0 of 1 sent.");
  expect((await admin.ok(routes.all, {}))[0]?.result).toMatch(/stopped receiving/i);
});
