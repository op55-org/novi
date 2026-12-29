import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type PullBatch,
  type PullEnd,
  type SyncedKind,
  type SyncedRow,
  type SyncedTable,
  WorkingCopy,
} from "@novi/connectors";
import { datasourceRoutes, type Query, resultRows } from "@novi/core";
import { eq } from "drizzle-orm";
import { vi } from "vitest";
import { dataSources, syncedCopies } from "../../src/db/schema.ts";
import { syncedEngine } from "../../src/engines.ts";
import type { Services } from "../../src/services.ts";
import { type Cluster, type ClusterDatabaseKind, startCluster } from "./cluster.ts";
import { run } from "./cluster-runs.ts";
import { opening } from "./waiting.ts";

/**
 * A synced source on servers that share the application database and the
 * folder of copies: a ledger kind whose one table's pull can be held
 * between its two batches, and a way to hold a sync after it read
 * everything, before it publishes.
 */

export const ENTRIES: SyncedTable = {
  name: "entries",
  key: ["id"],
  columns: [
    { name: "id", type: "integer" },
    { name: "amount", type: "integer" },
  ],
};

/** What a test steers: the rows, and a gate the pull of `entries` waits at between its batches. */
export const ledgerService = {
  rows: [] as SyncedRow[],
  gate: null as Promise<void> | null,
  atGate: null as (() => void) | null,
};

export const ledger: SyncedKind = {
  id: "ledger",
  displayName: "Ledger",
  experimental: false,
  form: {
    sections: [{ controls: [{ key: "book", kind: "text", label: "Book", required: true }] }],
  },
  limits: { defaultIntervalMinutes: 30, minIntervalMinutes: 10 },
  scope: (config) => ({ book: String(config.book ?? "") }),
  async connect() {
    return {
      test: async () => ({ version: "ledger 1" }),
      tables: async () => [ENTRIES],
      async pull(_table, request) {
        const rows = [...ledgerService.rows];
        const half = Math.ceil(rows.length / 2);
        const from = request.resume === 1 ? 1 : 0;
        async function* batches(): AsyncGenerator<PullBatch, PullEnd> {
          if (from === 0) yield { rows: rows.slice(0, half), resume: 1 };
          if (ledgerService.gate) {
            ledgerService.atGate?.();
            const gate = ledgerService.gate;
            await new Promise<void>((resolve, reject) => {
              gate.then(resolve);
              request.signal.addEventListener("abort", () => reject(request.signal.reason), {
                once: true,
              });
            });
          }
          yield { rows: rows.slice(half), resume: 2 };
          return { mark: null };
        }
        return { replaces: { kind: "table" }, batches: batches() };
      },
      async close() {},
    };
  },
};

/** Puts the ledger back as each test begins: six rows, no gate. */
export function resetLedger(): void {
  ledgerService.rows = Array.from({ length: 6 }, (_, i) => ({ id: i + 1, amount: (i + 1) * 10 }));
  ledgerService.gate = null;
  ledgerService.atGate = null;
}

const TOTAL = "SELECT count(*) AS n, sum(amount) AS total FROM entries";

export interface LedgerWorld {
  on: Cluster;
  id: string;
  syncDir: string;
  /** The source's folder of copies. */
  folder: string;
  /** Each server's own disk for working copies, where the world has them. */
  disks: string[];
  ask(server: number): Promise<{ n: unknown; total: unknown }>;
  row(): Promise<typeof syncedCopies.$inferSelect>;
  /** The source's sync status and progress. */
  source(): Promise<{
    status: string | null;
    progress: (typeof dataSources.$inferSelect)["syncProgress"];
  }>;
  services(server: number): Services;
  /** Stops the servers and removes the folder of copies. */
  stop(): Promise<void>;
}

/**
 * Two servers sharing a folder of copies, a ledger source synced once by
 * server 0; with `ownDisks`, each server writes its working copies on a
 * disk of its own (`NOVI_SYNC_WORK_DIR`).
 */
export async function ledgerWorld(
  database: ClusterDatabaseKind,
  options: { ownDisks?: boolean } = {},
): Promise<LedgerWorld> {
  resetLedger();
  const syncDir = mkdtempSync(join(tmpdir(), "novi-ledger-cluster-"));
  const on = await startCluster({
    servers: 2,
    database,
    statementLimit: 4,
    engines: [syncedEngine(ledger)],
    env: { NOVI_SYNC_DIR: syncDir },
  });
  const disks: string[] = [];
  if (options.ownDisks) {
    // The servers of a cluster are made with one configuration: here each gets its own.
    for (const [index, { novi }] of on.servers.entries()) {
      const syncWorkDir = `${syncDir}-disk-${index}`;
      mkdirSync(syncWorkDir);
      disks.push(syncWorkDir);
      novi.services.config = { ...novi.services.config, syncWorkDir };
    }
  }
  const created = await on.client(0, "admin").ok(datasourceRoutes.create, {
    // Off: what a test asks reaches the copy.
    body: {
      name: "Ledger",
      engine: "ledger",
      settings: { book: "main" },
      access: "query",
      cacheTtlSeconds: null,
    },
  });
  const jobs = on.servers[0]?.novi.services.jobs;
  while (await jobs?.runNext()) {
    // The first sync, and what it queues.
  }
  const native = (text: string): Query => ({
    type: "native",
    version: 1,
    language: "sql",
    datasourceId: created.id,
    text,
    tags: [],
  });
  return {
    on,
    id: created.id,
    syncDir,
    folder: join(syncDir, created.id),
    disks,
    async ask(server) {
      const answer = await run(on, server, "admin", native(TOTAL), true);
      if (!answer.result) throw new Error(`The question failed: ${answer.error?.message}`);
      const [row] = resultRows(answer.result) as { n: unknown; total: unknown }[];
      return { n: Number(row?.n), total: Number(row?.total) };
    },
    async row() {
      const [row] = await on.db
        .select()
        .from(syncedCopies)
        .where(eq(syncedCopies.datasourceId, created.id));
      if (!row) throw new Error("The source has no copy.");
      return row;
    },
    async source() {
      const [row] = await on.db
        .select({ status: dataSources.syncStatus, progress: dataSources.syncProgress })
        .from(dataSources)
        .where(eq(dataSources.id, created.id));
      if (!row) throw new Error("There is no source.");
      return row;
    },
    services(server) {
      const found = on.servers[server]?.novi.services;
      if (!found) throw new Error(`There is no server ${server}.`);
      return found;
    },
    async stop() {
      await on.stop();
      for (const dir of [syncDir, ...disks]) rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** Holds the next working copy's `finish` until `release`: a server stalled after it read everything. */
export function holdAfterFinish(): { reached: Promise<void>; release: () => void } {
  const reached = opening();
  const released = opening();
  const finish = WorkingCopy.prototype.finish;
  vi.spyOn(WorkingCopy.prototype, "finish").mockImplementationOnce(async function (
    this: WorkingCopy,
  ) {
    const declaration = await finish.call(this);
    reached.open();
    await released.promise;
    return declaration;
  });
  return { reached: reached.promise, release: released.open };
}

/** Holds the pull of `entries` between its two batches; says when it got there. */
export function gateLedger(): { reached: Promise<void>; release: () => void } {
  const reached = opening();
  const released = opening();
  ledgerService.atGate = reached.open;
  ledgerService.gate = released.promise;
  return { reached: reached.promise, release: released.open };
}
