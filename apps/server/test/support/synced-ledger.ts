import { mkdtempSync, rmSync } from "node:fs";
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
} from "@novi/connectors";
import { datasourceRoutes, type Json, type Query, runRoutes } from "@novi/core";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach } from "vitest";
import { syncCopy } from "../../src/datasources/synced.ts";
import { syncedCopies } from "../../src/db/schema.ts";
import { syncedEngine } from "../../src/engines.ts";
import { runResult } from "./sample-world.ts";
import { createTestServer, type TestClient, type TestServer } from "./server.ts";

/**
 * A synced source whose service a test steers (`service`): one ledger of
 * two rows, on a server started for a test file (`ledgerServer`).
 * `ledger-cluster.ts` has the one two servers share.
 */

/** The key every ledger of these tests is made with. */
export const KEY = "ledger-key-0c1f9a77";

const ENTRIES: SyncedTable = {
  name: "entries",
  key: ["id"],
  columns: [
    { name: "id", type: "integer" },
    { name: "amount", type: "integer" },
  ],
};

/** What the test steers. */
export const service = {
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

export const ledger: SyncedKind = {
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

/** A server for the tests of one file, and what they do with its ledgers. */
export function ledgerServer() {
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
  });
  let sources = 0;
  async function addLedger(): Promise<string> {
    const created = await admin.ok(datasourceRoutes.create, {
      body: {
        name: `Ledger ${++sources}`,
        engine: "ledger",
        settings: { book: `book ${sources}`, key: KEY },
        access: "query",
        // Off: what a test asks reaches the copy.
        cacheTtlSeconds: null,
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

  /** One pass of the source's sync, as its job runs it: its outcome, or the error it threw. */
  const pass = (id: string, budgetMs?: number) =>
    syncCopy(server.services, id, {
      jobId: "0193b000-0000-7000-8000-0000000000c1",
      signal: new AbortController().signal,
      ...(budgetMs === undefined ? {} : { budgetMs }),
    }).catch((error: unknown) => error);

  return {
    syncDir,
    /** The server and its administrator. */
    started: () => ({ server, admin }),
    /** How many ledgers were made. */
    made: () => sources,
    addLedger,
    runJobs,
    native,
    total,
    detail,
    copyRow,
    pass,
  };
}
