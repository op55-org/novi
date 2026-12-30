import { setTimeout as pause } from "node:timers/promises";
import { newId, settingsRoutes } from "@novi/core";
import { and, asc, count, eq, inArray, type SQLWrapper, sql } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { type Database, rowsOf } from "../src/db/database.ts";
import { auditEvents, jobs, queryExecutions } from "../src/db/schema.ts";
import { pruneKeptRecords, reuseRoom } from "../src/jobs/retention.ts";
import type { Services } from "../src/services.ts";
import { CLUSTER_DATABASES, type Cluster, ON_POSTGRES, startCluster } from "./support/cluster.ts";
import { createTestServer, type TestClient, type TestServer } from "./support/server.ts";

// Waits as it does, until a test has it otherwise.
vi.mock("node:timers/promises", async (original) => {
  const timers = await original<typeof import("node:timers/promises")>();
  return { ...timers, setTimeout: vi.fn(timers.setTimeout) };
});

/**
 * Runs' records and the audit trail are kept for as many days as an
 * administrator says, or all of it: the hourly prune removes what is older,
 * oldest first, in bounded statements, and servers pruning at once neither
 * wait for nor undo each other.
 */

const DAY = 24 * 60 * 60_000;
/** What the rows seeded here are recorded as, so the server's own stay out of the counts. */
const SEEDED_RUN = "retention-seed";
const SEEDED_EVENT = "retention.seed";

/** Records one run per age, in days before `now`; answers their ids in the same order. */
async function seedRuns(db: Database, now: Date, ages: readonly number[]): Promise<string[]> {
  const rows = ages.map((age) => ({
    id: newId(),
    startedAt: new Date(now.getTime() - age * DAY),
    context: SEEDED_RUN,
  }));
  if (rows.length > 0) await db.insert(queryExecutions).values(rows);
  return rows.map((row) => row.id);
}

/** The audit trail's records of changes to the settings. */
function settingsEvents(db: Database) {
  return db
    .select({ id: auditEvents.id, details: auditEvents.details })
    .from(auditEvents)
    .where(eq(auditEvents.action, "settings.update"));
}

/** Records one audit event per age, in days before `now`. */
async function seedEvents(db: Database, now: Date, ages: readonly number[]): Promise<string[]> {
  const rows = ages.map((age) => ({
    id: newId(),
    at: new Date(now.getTime() - age * DAY),
    actorType: "system",
    action: SEEDED_EVENT,
    entityType: "settings",
    details: {},
  }));
  if (rows.length > 0) await db.insert(auditEvents).values(rows);
  return rows.map((row) => row.id);
}

/** The ages, in whole days before `now`, of the seeded runs still recorded, oldest first. */
async function runAges(db: Database, now: Date): Promise<number[]> {
  const rows = await db
    .select({ at: queryExecutions.startedAt })
    .from(queryExecutions)
    .where(eq(queryExecutions.context, SEEDED_RUN))
    .orderBy(asc(queryExecutions.startedAt));
  return rows.map((row) => Math.round((now.getTime() - row.at.getTime()) / DAY));
}

async function eventAges(db: Database, now: Date): Promise<number[]> {
  const rows = await db
    .select({ at: auditEvents.at })
    .from(auditEvents)
    .where(eq(auditEvents.action, SEEDED_EVENT))
    .orderBy(asc(auditEvents.at));
  return rows.map((row) => Math.round((now.getTime() - row.at.getTime()) / DAY));
}

async function clearSeeds(db: Database): Promise<void> {
  await db.delete(queryExecutions).where(eq(queryExecutions.context, SEEDED_RUN));
  await db.delete(auditEvents).where(eq(auditEvents.action, SEEDED_EVENT));
}

/** Runs the hourly prune as the queue runs it. */
async function pruneAt({ db, jobs: queue }: Pick<Services, "db" | "jobs">): Promise<void> {
  await queue.enqueue(db, { kind: "prune", dedupeKey: "prune", maxAttempts: 1 });
  while (await queue.runNext()) {}
}

const textOf = (query: SQLWrapper | string) =>
  typeof query === "string" ? query : new PgDialect().sqlToQuery(query.getSQL()).sql;

/** Fails each vacuum asked of `db`, and lists them. */
function failingVacuums(db: Database): string[] {
  const asked: string[] = [];
  const execute = db.execute.bind(db);
  vi.spyOn(db, "execute").mockImplementation((query) => {
    const text = textOf(query);
    if (!text.startsWith("vacuum")) return execute(query);
    asked.push(text);
    return Promise.reject(new Error("There is no room.")) as never;
  });
  return asked;
}

