import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type Pull,
  type PullBatch,
  type PullEnd,
  type SyncedKind,
  type SyncedRow,
  type SyncedTable,
  throttled,
  WorkingCopy,
} from "@novi/connectors";
import { datasourceRoutes, type Json, NoviError, type Query, runRoutes } from "@novi/core";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { claimSyncFolder } from "../src/datasources/sync-folder.ts";
import { syncCopy, tidyCopies } from "../src/datasources/synced.ts";
import { dataSources, syncedCopies } from "../src/db/schema.ts";
import { syncedEngine } from "../src/engines.ts";
import { createHttpServer } from "../src/start.ts";
import { runError, runResult } from "./support/sample-world.ts";
import { createTestServer, ORIGIN, type TestClient, type TestServer } from "./support/server.ts";

/**
 * What becomes of a synced source's copy when things go wrong, through the
 * server: whatever state the copy is in, an administrator can start it
 * over; a round that cannot finish ends; a working copy is bounded; a wait
 * is at most a day; every failure is recorded, with the form's secrets
 * taken out; and a folder of copies belongs to one installation.
 */

/** The disk's free space, as the sync sees it, while a test sets it. */
const disk = vi.hoisted(() => ({ free: null as number | null, writeFails: false }));
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    async statfs(path: string) {
      const found = await actual.statfs(path);
      if (disk.free === null) return found;
      return { ...found, bsize: 1, blocks: 1_000_000_000_000, bavail: disk.free };
    },
    async writeFile(...args: Parameters<typeof actual.writeFile>) {
      if (disk.writeFails && String(args[0]).endsWith(".duckdb.json")) {
        throw Object.assign(new Error("no space left on device"), { code: "ENOSPC" });
      }
      return actual.writeFile(...args);
    },
  };
});

const KEY = "ledger-key-0c1f9a77";

const ENTRIES: SyncedTable = {
  name: "entries",
  key: ["id"],
  columns: [
    { name: "id", type: "integer" },
    { name: "amount", type: "integer" },
  ],
};

/** What the test steers. */
const service = {
  rows: [] as SyncedRow[],
  /** The next pull asks to wait this long. */
  wait: null as number | null,
  /** The mark the pull of `entries` ends with. */
  mark: null as Json,
  /** The next connection fails with this. */
  refuse: null as Error | null,
  /** The pull waits here, until it is aborted. */
  hold: null as Promise<void> | null,
  holding: null as (() => void) | null,
  /** How long a connection test takes to answer. */
  testMs: 0,
};

const ledger: SyncedKind = {
  id: "ledger",
  displayName: "Ledger",
  form: {
    sections: [
      {
        controls: [
          { key: "book", kind: "text", label: "Book", required: true },
          { key: "key", kind: "secret", label: "Key", required: true },
        ],
      },
    ],
  },
  limits: { defaultIntervalMinutes: 30, minIntervalMinutes: 10 },
  scope: (config) => ({ book: String(config.book ?? "") }),
  async connect() {
    if (service.refuse) throw service.refuse;
    return {
      async test() {
        await new Promise((resolve) => setTimeout(resolve, service.testMs));
        return { version: "ledger 1" };
      },
      tables: async () => [ENTRIES],
      async pull(_table, request): Promise<Pull> {
        if (service.wait !== null) {
          const wait = service.wait;
          service.wait = null;
          throw throttled(wait, "The ledger asked Novi to wait.");
        }
        const rows = [...service.rows];
        async function* batches(): AsyncGenerator<PullBatch, PullEnd> {
          if (service.hold) {
            service.holding?.();
            const hold = service.hold;
            await new Promise<void>((resolve, reject) => {
              hold.then(resolve);
              request.signal.addEventListener("abort", () => reject(request.signal.reason), {
                once: true,
              });
            });
          }
          // A pull that goes on after its one batch has nothing more to give.
          if (request.resume === null) yield { rows, resume: rows.length };
          return { mark: service.mark };
        }
        return { replaces: { kind: "table" }, batches: batches() };
      },
      async close() {},
    };
  },
};

const syncDir = mkdtempSync(join(tmpdir(), "novi-copy-states-"));
let server: TestServer;
let admin: TestClient;

