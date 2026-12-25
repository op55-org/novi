import {
  questionRoutes,
  REPORT_LIMITS,
  ROOT_COLLECTION_ID,
  subscriptionRoutes as routes,
  settingsRoutes,
} from "@novi/core";
import { eq, sql } from "drizzle-orm";
import { expect, it, vi } from "vitest";
import type { Executor } from "../src/db/database.ts";
import { auditEvents, rateLimits, sendings, subscriptions } from "../src/db/schema.ts";
import type { Services } from "../src/services.ts";
import * as calendar from "../src/subscriptions/schedule.ts";
import { ON_POSTGRES, POSTGRES_URL, startCluster } from "./support/cluster.ts";
import { opening } from "./support/cluster-runs.ts";
import { manualClock } from "./support/server.ts";
import { smtpServer } from "./support/smtp.ts";

// Two servers' transactions overlap only on a real PostgreSQL. The clock starts at 09:00 UTC on
// 2 March 2026, when London and UTC agree, and a daily 09:01 is due a minute later.
const today = "2026-03-02T09:01:00.000Z";
const tomorrow = "2026-03-03T09:01:00.000Z";

async function fixture() {
  const c = await startCluster({ servers: 2, database: "postgres", statementLimit: 4, delayMs: 1 });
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
  const { id } = await admin.ok(routes.save, { body: { edit: null, spec } });
  return {
    a,
    b,
    c,
    admin,
    clock,
    options,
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
const test = (
  name: string,
  run: (w: Awaited<ReturnType<typeof fixture>>) => Promise<void>,
  timeout = 90_000,
) =>
  it.skipIf(POSTGRES_URL === null)(
    `${name} ${ON_POSTGRES}`,
    async () => {
      const w = await fixture();
      try {
        await run(w);
      } finally {
        await w.close();
      }
    },
    timeout,
  );

for (const running of [false, true])
  test(`a zone saved around another server's sweep keeps its minute ${running ? "while it is sent" : "once sent"}`, async (w) => {
    const { b, c, clock, options } = w;
    const handed = opening();
    const release = opening();
    if (running)
      options.received = async () => {
        handed.open();
        await release.promise;
      };
    clock.advance(50_000);
    const settle = calendar.changeReportZone;
    let sending: Promise<unknown> = Promise.resolve();
    let staged = 0;
    vi.spyOn(calendar, "changeReportZone").mockImplementationOnce(async (services, tx) => {
      // The setting is written and unseen by the other server, which passes the minute.
      clock.advance(20_000);
      await calendar.dueSubscriptions(b);
      expect((await c.db.select().from(sendings))[0]?.dueAt.toISOString()).toBe(today);
      sending = b.jobs.runDue();
      await (running ? handed.promise : sending);
      staged++;
      await settle(services, tx);
    });
    try {
      expect((await w.zone("Europe/London")).status).toBe(200);
      expect(staged).toBe(1);
      expect.soft((await w.state()).next).toBe(tomorrow);
      await calendar.dueSubscriptions(b);
    } finally {
      release.open();
      await sending;
    }
    await calendar.dueSubscriptions(b);
    await b.jobs.runDue();
    expect(await w.state()).toEqual({ next: tomorrow, results: ["Sent"], reports: 1 });
  });

test("two zone changes between sweeps send the minute once, by the zone it was due in", async (w) => {
  const { a, b, clock } = w;
  clock.advance(50_000);
  expect((await w.zone("Europe/London")).status).toBe(200);
  expect((await w.state()).next).toBe(today);
  clock.advance(15_000);
  // Past 09:01 in London and before any sweep. Tokyo's 09:01 is midnight past in UTC.
  expect((await w.zone("Asia/Tokyo")).status).toBe(200);
  const next = "2026-03-03T00:01:00.000Z";
  expect((await w.state()).next).toBe(next);
  clock.advance(15_000);
  await Promise.all([calendar.dueSubscriptions(a), calendar.dueSubscriptions(b)]);
  await a.jobs.runDue();
  expect(await w.state()).toEqual({ next, results: ["Sent"], reports: 1 });
});

test("two zones saved by a server 20 seconds behind the one that sent send the minute once", async (w) => {
  const { a, b } = w;
  const behind = manualClock();
  a.clock = behind;
  behind.advance(50_000);
  w.clock.advance(70_000);
  await calendar.dueSubscriptions(b);
  await b.jobs.runDue();
  expect(await w.state()).toEqual({ next: tomorrow, results: ["Sent"], reports: 1 });
  expect((await w.zone("Asia/Tokyo")).status).toBe(200);
  expect((await w.state()).next).toBe("2026-03-03T00:01:00.000Z");
  expect((await w.zone("Europe/London")).status).toBe(200);
  expect.soft((await w.state()).next).toBe(tomorrow);
  behind.advance(20_000);
  await Promise.all([calendar.dueSubscriptions(a), calendar.dueSubscriptions(b)]);
  await a.jobs.runDue();
  await b.jobs.runDue();
  expect(await w.state()).toEqual({ next: tomorrow, results: ["Sent"], reports: 1 });
});

test("a failure on the second page undoes the first page and the setting", async (w) => {
  const { c, id, admin } = w;
  await c.db.execute(sql`insert into subscriptions(id,owner_id,spec,zone,settled_at,next_at)
    select gen_random_uuid(),owner_id,spec,zone,settled_at,next_at from subscriptions cross join generate_series(1,501)
    where id=${id}`);
  await c.db.execute(sql`update subscriptions set spec=jsonb_set(spec,'{schedule}','{}'::jsonb)
    where id=(select id from subscriptions order by id desc limit 1)`);
  const before = await admin.ok(settingsRoutes.get, {});
  const answer = await w.zone("Asia/Tokyo");
  expect(answer.status).toBe(500);
  expect(JSON.stringify(answer.body)).not.toMatch(/frequency|invalid_union/);
  expect(await admin.ok(settingsRoutes.get, {})).toEqual(before);
  const zones = await c.db.selectDistinct({ zone: subscriptions.zone }).from(subscriptions);
  expect(zones).toEqual([{ zone: "UTC" }]);
});

/** Counts the handoffs a server begins, `first` running in each before the server's own work. */
function handoffs(services: Services, first: (tx: Executor, count: number) => Promise<void>) {
  const { db } = services;
  const begin = db.transaction.bind(db);
  let count = 0;
  vi.spyOn(db, "transaction").mockImplementation((work, options) =>
    options?.isolationLevel !== "repeatable read" || options.accessMode
      ? begin(work, options)
      : begin(async (tx) => {
          await first(tx, ++count);
          return work(tx);
        }, options),
  );
  return { count: () => count };
}

for (const conflicts of [1, 5])
  test(`${conflicts} real conflicts at the handoff delay a copy and lose nothing`, async (w) => {
    const { a, c, admin, id } = w;
    const reader = (await c.client(0, "emea").me()).user.id;
    await admin.ok(routes.save, {
      body: {
        edit: { id, revision: 1 },
        spec: { ...w.spec, people: [...w.spec.people, reader] },
      },
    });
    const minute = async () =>
      (await c.db.select().from(rateLimits)).find((r) => r.key.startsWith("outgoing-message:"))
        ?.count;
    const before = Number(await minute());
    const held = handoffs(a, async (tx, count) => {
      if (count > conflicts) return;
      // The snapshot is taken here, and the row it will lock is changed after it.
      await tx.select({ id: subscriptions.id }).from(subscriptions);
      await c.db.update(subscriptions).set({ lastAt: new Date(count) });
    });
    await admin.ok(routes.change, { params: { id }, body: { action: "send", revision: 2 } });
    await a.jobs.runDue();
    expect(held.count()).toBe(conflicts + 2);
    expect(await w.state()).toMatchObject({ results: ["Sent"], reports: 2 });
    expect((await c.db.select().from(subscriptions))[0]?.failures).toBe(0);
    expect(await minute()).toBe(before + 2);
  });

test("two servers count what one person sends by hand together", async (w) => {
  const { a, b, c, admin, spec, id } = w;
  const { id: other } = await admin.ok(routes.save, { body: { edit: null, spec } });
  const send = (server: number, subscription: string) =>
    c.client(server, "admin").call(routes.change, {
      params: { id: subscription },
      body: { action: "send", revision: 1 },
    });
  for (let n = 1; n < REPORT_LIMITS.byHandPerHour; n++) {
    expect((await send(n % 2, n % 2 ? id : other)).status).toBe(200);
    await a.jobs.runDue();
    await b.jobs.runDue();
  }
  // One place is left, and both ask for it.
  const answers = await Promise.all([send(0, id), send(1, other)]);
  expect(answers.map((answer) => answer.status).sort()).toEqual([200, 429]);
  expect(await c.db.select().from(sendings)).toHaveLength(1);
});

test("a report handed over while a zone is being saved waits for it and goes once", async (w) => {
  const { a, b, c, admin, id } = w;
  await admin.ok(routes.change, { params: { id }, body: { action: "send", revision: 1 } });
  const held = handoffs(b, async () => {});
  const settle = calendar.changeReportZone;
  let sending: Promise<unknown> = Promise.resolve();
  vi.spyOn(calendar, "changeReportZone").mockImplementationOnce(async (services, tx) => {
    expect(services).toBe(a);
    await settle(services, tx);
    // The schedule's row is locked until the zone is committed, and the handoff meets it.
    sending = b.jobs.runDue();
    await vi.waitFor(
      async () => {
        const [waiting] = await c.db
          .select({
            n: sql<number>`(select count(*)::int from pg_stat_activity
            where datname=current_database() and wait_event_type='Lock')`,
          })
          .from(subscriptions);
        expect(waiting?.n).toBe(1);
      },
      { timeout: 30_000, interval: 20 },
    );
  });
  expect((await w.zone("Asia/Tokyo")).status).toBe(200);
  await sending;
  expect(held.count()).toBe(2);
  expect(await w.state()).toMatchObject({ results: ["Sent"], reports: 1 });
});