describe("how long runs and the audit trail are kept", () => {
  let server: TestServer;
  let admin: TestClient;
  let viewer: TestClient;
  beforeAll(async () => {
    server = await createTestServer();
    admin = await server.setupAdmin();
    viewer = await server.addUser(admin, { email: "viewer@example.com", name: "Viewer" });
  });
  afterAll(() => server.stop());
  afterEach(() => clearSeeds(server.services.db));

  /** Sets the two settings as an administrator. */
  const keep = async (runsKeptDays: number | null, auditKeptDays: number | null) => {
    const { revision } = await admin.ok(settingsRoutes.get, {});
    await admin.ok(settingsRoutes.update, { body: { revision, runsKeptDays, auditKeptDays } });
  };

  const prune = () => pruneAt(server.services);

  it("keeps 90 days of runs and two years of the audit trail until an administrator says otherwise", async () => {
    const settings = await viewer.ok(settingsRoutes.get, {});
    expect(settings).toMatchObject({ runsKeptDays: 90, auditKeptDays: 730 });
    const now = server.clock.now();
    await seedRuns(server.services.db, now, [400, 91, 89, 10, 0]);
    await seedEvents(server.services.db, now, [1000, 731, 729, 10]);
    await prune();
    expect(await runAges(server.services.db, now)).toEqual([89, 10, 0]);
    expect(await eventAges(server.services.db, now)).toEqual([729, 10]);
  });

  it("removes what is older than the settings say as the clock moves on, and nothing when told to keep everything", async () => {
    await keep(30, null);
    const start = server.clock.now();
    await seedRuns(server.services.db, start, [31, 29, 1]);
    await seedEvents(server.services.db, start, [5000, 31, 1]);
    await prune();
    expect(await runAges(server.services.db, start)).toEqual([29, 1]);
    expect(await eventAges(server.services.db, start)).toEqual([5000, 31, 1]);
    // Two days later the run of 29 days is 31 days old.
    server.clock.advance(2 * DAY);
    await prune();
    expect(await runAges(server.services.db, start)).toEqual([1]);
    await keep(null, 30);
    await seedRuns(server.services.db, start, [5000]);
    await prune();
    expect(await runAges(server.services.db, start)).toEqual([5000, 1]);
    // 31 and 1 days old at the start are 33 and 3 now.
    expect(await eventAges(server.services.db, start)).toEqual([1]);
    await keep(90, 730);
  });

  it.each([
    { days: 90, left: ["sampled a week ago", "failed to sample", "a person's"] },
    { days: 3, left: [] },
    { days: null, left: ["sampled", "sampled a week ago", "failed to sample", "a person's"] },
  ])("keeps good runs of sampling a week, others for $days days", async ({ days, left }) => {
    const { db } = server.services;
    await keep(days, 730);
    const now = server.clock.now();
    const recorded = (label: string, context: string, age: number, errorCode?: string) => ({
      id: newId(),
      startedAt: new Date(now.getTime() - age),
      context,
      errorCode,
      queryHash: label,
    });
    const runs = [
      recorded("sampled", "profile", 7 * DAY + 1),
      recorded("sampled a week ago", "profile", 7 * DAY),
      recorded("failed to sample", "profile", 7 * DAY + 1000, "timeout"),
      recorded("a person's", "question", 7 * DAY + 1000),
    ];
    await db.insert(queryExecutions).values(runs);
    await prune();
    const ids = runs.map((run) => run.id);
    const kept = await db
      .delete(queryExecutions)
      .where(inArray(queryExecutions.id, ids))
      .returning({ label: queryExecutions.queryHash });
    expect(kept.map((run) => run.label).sort()).toEqual([...left].sort());
    await keep(90, 730);
  });

  it("removes the oldest first, at most a batch in one statement", async () => {
    const now = server.clock.now();
    // Inserted out of order, so the order removed is the times', not the rows'.
    const ages = Array.from({ length: 25 }, (_, index) => 100 + ((index * 7) % 25));
    await seedRuns(server.services.db, now, [...ages, 5]);
    const first = await pruneKeptRecords(server.services.db, now, { batch: 10, batches: 1 });
    expect(first.runs).toBe(10);
    // The ten oldest are gone: 124 down to 115.
    expect(await runAges(server.services.db, now)).toEqual([
      114, 113, 112, 111, 110, 109, 108, 107, 106, 105, 104, 103, 102, 101, 100, 5,
    ]);
    const rest = await pruneKeptRecords(server.services.db, now, { batch: 10 });
    expect(rest.runs).toBe(15);
    expect(await runAges(server.services.db, now)).toEqual([5]);
  });

  it("leaves others as long after each statement as it took", async () => {
    const { db } = server.services;
    const took = [40, 700, 5];
    let asked = 0;
    vi.useFakeTimers({ toFake: ["performance"] });
    vi.mocked(pause).mockResolvedValue(undefined);
    vi.spyOn(db, "execute").mockImplementation((async () => {
      vi.advanceTimersByTime(took[asked++] ?? 0);
      return { rows: [{ n: 1 }] };
    }) as never);
    try {
      await pruneKeptRecords(db, server.clock.now(), { batch: 1, batches: took.length });
      const paused = vi.mocked(pause).mock.calls.map(([ms]) => ms);
      expect(paused.slice(0, took.length)).toEqual(took);
    } finally {
      vi.useRealTimers();
      vi.restoreAllMocks();
      vi.mocked(pause).mockReset();
    }
  });

  it("hears a stop while it pauses, and leaves the rest of the job to the next hour", async () => {
    const stopped = await createTestServer();
    const { db, jobs: queue } = stopped.services;
    const timers =
      await vi.importActual<typeof import("node:timers/promises")>("node:timers/promises");
    const execute = db.execute.bind(db);
    const deletes = vi.spyOn(db, "delete");
    let stopping: Promise<void> | undefined;
    vi.useFakeTimers({ toFake: ["performance"] });
    vi.spyOn(db, "execute").mockImplementation((query) => {
      if (!textOf(query).includes("with gone as")) return execute(query);
      vi.advanceTimersByTime(10 * 60_000);
      return Promise.resolve({ rows: [{ n: 1000 }] }) as never;
    });
    vi.mocked(pause).mockImplementation((ms, value, options) => {
      const pausing = timers.setTimeout(ms, value, options);
      deletes.mockClear();
      stopping = queue.stop();
      return pausing;
    });
    try {
      await pruneAt(stopped.services);
      expect(stopping).toBeDefined();
      await stopping;
      // The pause of ten minutes itself, which the queue would leave behind after its thirty seconds.
      expect(vi.mocked(pause).mock.settledResults.at(-1)?.type).toBe("rejected");
      expect(deletes).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
      vi.restoreAllMocks();
      vi.mocked(pause).mockReset();
      await stopped.stop();
    }
  });

  it("lets only administrators change them, the audit trail to no fewer than 30 days, and records the change", async () => {
    const read = await admin.ok(settingsRoutes.get, {});
    await viewer.fails(
      settingsRoutes.update,
      { body: { revision: read.revision, runsKeptDays: 1 } },
      "forbidden",
    );
    for (const body of [
      { auditKeptDays: 29 },
      { runsKeptDays: 0 },
      { runsKeptDays: 1.5 },
      { auditKeptDays: 36_501 },
    ]) {
      await admin.fails(
        settingsRoutes.update,
        { body: { revision: read.revision, ...body } },
        "invalid-request",
      );
    }
    const earlier = await settingsEvents(server.services.db);
    const changed = await admin.ok(settingsRoutes.update, {
      body: { revision: read.revision, runsKeptDays: 1, auditKeptDays: null },
    });
    expect(changed).toMatchObject({
      runsKeptDays: 1,
      auditKeptDays: null,
      revision: read.revision + 1,
    });
    // Read again as stored, not as the update answered.
    expect(await viewer.ok(settingsRoutes.get, {})).toMatchObject({
      runsKeptDays: 1,
      auditKeptDays: null,
    });
    // Events at one moment of the test's clock are told apart by being new, not by time.
    const recorded = (await settingsEvents(server.services.db)).filter(
      (event) => !earlier.some((before) => before.id === event.id),
    );
    expect(recorded).toHaveLength(1);
    expect(recorded[0]?.details).toEqual({
      changed: [
        { setting: "runsKeptDays", from: 90, to: 1 },
        { setting: "auditKeptDays", from: 730, to: null },
      ],
    });
    await keep(90, 730);
  });
});

