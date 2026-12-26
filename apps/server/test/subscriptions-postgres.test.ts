import { REPORT_LIMITS, subscriptionRoutes as routes, settingsRoutes } from "@novi/core";
import { sql } from "drizzle-orm";
import { expect, it, vi } from "vitest";
import { type Database, type Executor, rowsOf } from "../src/db/database.ts";
import { rateLimits, sendings, subscriptions } from "../src/db/schema.ts";
import type { Services } from "../src/services.ts";
import * as calendar from "../src/subscriptions/schedule.ts";
import { ON_POSTGRES, POSTGRES_URL } from "./support/cluster.ts";
import { manualClock } from "./support/server.ts";
import { confirmed } from "./support/subscribing.ts";
import { type TwoServers, twoServers } from "./support/two-servers.ts";
import { opening, waitFor } from "./support/waiting.ts";

// Two servers' transactions overlap only on a real PostgreSQL. A daily 09:01 is due a minute
// after the clock starts.
const today = "2026-03-02T09:01:00.000Z";
const tomorrow = "2026-03-03T09:01:00.000Z";

const test = (name: string, run: (w: TwoServers) => Promise<void>) =>
  it.skipIf(POSTGRES_URL === null)(`${name} ${ON_POSTGRES}`, async () => {
    const w = await twoServers("postgres");
    try {
      await run(w);
    } finally {
      await w.close();
    }
  });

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

test("5 real conflicts at the handoff delay a copy and lose nothing", async (w) => {
  const conflicts = 5;
  const { a, c, admin, id } = w;
  const reader = (await c.client(0, "emea").me()).user.id;
  const both = { ...w.spec, people: [...w.spec.people, reader] };
  await admin.ok(routes.save, await confirmed(admin, { id, revision: 1 }, both));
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
  const { id: other } = await admin.ok(routes.save, await confirmed(admin, null, spec));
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

/**
 * Waits until a session waits for a lock that `tx` has. Others may wait meanwhile, for one
 * another: a run's heartbeat for the row its answer is written in.
 */
async function heldUpBy(tx: Executor, db: Database): Promise<void> {
  const [holder] = rowsOf(await tx.execute(sql`select pg_backend_pid() as pid`));
  await waitFor(async () => {
    const waiting = await db.execute(sql`select pid from pg_stat_activity
      where datname = current_database() and ${Number(holder?.pid)}::int = any(pg_blocking_pids(pid))`);
    return rowsOf(waiting).length > 0;
  }, "a session held up by the transaction");
}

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
    await heldUpBy(tx, c.db);
  });
  expect((await w.zone("Asia/Tokyo")).status).toBe(200);
  await sending;
  expect(held.count()).toBe(2);
  expect(await w.state()).toMatchObject({ results: ["Sent"], reports: 1 });
});
