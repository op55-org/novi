import {
  dashboardRoutes,
  EVERYONE_GROUP_ID,
  NoviError,
  newId,
  questionRoutes,
  subscriptionRoutes as routes,
} from "@novi/core";
import { eq, sql } from "drizzle-orm";
import { afterEach, expect, vi } from "vitest";
import * as content from "../src/content/questions.ts";
import type { Database } from "../src/db/database.ts";
import { applicationDatabaseError, BUSY_MESSAGE, CommitUnknown } from "../src/db/errors.ts";
import {
  auditEvents,
  deliveries,
  jobs,
  questions,
  rateLimits,
  sendings,
  subscriptions,
} from "../src/db/schema.ts";
import { Pictures } from "../src/subscriptions/pictures.ts";
import { dueSubscriptions } from "../src/subscriptions/schedule.ts";
import { type ReportWorld, reportTest as test } from "./support/reports.ts";

afterEach(() => vi.restoreAllMocks());

/** What each audience is told of the last sending, and what it left behind. */
async function told({ admin, db, relay }: ReportWorld) {
  const [owner] = (await admin.ok(routes.list, { query: {} })).subscriptions;
  const [manager] = (await admin.ok(routes.all, { query: {} })).subscriptions;
  const [row] = await db.select().from(subscriptions);
  const events = await db
    .select()
    .from(auditEvents)
    .where(eq(auditEvents.action, "subscription.send"));
  return {
    owner: owner?.result,
    manager: manager?.result,
    paused: manager?.paused,
    streak: row?.failures,
    activity: events.at(-1)?.details,
    // The first message is the channel's own test.
    reports: relay.messages.slice(1),
  };
}
/** Places taken in the installation's minute. */
const places = async ({ db }: ReportWorld) =>
  (await db.select().from(rateLimits)).find((r) => r.key.startsWith("outgoing-message:"))?.count;

/**
 * Rolls a handoff back as the database does when it gives one of two transactions up, after
 * everything in it was written: whenever `given` says so of the readers it was recording.
 */
function conflicts(db: Database, given: (readers: string[], attempt: number) => boolean) {
  const begin = db.transaction.bind(db);
  let attempt = 0;
  vi.spyOn(db, "transaction").mockImplementation(async (work, options) => {
    if (options?.isolationLevel !== "repeatable read" || options.accessMode)
      return begin(work, options);
    return begin(async (tx) => {
      const before = new Set((await tx.select().from(deliveries)).map((r) => r.id));
      const value = await work(tx);
      const written = (await tx.select().from(deliveries)).filter((r) => !before.has(r.id));
      if (
        written.length &&
        given(
          written.map((r) => r.userId),
          ++attempt,
        )
      )
        throw Object.assign(new Error("could not serialize access"), { code: "40001" });
      return value;
    }, options);
  });
  return { attempts: () => attempt };
}

for (const [count, name] of [
  [1, "one conflict"],
  [4, "four conflicts, which end a transaction's own tries"],
] as const)
  test(`${name} at the handoff delay a copy and lose nothing`, async (w) => {
    const id = await w.save();
    const before = Number(await places(w));
    const held = conflicts(w.db, (_, attempt) => attempt <= count);
    await w.send(id);
    expect(held.attempts()).toBe(count + 2);
    const after = await told(w);
    expect(after).toMatchObject({ owner: "Sent", streak: 0 });
    expect(after.reports).toHaveLength(2);
    expect(await w.db.select().from(deliveries)).toMatchObject([
      { outcome: "sent" },
      { outcome: "sent" },
    ]);
    expect(await places(w)).toBe(before + 2);
  });

