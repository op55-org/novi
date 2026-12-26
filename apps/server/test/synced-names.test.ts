import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type SyncedKind, type SyncedTable, throttled } from "@novi/connectors";
import { datasourceRoutes, isStorable, newId } from "@novi/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { syncDatasource } from "../src/datasources/sync.ts";
import { syncCopy } from "../src/datasources/synced.ts";
import { syncedEngine } from "../src/engines.ts";
import { waitFor } from "./support/cluster-runs.ts";
import { type FreshDatabase, freshDatabase, hasPostgres } from "./support/postgres.ts";
import { createTestServer, type TestClient, type TestServer } from "./support/server.ts";
import { tablesWithFields } from "./support/tables.ts";

/**
 * A service whose tables have names Novi's own database cannot hold: its
 * copy names them itself, and everything Novi writes down of the sync (how
 * far it is, why it waits, why it failed) says the copy's name, so such a
 * service's sync waits, stops, and fails as any other's.
 */

const names: Record<string, string> = {
  clean: "ord_ers",
  "U+0000": "ord\0ers",
  half: "ord\ud83ders",
};

/** What the test steers: what the pull does once it may go on. */
const service = {
  next: "end" as "end" | "wait" | "misfit",
  begun: null as (() => void) | null,
  goesOn: Promise.resolve(),
};

const ledger: SyncedKind = {
  id: "ledger",
  displayName: "Ledger",
  experimental: false,
  form: {
    sections: [{ controls: [{ key: "book", kind: "text", label: "Book", required: true }] }],
  },
  limits: { defaultIntervalMinutes: 30, minIntervalMinutes: 10 },
  scope: (config) => ({ book: String(config.book) }),
  async connect(config) {
    const name = names[String(config.book)] ?? "";
    const table: SyncedTable = {
      name,
      key: ["id"],
      columns: [
        { name: "id", type: "integer" },
        { name, type: "integer" },
      ],
    };
    return {
      test: async () => ({ version: "ledger 1" }),
      tables: async () => [table],
      async pull(_table, request) {
        const { next } = service;
        async function* batches() {
          if (request.resume === null) yield { rows: [{ id: 1, [name]: 1 }], resume: 1 };
          service.begun?.();
          await service.goesOn;
          if (next === "wait") throw throttled(30, "The ledger asked Novi to wait.");
          if (next === "misfit") yield { rows: [{ id: 2, [name]: "many" }], resume: 2 };
          return { mark: 1 };
        }
        return { replaces: { kind: "table" as const }, batches: batches() };
      },
      async close() {},
    };
  },
};

for (const engine of ["PGlite", "PostgreSQL"] as const) {
  describe.skipIf(engine === "PostgreSQL" && !hasPostgres)(`on ${engine}`, () => {
    const dir = mkdtempSync(join(tmpdir(), "novi-synced-names-"));
    let server: TestServer;
    let admin: TestClient;
    let fresh: FreshDatabase | null = null;

    beforeAll(async () => {
      fresh = engine === "PostgreSQL" ? await freshDatabase() : null;
      server = await createTestServer({
        engines: [syncedEngine(ledger)],
        env: { NOVI_SYNC_DIR: dir },
        ...(fresh ? { database: await fresh.open() } : {}),
      });
      admin = await server.setupAdmin();
    }, 120_000);
    afterAll(async () => {
      await server?.stop();
      await fresh?.drop();
      rmSync(dir, { recursive: true, force: true });
    });

    const read = (id: string) => admin.ok(datasourceRoutes.get, { params: { id } });
    const pass = (id: string) =>
      syncCopy(server.services, id, {
        jobId: newId(),
        signal: new AbortController().signal,
        afterPublish: (hold) => syncDatasource(server.services, id, { hold }),
      });

    for (const book of Object.keys(names)) {
      it(`waits, goes on, and fails in words for a table named with ${book} text`, async () => {
        const { id } = await admin.ok(datasourceRoutes.create, {
          body: { name: book, engine: "ledger", settings: { book }, access: "query" },
        });
        // While it reads, the record written every second names the copy's table.
        let goOn = () => {};
        service.goesOn = new Promise((resolve) => {
          goOn = resolve;
        });
        const begun = new Promise<void>((resolve) => {
          service.begun = resolve;
        });
        service.next = "wait";
        const waiting = pass(id);
        await begun;
        await waitFor(async () => (await read(id)).sync.progress?.rows === 1);
        expect((await read(id)).sync).toMatchObject({
          status: "running",
          progress: { through: { schema: null, name: "ord_ers" }, rows: 1 },
        });
        // Asked to wait, the last record does too, and says until when.
        goOn();
        expect(await waiting).toBe("unfinished");
        const asked = await read(id);
        expect(asked.sync).toMatchObject({
          status: "incomplete",
          lastError: expect.stringMatching(/^The service asked Novi to wait, so the sync goes on/),
          progress: { through: { schema: null, name: "ord_ers" }, rows: 1 },
        });
        expect(asked.copy?.waitUntil).toEqual(expect.any(String));

        // A failure that names the table is told, with a mark where its name cannot be kept.
        service.next = "misfit";
        await expect(pass(id)).rejects.toThrow(/is not a whole number/);
        const failed = (await read(id)).sync;
        expect(failed.status).toBe("failed");
        expect(failed.lastError).toMatch(/^A value of ord.ers in ord.ers is not a whole number/);
        expect(isStorable(failed.lastError ?? "")).toBe(true);

        service.next = "end";
        expect(await pass(id)).toBe("published");
        expect((await read(id)).sync).toMatchObject({ status: "ok", lastError: null });
        const [table] = await tablesWithFields(admin, id);
        expect([table?.name, table?.fields.map((field) => field.name)]).toEqual([
          "ord_ers",
          ["id", "ord_ers"],
        ]);
        expect(server.logs.lines.filter((line) => line.level === "error")).toEqual([]);
      });
    }
  });
}
