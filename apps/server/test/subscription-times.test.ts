import { subscriptionRoutes as routes, type SubscriptionSpec, settingsRoutes } from "@novi/core";
import { eq } from "drizzle-orm";
import { expect, vi } from "vitest";
import {
  auditEvents,
  jobs as jobRows,
  questions,
  sendings,
  subscriptions,
} from "../src/db/schema.ts";
import { writeInstanceSettings } from "../src/services/settings.ts";
import * as calendar from "../src/subscriptions/schedule.ts";
import { type ReportWorld, reportTest as test } from "./support/reports.ts";
import { confirmed } from "./support/subscribing.ts";

// The clock starts at 09:00 UTC on 2 March 2026. A daily 09:01 is a minute away.
const daily = { frequency: "daily" as const, hour: 9, minute: 1 };
const today = "2026-03-02T09:01:00.000Z";
const tomorrow = "2026-03-03T09:01:00.000Z";
const SECOND = 1000;

async function state({ db, relay }: ReportWorld) {
  const [row] = await db.select().from(subscriptions);
  const events = await db
    .select()
    .from(auditEvents)
    .where(eq(auditEvents.action, "subscription.send"));
  return {
    next: row?.nextAt.toISOString(),
    revision: row?.revision,
    results: events.map((e) => e.details.result),
    // The first message is the channel's own test.
    reports: relay.messages.slice(1),
  };
}
async function sweep({ services, jobs }: ReportWorld) {
  await calendar.dueSubscriptions(services);
  await jobs.runDue();
}
async function edit(
  { admin, spec, owner }: ReportWorld,
  id: string,
  change: Partial<SubscriptionSpec>,
  revision = 1,
) {
  const changed = { ...spec, people: [owner], schedule: daily, ...change };
  await admin.ok(routes.save, await confirmed(admin, { id, revision }, changed));
}
const act = (w: ReportWorld, id: string, action: "pause" | "resume" | "stop", revision: number) =>
  w.admin.ok(routes.change, { params: { id }, body: { action, revision } });
async function zone({ admin }: ReportWorld, reportTimeZone: string) {
  const { revision } = await admin.ok(settingsRoutes.get, {});
  await admin.ok(settingsRoutes.update, { body: { revision, reportTimeZone } });
}

test("an edit after the due minute keeps the report that was promised", async (w) => {
  const id = await w.save({ people: [w.owner], schedule: daily });
  w.clock.advance(65 * SECOND);
  await edit(w, id, { csv: true });
  expect.soft((await state(w)).next).toBe(today);
  await sweep(w);
  const after = await state(w);
  expect(after.results).toEqual(["Sent"]);
  expect(after.reports).toHaveLength(1);
  // The report goes as it was saved last.
  expect(after.reports[0]).toContain("answer.csv");
  expect(after.next).toBe(tomorrow);
});

test("the editor is told of a report that is due and goes with what is saved", async (w) => {
  const id = await w.save({ people: [w.owner], schedule: daily });
  const later = { ...daily, hour: 10 };
  const foretold = async (schedule: SubscriptionSpec["schedule"], editing: string | null = id) => {
    const { nextAt, due } = await w.admin.ok(routes.preview, { body: { schedule, edit: editing } });
    return { nextAt, due };
  };
  expect(await foretold(daily)).toEqual({ nextAt: today, due: false });
  w.clock.advance(65 * SECOND);
  expect(await foretold(daily)).toEqual({ nextAt: tomorrow, due: true });
  expect(await foretold(later)).toEqual({ nextAt: "2026-03-02T10:01:00.000Z", due: true });
  // A new subscription to the same thing promised nothing yet.
  expect(await foretold(daily, null)).toEqual({ nextAt: tomorrow, due: false });
  await w.viewer.fails(routes.preview, { body: { schedule: daily, edit: id } }, "not-found");
  await edit(w, id, { people: [w.owner, w.reader] });
  expect(await foretold(daily)).toEqual({ nextAt: tomorrow, due: true });
  await sweep(w);
  expect((await state(w)).reports).toHaveLength(2);
  expect(await foretold(daily)).toEqual({ nextAt: tomorrow, due: false });
});

test("the editor promises no due report that would not go", async (w) => {
  const id = await w.save({ people: [w.owner], schedule: daily });
  const due = async () =>
    (await w.admin.ok(routes.preview, { body: { schedule: daily, edit: id } })).due;
  await w.admin.ok(routes.change, { params: { id }, body: { action: "send", revision: 1 } });
  w.clock.advance(65 * SECOND);
  // The time is skipped, because a sending is under way.
  expect(await due()).toBe(false);
  await w.jobs.runDue();
  w.clock.advance(24 * 60 * 60 * SECOND);
  expect(await due()).toBe(true);
  await w.db.update(questions).set({ archivedAt: w.clock.now() });
  expect(await due()).toBe(false);
  await w.db.update(questions).set({ archivedAt: null });
  // Too late to be of use to anyone.
  w.clock.advance(6 * 60 * 60 * SECOND);
  expect(await due()).toBe(false);
});