test("a handoff the database never lets through leaves the other readers their copies", async (w) => {
  const id = await w.save();
  const before = Number(await places(w));
  const held = conflicts(w.db, (readers) => readers.includes(w.reader));
  await w.send(id);
  const after = await told(w);
  expect(after.reports).toHaveLength(1);
  expect(after.activity).toMatchObject({
    recipients: 2,
    delivered: 1,
    busy: 1,
    failed: 0,
    left: 0,
  });
  expect(after.manager).toMatch(/1 of 2 sent.*busy/i);
  // Sending again now would repeat the copy that went.
  expect(after.owner).toMatch(/1 of 2 sent.*busy.*next/i);
  expect(after.owner).not.toMatch(/send now|administrator/i);
  expect(after.streak).toBe(0);
  // Three rounds of the transaction's four tries, beside the one that went.
  expect(held.attempts()).toBe(13);
  expect(await places(w)).toBe(before + 1);
});

test("contention is no failed delivery: it neither grows nor clears the streak", async (w) => {
  const id = await w.save({ people: [w.reader] });
  await w.db.update(subscriptions).set({ failures: 4 });
  const before = await places(w);
  conflicts(w.db, () => true);
  await w.send(id);
  const after = await told(w);
  expect(after).toMatchObject({ streak: 4, paused: null, reports: [] });
  expect(after.owner).toMatch(/0 of 1 sent.*busy.*send now/i);
  expect(await places(w)).toBe(before);
});

test("the application database's contention during a reading is not the question's fault", async (w) => {
  const id = await w.save({ people: [w.reader] });
  const busy = applicationDatabaseError(Object.assign(new Error("deadlock"), { code: "40P01" }));
  const reading = vi
    .spyOn(content, "getQuestion")
    .mockRejectedValueOnce(new NoviError("unavailable", BUSY_MESSAGE, { cause: busy }));
  await w.send(id);
  expect(reading.mock.calls.length).toBeGreaterThan(1);
  expect(await told(w)).toMatchObject({ owner: "Sent", activity: { query: 0, delivered: 1 } });
});

test("a lost database connection leaves the sending to the queue, which goes on from the receipts", async (w) => {
  const id = await w.save();
  const before = Number(await places(w));
  const lost = applicationDatabaseError(
    Object.assign(new Error("terminating connection"), { code: "57P01" }),
  );
  const read = content.getQuestion;
  vi.spyOn(content, "getQuestion").mockImplementationOnce(read).mockRejectedValueOnce(lost);
  await w.send(id);
  expect((await told(w)).reports).toHaveLength(1);
  expect(await places(w)).toBe(before + 1);
  // The queue's first wait is half a minute.
  w.clock.advance(31_000);
  await w.jobs.runDue();
  const after = await told(w);
  expect(after).toMatchObject({ owner: "Sent", streak: 0, activity: { delivered: 2 } });
  expect(after.reports).toHaveLength(2);
  const readers = (await w.db.select().from(deliveries)).map((r) => r.userId);
  expect(new Set(readers).size).toBe(2);
  expect(await places(w)).toBe(before + 2);
});

test("contention before anyone is read for leaves the sending to the queue", async (w) => {
  const id = await w.save();
  const begin = w.db.transaction.bind(w.db);
  let given = 0;
  vi.spyOn(w.db, "transaction").mockImplementation((work, options) =>
    begin(async (tx) => {
      const value = await work(tx);
      const [sending] = await tx.select().from(sendings);
      // Written once the audience is known, and given up by each of the transaction's four tries.
      if (sending?.recipients && given < 4) {
        given++;
        throw Object.assign(new Error("deadlock detected"), { code: "40P01" });
      }
      return value;
    }, options),
  );
  await w.send(id);
  expect(given).toBe(4);
  expect(await told(w)).toMatchObject({ owner: null, streak: 0, reports: [] });
  w.clock.advance(31_000);
  await w.jobs.runDue();
  const after = await told(w);
  expect(after).toMatchObject({ owner: "Sent", streak: 0 });
  expect(after.reports).toHaveLength(2);
});