describe("the room of deleted rows", () => {
  let server: TestServer;
  beforeAll(async () => {
    server = await createTestServer();
  });
  afterAll(() => server.stop());
  afterEach(() => vi.restoreAllMocks());

  it("is used again in embedded mode: the files stand still while deletion goes on", async () => {
    const { services, clock } = server;
    const sizes: number[] = [];
    for (let round = 0; round < 8; round++) {
      await seedRuns(services.db, clock.now(), Array(2000).fill(0));
      clock.advance(91 * DAY);
      await pruneAt(services);
      const [row] = rowsOf(
        await services.db.execute(sql`select pg_total_relation_size('query_executions') as bytes`),
      );
      sizes.push(Number(row?.bytes));
    }
    expect(await runAges(services.db, clock.now())).toEqual([]);
    // An index has the room of a page again one sweep later, so not from the first round on.
    expect(sizes[7]).toBeLessThan(1.3 * (sizes[3] ?? 0));
  });

  it("waits an hour where it cannot be had: what was deleted stays so, and the next table has its turn", async () => {
    const { services, clock } = server;
    const asked = failingVacuums(services.db);
    await seedRuns(services.db, clock.now(), [91, 1]);
    await pruneAt(services);
    expect(asked[0]).toBe('vacuum "query_executions"');
    expect(new Set(asked).size).toBe(6);
    expect(asked).toHaveLength(6);
    expect(await runAges(services.db, clock.now())).toEqual([1]);
    const ended = await services.db
      .select({ status: jobs.status })
      .from(jobs)
      .where(and(eq(jobs.kind, "prune"), inArray(jobs.status, ["queued", "running", "failed"])));
    expect(ended).toEqual([]);
  });

  it("lets others in between two tables, and stops there when told to", async () => {
    const stopping = new AbortController();
    let taken = 0;
    const execute = () => {
      taken++;
      setImmediate(() => stopping.abort());
      return Promise.resolve();
    };
    await reuseRoom({ db: { execute } as never, logger: server.logs }, stopping.signal);
    expect(taken).toBe(1);
  });

  it("is the database's own to use again where servers share one", async () => {
    const cluster = await startCluster({ servers: 1, statementLimit: 1, database: "pglite" });
    try {
      const services = cluster.servers[0]?.novi.services;
      if (!services) throw new Error("No server.");
      const asked = failingVacuums(services.db);
      await seedRuns(cluster.db, new Date(), [91]);
      await pruneAt(services);
      expect(await runAges(cluster.db, new Date())).toEqual([]);
      expect(asked).toEqual([]);
    } finally {
      await cluster.stop();
    }
  });
});

