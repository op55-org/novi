import { randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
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
import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { queueDueSyncs, syncKey } from "../src/datasources/sync.ts";
import {
  claimSyncFolder,
  installationId,
  MARKER,
  ownsSyncFolder,
} from "../src/datasources/sync-folder.ts";
import { syncCopy, tidyCopies } from "../src/datasources/synced.ts";
import { dataSources, jobs, syncedCopies } from "../src/db/schema.ts";
import { syncedEngine } from "../src/engines.ts";
import { WouldRepeat } from "../src/jobs/queue.ts";
import { createHttpServer } from "../src/start.ts";
import { killOn } from "./support/engine-host.ts";
import { NOTHING, nothingHeld } from "./support/held.ts";
import { runError, runResult } from "./support/sample-world.ts";
import { createTestServer, ORIGIN, type TestClient, type TestServer } from "./support/server.ts";
import { opening, waitFor } from "./support/waiting.ts";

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
  /** The rows each key reads, where it is not `rows`: another account's. */
  byKey: {} as Record<string, SyncedRow[]>,
  /** Give rows a batch each, so a pass can stop part way. */
  oneByOne: false,
  /** Told as the first of those batches is given: a pass told so stops after it. */
  firstGiven: null as (() => void) | null,
  /** Where each pull began: null for the start, else the place it went on from. */
  resumes: [] as Json[],
  /** A value the connection holds as secret as the key (a token it exchanged the key for). */
  held: null as string | null,
};