test("a copy the relay took is written down before a lost connection can have it sent again", async (w) => {
  const id = await w.save();
  const begin = w.db.transaction.bind(w.db);
  let undone = 0;
  vi.spyOn(w.db, "transaction").mockImplementation((work, options) =>
    begin(async (tx) => {
      const value = await work(tx);
      const taken = (await tx.select().from(deliveries)).some((r) => r.outcome === "sent");
      // Every try one transaction has, and a few of the next.
      if (taken && undone < 6) {
        undone++;
        throw Object.assign(new Error("could not serialize access"), { code: "40001" });
      }
      return value;
    }, options),
  );
  const read = content.getQuestion;
  let lost = 0;
  vi.spyOn(content, "getQuestion").mockImplementation(async (...args) => {
    if (w.relay.messages.length === 2 && !lost++)
      throw applicationDatabaseError(
        Object.assign(new Error("terminating connection"), { code: "57P01" }),
      );
    return read(...args);
  });
  await w.send(id);
  expect.soft([undone, lost]).toEqual([6, 1]);
  expect.soft(await w.db.select().from(deliveries)).toMatchObject([{ outcome: "sent" }]);
  w.clock.advance(31_000);
  await w.jobs.runDue();
  const after = await told(w);
  expect.soft(after.activity).toMatchObject({ recipients: 2, delivered: 2, unknown: 0 });
  expect.soft(after.reports).toHaveLength(2);
  const ids = after.reports.map((mail) => /^Message-ID:\s*(.*)$/im.exec(mail)?.[1]);
  expect(ids).toHaveLength(new Set(ids).size);
});

test("a handoff whose commit went unanswered was offered to nobody, and goes when the queue runs it again", async (w) => {
  const id = await w.save({ people: [w.reader] });
  const begin = w.db.transaction.bind(w.db);
  let lost = 0;
  vi.spyOn(w.db, "transaction").mockImplementation(async (work, options) => {
    const value = await begin(work, options);
    const handoff = options?.isolationLevel === "repeatable read" && !options.accessMode;
    if (handoff && !lost++)
      throw new CommitUnknown(
        applicationDatabaseError(
          Object.assign(new Error("terminating connection"), { code: "57P01" }),
        ),
      );
    return value;
  });
  await w.send(id);
  expect((await told(w)).reports).toEqual([]);
  expect(await w.db.select().from(deliveries)).toMatchObject([
    { outcome: "failed", finishedAt: null, retryTokenHash: null },
  ]);
  w.clock.advance(31_000);
  await w.jobs.runDue();
  const after = await told(w);
  expect(lost).toBe(2);
  expect(after).toMatchObject({ owner: "Sent", activity: { delivered: 1, unknown: 0 } });
  expect(after.reports).toHaveLength(1);
});

test("a copy written down while it is prepared again is not sent again", async (w) => {
  const id = await w.save({ people: [w.reader] });
  w.options.dropAnswer = true;
  const answer = Pictures.prototype.answer;
  let readings = 0;
  vi.spyOn(Pictures.prototype, "answer").mockImplementation(async function (this: Pictures, input) {
    const part = await answer.call(this, input);
    // As a server would that this sending was taken over from, once its database answers again.
    if (++readings === 2)
      await w.db.update(deliveries).set({ outcome: "sent", finishedAt: w.clock.now() });
    return part;
  });
  await w.send(id);
  expect(readings).toBe(2);
  const after = await told(w);
  expect(after.reports).toHaveLength(1);
  expect(after).toMatchObject({ owner: "Sent", activity: { delivered: 1, unknown: 0 } });
});

/** A dashboard of these questions, one under another. */
async function boardOf({ admin, ids }: ReportWorld, questionIds: string[]) {
  const { id, name, revision } = await admin.ok(dashboardRoutes.create, {
    body: { collectionId: ids.shared, name: "Two" },
  });
  await admin.ok(dashboardRoutes.save, {
    params: { id },
    body: {
      name,
      description: null,
      revision,
      parameters: [],
      tabs: [],
      questions: [],
      cards: questionIds.map((questionId, i) => ({
        id: newId(),
        kind: "question" as const,
        questionId,
        tabId: null,
        wiring: [],
        x: 0,
        y: i * 7,
        w: 8,
        h: 6,
      })),
    },
  });
  return id;
}

