import {
  questionRoutes,
  ROOT_COLLECTION_ID,
  subscriptionRoutes as routes,
  settingsRoutes,
} from "@novi/core";
import { eq } from "drizzle-orm";
import { vi } from "vitest";
import { DATABASE_LIMITS } from "../../src/db/limits.ts";
import { auditEvents, subscriptions } from "../../src/db/schema.ts";
import { type ClusterDatabaseKind, startCluster } from "./cluster.ts";
import "./drawing.ts";
import { manualClock } from "./server.ts";
import { smtpServer } from "./smtp.ts";
import { confirmed } from "./subscribing.ts";

/**
 * Two servers on one database with a relay on this machine, and one
 * subscription of the administrator's, daily at 09:01 UTC. Both servers'
 * reports go by one clock that starts at 09:00 UTC on 2 March 2026, when
 * London and UTC agree; the queue and the database keep the real time.
 */
export async function twoServers(database: ClusterDatabaseKind) {
  // The tests hold a transaction of one server while the other sends: the database ends it for
  // nothing but a test that hangs.
  vi.spyOn(
    DATABASE_LIMITS as { idleInTransactionMs: number },
    "idleInTransactionMs",
    "get",
  ).mockReturnValue(120_000);
  const c = await startCluster({ servers: 2, database, statementLimit: 4, delayMs: 1 });
  const options: Parameters<typeof smtpServer>[0] = {};
  const relay = await smtpServer(options);
  const [a, b] = c.servers.map((s) => s.novi.services);
  if (!a || !b) throw new Error("Two servers are needed.");
  const clock = manualClock();
  a.clock = b.clock = clock;
  const admin = c.client(0, "admin");
  const [channel] = await admin.ok(routes.channels, {});
  if (!channel) throw new Error("No channel.");
  await admin.ok(routes.test, {
    body: {
      id: channel.id,
      revision: 0,
      value: { host: "127.0.0.1", port: relay.port, security: "plain", from: "r@example.org" },
    },
  });
  const question = await admin.ok(questionRoutes.create, {
    body: {
      collectionId: ROOT_COLLECTION_ID,
      name: "Regions",
      query: c.byRegion(),
      visualization: { type: "table", settings: {} },
    },
  });
  const spec = {
    version: 1 as const,
    item: { kind: "question" as const, id: question.id },
    people: [(await admin.me()).user.id],
    groups: [],
    schedule: { frequency: "daily" as const, hour: 9, minute: 1 },
    tabId: null,
    channel: channel.id,
    csv: false,
    parameters: {},
  };
  const { id } = await admin.ok(routes.save, await confirmed(admin, null, spec));
  return {
    a,
    b,
    c,
    admin,
    clock,
    options,
    relay,
    id,
    spec,
    async zone(reportTimeZone: string) {
      const { revision } = await admin.ok(settingsRoutes.get, {});
      return admin.call(settingsRoutes.update, { body: { revision, reportTimeZone } });
    },
    /** What the servers promise next, and what became of each time before. */
    async state() {
      const [row] = await c.db.select().from(subscriptions).where(eq(subscriptions.id, id));
      const log = await c.db
        .select()
        .from(auditEvents)
        .where(eq(auditEvents.action, "subscription.send"));
      return {
        next: row?.nextAt.toISOString(),
        results: log.map((e) => e.details.result),
        // The first message is the channel's own test.
        reports: relay.messages.length - 1,
      };
    },
    async close() {
      vi.restoreAllMocks();
      relay.close();
      await c.stop();
    },
  };
}
/** What a test of two servers starts from. */
export type TwoServers = Awaited<ReturnType<typeof twoServers>>;
