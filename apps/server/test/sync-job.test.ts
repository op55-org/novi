import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SyncedKind } from "@novi/connectors";
import { datasourceRoutes, type FormValue } from "@novi/core";
import { postgres } from "@novi/sql";
import { sql } from "drizzle-orm";
import { PgUpdateBase } from "drizzle-orm/pg-core";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { jobs } from "../src/db/schema.ts";
import { syncedEngine } from "../src/engines.ts";
import type { JobHandler, JobQueue, JobRun } from "../src/jobs/queue.ts";
import { registerJobs } from "../src/jobs/schedule.ts";
import { createFakeDriver, fakeState } from "./support/fake-driver.ts";
import { createTestServer, type TestClient, type TestServer } from "./support/server.ts";
import { opening, waitFor } from "./support/waiting.ts";

/**
 * The `sync` job of a synced source reads the published copy's tables only
 * after its own sync published it, and never when its job was taken from
 * it or stopped as it published: a server that lost its job reads nothing.
 */

const calls = vi.hoisted(() => ({
  tables: 0,
  /** The hold `syncCopy` gives what follows its publish, and the one the tables were read under. */
  given: async () => true,
  held: [] as unknown[],
  /** The sources whose copies were begun, and what each waits for before it is published. */
  copies: [] as string[],
  publish: Promise.resolve(),
}));
vi.mock("../src/datasources/synced.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/datasources/synced.ts")>()),
  // Publishes, and runs what follows under its claim, as `syncCopy` does.
  syncCopy: async (
    _services: unknown,
    id: string,
    options: {
      signal: AbortSignal;
      afterPublish?: (hold: () => Promise<boolean>) => Promise<void>;
    },
  ) => {
    calls.copies.push(id);
    await calls.publish;
    if (options.afterPublish && !options.signal.aborted) await options.afterPublish(calls.given);
    return "published";
  },
}));
vi.mock("../src/datasources/sync.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/datasources/sync.ts")>()),
  syncDatasource: async (_services: unknown, _id: string, options: { hold?: unknown }) => {
    calls.tables++;
    calls.held.push(options.hold);
  },
}));

const kind: SyncedKind = {
  id: "ledger",
  displayName: "Ledger",
  experimental: false,
  form: { sections: [{ controls: [{ key: "book", kind: "text", label: "Book" }] }] },
  limits: { defaultIntervalMinutes: 30, minIntervalMinutes: 10 },
  scope: (config) => ({ book: config.book ?? null }),
  connect: async () => {
    throw new Error("Not reached.");
  },
};

const syncDir = mkdtempSync(join(tmpdir(), "novi-sync-job-"));
let server: TestServer;
let admin: TestClient;
let handler: JobHandler;
let id: string;

beforeAll(async () => {
  server = await createTestServer({
    engines: [
      syncedEngine(kind),
      { driver: createFakeDriver({ ...fakeState(), password: "pw" }), dialect: postgres },
    ],
    env: { NOVI_SYNC_DIR: syncDir },
  });
  admin = await server.setupAdmin();
  id = (
    await admin.ok(datasourceRoutes.create, {
      body: { name: "Ledger", engine: "ledger", settings: { book: "a" }, access: "none" },
    })
  ).id;
  const handlers = new Map<string, JobHandler>();
  const capturing = {
    ...server.services.jobs,
    register: (name: string, each: JobHandler) => handlers.set(name, each),
    schedule: () => undefined,
  } as JobQueue;
  registerJobs({ ...server.services, jobs: capturing });
  const sync = handlers.get("sync");
  if (!sync) throw new Error("No sync job.");
  handler = sync;
});
beforeEach(() => {
  calls.copies = [];
  calls.publish = Promise.resolve();
  calls.tables = 0;
});
afterAll(async () => {
  await server.stop();
  rmSync(syncDir, { recursive: true, force: true });
});

/** A run of the job `job` as the queue gives it, whose signals the test aborts. */
function runOf(job: string) {
  const [stop, leave] = [new AbortController(), new AbortController()];
  const run: JobRun = {
    id: job,
    attempt: 1,
    signal: stop.signal,
    abandoned: leave.signal,
    holds: async () => true,
  };
  return { run, stop, leave };
}

async function add(name: string, engine: string, settings: FormValue): Promise<string> {
  const { id } = await admin.ok(datasourceRoutes.create, {
    body: { name, engine, settings, access: "none" },
  });
  return id;
}

/** The status of the one job of a source. */
async function status(of: string) {
  const { db } = server.services;
  const [job] = await db.select().from(jobs).where(sql`${jobs.payload} ->> 'datasourceId' = ${of}`);
  return job?.status;
}