/** Renames the question after each reading `when` accepts, as an editor's save would. */
function renames({ db, spec }: ReportWorld, when: (reading: number) => boolean) {
  const answer = Pictures.prototype.answer;
  let readings = 0;
  return vi.spyOn(Pictures.prototype, "answer").mockImplementation(async function (
    this: Pictures,
    input,
  ) {
    const part = await answer.call(this, input);
    if (when(++readings))
      await db
        .update(questions)
        .set({
          name: sql`${questions.name} || ' revised'`,
          revision: sql`${questions.revision} + 1`,
        })
        .where(eq(questions.id, spec.item.id));
    return part;
  });
}

test("a question renamed during a reading is read again and sent as it is", async (w) => {
  const id = await w.save({ people: [w.reader] });
  const readings = renames(w, (n) => n === 1);
  await w.send(id);
  expect(readings).toHaveBeenCalledTimes(2);
  const after = await told(w);
  expect(after.owner).toBe("Sent");
  expect(after.reports).toHaveLength(1);
  expect(after.reports[0]).toContain("revised");
});

test("a question that keeps changing is said to change, never to be closed or broken", async (w) => {
  const id = await w.save({ people: [w.reader] });
  await w.db.update(subscriptions).set({ failures: 2 });
  const before = await places(w);
  const readings = renames(w, () => true);
  await w.send(id);
  expect(readings).toHaveBeenCalledTimes(3);
  const after = await told(w);
  expect(after.reports).toEqual([]);
  expect(after.activity).toMatchObject({
    recipients: 1,
    delivered: 0,
    changed: 1,
    denied: 0,
    failed: 0,
    query: 0,
    definition: 0,
    left: 0,
  });
  expect(after.manager).toMatch(/changed while .* prepared/i);
  expect(after.owner).toMatch(/0 of 1 sent.*changed while .* prepared.*send now/i);
  expect(`${after.manager} ${after.owner}`).not.toMatch(/could not open|administrator|edit the/i);
  expect(after).toMatchObject({ streak: 2, paused: null });
  expect(await places(w)).toBe(before);
});

test("a group grown past the limit says so to everyone, without a count or a fault of delivery", async (w) => {
  const id = await w.save({ people: [], groups: [EVERYONE_GROUP_ID] });
  await w.db.execute(sql`insert into users(id,name,email,sort_key,attributes,created_at,updated_at)
    select gen_random_uuid(),'Person '||i,'person'||i||'@example.org',i::text,'{}'::jsonb,now(),now()
    from generate_series(1,101) i`);
  const before = await places(w);
  for (let sent = 0; sent < 5; sent++) await w.send(id);
  const after = await told(w);
  for (const words of [after.owner, after.manager]) {
    expect(words).toMatch(/more than 100/i);
    expect(words).toMatch(/smaller group/i);
    expect(words).not.toMatch(/0 of|administrator|deliver/i);
  }
  expect(after.reports).toEqual([]);
  expect(after.activity).toMatchObject({ recipients: null, tooMany: true, failed: 0 });
  // The owner can mend it, so five in a row pause it as any such fault does.
  expect(after.streak).toBe(5);
  expect(after.paused).toMatch(/five/);
  expect(await places(w)).toBe(before);
});

test("a group that grows past the limit after a copy went has that copy counted, and no total", async (w) => {
  const id = await w.save({ people: [], groups: [EVERYONE_GROUP_ID] });
  const read = content.getQuestion;
  let lost = 0;
  vi.spyOn(content, "getQuestion").mockImplementation(async (...args) => {
    if (w.relay.messages.length === 2 && !lost++)
      throw applicationDatabaseError(
        Object.assign(new Error("terminating connection"), { code: "57P01" }),
      );
    return read(...args);
  });
  await w.send(id);
  await w.db.execute(sql`insert into users(id,name,email,sort_key,attributes,created_at,updated_at)
    select gen_random_uuid(),'Person '||i,'person'||i||'@example.org',i::text,'{}'::jsonb,now(),now()
    from generate_series(1,101) i`);
  w.clock.advance(31_000);
  await w.jobs.runDue();
  const after = await told(w);
  expect(lost).toBe(1);
  expect(after.reports).toHaveLength(1);
  for (const words of [after.owner, after.manager]) {
    expect(words).toMatch(/^1 sent\. .*now has more than 100 recipients.*before the next one/i);
    expect(words).not.toMatch(/not sent| of |send now|again/i);
  }
  expect(after.activity).toMatchObject({
    result: after.manager,
    recipients: null,
    delivered: 1,
    unknown: 0,
    left: null,
  });
  // One reader got it, so this is no sending that reached nobody.
  expect(after.streak).toBe(0);
});

