import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { subscriptionRoutes as routes } from "@novi/core";
import { eq, sql } from "drizzle-orm";
import { expect, it, vi } from "vitest";
import { applicationDatabaseError, CommitUnknown } from "../src/db/errors.ts";
import { auditEvents, deliveries, jobs, sendings, subscriptions } from "../src/db/schema.ts";
import * as calendar from "../src/subscriptions/schedule.ts";
import { CLUSTER_DATABASES } from "./support/cluster.ts";
import { opening } from "./support/cluster-runs.ts";
import { manualClock } from "./support/server.ts";
import { confirmed } from "./support/subscribing.ts";
import { type TwoServers, twoServers } from "./support/two-servers.ts";

// What one server leaves to another: a copy on its way, a time it sent, and what it promised.

const test = (name: string, run: (w: TwoServers) => Promise<void>) =>
  it.each(CLUSTER_DATABASES)(
    `${name} on %s`,
    async (database) => {
      const w = await twoServers(database);
      try {
        await run(w);
      } finally {
        await w.close();
      }
    },
    90_000,
  );

const DOUBTFUL = "0 of 1 sent. 1 not confirmed. A message may have arrived.";
const sendNow = ({ admin, id }: TwoServers) =>
  admin.ok(routes.change, { params: { id }, body: { action: "send", revision: 1 } });
const receipts = ({ c }: TwoServers) =>
  c.db
    .select({
      outcome: deliveries.outcome,
      finishedAt: deliveries.finishedAt,
      retryTokenHash: deliveries.retryTokenHash,
    })
    .from(deliveries);
/** The other server's turn: the first one's lease is over, and the job may be claimed at once. */
async function takeOver({ b, c }: TwoServers) {
  await c.db
    .update(jobs)
    .set({ leaseExpiresAt: new Date(0), runAt: new Date(0) })
    .where(eq(jobs.kind, "subscription"));
  await b.jobs.runDue();
}
const sweep = async ({ b }: TwoServers) => {
  await calendar.dueSubscriptions(b);
  await b.jobs.runDue();
};

test("a copy the relay took is left alone by the server that takes over while that cannot be written down", async (w) => {
  const { a, c } = w;
  await sendNow(w);
  const begin = a.db.transaction.bind(a.db);
  const undone = opening();
  const answers = opening();
  let lost = 0;
  vi.spyOn(a.db, "transaction").mockImplementation(async (work, options) => {
    // From then on this server's database does not answer it.
    if (lost) await answers.promise;
    try {
      return await begin(async (tx) => {
        const value = await work(tx);
        if ((await tx.select().from(deliveries)).some((r) => r.outcome === "sent") && !lost++)
          throw applicationDatabaseError(
            Object.assign(new Error("terminating connection"), { code: "57P01" }),
          );
        return value;
      }, options);
    } finally {
      if (lost) undone.open();
    }
  });
  const first = a.jobs.runNext();
  try {
    await undone.promise;
    expect(await w.state()).toMatchObject({ reports: 1, results: [] });
    expect(await receipts(w)).toEqual([{ outcome: null, finishedAt: null, retryTokenHash: null }]);
    await takeOver(w);
    expect(await w.state()).toMatchObject({ reports: 1, results: [DOUBTFUL] });
  } finally {
    answers.open();
    await first;
  }
  // The acceptance comes too late to change what everyone was told.
  expect(lost).toBe(1);
  expect(await w.state()).toMatchObject({ reports: 1, results: [DOUBTFUL] });
  expect(await receipts(w)).toMatchObject([{ outcome: "unknown", retryTokenHash: null }]);
  const [event] = await c.db
    .select()
    .from(auditEvents)
    .where(eq(auditEvents.action, "subscription.send"));
  expect(event?.details).toMatchObject({ recipients: 1, delivered: 0, unknown: 1, refused: 0 });
});

test("a copy the relay never had when its server stopped is sent by the next", async (w) => {
  const { a, options, relay } = w;
  const asked = () => relay.commands.filter((line) => line === "DATA").length;
  const before = asked();
  options.holdData = true;
  await sendNow(w);
  const first = a.jobs.runNext();
  await vi.waitFor(() => expect(asked()).toBe(before + 1), { timeout: 30_000, interval: 20 });
  await a.jobs.stop();
  await first;
  // Its server says so, and that is what lets the next one send it.
  expect(await receipts(w)).toEqual([
    { outcome: "failed", finishedAt: null, retryTokenHash: null },
  ]);
  options.holdData = false;
  await takeOver(w);
  expect(await w.state()).toMatchObject({ reports: 1, results: ["Sent"] });
  expect(await receipts(w)).toMatchObject([{ outcome: "sent" }]);
});

test("a copy sent a second time and cut off again is not sent a third time", async (w) => {
  const { a, b, c, options, relay } = w;
  const asked = () => relay.commands.filter((line) => line === "DATA").length;
  const before = asked();
  options.holdData = true;
  await sendNow(w);
  const first = a.jobs.runNext();
  await vi.waitFor(() => expect(asked()).toBe(before + 1), { timeout: 30_000, interval: 20 });
  await a.jobs.stop();
  await first;
  options.holdData = false;
  options.holdAnswer = true;
  const second = takeOver(w);
  // The first message is the channel's own test.
  await vi.waitFor(() => expect(relay.messages).toHaveLength(2), { timeout: 30_000, interval: 20 });
  await b.jobs.stop();
  await second;
  // What the first server wrote says nothing of the second copy.
  expect(await receipts(w)).toEqual([
    { outcome: null, finishedAt: null, retryTokenHash: expect.any(String) },
  ]);
  await c.db.update(jobs).set({ status: "failed" }).where(eq(jobs.kind, "subscription"));
  await calendar.dueSubscriptions(a);
  expect(await w.state()).toMatchObject({ reports: 1, results: [DOUBTFUL] });
});

