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
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WorkingCopy } from "@novi/connectors";
import { datasourceRoutes, type Json, NoviError, runRoutes } from "@novi/core";
import { eq } from "drizzle-orm";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { syncKey } from "../src/datasources/sync.ts";
import {
  claimSyncFolder,
  installationId,
  MARKER,
  ownsSyncFolder,
} from "../src/datasources/sync-folder.ts";
import { startCopyOver, tidyCopies } from "../src/datasources/synced.ts";
import { dataSources, jobs, syncedCopies } from "../src/db/schema.ts";
import { syncedEngine } from "../src/engines.ts";
import { WouldRepeat } from "../src/jobs/queue.ts";
import { killOn } from "./support/engine-host.ts";
import { NOTHING, nothingHeld } from "./support/held.ts";
import { runError } from "./support/sample-world.ts";
import { createTestServer, type TestClient, type TestServer } from "./support/server.ts";
import { KEY, ledger, ledgerServer, service } from "./support/synced-ledger.ts";

/**
 * What becomes of a synced source's copy when things go wrong, through the
 * server: whatever state the copy is in, an administrator can start it
 * over; a working copy is bounded; every failure is recorded, and what the
 * job queue does after it; and a folder of copies belongs to one
 * installation. `synced-rounds.test.ts` has what happens during a round.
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

const { syncDir, addLedger, runJobs, native, total, detail, copyRow, pass, made, started } =
  ledgerServer();
let server: TestServer;
let admin: TestClient;
beforeAll(() => {
  ({ server, admin } = started());
});
beforeEach(() => {
  disk.free = null;
  disk.writeFails = false;
});
afterEach(() => vi.restoreAllMocks());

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

  it.each([
    { asked: "the copy started over", route: datasourceRoutes.startCopyOver },
    { asked: "a sync", route: datasourceRoutes.sync },
  ])(
    "begins $asked though the sync that waited to be tried again was asked to stop",
    async ({ route }) => {
      const id = await addLedger();
      service.refuse = new NoviError("datasource-unavailable", "The ledger did not answer.");
      await runJobs();
      expect(await server.services.jobs.pending(server.services.db, syncKey(id))).toMatchObject({
        status: "queued",
      });
      service.refuse = null;
      await admin.ok(datasourceRoutes.stopSync, { params: { id } });
      // Gone before the job is due: a server may take it the moment it is.
      const { jobs: queue } = server.services;
      const enqueue = queue.enqueue;
      const stops: unknown[] = [];
      vi.spyOn(queue, "enqueue").mockImplementation(async (executor, options) => {
        const [row] = await executor
          .select({ stop: syncedCopies.stopJobId })
          .from(syncedCopies)
          .where(eq(syncedCopies.datasourceId, id));
        if (options.kind === "sync") stops.push(row?.stop);
        return enqueue(executor, options);
      });
      await admin.ok(route, { params: { id } });
      vi.restoreAllMocks();
      expect(stops).toEqual([null]);
      await runJobs();
      expect((await detail(id)).copy?.lastRun?.outcome).toBe("published");
    },
  );

  it("is made by the sync that waited and was asked to stop, should it be due by itself first", async () => {
    const id = await addLedger();
    service.refuse = new NoviError("datasource-unavailable", "The ledger did not answer.");
    await runJobs();
    service.refuse = null;
    await admin.ok(datasourceRoutes.stopSync, { params: { id } });
    // As a server that takes the job before the one asked has queued it anew.
    await startCopyOver(server.services, id, syncKey(id));
    server.clock.advance(60_000);
    await runJobs();
    expect((await detail(id)).copy?.lastRun?.outcome).toBe("published");
  });

  it("is an administrator's to ask: anyone else is answered alike whether the source is there or not", async () => {
    const id = await addLedger();
    const missing = "0193a000-0000-7000-8000-0000000000ff";
    const analyst = await server.addUser(admin, {
      email: `analyst-${made()}@example.com`,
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

  /**
   * How each pass ends, what it answers the job queue, which tries a pass that throws again, and
   * what it writes down.
   */
  const ends: {
    how: string;
    end: (id: string) => Promise<unknown>;
    answers: (ended: unknown) => void;
    writes: () => object;
  }[] = [
    {
      how: "the service asked it to wait",
      end: (id) => {
        service.wait = 90;
        return pass(id);
      },
      answers: (ended) => expect(ended).toBe("unfinished"),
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
      answers: (ended) => expect(ended).toBe("unfinished"),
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
      answers: (ended) => {
        expect(ended).toEqual(service.refuse);
        // Which the queue tries again.
        expect(ended).not.toBeInstanceOf(WouldRepeat);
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
      answers: (ended) => expect(ended).toBeInstanceOf(WouldRepeat),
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
  for (const { how, end, answers, writes } of ends) {
    it(`where ${how}`, async () => {
      const id = await addLedger();
      await runJobs();
      await askedToStop(id, ANOTHERS);
      answers(await end(id));
      const after = { ...writes(), claim: null, unendedPasses: 0 };
      expect(await written(id)).toEqual({ ...after, stopJobId: ANOTHERS });
      await askedToStop(id, MINE);
      answers(await end(id));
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