test("a copy nobody could confirm is said before the limit it ran into", async (w) => {
  const id = await w.save({ people: [], groups: [EVERYONE_GROUP_ID] });
  await w.admin.ok(routes.change, { params: { id }, body: { action: "send", revision: 1 } });
  const [sending] = await w.db.select().from(sendings);
  if (!sending) throw new Error("Nothing was queued.");
  await w.db.insert(deliveries).values({
    id: newId(),
    jobId: sending.jobId,
    subscriptionId: id,
    userId: w.reader,
    tokenHash: "first",
    retryTokenHash: "second",
    startedAt: w.clock.now(),
  });
  await w.db.execute(sql`insert into users(id,name,email,sort_key,attributes,created_at,updated_at)
    select gen_random_uuid(),'Person '||i,'person'||i||'@example.org',i::text,'{}'::jsonb,now(),now()
    from generate_series(1,101) i`);
  await w.jobs.runDue();
  const after = await told(w);
  expect(after.reports).toEqual([]);
  expect(after.activity).toMatchObject({ recipients: null, delivered: 0, unknown: 1 });
  for (const words of [after.owner, after.manager])
    expect(words).toMatch(/^0 sent\. .*may have arrived.*now has more than 100 recipients/i);
});

test("a report everyone got with a part missing says how many got it and what is missing", async (w) => {
  const { admin, ids, native } = w;
  const broken = await admin.ok(questionRoutes.create, {
    body: {
      collectionId: ids.shared,
      name: "Old quarter",
      query: native("select n from old_quarter"),
      visualization: { type: "table", settings: {} },
    },
  });
  const d = await boardOf(w, [ids.questions.byStatus, broken.id]);
  await w.send(await w.save({ people: [w.owner], item: { kind: "dashboard", id: d } }));
  const after = await told(w);
  expect(after.reports).toHaveLength(1);
  for (const words of [after.owner, after.manager])
    expect(words).toMatch(/^1 of 1 sent\. A question could not run\./);
});

test("a sending that ends before its readers are counted claims neither a count nor that nobody is left", async (w) => {
  const id = await w.save();
  const queue = (revision: number) =>
    w.admin.ok(routes.change, { params: { id }, body: { action: "send", revision } });
  await queue(1);
  await w.admin.ok(routes.change, { params: { id }, body: { action: "pause", revision: 1 } });
  await w.jobs.runDue();
  const paused = await told(w);
  await w.admin.ok(routes.change, { params: { id }, body: { action: "resume", revision: 2 } });
  await queue(3);
  await w.db.update(jobs).set({ status: "failed" }).where(eq(jobs.status, "queued"));
  await dueSubscriptions(w.services);
  const stopped = await told(w);
  expect(paused.manager).toMatch(/^Not sent.*changed while sending/i);
  expect(stopped.manager).toMatch(/^Not sent.*stopped before it finished/i);
  for (const words of [paused.owner, paused.manager, stopped.owner, stopped.manager])
    expect(words).not.toMatch(/of 0|nobody/i);
});

