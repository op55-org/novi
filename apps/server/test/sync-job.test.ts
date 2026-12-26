import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SyncedKind } from "@novi/connectors";
import { datasourceRoutes } from "@novi/core";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { syncedEngine } from "../src/engines.ts";
import type { JobHandler, JobQueue } from "../src/jobs/queue.ts";
import { registerJobs } from "../src/jobs/schedule.ts";
import { createTestServer, type TestServer } from "./support/server.ts";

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
}));
vi.mock("../src/datasources/synced.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/datasources/synced.ts")>()),
  // Publishes, and runs what follows under its claim, as `syncCopy` does.
  syncCopy: async (
    _services: unknown,
    _id: string,
    options: {
      signal: AbortSignal;
      afterPublish?: (hold: () => Promise<boolean>) => Promise<void>;
    },
  ) => {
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
let handler: JobHandler;
let id: string;

beforeAll(async () => {
  server = await createTestServer({
    engines: [syncedEngine(kind)],
    env: { NOVI_SYNC_DIR: syncDir },
  });
  const admin = await server.setupAdmin();
  id = (
    await admin.ok(datasourceRoutes.create, {
      body: { name: "Ledger", engine: "ledger", settings: { book: "a" }, access: "none" },
    })
  ).id;
  const handlers = new Map<string, JobHandler>();
  const jobs = {
    ...server.services.jobs,
    register: (name: string, each: JobHandler) => handlers.set(name, each),
    schedule: () => undefined,
  } as JobQueue;
  registerJobs({ ...server.services, jobs });
  const sync = handlers.get("sync");
  if (!sync) throw new Error("No sync job.");
  handler = sync;
});
afterAll(async () => {
  await server.stop();
  rmSync(syncDir, { recursive: true, force: true });
});

describe("a synced source's sync job", () => {
  it("reads the tables of a copy its own sync published", async () => {
    calls.tables = 0;
    await handler(
      { datasourceId: id },
      {
        id: "job",
        attempt: 1,
        signal: new AbortController().signal,
        holds: async () => true,
      },
    );
    expect(calls.tables).toBe(1);
    // Under the claim of the sync that published it.
    expect(calls.held).toEqual([calls.given]);
  });

  it("reads nothing at all when its job ended as it published", async () => {
    calls.tables = 0;
    const ended = new AbortController();
    ended.abort(new Error("Its lease ran out."));
    await handler(
      { datasourceId: id },
      { id: "job", attempt: 1, signal: ended.signal, holds: async () => true },
    );
    expect(calls.tables).toBe(0);
  });
});
