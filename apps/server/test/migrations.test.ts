import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { afterEach, describe, expect, it } from "vitest";

/**
 * Migrations that change saved documents: a database at the release before
 * one is given rows as that release saved them, then upgraded.
 */

const FOLDER = fileURLToPath(new URL("../drizzle", import.meta.url));

type Journal = { entries: { tag: string }[] };

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const step of cleanup.splice(0)) await step();
});

/** A database migrated up to, but not including, migration `tag`. */
async function databaseBefore(tag: string) {
  const folder = await mkdtemp(join(tmpdir(), "novi-migrations-"));
  cleanup.push(() => rm(folder, { recursive: true, force: true }));
  await cp(FOLDER, folder, { recursive: true });
  const path = join(folder, "meta", "_journal.json");
  const journal = JSON.parse(await readFile(path, "utf8")) as Journal;
  const index = journal.entries.findIndex((entry) => entry.tag === tag);
  expect(index).toBeGreaterThan(0);
  journal.entries = journal.entries.slice(0, index);
  await writeFile(path, JSON.stringify(journal));
  const client = new PGlite();
  cleanup.push(() => client.close());
  const db = drizzle({ client });
  await migrate(db, { migrationsFolder: folder });
  return { client, upgrade: () => migrate(db, { migrationsFolder: FOLDER }) };
}

describe("encryption saved before verified was every engine's default", () => {
  it("keeps the choice each source was saved with", async () => {
    const { client, upgrade } = await databaseBefore("0010_saved_tls");
    const saved: [string, string, Record<string, unknown>][] = [
      ["0193a000-0000-7000-8000-0000000000a1", "postgres", { host: "db" }],
      ["0193a000-0000-7000-8000-0000000000a2", "mysql", { host: "db" }],
      ["0193a000-0000-7000-8000-0000000000a3", "postgres", { host: "db", tls: "disable" }],
      ["0193a000-0000-7000-8000-0000000000a4", "mysql", { host: "db", tls: "verify" }],
      ["0193a000-0000-7000-8000-0000000000a5", "redshift", { host: "db" }],
      ["0193a000-0000-7000-8000-0000000000a6", "sqlite", { path: "a.db" }],
    ];
    for (const [id, engine, settings] of saved) {
      await client.query(
        `INSERT INTO data_sources (id, name, engine, settings, secrets, created_at, updated_at)
         VALUES ($1, $2, $3, $4, '{}', now(), now())`,
        [id, `Source ${id.slice(-2)}`, engine, JSON.stringify(settings)],
      );
    }
    await upgrade();
    const rows = await client.query<{ engine: string; settings: Record<string, unknown> }>(
      "SELECT engine, settings FROM data_sources ORDER BY id",
    );
    expect(rows.rows.map((row) => [row.engine, row.settings.tls ?? null])).toEqual([
      // Read as "Encrypted, certificate not checked" when saved: written so.
      ["postgres", "require"],
      ["mysql", "require"],
      // A choice made is kept.
      ["postgres", "disable"],
      ["mysql", "verify"],
      // Redshift started at verified already; SQLite has no encryption.
      ["redshift", null],
      ["sqlite", null],
    ]);
  });
});