test("a save is held to what its preview said, and otherwise changes nothing and says what is so", async (w) => {
  const id = await w.save({ people: [w.owner], schedule: daily });
  const refused = async (shown: Awaited<ReturnType<typeof confirmed>>) => {
    const before = await w.db.select().from(subscriptions);
    const { details } = await w.admin.fails(routes.save, shown, "conflict");
    expect(await w.db.select().from(subscriptions)).toEqual(before);
    return details;
  };
  const spec = { ...w.spec, people: [w.owner], schedule: daily };
  const edit = { id, revision: 1 };
  w.clock.advance(50 * SECOND);
  const created = await confirmed(w.admin, null, spec);
  const kept = await confirmed(w.admin, edit, spec);
  // The minute passes for a new subscription, and comes due for the one that is edited.
  w.clock.advance(20 * SECOND);
  const due = await confirmed(w.admin, edit, spec);
  expect(await refused(created)).toEqual({ nextAt: tomorrow, due: false, zone: "UTC" });
  expect(await refused(kept)).toEqual({ nextAt: tomorrow, due: true, zone: "UTC" });
  // The report goes before the edit is saved, so it is not the edit's any more.
  await sweep(w);
  expect(await refused(due)).toEqual({ nextAt: tomorrow, due: false, zone: "UTC" });
  // The same clock, and another report zone.
  const now = await confirmed(w.admin, edit, spec);
  await zone(w, "Asia/Tokyo");
  const inTokyo = { nextAt: "2026-03-03T00:01:00.000Z", due: false, zone: "Asia/Tokyo" };
  expect(await refused(now)).toEqual(inTokyo);
  await w.admin.ok(routes.save, await confirmed(w.admin, edit, spec));
});

test("a new schedule sends what was due under the old one first, as saved last", async (w) => {
  const id = await w.save({ people: [w.owner], schedule: daily });
  w.clock.advance(65 * SECOND);
  await edit(w, id, { csv: true, schedule: { ...daily, minute: 10 } });
  expect((await state(w)).next).toBe("2026-03-02T09:10:00.000Z");
  await sweep(w);
  const after = await state(w);
  expect(after.results).toEqual(["Sent"]);
  expect(after.reports).toHaveLength(1);
  expect(after.reports[0]).toContain("answer.csv");
  w.clock.advance(9 * 60 * SECOND);
  await sweep(w);
  expect((await state(w)).results).toEqual(["Sent", "Sent"]);
});

test("a pause after the due minute records the report it holds back", async (w) => {
  const id = await w.save({ people: [w.owner], schedule: daily });
  w.clock.advance(65 * SECOND);
  await act(w, id, "pause", 1);
  await sweep(w);
  const paused = await state(w);
  expect(paused.results).toEqual([expect.stringMatching(/skipped.*paused/i)]);
  expect(paused.reports).toHaveLength(0);
  await act(w, id, "resume", 2);
  expect((await state(w)).next).toBe(tomorrow);
  await sweep(w);
  expect((await state(w)).results).toHaveLength(1);
});

test("a stop after the due minute records the report it holds back, and one before it nothing", async (w) => {
  const early = await w.save({ people: [w.owner], schedule: daily });
  await act(w, early, "stop", 1);
  expect((await state(w)).results).toEqual([]);
  const id = await w.save({ people: [w.owner], schedule: daily });
  w.clock.advance(65 * SECOND);
  await act(w, id, "stop", 1);
  await sweep(w);
  const after = await state(w);
  expect(after.results).toEqual([expect.stringMatching(/skipped.*stopped/i)]);
  expect(after.reports).toHaveLength(0);
  const events = await w.db
    .select()
    .from(auditEvents)
    .where(eq(auditEvents.action, "subscription.send"));
  expect(events[0]?.details).toMatchObject({ subscriptionId: id, dueAt: today });
});

test("a report given up for a second edit is recorded with the time it was due", async (w) => {
  const id = await w.save({ people: [w.owner], schedule: daily });
  w.clock.advance(65 * SECOND);
  await edit(w, id, { schedule: { ...daily, minute: 10 } });
  await edit(w, id, { schedule: { ...daily, minute: 10 }, csv: true }, 2);
  await sweep(w);
  const [event] = await w.db
    .select()
    .from(auditEvents)
    .where(eq(auditEvents.action, "subscription.send"));
  expect(event?.details).toMatchObject({ ending: "changed", delivered: 0, dueAt: today });
  expect((await state(w)).reports).toHaveLength(0);
});

