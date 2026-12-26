import { subscriptionRoutes as routes, type SubscriptionSpec } from "@novi/core";
import { it } from "vitest";
import "./drawing.ts";
import { sampleWorld } from "./sample-copies.ts";
import { smtpServer } from "./smtp.ts";
import { confirmed } from "./subscribing.ts";

/**
 * A sample world of a test's own (`sample-copies.ts`) with a relay on this
 * machine as its tested channel, and one item to send.
 */
export async function reportWorld() {
  const world = await sampleWorld();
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
    (await who.ok(routes.save, await confirmed(who, null, { ...spec, ...change }))).id;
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
/** What a test of a sending starts from. */
export type ReportWorld = Awaited<ReturnType<typeof reportWorld>>;

/** One test in a report world of its own, closed however the test ends. */
export function reportTest(name: string, run: (w: ReportWorld) => Promise<void>) {
  it(name, async () => {
    const w = await reportWorld();
    try {
      await run(w);
    } finally {
      await w.close();
    }
  });
}