test("a copy the relay had and had not answered when its server stopped is not sent again", async (w) => {
  const { a, options, relay } = w;
  options.holdAnswer = true;
  await sendNow(w);
  const first = a.jobs.runNext();
  // The first message is the channel's own test.
  await vi.waitFor(() => expect(relay.messages).toHaveLength(2), { timeout: 30_000, interval: 20 });
  await a.jobs.stop();
  await first;
  expect(await receipts(w)).toEqual([{ outcome: null, finishedAt: null, retryTokenHash: null }]);
  options.holdAnswer = false;
  await takeOver(w);
  expect(await w.state()).toMatchObject({ reports: 1, results: [DOUBTFUL] });
});

/** The statements of the migration that adds how far a subscription is settled. */
async function settlingMigration() {
  const file = (path: string) =>
    readFile(fileURLToPath(new URL(`../drizzle/${path}`, import.meta.url)), "utf8");
  const journal = JSON.parse(await file("meta/_journal.json")) as { entries: { tag: string }[] };
  const tag = journal.entries.find((e) => e.tag.endsWith("_subscription_settled"))?.tag;
  if (!tag) throw new Error("No migration adds it.");
  return (await file(`${tag}.sql`)).split("--> statement-breakpoint");
}

test("a minute sent before an upgrade by a server whose clock is ahead is not sent after it", async (w) => {
  const { a, c, spec } = w;
  // The database's clock is behind the sender's, by a minute or two here.
  const due = new Date(60_000 * Math.ceil((Date.now() + 60_000) / 60_000));
  const schedule = {
    frequency: "daily" as const,
    hour: due.getUTCHours(),
    minute: due.getUTCMinutes(),
  };
  await c.db.update(subscriptions).set({
    spec: { ...spec, schedule },
    nextAt: due,
    settledAt: new Date(due.getTime() - 60_000),
  });
  w.clock.set(new Date(due.getTime() + 10_000));
  await sweep(w);
  expect(await w.state()).toMatchObject({ reports: 1, results: ["Sent"] });
  await c.db.execute(sql`alter table subscriptions drop column settled_at`);
  for (const statement of await settlingMigration()) await c.db.execute(sql.raw(statement));
  // Abidjan keeps UTC, so the minute just sent is one of its calendar's too.
  a.clock = manualClock(new Date(due.getTime() - 10_000));
  expect((await w.zone("Africa/Abidjan")).status).toBe(200);
  await sweep(w);
  expect(await w.state()).toMatchObject({ reports: 1, results: ["Sent"] });
});

test("a save changes nothing when a report came due after its preview, and says so", async (w) => {
  const { a, b, c, admin, id, spec } = w;
  a.clock = manualClock(new Date("2026-03-02T09:00:50Z"));
  b.clock = manualClock(new Date("2026-03-02T09:01:10Z"));
  const later = { ...spec, schedule: { ...spec.schedule, hour: 17 } };
  const edit = { id, revision: 1 };
  const shown = await confirmed(admin, edit, later);
  const nextAt = "2026-03-02T17:01:00.000Z";
  expect(shown.body.expected).toEqual({ nextAt, due: false });
  const other = c.client(1, "admin");
  const refused = await other.fails(routes.save, shown, "conflict");
  expect(refused.details).toEqual({ nextAt, due: true, zone: "UTC" });
  expect(await c.db.select().from(sendings)).toEqual([]);
  expect(await c.db.select().from(subscriptions)).toMatchObject([{ revision: 1, spec }]);
  // Shown what is so now, the person saves it.
  await other.ok(routes.save, { body: { ...shown.body, expected: { nextAt, due: true } } });
  await b.jobs.runDue();
  expect(await w.state()).toMatchObject({ reports: 1, results: ["Sent"], next: nextAt });
});

test("what a server saw of its own handoff says nothing of the one another server made since", async (w) => {
  const { a, b, c, relay, options } = w;
  await sendNow(w);
  // One attempt was used before either server came to a handoff, so the second is the last.
  await c.db.update(jobs).set({ attempts: 1 }).where(eq(jobs.kind, "subscription"));
  const begin = a.db.transaction.bind(a.db);
  const resume = opening();
  let lost = false;
  try {
    options.holdData = true;
    const offers = () => relay.commands.filter((command) => command === "DATA").length;
    const before = offers();
    const first = a.jobs.runNext();
    await vi.waitFor(() => expect(offers()).toBe(before + 1), { timeout: 25_000 });
    // Stopped before the relay had the message, it writes "failed", and never hears that it did.
    vi.spyOn(a.db, "transaction").mockImplementation(async (work, settings) => {
      if (lost) await resume.promise;
      const result = await begin(work, settings);
      if (!lost && (await receipts(w))[0]?.outcome === "failed") {
        lost = true;
        throw new CommitUnknown(new Error("the answer to the commit was lost"));
      }
      return result;
    });
    const stopping = a.jobs.stop();
    await vi.waitFor(() => expect(lost).toBe(true), { timeout: 10_000 });
    options.holdData = false;
    options.holdAnswer = true;
    const second = takeOver(w);
    try {
      await vi.waitFor(() => expect(relay.messages).toHaveLength(2), { timeout: 25_000 });
      resume.open();
      await Promise.all([first, stopping]);
      expect(await receipts(w)).toMatchObject([{ outcome: null, finishedAt: null }]);
    } finally {
      await b.jobs.stop();
      await second;
    }
  } finally {
    resume.open();
  }
  await calendar.dueSubscriptions(a);
  expect(await w.state()).toMatchObject({ results: [DOUBTFUL] });
});