// Its server is lost each time before it can record the end: the receipts are all there is to go by.
const taken = { outcome: "sent", finished: true } as const;
for (const [name, left, manager, owner] of [
  ["everyone had it", [taken, taken], /^Sent$/, /^Sent$/],
  [
    "one copy may have arrived",
    [taken, { outcome: null, finished: false }],
    /^1 of 2 sent\. 1 not confirmed\. A message may have arrived\.$/,
    /^1 of 2 sent\. A message may have arrived without confirmation\.$/,
  ],
  [
    "one reader was still to come",
    [taken],
    /^1 of 2 sent\. Sending stopped before it finished\. 1 not sent\.$/,
    /^1 of 2 sent\.$/,
  ],
  [
    "one copy never reached the relay",
    [taken, { outcome: "failed", finished: false }],
    /^1 of 2 sent\. 1 not reached\.$/,
    /^1 of 2 sent\.$/,
  ],
  [
    "nobody had it",
    [],
    /^0 of 2 sent\. Sending stopped before it finished\. Try again\.$/,
    /^0 of 2 sent\. Delivery failed\. Ask an administrator/,
  ],
] as const)
  test(`a sending given up when ${name} advises only what sends nothing twice`, async (w) => {
    const id = await w.save();
    await w.admin.ok(routes.change, { params: { id }, body: { action: "send", revision: 1 } });
    const [sending] = await w.db.update(sendings).set({ recipients: 2 }).returning();
    if (!sending) throw new Error("Nothing was queued.");
    const people = [w.owner, w.reader];
    for (const [i, { outcome, finished }] of left.entries())
      await w.db.insert(deliveries).values({
        id: newId(),
        jobId: sending.jobId,
        subscriptionId: id,
        userId: people[i] as string,
        tokenHash: `token ${i}`,
        outcome,
        startedAt: w.clock.now(),
        finishedAt: finished ? w.clock.now() : null,
      });
    await w.db.update(jobs).set({ status: "failed" }).where(eq(jobs.kind, "subscription"));
    await dueSubscriptions(w.services);
    const after = await told(w);
    expect(after.manager).toMatch(manager);
    expect(after.owner).toMatch(owner);
    expect(after.activity).toMatchObject({ result: after.manager, recipients: 2 });
    expect(after.streak).toBe(left.length ? 0 : 1);
  });

test("a dashboard nobody could read names every fault, whichever card is first", async (w) => {
  const { admin, ids, native } = w;
  const collectionId = ids.shared;
  const broken = await admin.ok(questionRoutes.create, {
    body: {
      collectionId,
      name: "Old quarter",
      query: native("select n from old_quarter"),
      visualization: { type: "table", settings: {} },
    },
  });
  vi.spyOn(Pictures.prototype, "answer").mockRejectedValue(new Error("private error"));
  const results: (string | null | undefined)[] = [];
  for (const order of [
    [ids.questions.byStatus, broken.id],
    [broken.id, ids.questions.byStatus],
  ]) {
    const d = await boardOf(w, order);
    await w.send(await w.save({ people: [w.owner], item: { kind: "dashboard", id: d } }));
    const { activity } = await told(w);
    expect(activity).toMatchObject({ recipients: 1, failed: 1, query: 1, drawing: 1, denied: 0 });
    const rows = (await admin.ok(routes.list, { query: {} })).subscriptions;
    results.push(rows.find((r) => r.item.id === d)?.result);
  }
  expect(results[0]).toMatch(/could not run.*could not be drawn/i);
  expect(results[1]).toBe(results[0]);
});

test("an unanswered acceptance and then a failed reading stay one uncertain copy", async (w) => {
  const id = await w.save({ people: [w.reader] });
  w.options.dropAnswer = true;
  const answer = Pictures.prototype.answer;
  let readings = 0;
  vi.spyOn(Pictures.prototype, "answer").mockImplementation(async function (this: Pictures, input) {
    if (++readings === 2) throw new Error("second drawing");
    return answer.call(this, input);
  });
  await w.send(id);
  const after = await told(w);
  expect(readings).toBe(2);
  expect(after.reports).toHaveLength(1);
  expect(after.activity).toMatchObject({
    recipients: 1,
    delivered: 0,
    unknown: 1,
    failed: 0,
    left: 0,
  });
  expect(after.owner).toMatch(/0 of 1 sent.*may have arrived/i);
});
