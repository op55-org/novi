import { datasourceRoutes, questionRoutes, ROOT_COLLECTION_ID } from "@novi/core";
import { eq } from "drizzle-orm";
import { expect, it, vi } from "vitest";
import { questions } from "../src/db/schema.ts";
import { freshDatabase, hasPostgres } from "./support/postgres.ts";
import { createTestServer } from "./support/server.ts";

// The write fence captures its release at open. Model a binary whose
// migration journal ends just before the column reservation document.
const release = vi.hoisted(() => ({ prior: false }));
vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  return {
    ...fs,
    readFileSync(...args: Parameters<typeof fs.readFileSync>) {
      const value = fs.readFileSync(...args);
      if (
        !release.prior ||
        typeof value !== "string" ||
        !String(args[0]).endsWith("/meta/_journal.json")
      )
        return value;
      const journal = JSON.parse(value) as { entries: { tag: string }[] };
      const fence = journal.entries.findIndex((e) => e.tag === "0042_question_column_reservations");
      if (fence < 1) throw Error("Missing migration for question column reservations");
      journal.entries = journal.entries.slice(0, fence);
      return JSON.stringify(journal);
    },
  };
});

it.skipIf(!hasPostgres)(
  "fences servers without the reserved column form at startup and on every write",
  async () => {
    const db = await freshDatabase();
    const server = await createTestServer({ database: await db.open() });
    try {
      const admin = await server.setupAdmin();
      const source = await admin.ok(datasourceRoutes.create, {
        body: {
          name: "Shop",
          engine: "fake",
          settings: { host: "host", database: "db", password: "pw" },
          access: "none",
        },
      });
      const { id } = await admin.ok(questionRoutes.create, {
        body: {
          name: "Sales",
          collectionId: ROOT_COLLECTION_ID,
          query: {
            version: 1,
            type: "native",
            datasourceId: source.id,
            language: "sql",
            tags: [],
            text: "SELECT 1 AS amount",
          },
        },
      });
      const stored = { version: 1 as const, retiredNames: ["e".repeat(64)] };
      await server.services.db
        .update(questions)
        .set({ resultColumns: stored })
        .where(eq(questions.id, id));
      release.prior = true;
      const old = await db.open();
      await expect
        .soft(old.migrate())
        .rejects.toThrow(/database was upgraded.*newest database schema/i);
      release.prior = false;
      await expect
        .soft(
          old.db.transaction(async (tx) => {
            await tx.update(questions).set({ resultColumns: [] }).where(eq(questions.id, id));
          }),
        )
        .rejects.toMatchObject({
          code: "unavailable",
          message: expect.stringContaining("older than its database"),
        });
      const [row] = await server.services.db
        .select({ columns: questions.resultColumns })
        .from(questions)
        .where(eq(questions.id, id));
      expect(row?.columns).toEqual(stored);
    } finally {
      release.prior = false;
      await server.stop();
      await db.drop();
    }
  },
);