test("resuming what is not paused keeps the due minute", async (w) => {
  const id = await w.save({ people: [w.owner], schedule: daily });
  w.clock.advance(65 * SECOND);
  await act(w, id, "resume", 1);
  await sweep(w);
  expect(await state(w)).toMatchObject({ next: tomorrow, results: ["Sent"] });
});

test("an item put in the trash after the due minute leaves one record for the stretch", async (w) => {
  await w.save({ people: [w.owner], schedule: { frequency: "hourly", minute: 1 } });
  w.clock.advance(65 * SECOND);
  await w.db
    .update(questions)
    .set({ archivedAt: w.clock.now() })
    .where(eq(questions.id, w.spec.item.id));
  for (let i = 0; i < 3; i++) {
    await sweep(w);
    w.clock.advance(60 * 60 * SECOND);
  }
  const after = await state(w);
  expect(after.results).toEqual([expect.stringMatching(/not sent.*trash/i)]);
  expect(after.reports).toHaveLength(0);
});

test("a minute that passes while a zone's save waits for its rows is sent", async (w) => {
  await w.save({ people: [w.owner], schedule: daily });
  w.clock.advance(50 * SECOND);
  const settle = calendar.changeReportZone;
  const waiting = vi
    .spyOn(calendar, "changeReportZone")
    .mockImplementationOnce(async (services, tx) => {
      w.clock.advance(20 * SECOND);
      await settle(services, tx);
    });
  try {
    await zone(w, "Asia/Tokyo");
  } finally {
    waiting.mockRestore();
  }
  await sweep(w);
  expect(await state(w)).toMatchObject({ next: "2026-03-03T00:01:00.000Z", results: ["Sent"] });
});

test("a zone saved by a server whose clock is behind sends no minute twice", async (w) => {
  await w.save({ people: [w.owner], schedule: daily });
  w.clock.advance(70 * SECOND);
  await sweep(w);
  expect((await state(w)).reports).toHaveLength(1);
  // London and UTC share a clock in March, so its 09:01 is the one just sent.
  w.clock.advance(-20 * SECOND);
  await zone(w, "Europe/London");
  expect((await state(w)).next).toBe(tomorrow);
  w.clock.advance(20 * SECOND);
  await sweep(w);
  expect((await state(w)).reports).toHaveLength(1);
});

type Change = (w: ReportWorld, id: string) => Promise<unknown>;
const awayAndBack: [string, Change, Change][] = [
  ["zones", (w) => zone(w, "Asia/Tokyo"), (w) => zone(w, "Europe/London")],
  [
    "schedules",
    (w, id) => edit(w, id, { schedule: { ...daily, hour: 20 } }),
    (w, id) => edit(w, id, {}, 2),
  ],
];
for (const [name, away, back] of awayAndBack)
  test(`two ${name} saved by a server whose clock is behind, away and back, send no minute twice`, async (w) => {
    const id = await w.save({ people: [w.owner], schedule: daily });
    w.clock.advance(70 * SECOND);
    await sweep(w);
    const settled = async () => (await w.db.select().from(subscriptions))[0]?.settledAt;
    const sent = await settled();
    w.clock.advance(-20 * SECOND);
    await away(w, id);
    expect(await settled()).toEqual(sent);
    await back(w, id);
    expect.soft((await state(w)).next).toBe(tomorrow);
    expect(await settled()).toEqual(sent);
    w.clock.advance(20 * SECOND);
    await sweep(w);
    const after = await state(w);
    expect(after.results).toEqual(["Sent"]);
    expect(after.reports).toHaveLength(1);
  });

test("an earlier zone setting applied later keeps what a finished sending settled", async (w) => {
  const id = await w.save({ people: [w.owner], schedule: daily });
  w.clock.advance(50 * SECOND);
  const savedAt = w.clock.now();
  w.options.received = async () => {
    w.options.received = undefined;
    // Saved without its calendars, as before a server's first sweep.
    await writeInstanceSettings(
      w.db,
      { reportTimeZone: "Europe/London" },
      { userId: w.owner, at: savedAt },
    );
    w.clock.advance(20 * SECOND);
  };
  await w.send(id);
  const before = await state(w);
  expect(before.results).toContainEqual(expect.stringMatching(/Skipped/));
  await sweep(w);
  const after = await state(w);
  expect(after.next).toBe(tomorrow);
  expect(after.results).toEqual(before.results);
  expect(after.reports).toHaveLength(1);
});

test("the next report is queued while the last one's job is still being closed", async (w) => {
  const id = await w.save({ people: [w.owner], schedule: daily });
  await w.send(id);
  // The sending is recorded, and its server has yet to mark the job done.
  await w.db.update(jobRows).set({ status: "running" }).where(eq(jobRows.kind, "subscription"));
  w.clock.advance(65 * SECOND);
  await calendar.dueSubscriptions(w.services);
  expect(await w.db.select().from(sendings)).toHaveLength(1);
});