describe.each(CLUSTER_DATABASES)("two servers pruning at once, on %s", (kind) => {
  let cluster: Cluster | null = null;
  afterEach(async () => {
    await cluster?.stop();
    cluster = null;
  });

  it("remove each old row once, and none of the newer", async () => {
    cluster = await startCluster({ servers: 2, statementLimit: 1, database: kind });
    const now = new Date();
    const old = Array.from({ length: 200 }, (_, index) => 91 + index);
    await seedRuns(cluster.db, now, [...old, 89, 1]);
    await seedEvents(cluster.db, now, [...old.map((age) => age + 700), 729]);
    const [one, two] = await Promise.all(
      cluster.servers.map((server) => pruneKeptRecords(server.database.db, now, { batch: 10 })),
    );
    expect((one?.runs ?? 0) + (two?.runs ?? 0)).toBe(200);
    expect((one?.audit ?? 0) + (two?.audit ?? 0)).toBe(200);
    expect(await runAges(cluster.db, now)).toEqual([89, 1]);
    expect(await eventAges(cluster.db, now)).toEqual([729]);
  });
});

describe(ON_POSTGRES, () => {
  let cluster: Cluster | null = null;
  afterEach(async () => {
    await cluster?.stop();
    cluster = null;
  });

  it.skipIf(!CLUSTER_DATABASES.includes("postgres"))(
    "a sweep passes over rows another server's sweep holds, never waiting for them",
    async () => {
      cluster = await startCluster({ servers: 1, statementLimit: 1, database: "postgres" });
      const on = cluster;
      const now = new Date();
      const ids = await seedRuns(on.db, now, [200, 199, 198, 197, 196, 195, 1]);
      const held = ids.slice(0, 2);
      // Another sweep has taken the two oldest and not yet ended.
      let release = () => {};
      const released = new Promise<void>((resolve) => {
        release = resolve;
      });
      let taken = () => {};
      const isTaken = new Promise<void>((resolve) => {
        taken = resolve;
      });
      const holding = on.db.transaction(async (tx) => {
        await tx.execute(
          sql`select id from query_executions where id in (${sql.join(
            held.map((id) => sql`${id}::uuid`),
            sql`, `,
          )}) for update`,
        );
        taken();
        await released;
      });
      await isTaken;
      const db = on.servers[0]?.database.db;
      if (!db) throw new Error("No server.");
      const swept = await pruneKeptRecords(db, now, { batch: 2 });
      // Every old row but the two held, while they are still held.
      expect(swept.runs).toBe(4);
      const left = await on.db
        .select({ value: count() })
        .from(queryExecutions)
        .where(and(eq(queryExecutions.context, SEEDED_RUN), inArray(queryExecutions.id, held)));
      expect(left[0]?.value).toBe(2);
      release();
      await holding;
      expect((await pruneKeptRecords(on.db, now, { batch: 2 })).runs).toBe(2);
      expect(await runAges(on.db, now)).toEqual([1]);
    },
  );
});
