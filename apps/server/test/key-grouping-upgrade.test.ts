import { readFileSync } from "node:fs";
import { datasourceRoutes } from "@novi/core";
import { eq } from "drizzle-orm";
import { expect, it, vi } from "vitest";
import { type DatabaseHandle, OLDER_SERVER_MESSAGE } from "../src/db/database.ts";
import { fields } from "../src/db/schema.ts";
import { freshDatabase, hasPostgres } from "./support/postgres.ts";
import { createTestServer } from "./support/server.ts";

/** The newest migration of this release, by its name. */
const newest = (
  JSON.parse(readFileSync(new URL("../drizzle/meta/_journal.json", import.meta.url), "utf8")) as {
    entries: { tag: string }[];
  }
).entries.at(-1)?.tag;

// The journal a server reads is what its release ships: `prior` is one from before the evidence.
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
      const journal = JSON.parse(value) as { entries: { idx: number }[] };
      journal.entries = journal.entries.filter((entry) => entry.idx < 43);
      return JSON.stringify(journal);
    },
  };
});

it.runIf(hasPostgres)(
  "fences servers without field grouping evidence at startup and on writes",
  async () => {
    const database = await freshDatabase();
    const server = await createTestServer({ database: await database.open() });
    let old: DatabaseHandle | undefined;
    try {
      server.fake.tables.push({
        name: "customers",
        schema: null,
        columns: [{ name: "code", baseType: "string" }],
      });
      const admin = await server.setupAdmin();
      await admin.ok(datasourceRoutes.create, {
        body: {
          name: "Shop",
          engine: "fake",
          settings: { host: "host", database: "db", password: server.fake.password },
          access: "none",
        },
      });
      await server.services.jobs.runDue();
      const [code] = await server.services.db.select().from(fields).where(eq(fields.name, "code"));
      if (!code) throw Error("No code field after sync");
      const found = { ...code.found, exactGrouping: true as const };
      await server.services.db.update(fields).set({ found }).where(eq(fields.id, code.id));
      // The server's modules once more: each server reads the journal of its release once.
      release.prior = true;
      vi.resetModules();
      const { openPostgresDatabase } = await import("../src/db/database.ts");
      old = await openPostgresDatabase(database.url, { name: "prior-release" });
      await expect.soft(old.migrate()).rejects.toThrow(
        // The one message names what the database has, whichever migration came last.
        new RegExp(`database was upgraded.*newest database schema is ${newest};`, "i"),
      );
      release.prior = false;
      await expect
        .soft(
          old.db.transaction(async (tx) => {
            await tx.update(fields).set({ found: code.found }).where(eq(fields.id, code.id));
          }),
        )
        .rejects.toMatchObject({
          code: "unavailable",
          message: OLDER_SERVER_MESSAGE,
        });
      const [stored] = await server.services.db.select().from(fields).where(eq(fields.id, code.id));
      expect(stored?.found).toEqual(found);
    } finally {
      release.prior = false;
      await old?.close();
      await server.stop();
      await database.drop();
    }
  },
);