const ledger: SyncedKind = {
  id: "ledger",
  displayName: "Ledger",
  experimental: false,
  form: {
    sections: [
      {
        controls: [
          { key: "book", kind: "text", label: "Book", required: true },
          { key: "key", kind: "secret", label: "Key", required: true },
          { key: "signer", kind: "text", label: "Signed by" },
          { key: "ceiling", kind: "number", label: "Most requests a minute" },
        ],
      },
    ],
  },
  limits: { defaultIntervalMinutes: 30, minIntervalMinutes: 10 },
  scope: (config) => ({ book: String(config.book ?? "") }),
  endsRound: ["signer"],
  readsAlike: ["ceiling"],
  async connect(config, context) {
    if (service.held !== null) context.heldSecret?.(service.held);
    if (service.refuse) throw service.refuse;
    const read = service.byKey[String(config.key)] ?? service.rows;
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
        const rows = [...read];
        service.resumes.push(request.resume);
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
          if (service.oneByOne) {
            const from = typeof request.resume === "number" ? request.resume : 0;
            for (let at = from; at < rows.length; at++) {
              if (at === from) service.firstGiven?.();
              yield { rows: rows.slice(at, at + 1), resume: at + 1 };
            }
            return { mark: service.mark };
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
  service.byKey = {};
  service.oneByOne = false;
  service.firstGiven = null;
  service.resumes = [];
  service.held = null;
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

it("releases the run and reopens the same published copy when the reader dies", async () => {
  const id = await addLedger();
  await runJobs();
  const file = (await copyRow(id)).file;
  const person = (await admin.me()).user.id;
  const error = await killOn("duckdb/engine.ts", 1, () =>
    runError(admin, runRoutes.adHoc, {
      body: { query: native(id, "SELECT amount FROM entries"), fresh: true },
    }),
  );
  expect(error).toMatchObject({
    code: "query-failed",
    message: expect.stringMatching(/engine was restarted.*Run the question again/),
  });
  expect(await nothingHeld(server, [person])).toEqual(NOTHING);
  expect(server.services.pipeline.gate.running(`source:${id}`)).toBe(0);
  expect(await total(id)).toBe(30);
  expect((await copyRow(id)).file).toBe(file);
});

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
          await copy.close();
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
    // The service answers once the pass has written twice, a second apart, where it has got.
    const answered = opening();
    const reached = opening();
    service.hold = answered.promise;
    service.holding = reached.open;
    const passing = pass(id);
    await reached.promise;
    /** The write the source's row is as of: each of the pass's is another. */
    const written = async () =>
      (
        await server.services.db
          .select({ by: sql<string>`xmin::text` })
          .from(dataSources)
          .where(eq(dataSources.id, id))
      )[0]?.by;
    for (let writes = 0; writes < 2; writes++) {
      const before = await written();
      await waitFor(async () => (await written()) !== before, "the pass's next progress");
    }
    answered.open();
    expect(await passing).toBe("published");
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

describe("a change of a source's settings during a round", () => {
  const ACCOUNT_A: SyncedRow[] = [
    { id: 1, amount: 10 },
    { id: 2, amount: 20 },
    { id: 3, amount: 30 },
  ];
  const ACCOUNT_B: SyncedRow[] = [
    { id: 101, amount: 1000 },
    { id: 102, amount: 2000 },
    { id: 103, amount: 3000 },
    { id: 104, amount: 4000 },
  ];
  const OTHER_KEY = "ledger-key-of-another-account-7d2e";
  const cases = [
    {
      what: "a secret replaced with another account's",
      settings: { key: OTHER_KEY },
      beginsAgain: true,
      published: { n: 4, total: 10_000 },
    },
    {
      what: "a setting of how it signs in",
      settings: { signer: "someone else" },
      beginsAgain: true,
      published: { n: 3, total: 60 },
    },
    {
      what: "a setting that reads alike",
      settings: { ceiling: 120 },
      beginsAgain: false,
      published: { n: 3, total: 60 },
    },
  ];
  for (const { what, settings, beginsAgain, published } of cases) {
    it(`${beginsAgain ? "ends" : "keeps"} the round when it is ${what}`, async () => {
      service.byKey = { [KEY]: ACCOUNT_A, [OTHER_KEY]: ACCOUNT_B };
      const id = await addLedger();
      await runJobs();
      const book = `book ${sources}`;
      expect(await total(id)).toBe(60);
      // A round's pass reads one row and is stopped: its working copy is kept for the next.
      // Stopped by count, as its first row is written, not by a time a busy machine may pass
      // before it reads any (which ends the round).
      service.oneByOne = true;
      const stopping = new AbortController();
      service.firstGiven = () => stopping.abort();
      expect(
        await syncCopy(server.services, id, {
          jobId: "0193b000-0000-7000-8000-0000000000c1",
          signal: stopping.signal,
        }),
      ).toBe("unfinished");
      service.firstGiven = null;
      expect((await detail(id)).copy?.lastRun?.rows).toBe(1);
      const stopped = await copyRow(id);
      expect(stopped.working).not.toBeNull();
      expect(stopped.claim).toBeNull();
      await admin.ok(datasourceRoutes.update, {
        params: { id },
        body: {
          settings: { book, ...settings },
          settingsVersion: (await detail(id)).settingsVersion,
        },
      });
      service.resumes = [];
      expect(await pass(id)).toBe("published");
      // Begun again from the copy before, or gone on from where the round was.
      expect(service.resumes[0]).toEqual(beginsAgain ? null : 1);
      const copy = (await detail(id)).copy;
      if (beginsAgain) {
        expect(copy?.lastRun?.note).toMatch(/sign-in or settings changed during this sync's round/);
      } else {
        expect(copy?.lastRun?.note ?? null).toBeNull();
      }
      const counted = await runResult(admin, runRoutes.adHoc, {
        body: { query: native(id, "SELECT count(*) AS n FROM entries"), fresh: true },
      });
      expect({
        n: Number((counted.data[0] as unknown[])[0]),
        total: await total(id),
      }).toEqual(published);
    });
  }
});

describe("a working copy's bounds", () => {
  it("stops a sync whose copy grows past the source's largest, discarding it, and says so", async () => {
    const id = await addLedger();
    await runJobs();
    await server.services.db
      .update(dataSources)
      .set({ copyLimitGb: 0 })
      .where(eq(dataSources.id, id));
    expect(await pass(id)).toBeInstanceOf(WouldRepeat);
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
    expect(await pass(id)).toBeInstanceOf(WouldRepeat);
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
      // The pass leaves the wait to a later one: its timers are held, so one that waited itself,
      // however briefly, would not end.
      let outcome: unknown;
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        void pass(id).then((ended) => {
          outcome = ended;
        });
        await waitFor(() => outcome !== undefined, "the pass's end without its wait");
      } finally {
        vi.useRealTimers();
      }
      expect(outcome).toBe("unfinished");
      const after = await detail(id);
      expect(after.sync.status).toBe("incomplete");
      expect(after.copy?.lastRun?.outcome).toBe("waiting");
      const until = Date.parse(after.copy?.waitUntil ?? "");
      expect(until - server.clock.now().getTime()).toBeLessThanOrEqual(most * 1000);
      expect(until).toBeGreaterThan(server.clock.now().getTime());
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
    const thrown = await pass(id);
    // Thrown on cleaned, for the job queue logs it: its name, and its message without the key.
    expect(thrown).toMatchObject({ name: "TypeError" });
    expect(String((thrown as Error).message)).not.toContain(KEY);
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
    service.testMs = 2_500;
    // The shipped bounds (15 s, 30 s) shortened: they bound a request's arrival, not its answer.
    const http = createHttpServer(server.app.fetch, {
      headersTimeout: 1_000,
      requestTimeout: 1_500,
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
      expect(Date.now() - started).toBeGreaterThanOrEqual(2_400);
    } finally {
      await new Promise((resolve) => http.close(resolve));
    }
  });
});

describe("a service that echoes a secret", () => {
  const base64 = (text: string) => Buffer.from(text, "utf8").toString("base64");
  const forms: Record<string, string> = {
    "as sent": KEY,
    "encoded for a URL twice": encodeURIComponent(encodeURIComponent(KEY)),
    "in base64 alone": base64(KEY),
    "inside a longer base64": base64(`key=${KEY}&account=a`),
    "in Basic authentication": base64(`ann:${KEY}`),
    "escaped for JSON": JSON.stringify(KEY).slice(1, -1).replaceAll("-", "\\u002d"),
  };
  /** Everything the server keeps or says about a source's failed syncs, as text. */
  const kept = async (id: string) => {
    const its = await server.services.db
      .select({ id: jobs.id, error: jobs.lastError })
      .from(jobs)
      .where(sql`${jobs.payload}->>'datasourceId' = ${id}`);
    const about = [id, ...its.map((job) => job.id)];
    return JSON.stringify({
      source: (await detail(id)).sync,
      copy: (await copyRow(id)).lastRun,
      jobs: its,
      logs: server.logs.lines.filter((line) =>
        about.some((each) => JSON.stringify(line).includes(each)),
      ),
    });
  };

  it.each(Object.entries(forms))(
    "keeps it %s out of what is stored and logged, through the sync job",
    async (_form, echoed) => {
      const id = await addLedger();
      service.refuse = new NoviError(
        "datasource-unavailable",
        `The ledger refused ${echoed} for the book.`,
      );
      await runJobs();
      expect((await detail(id)).sync.lastError).toMatch(/The ledger refused \S*\[hidden\]/);
      service.refuse = new TypeError(`fetch https://ledger.example.com/?auth=${echoed} failed`);
      server.clock.advance(60 * 60_000);
      await runJobs();
      const text = await kept(id);
      expect(text).not.toContain(echoed);
      expect(text).not.toContain(KEY.slice(4, 14));
      service.refuse = null;
    },
  );

  it("keeps a value the kind holds out of what is stored and logged, as the form's secrets", async () => {
    const id = await addLedger();
    service.held = "exchanged-token-of-the-ledger-31f9";
    service.refuse = new NoviError(
      "datasource-unavailable",
      `The ledger refused ${base64(`Bearer ${service.held}`)}.`,
    );
    await runJobs();
    service.refuse = new TypeError(
      `fetch https://ledger.example.com/?token=${service.held} failed`,
    );
    server.clock.advance(60 * 60_000);
    await runJobs();
    const text = await kept(id);
    expect(text).toContain("[hidden]");
    expect(text).not.toContain("exchanged-token");
    expect(text).not.toContain(base64(`Bearer ${service.held}`).slice(6, 30));
    service.refuse = null;
  });

  it("keeps none of the service's words for a source whose secret is too short to take out", async () => {
    const created = await admin.ok(datasourceRoutes.create, {
      body: {
        name: `Ledger ${++sources}`,
        engine: "ledger",
        settings: { book: `book ${sources}`, key: "abc" },
        access: "query",
      },
    });
    service.refuse = new NoviError("datasource-unavailable", "Login failed for password abc.");
    await runJobs();
    const said = (await detail(created.id)).sync.lastError ?? "";
    expect(said).toMatch(
      /^The sync failed\. Novi had no answer from the service\. Novi keeps none of the service's own words/,
    );
    service.refuse = new TypeError("fetch https://ledger.example.com/?password=abc failed");
    server.clock.advance(60 * 60_000);
    await runJobs();
    const text = await kept(created.id);
    expect(text).not.toContain("Login failed");
    expect(text).not.toContain("password=abc");
    service.refuse = null;
  });
});

describe("a pass whose server dies", () => {
  const JOB = "0193b000-0000-7000-8000-0000000000c2";
  /**
   * A pass that takes the claim and never says how it ended, as one whose
   * server died mid-write: its pull waits until the pass is told it lost
   * the claim, and then it writes nothing. Given in an object, so awaiting
   * this does not wait for the pass.
   */
  async function dies(id: string): Promise<{ running: Promise<unknown> }> {
    const reached = new Promise<void>((resolve) => {
      service.holding = resolve;
    });
    service.hold = new Promise<void>(() => {});
    const running = pass(id);
    await Promise.race([
      reached,
      running.then((ended) => {
        throw new Error(`The pass ended instead of dying: ${String(ended)}`);
      }),
    ]);
    return { running };
  }

  async function job(jobId: string) {
    const [found] = await server.services.db.select().from(jobs).where(eq(jobs.id, jobId));
    return found;
  }

  it("is run once more; after two, the round ends in words and the source waits for an administrator", async () => {
    const id = await addLedger();
    await runJobs();
    expect(await total(id)).toBe(30);
    const first = await dies(id);
    expect((await copyRow(id)).unendedPasses).toBe(1);
    // Once more: it may have died for another reason.
    const second = await dies(id);
    expect((await copyRow(id)).unendedPasses).toBe(2);
    service.hold = null;
    const pulls = service.resumes.length;

    // The next runs nothing: it ends the round, and its job is done, not tried again.
    const asked = await admin.ok(datasourceRoutes.sync, { params: { id } });
    await runJobs();
    expect(service.resumes.length).toBe(pulls);
    expect(await job(asked.jobId)).toMatchObject({ status: "done", attempts: 1 });
    const after = await detail(id);
    expect(after.sync.status).toBe("failed");
    expect(after.sync.lastError).toBe(
      "The sync stopped the server running it twice in a row before it could say how it ended (the server ran out of memory, or something stopped it), so Novi does not read this source again until an administrator asks. Questions read the copy before. Sync now to try again, or start the copy over.",
    );
    expect(await copyRow(id)).toMatchObject({
      claim: null,
      working: null,
      unendedPasses: 2,
      lastRun: { outcome: "failed" },
    });
    expect(await total(id)).toBe(30);
    // The passes that died write nothing when they come to.
    await Promise.all([first.running, second.running]);
    expect((await detail(id)).sync.lastError).toMatch(/^The sync stopped the server/);

    // The schedule leaves it to an administrator, however long it waits. The syncs it queues
    // are of the other tests' sources, each due by now: they are not run here.
    server.clock.advance(24 * 60 * 60_000);
    await queueDueSyncs(server.services);
    expect(await server.services.jobs.pending(server.services.db, syncKey(id))).toBeNull();
    await server.services.db.delete(jobs).where(eq(jobs.status, "queued"));

    // An administrator's "Sync now" reads it again.
    service.rows = [...service.rows, { id: 3, amount: 5 }];
    await admin.ok(datasourceRoutes.sync, { params: { id } });
    await runJobs();
    expect((await detail(id)).sync.status).toBe("ok");
    expect((await copyRow(id)).unendedPasses).toBe(0);
    expect(await total(id)).toBe(35);
  });

  it("counts a pass that dies after publishing, before what follows has let the claim go", async () => {
    const id = await addLedger();
    await runJobs();
    const before = (await copyRow(id)).file;
    // Published, and then its server died reading the copy's tables.
    let followed!: () => void;
    const following = new Promise<void>((resolve) => {
      followed = resolve;
    });
    const publishing = syncCopy(server.services, id, {
      jobId: JOB,
      signal: new AbortController().signal,
      afterPublish: async () => {
        followed();
        await new Promise<void>(() => {});
      },
    }).catch((error: unknown) => error);
    await following;
    const published = await copyRow(id);
    expect(published.file).not.toBe(before);
    expect(published).toMatchObject({ unendedPasses: 1, lastRun: { outcome: "published" } });
    expect(published.claim).not.toBeNull();
    // The next pass goes on, and its outcome counts none again.
    expect(await pass(id)).toBe("published");
    expect((await copyRow(id)).unendedPasses).toBe(0);
    void publishing;
  });

  it("counts none for a pass that ends in any way it records", async () => {
    const id = await addLedger();
    await runJobs();
    await dies(id);
    service.hold = null;
    service.wait = 30;
    expect(await pass(id)).toBe("unfinished");
    expect(await copyRow(id)).toMatchObject({ unendedPasses: 0, claim: null });
    server.clock.advance(60_000);
    await dies(id);
    service.hold = null;
    service.refuse = new NoviError("datasource-unavailable", "The ledger is closed today.");
    expect(await pass(id)).toBeInstanceOf(NoviError);
    expect(await copyRow(id)).toMatchObject({ unendedPasses: 0, claim: null });
    service.refuse = null;
    await dies(id);
    service.hold = null;
    expect(await pass(id)).toBe("published");
    expect(await copyRow(id)).toMatchObject({ unendedPasses: 0, claim: null });
  });
});

describe("what a pass that publishes nothing writes down", () => {
  /** The job `pass` runs as, and another's: a stop asked of it is done with, one asked of another stays. */
  const MINE = "0193b000-0000-7000-8000-0000000000c1";
  const ANOTHERS = "0193b000-0000-7000-8000-0000000000c9";

  /** Every part of the copy's row and of the source's sync state that a pass's end writes. */
  async function written(id: string) {
    const { working, lastRun, stopJobId, waitUntil, claim, unendedPasses } = await copyRow(id);
    const [source] = await server.services.db
      .select({
        status: dataSources.syncStatus,
        progress: dataSources.syncProgress,
        words: dataSources.lastSyncError,
      })
      .from(dataSources)
      .where(eq(dataSources.id, id));
    return {
      goesOn: working !== null,
      lastRun,
      stopJobId,
      waitUntil,
      claim,
      unendedPasses,
      ...source,
    };
  }

  const askedToStop = (id: string, jobId: string) =>
    server.services.db
      .update(syncedCopies)
      .set({ stopJobId: jobId })
      .where(eq(syncedCopies.datasourceId, id));

  const ran = (outcome: string) => ({
    version: 1,
    startedAt: server.clock.now().toISOString(),
    endedAt: server.clock.now().toISOString(),
    rows: 0,
    requests: 0,
    outcome,
  });

  const ends: { how: string; end: (id: string) => Promise<unknown>; writes: () => object }[] = [
    {
      how: "the service asked it to wait",
      end: (id) => {
        service.wait = 90;
        return pass(id);
      },
      writes: () => ({
        goesOn: true,
        lastRun: ran("waiting"),
        waitUntil: new Date(server.clock.now().getTime() + 90_000),
        status: "incomplete",
        progress: {
          tables: 0,
          schemas: 0,
          through: { schema: null, name: "entries" },
          stoppedBy: "time-limit",
          rows: 0,
        },
        words: `The service asked Novi to wait, so the sync goes on at ${new Date(
          server.clock.now().getTime() + 90_000,
        ).toISOString()}. Questions read the copy before until it finishes.`,
      }),
    },
    {
      how: "it read nothing in its time",
      end: (id) => pass(id, 0),
      writes: () => ({
        goesOn: false,
        lastRun: ran("unfinished"),
        waitUntil: null,
        status: "unfinished",
        progress: null,
        words:
          "Its last pass read nothing from the service in its time. Questions read the copy before, and the next sync begins again from it.",
      }),
    },
    {
      how: "it failed, and the next may not",
      end: (id) => {
        service.refuse = new NoviError("datasource-unavailable", "The ledger is closed today.");
        return pass(id);
      },
      writes: () => ({
        goesOn: true,
        lastRun: ran("failed"),
        waitUntil: null,
        status: "failed",
        progress: null,
        words: "The ledger is closed today.",
      }),
    },
    {
      how: "it failed, as the next would",
      end: (id) => {
        disk.free = 1024 ** 3;
        return pass(id);
      },
      writes: () => ({
        goesOn: false,
        lastRun: ran("failed"),
        waitUntil: null,
        status: "failed",
        progress: null,
        words:
          "The sync stopped: the disk Novi keeps copies on is nearly full. Free some space there, or give NOVI_SYNC_DIR a larger disk; the copy before is kept.",
      }),
    },
  ];
  for (const { how, end, writes } of ends) {
    it(`where ${how}`, async () => {
      const id = await addLedger();
      await runJobs();
      await askedToStop(id, ANOTHERS);
      await end(id);
      const after = { ...writes(), claim: null, unendedPasses: 0 };
      expect(await written(id)).toEqual({ ...after, stopJobId: ANOTHERS });
      await askedToStop(id, MINE);
      await end(id);
      expect(await written(id)).toEqual({ ...after, stopJobId: null });
    });
  }
});

describe("what the job queue does with a failed pass", () => {
  it("tries one again after a failure that may pass, and not one the next pass would meet again", async () => {
    const id = await addLedger();
    await runJobs();
    const jobOf = async (jobId: string) => {
      const [found] = await server.services.db.select().from(jobs).where(eq(jobs.id, jobId));
      return found;
    };
    service.refuse = new NoviError("datasource-unavailable", "The ledger is closed today.");
    const closed = await admin.ok(datasourceRoutes.sync, { params: { id } });
    expect(await server.services.jobs.runNext()).toBe(true);
    expect(await jobOf(closed.jobId)).toMatchObject({ status: "queued", attempts: 1 });
    service.refuse = null;
    server.clock.advance(30_000);
    await runJobs();
    expect(await jobOf(closed.jobId)).toMatchObject({ status: "done", attempts: 2 });

    disk.free = 1024 ** 3;
    const full = await admin.ok(datasourceRoutes.sync, { params: { id } });
    await runJobs();
    expect(await jobOf(full.jobId)).toMatchObject({
      status: "failed",
      attempts: 1,
      lastError: expect.stringMatching(/disk Novi keeps copies on is nearly full/),
    });
    expect((await detail(id)).sync.status).toBe("failed");
    expect((await copyRow(id)).working).toBeNull();
    disk.free = null;
    expect(await pass(id)).toBe("published");
  });
});

describe("a folder of copies", () => {
  /** A new folder, given to `use` and removed after. */
  async function inFolder(use: (folder: string) => Promise<void>) {
    const folder = mkdtempSync(join(tmpdir(), "novi-marker-"));
    try {
      await use(folder);
    } finally {
      const marker = join(folder, MARKER);
      if (existsSync(marker)) chmodSync(marker, 0o600);
      rmSync(folder, { recursive: true, force: true });
    }
  }
  const write = (folder: string, text: string) => writeFileSync(join(folder, MARKER), text);
  const asRoot = process.getuid?.() === 0;

  type Marker = [string, (folder: string, ours: string) => void, RegExp];
  const unreadable: Marker[] = [
    ["empty", (folder) => write(folder, ""), /Its marker \(\.novi-installation\.json\) is empty\./],
    ["blank", (folder) => write(folder, " \n"), /is empty\./],
    ["not JSON", (folder) => write(folder, "{version"), /is damaged: it is not JSON\./],
    [
      "JSON Novi did not write",
      (folder) => write(folder, JSON.stringify({ version: 2, installation: "someone" })),
      /is damaged: it is not one Novi wrote\./,
    ],
    [
      "of a newer release",
      (folder) =>
        write(
          folder,
          JSON.stringify({ version: 3, installation: randomUUID(), folder: randomUUID(), more: 1 }),
        ),
      /was written by a newer release of Novi, which this server cannot read\. Run that release or a later one\./,
    ],
    ["a folder", (folder) => mkdirSync(join(folder, MARKER)), /is a folder, not a file\./],
    [
      "a link to nothing",
      (folder) => symlinkSync(join(folder, "gone.json"), join(folder, MARKER)),
      /is a link to a file that is not there\./,
    ],
    ...(asRoot
      ? []
      : [
          [
            // Root reads any file, so this one is tried only as another user.
            "unreadable by the user Novi runs as",
            (folder: string, ours: string) => {
              write(folder, ours);
              chmodSync(join(folder, MARKER), 0o000);
            },
            /Novi cannot read its marker \(\.novi-installation\.json\): EACCES\. Check that the user Novi runs as may read it\./,
          ] satisfies Marker,
        ]),
  ];

  it.each(unreadable)(
    "refuses a marker that is %s, saying what it is, and claims nothing there",
    async (_, make, why) => {
      await claimSyncFolder(server.services.db, syncDir);
      const ours = readFileSync(join(syncDir, MARKER), "utf8");
      await inFolder(async (folder) => {
        make(folder, ours);
        const refused = await claimSyncFolder(server.services.db, folder).then(
          () => null,
          (error: unknown) => error as Error,
        );
        expect(refused?.message).toMatch(
          /^Novi cannot tell whether the folder synced data sources keep their copies in \(.*, NOVI_SYNC_DIR\) is this installation's, so it does not use it\. /,
        );
        expect(refused?.message).toMatch(why);
        expect(refused?.message).toMatch(
          /If the folder is this installation's alone, remove the marker and Novi writes it again; otherwise give this installation a folder of its own\.$/,
        );
        expect(refused?.message).not.toMatch(/another Novi installation/);
        expect(await ownsSyncFolder(server.services.db, folder)).toBe(false);
      });
    },
  );

  it("takes a marker of this installation however it is reached, and one written before folders had ids", async () => {
    const installation = await installationId(server.services.db);
    const ours = await claimSyncFolder(server.services.db, syncDir);
    // A link to this installation's marker is its marker.
    await inFolder(async (folder) => {
      symlinkSync(join(syncDir, MARKER), join(folder, MARKER));
      expect(await claimSyncFolder(server.services.db, folder)).toBe(ours);
      expect(await ownsSyncFolder(server.services.db, folder)).toBe(true);
    });
    // A marker of the first shape: the folder is known by the installation's id.
    await inFolder(async (folder) => {
      write(folder, JSON.stringify({ version: 1, installation }));
      expect(await claimSyncFolder(server.services.db, folder)).toBe(installation);
    });
    // And of another installation, refused as another's.
    await inFolder(async (folder) => {
      write(folder, JSON.stringify({ version: 1, installation: randomUUID() }));
      await expect(claimSyncFolder(server.services.db, folder)).rejects.toThrow(
        /belongs to another Novi installation/,
      );
    });
    // An empty folder: this installation marks it, with an id of its own.
    await inFolder(async (folder) => {
      const made = await claimSyncFolder(server.services.db, folder);
      expect(made).not.toBe(ours);
      expect(JSON.parse(readFileSync(join(folder, MARKER), "utf8"))).toEqual({
        version: 2,
        installation,
        folder: made,
      });
      expect(await claimSyncFolder(server.services.db, folder)).toBe(made);
      expect(readdirSync(folder)).toEqual([MARKER]);
    });
  });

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