beforeAll(async () => {
  server = await createTestServer({
    engines: [syncedEngine(ledger)],
    env: { NOVI_SYNC_DIR: syncDir },
  });
  admin = await server.setupAdmin();
});
afterAll(async () => {
  await server.stop();
  rmSync(syncDir, { recursive: true, force: true });
});
beforeEach(() => {
  service.rows = [
    { id: 1, amount: 10 },
    { id: 2, amount: 20 },
  ];
  service.wait = null;
  service.mark = null;
  service.refuse = null;
  service.hold = null;
  service.holding = null;
  service.testMs = 0;
  disk.free = null;
  disk.writeFails = false;
});
afterEach(() => vi.restoreAllMocks());

let sources = 0;
async function addLedger(): Promise<string> {
  const created = await admin.ok(datasourceRoutes.create, {
    body: {
      name: `Ledger ${++sources}`,
      engine: "ledger",
      settings: { book: `book ${sources}`, key: KEY },
      access: "query",
    },
  });
  return created.id;
}

async function runJobs(): Promise<void> {
  while (await server.services.jobs.runNext()) {
    // Next.
  }
}

const native = (datasourceId: string, text: string): Query => ({
  type: "native",
  version: 1,
  language: "sql",
  datasourceId,
  text,
  tags: [],
});

const total = async (id: string) => {
  const result = await runResult(admin, runRoutes.adHoc, {
    body: { query: native(id, "SELECT sum(amount) AS total FROM entries"), fresh: true },
  });
  return Number((result.data[0] as unknown[])[0]);
};

const detail = (id: string) => admin.ok(datasourceRoutes.get, { params: { id } });

async function copyRow(id: string) {
  const [row] = await server.services.db
    .select()
    .from(syncedCopies)
    .where(eq(syncedCopies.datasourceId, id));
  if (!row) throw new Error("No copy.");
  return row;
}

/** One pass of the source's sync, as its job runs it. */
const pass = (id: string, budgetMs?: number) =>
  syncCopy(server.services, id, {
    jobId: "0193b000-0000-7000-8000-0000000000c1",
    signal: new AbortController().signal,
    ...(budgetMs === undefined ? {} : { budgetMs }),
  }).catch((error: unknown) => error);

