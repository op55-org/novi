import {
  authRoutes,
  groupRoutes,
  newId,
  subscriptionRoutes as routes,
  type SubscriptionSpec,
  userRoutes,
} from "@novi/core";
import { expect, it } from "vitest";
import { accessFor } from "../src/access/checker.ts";
import { reportSubject } from "../src/access/subscriptions.ts";
import { loadUserSubject } from "../src/identity/subject.ts";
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
