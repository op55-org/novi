import { REPORT_LIMITS, subscriptionRoutes as routes } from "@novi/core";
import { eq } from "drizzle-orm";
import { expect } from "vitest";
import { channelConfigs, jobs as jobRows, sendings } from "../src/db/schema.ts";
import { dueSubscriptions } from "../src/subscriptions/schedule.ts";
import { type ReportWorld, reportTest as test } from "./support/reports.ts";
import { elapse } from "./support/time.ts";

const HOUR = 60 * 60_000;
const byHand = (id: string) => ({
  params: { id },
  body: { action: "send" as const, revision: 1 },
});
/** Sends by hand until the hour is full, from as many as were sent before. */
async function fill(w: ReportWorld, ids: string[], sent = 0) {
  for (let n = sent; n < REPORT_LIMITS.byHandPerHour; n++)
    await w.send(ids[n % ids.length] as string);
}

test("a person sends ten reports an hour by hand, whosever they are, and schedules go on", async (w) => {
  const { admin, analyst, db, jobs, relay } = w;
  const analystId = (await analyst.me()).user.id;
  const mine = await w.save({ people: [w.owner] });
  const theirs = await w.save({ people: [analystId] }, analyst);
  await fill(w, [mine, theirs]);
  // The first message is the channel's own test.
  expect(relay.messages).toHaveLength(11);

  const refused = await admin.fails(routes.change, byHand(theirs), "rate-limited");
  expect(refused.message).toMatch(/10 reports an hour.*Try again in (59|60) minutes\.$/);
  expect(await db.select().from(sendings)).toEqual([]);
  expect(await db.select().from(jobRows).where(eq(jobRows.status, "queued"))).toEqual([]);

  // The administrator asked for them all, so their owner's own hour is untouched.
  await analyst.ok(routes.change, byHand(theirs));
  await jobs.runDue();
  expect(relay.messages).toHaveLength(12);

  // Both are due at five past.
  w.clock.advance(6 * 60_000);
  await dueSubscriptions(w.services);
  await jobs.runDue();
  expect(relay.messages).toHaveLength(14);

  await elapse(w.server, HOUR);
  await dueSubscriptions(w.services);
  await jobs.runDue();
  const before = relay.messages.length;
  await w.send(mine);
  expect(relay.messages).toHaveLength(before + 1);
});

test("a report that is not sent for another reason leaves its place in the hour", async (w) => {
  const { admin, db, jobs } = w;
  const id = await w.save({ people: [w.owner] });
  const often = async (code: "conflict" | "invalid-request") => {
    for (let n = 0; n <= REPORT_LIMITS.byHandPerHour; n++)
      await admin.fails(routes.change, byHand(id), code);
  };
  const [ready] = await db.delete(channelConfigs).returning();
  if (!ready) throw new Error("Delivery was not set up.");
  await often("invalid-request");
  await db.insert(channelConfigs).values(ready);
  await admin.ok(routes.change, byHand(id));
  await often("conflict");
  await jobs.runDue();
  await fill(w, [id], 1);
  await admin.fails(routes.change, byHand(id), "rate-limited");
});