describe("starting a copy over", () => {
  type State = "missing" | "damaged" | "newer" | "another working copy" | "a sync under way";
  const states: State[] = [
    "missing",
    "damaged",
    "newer",
    "another working copy",
    "a sync under way",
  ];
  for (const state of states) {
    it(`works when the copy is ${state}`, async () => {
      const id = await addLedger();
      await runJobs();
      expect(await total(id)).toBe(30);
      const folder = join(syncDir, id);
      const published = (await copyRow(id)).file ?? "";
      let running: Promise<unknown> | null = null;
      switch (state) {
        case "missing":
          for (const name of readdirSync(folder)) rmSync(join(folder, name), { recursive: true });
          break;
        case "damaged":
          writeFileSync(join(folder, `${published}.json`), "{ not json");
          break;
        case "newer":
          writeFileSync(
            join(folder, `${published}.json`),
            JSON.stringify({ version: 9, release: "9.9.9", tables: [] }),
          );
          break;
        case "another working copy": {
          // A working copy left by a release whose record of progress this one cannot read.
          const file = "work-older.duckdb";
          const copy = await WorkingCopy.open({
            file: join(folder, file),
            base: null,
            tempDirectory: folder,
          });
          copy.close();
          await server.services.db
            .update(syncedCopies)
            .set({
              working: {
                version: 1,
                file,
                scope: { book: "elsewhere" },
                startedAt: new Date().toISOString(),
                requests: 0,
              },
            })
            .where(eq(syncedCopies.datasourceId, id));
          break;
        }
        case "a sync under way": {
          const reached = new Promise<void>((resolve) => {
            service.holding = resolve;
          });
          service.hold = new Promise<void>(() => undefined);
          running = pass(id);
          await reached;
          break;
        }
      }
      service.rows = [{ id: 1, amount: 100 }];
      await admin.ok(datasourceRoutes.startCopyOver, { params: { id } });
      // Until the copy is made again, questions say so.
      const meanwhile = await runError(admin, runRoutes.adHoc, {
        body: { query: native(id, "SELECT 1 AS one"), fresh: true },
      });
      expect(meanwhile.message).toMatch(/making this data source's copy/);
      if (running) {
        // The sync under way no longer holds the copy: it stops and records nothing.
        service.hold = null;
        expect(await running).toBe("unfinished");
      }
      await runJobs();
      expect(await total(id)).toBe(100);
      const after = await detail(id);
      expect(after.sync.status).toBe("ok");
      expect(after.copy?.lastRun?.outcome).toBe("published");
    });
  }

  it("is an administrator's to ask: anyone else is answered alike whether the source is there or not", async () => {
    const id = await addLedger();
    const missing = "0193a000-0000-7000-8000-0000000000ff";
    const analyst = await server.addUser(admin, {
      email: `analyst-${sources}@example.com`,
      name: "Analyst",
    });
    // They may use the source's data, and still not manage its copy.
    const theirs = await analyst.ok(datasourceRoutes.list, {});
    expect(theirs.datasources.map((source) => source.id)).toContain(id);
    const routes = [
      datasourceRoutes.startCopyOver,
      datasourceRoutes.sync,
      datasourceRoutes.stopSync,
      datasourceRoutes.get,
    ];
    for (const route of routes) {
      const there = await analyst.call(route, { params: { id } });
      const notThere = await analyst.call(route, { params: { id: missing } });
      expect({ route: route.path, status: there.status }).toEqual({
        route: route.path,
        status: 403,
      });
      expect({ route: route.path, ...notThere, headers: null }).toEqual({
        route: route.path,
        ...there,
        headers: null,
      });
      // An administrator, who may see every source, is told one is not there.
      await admin.fails(route, { params: { id: missing } }, "not-found");
    }
  });
});

describe("a pass that reads for a while", () => {
  it("goes on while it holds its claim, writing where it has got, and publishes", async () => {
    const id = await addLedger();
    await runJobs();
    service.rows = [{ id: 4, amount: 40 }];
    // The service takes a few of the pass's progress ticks to answer.
    service.hold = new Promise<void>((resolve) => setTimeout(resolve, 3_500));
    expect(await pass(id)).toBe("published");
    expect(await total(id)).toBe(40);
    // Its log line says how many rows it wrote, in a field the log's redaction leaves be.
    const published = server.logs.lines.filter(
      (line) => line.msg === "Published a synced source's copy." && line.datasourceId === id,
    );
    expect(published.at(-1)).toMatchObject({ rowCount: 1 });
  });
});

describe("a copy's declaration this release cannot build on", () => {
  it("is made again by the sync itself when it is damaged or older, saying so", async () => {
    for (const text of ["{ not json", JSON.stringify({ version: 0, tables: [] })]) {
      const id = await addLedger();
      await runJobs();
      const published = (await copyRow(id)).file ?? "";
      writeFileSync(join(syncDir, id, `${published}.json`), text);
      service.rows = [{ id: 9, amount: 9 }];
      expect(await pass(id)).toBe("published");
      expect(await total(id)).toBe(9);
      expect((await detail(id)).copy?.lastRun?.note).toMatch(/made it again/);
    }
  });

  it("is refused when a newer release wrote it, naming the release, and recorded", async () => {
    const id = await addLedger();
    await runJobs();
    const published = (await copyRow(id)).file ?? "";
    writeFileSync(
      join(syncDir, id, `${published}.json`),
      JSON.stringify({ version: 9, release: "9.9.9", tables: [] }),
    );
    const failed = await pass(id);
    expect(failed).toBeInstanceOf(NoviError);
    const after = await detail(id);
    expect(after.sync.status).toBe("failed");
    expect(after.sync.lastError).toMatch(/newer release of Novi \(9\.9\.9\).*start the copy over/);
  });
});

describe("a round that cannot finish", () => {
  it("ends after a day, by the database's clock, and the next sync begins again", async () => {
    const id = await addLedger();
    await runJobs();
    // A sync stops part way, leaving its working copy.
    service.rows = [{ id: 5, amount: 50 }];
    const reached = new Promise<void>((resolve) => {
      service.holding = resolve;
    });
    service.hold = new Promise<void>(() => undefined);
    const stopping = new AbortController();
    const first = syncCopy(server.services, id, {
      jobId: "0193b000-0000-7000-8000-0000000000c2",
      signal: stopping.signal,
    });
    await reached;
    stopping.abort();
    expect(await first).toBe("unfinished");
    service.hold = null;
    const left = await copyRow(id);
    expect(left.working).not.toBeNull();
    // Its round began two days ago.
    await server.services.db
      .update(syncedCopies)
      .set({
        working: {
          ...(left.working as NonNullable<typeof left.working>),
          roundStartedAt: new Date(Date.now() - 2 * 24 * 60 * 60_000).toISOString(),
        },
      })
      .where(eq(syncedCopies.datasourceId, id));
    expect(await pass(id)).toBe("unfinished");
    const ended = await detail(id);
    expect(ended.sync.status).toBe("unfinished");
    expect(ended.sync.lastError).toMatch(/still reading after 24 hours/);
    expect((await copyRow(id)).working).toBeNull();
    expect(existsSync(join(syncDir, id, left.working?.file ?? ""))).toBe(false);
    expect(await total(id)).toBe(30);
    expect(await pass(id)).toBe("published");
    expect(await total(id)).toBe(50);
  });

  it("ends when a pass reads nothing in its time", async () => {
    const id = await addLedger();
    await runJobs();
    expect(await pass(id, 0)).toBe("unfinished");
    const ended = await detail(id);
    expect(ended.sync.status).toBe("unfinished");
    expect(ended.sync.lastError).toMatch(/read nothing from the service in its time/);
    expect(ended.copy?.lastRun?.outcome).toBe("unfinished");
  });
});

describe("a working copy's bounds", () => {
  it("stops a sync whose copy grows past the source's largest, discarding it, and says so", async () => {
    const id = await addLedger();
    await runJobs();
    await server.services.db
      .update(dataSources)
      .set({ copyLimitGb: 0 })
      .where(eq(dataSources.id, id));
    expect(await pass(id)).toBeInstanceOf(NoviError);
    const after = await detail(id);
    expect(after.sync.status).toBe("failed");
    expect(after.sync.lastError).toMatch(/grew past this data source's largest copy/);
    expect((await copyRow(id)).working).toBeNull();
    expect(readdirSync(join(syncDir, id)).filter((name) => name.startsWith("work-"))).toEqual([]);
    expect(await total(id)).toBe(30);
  });

  it("stops a sync when the disk is nearly full", async () => {
    const id = await addLedger();
    await runJobs();
    disk.free = 1024 ** 3;
    expect(await pass(id)).toBeInstanceOf(NoviError);
    expect((await detail(id)).sync.lastError).toMatch(/disk Novi keeps copies on is nearly full/);
    disk.free = null;
    expect(await pass(id)).toBe("published");
  });

  it("is an administrator's to set, for a synced source only", async () => {
    const id = await addLedger();
    expect((await detail(id)).copyLimitGb).toBe(20);
    const current = await detail(id);
    const saved = await admin.ok(datasourceRoutes.update, {
      params: { id },
      body: { revision: current.revision, copyLimitGb: 5 },
    });
    expect(saved.copyLimitGb).toBe(5);
  });
});

describe("a wait the service asks for", () => {
  for (const [asked, most] of [
    [99_999_999_999, 24 * 60 * 60],
    [1e20, 24 * 60 * 60],
    [Number.NaN, 60],
    [-5, 60],
  ] as const) {
    it(`of ${asked} seconds is at most ${most} seconds, and recorded as waiting`, async () => {
      const id = await addLedger();
      await runJobs();
      service.wait = asked;
      const before = Date.now();
      expect(await pass(id)).toBe("unfinished");
      const after = await detail(id);
      expect(after.sync.status).toBe("incomplete");
      expect(after.copy?.lastRun?.outcome).toBe("waiting");
      const until = Date.parse(after.copy?.waitUntil ?? "");
      expect(until - server.clock.now().getTime()).toBeLessThanOrEqual(most * 1000);
      expect(until).toBeGreaterThan(server.clock.now().getTime());
      expect(Date.now() - before).toBeLessThan(60_000);
    });
  }
});

describe("a failure after a sync begins", () => {
  it("is recorded, never left running, when a mark cannot be kept", async () => {
    for (const mark of [
      { project: "Name\u0000with a NUL" },
      JSON.parse(`${"[".repeat(5000)}1${"]".repeat(5000)}`) as Json,
    ]) {
      const id = await addLedger();
      await runJobs();
      service.mark = mark;
      expect(await pass(id)).toBeInstanceOf(NoviError);
      const after = await detail(id);
      expect(after.sync.status).toBe("failed");
      expect(after.sync.lastError).toMatch(/where its next pull of entries starts/);
      expect(await total(id)).toBe(30);
      service.mark = { at: 1 };
      expect(await pass(id)).toBe("published");
    }
  });

  it("is recorded when publishing fails, and the next sync goes on", async () => {
    const id = await addLedger();
    await runJobs();
    service.rows = [{ id: 3, amount: 300 }];
    disk.writeFails = true;
    expect(await pass(id)).toBeInstanceOf(Error);
    expect((await detail(id)).sync.status).toBe("failed");
    expect(await total(id)).toBe(30);
    disk.writeFails = false;
    expect(await pass(id)).toBe("published");
    expect(await total(id)).toBe(300);
  });

  it("keeps the form's secrets out of what it records", async () => {
    const id = await addLedger();
    service.refuse = new NoviError(
      "datasource-unavailable",
      `The ledger refused the key ${KEY} for ${"a project with a long name ".repeat(80)}`,
    );
    expect(await pass(id)).toBeInstanceOf(NoviError);
    const error = (await detail(id)).sync.lastError ?? "";
    expect(error).not.toContain(KEY);
    expect(error).toContain("[hidden]");
    expect(error.length).toBeLessThanOrEqual(1000);
  });

  it("keeps them out of the log of a failure it did not expect, and out of a connection test", async () => {
    const id = await addLedger();
    service.refuse = new TypeError(`fetch to https://ledger.example.com/?key=${KEY} failed`);
    expect(await pass(id)).toBeInstanceOf(TypeError);
    const logged = JSON.stringify(server.logs.lines);
    expect(logged).toContain("A synced source's sync failed.");
    expect(logged).not.toContain(KEY);
    expect((await detail(id)).sync.lastError).toBe(
      "The sync failed unexpectedly; the server log has details.",
    );

    service.refuse = new NoviError("datasource-unavailable", `The ledger refused ${KEY}`);
    const said = await admin.fails(
      datasourceRoutes.test,
      { body: { engine: "ledger", settings: { book: "x" }, datasourceId: id } },
      "datasource-unavailable",
    );
    expect(said.message).not.toContain(KEY);
    expect(said.message).toContain("[hidden]");
    service.refuse = null;
  });
});

describe("a connection test that takes its time", () => {
  it("is answered after the bound on a request's arrival has passed, on a real socket", async () => {
    const id = await addLedger();
    service.testMs = 1_500;
    // The shipped bounds (15 s, 30 s) shortened: they bound a request's arrival, not its answer.
    const http = createHttpServer(server.app.fetch, {
      headersTimeout: 400,
      requestTimeout: 600,
      connectionsCheckingInterval: 50,
    });
    await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
    try {
      const { port } = http.address() as AddressInfo;
      const started = Date.now();
      const response = await fetch(`http://127.0.0.1:${port}/api/v1/datasources/${id}/test`, {
        method: "POST",
        headers: { origin: ORIGIN, "x-novi-request": "1", cookie: admin.cookie ?? "" },
      });
      expect(await response.json()).toEqual({ version: "ledger 1" });
      expect(response.status).toBe(200);
      expect(Date.now() - started).toBeGreaterThanOrEqual(1_400);
    } finally {
      await new Promise((resolve) => http.close(resolve));
    }
  });
});

describe("a folder of copies", () => {
  it("belongs to one installation: another touches nothing there and syncs nothing there", async () => {
    const id = await addLedger();
    await runJobs();
    const other = await createTestServer({
      engines: [syncedEngine(ledger)],
      env: { NOVI_SYNC_DIR: syncDir },
    });
    try {
      // Starting refuses it, as `start.ts` does before serving.
      await expect(claimSyncFolder(other.services.db, syncDir)).rejects.toThrow(
        /belongs to another Novi installation/,
      );
      await tidyCopies(other.services);
      expect(existsSync(join(syncDir, id))).toBe(true);
      const otherAdmin = await other.setupAdmin();
      const theirs = await otherAdmin.ok(datasourceRoutes.create, {
        body: {
          name: "Theirs",
          engine: "ledger",
          settings: { book: "x", key: KEY },
          access: "query",
        },
      });
      while (await other.services.jobs.runNext()) {
        // Its first sync, refused.
      }
      const refused = await otherAdmin.ok(datasourceRoutes.get, { params: { id: theirs.id } });
      expect(refused.sync.status).toBe("failed");
      expect(refused.sync.lastError).toMatch(/belongs to another Novi installation/);
      expect(existsSync(join(syncDir, theirs.id))).toBe(false);
    } finally {
      await other.stop();
    }
    // This installation's copy is as it was, and syncs on.
    expect(await total(id)).toBe(30);
    expect(await pass(id)).toBe("published");
  });
});