/** Answers of the database, more than a handler asks for before it writes its copy. */
async function answers(): Promise<void> {
  for (let n = 0; n < 5; n++) await server.services.db.execute(sql`select 1`);
}

describe("a synced source's sync job", () => {
  it("reads the tables of a copy its own sync published", async () => {
    await handler({ datasourceId: id }, runOf("job").run);
    expect(calls.tables).toBe(1);
    // Under the claim of the sync that published it.
    expect(calls.held).toEqual([calls.given]);
  });

  it("reads nothing at all when its job ended as it published", async () => {
    const { run, stop } = runOf("job");
    const publish = opening();
    calls.publish = publish.promise;
    const ran = handler({ datasourceId: id }, run);
    await waitFor(() => calls.copies.length === 1, "the copy");
    stop.abort(new Error("Its lease ran out."));
    publish.open();
    await ran;
    expect(calls.tables).toBe(0);
  });
});

describe("the syncs of one server", () => {
  it("leave a copy that could only wait in the queue, while a database's goes on beside it", async () => {
    await server.services.db.delete(jobs);
    const first = await add("One", "ledger", { book: "one" });
    server.clock.advance(1);
    const second = await add("Two", "ledger", { book: "two" });
    server.clock.advance(1);
    const database = await add("Shop", "fake", { host: "h", database: "d", password: "pw" });
    const publish = opening();
    calls.publish = publish.promise;
    const working = server.services.jobs.runDue();
    try {
      await waitFor(async () => (await status(database)) === "done", "the database's sync");
      expect(calls.copies).toEqual([first]);
      expect(await status(second)).toBe("queued");
      publish.open();
      await working;
      // After them, whatever else a schedule found due.
      expect(calls.copies.slice(0, 2)).toEqual([first, second]);
    } finally {
      publish.open();
      await working;
    }
  });

  it("write one copy at a time, whatever is deleted as the next is claimed", async () => {
    await server.services.db.delete(jobs);
    const first = await add("Three", "ledger", { book: "three" });
    const publish = opening();
    calls.publish = publish.promise;
    // The claim beside the first copy's, held between being written and being sent.
    const [claiming, claim] = [opening(), opening()];
    const send = PgUpdateBase.prototype.then;
    let held = false;
    const sending = vi.spyOn(PgUpdateBase.prototype, "then").mockImplementation(function (
      this: PgUpdateBase<never, never>,
      ...args
    ) {
      const { sql: text, params } = this.toSQL();
      if (held || !text.includes("skip locked") || !JSON.stringify(params).includes(first))
        return send.apply(this, args);
      held = true;
      claiming.open();
      return claim.promise.then(() => send.apply(this, args));
    });
    const working = server.services.jobs.runDue();
    try {
      await claiming.promise;
      await waitFor(() => calls.copies.length === 1, "the first copy");
      const second = await add("Four", "ledger", { book: "four" });
      await admin.ok(datasourceRoutes.delete, { params: { id: first } });
      claim.open();
      await waitFor(async () => (await status(second)) === "running", "the second's claim");
      await answers();
      expect(calls.copies).toEqual([first]);
      publish.open();
      await working;
      expect(calls.copies.slice(0, 2)).toEqual([first, second]);
    } finally {
      claim.open();
      publish.open();
      await working;
      sending.mockRestore();
    }
  });

  it("wait for a copy only until they are stopped, and for none its queue gave up on", async () => {
    const publish = opening();
    calls.publish = publish.promise;
    const [stuck, stopped, next] = [runOf("stuck"), runOf("stopped"), runOf("next")];
    const running = [handler({ datasourceId: id }, stuck.run)];
    try {
      await waitFor(() => calls.copies.length === 1, "the first copy");
      const stopping = handler({ datasourceId: id }, stopped.run);
      await answers();
      const waiting = handler({ datasourceId: id }, next.run);
      running.push(waiting);
      await answers();
      const reason = new Error("The server stopped.");
      stopped.stop.abort(reason);
      await expect(stopping).rejects.toBe(reason);
      // Told to stop, the first may still be writing.
      stuck.stop.abort(new Error("It ran past its time limit."));
      await answers();
      expect(calls.copies).toHaveLength(1);
      stuck.leave.abort();
      await waitFor(() => calls.copies.length === 2, "the next copy");
      expect(server.logs.lines.map(({ msg }) => msg)).toContain(
        "A synced source's sync did not stop when told to; the server's next copy no longer waits for it.",
      );
    } finally {
      stuck.leave.abort();
      publish.open();
      await Promise.all(running);
    }
  });
});
