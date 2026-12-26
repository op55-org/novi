import { existsSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import type { SyncedRow } from "@novi/connectors";
import { datasourceRoutes, NoviError, runRoutes } from "@novi/core";
import { eq, sql } from "drizzle-orm";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { queueDueSyncs, syncKey } from "../src/datasources/sync.ts";
import { syncCopy } from "../src/datasources/synced.ts";
import { dataSources, jobs, syncedCopies } from "../src/db/schema.ts";
import { createHttpServer } from "../src/start.ts";
import { runResult } from "./support/sample-world.ts";
import { ORIGIN, type TestClient, type TestServer } from "./support/server.ts";
import { KEY, ledgerServer, service } from "./support/synced-ledger.ts";
import { opening, waitFor } from "./support/waiting.ts";

/**
 * A synced source's round, through the server: a pass that takes long, one
 * that cannot finish, settings changed meanwhile, a wait the service asks
 * for, at most a day, a server that dies; and the form's secrets kept out
 * of all that is recorded of it.
 */

const { syncDir, addLedger, runJobs, native, total, detail, copyRow, pass, made, started } =
  ledgerServer();
let server: TestServer;
let admin: TestClient;
beforeAll(() => {
  ({ server, admin } = started());
});
afterEach(() => vi.restoreAllMocks());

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
      const book = `book ${made()}`;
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

describe("a wait the service asks for", () => {
  for (const [asked, most] of [
    [99_999_999_999, 24 * 60 * 60],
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
  /** As it was sent, and as part of something else: `withoutSecrets`'s own tests have every form. */
  const forms: Record<string, string> = {
    "as sent": KEY,
    "in Basic authentication": base64(`ann:${KEY}`),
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
        name: `Ledger with a short key`,
        engine: "ledger",
        settings: { book: `book ${made()}`, key: "abc" },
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
