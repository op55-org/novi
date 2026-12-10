import { randomBytes } from "node:crypto";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { nameSortKey, ROOT_COLLECTION_ID } from "@novi/core";
import { drizzle as drizzlePostgres } from "drizzle-orm/node-postgres";
import { migrate as migratePostgres } from "drizzle-orm/node-postgres/migrator";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import pg from "pg";
import { afterEach, describe, expect, it } from "vitest";
import { type DatabaseHandle, embeddedDatabase, openPostgresDatabase } from "../src/db/database.ts";
import { POSTGRES_URL } from "./support/cluster.ts";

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

/** The migrations up to, but not including, migration `tag`, in a folder of their own. */
async function migrationsBefore(tag: string): Promise<string> {
  const folder = await mkdtemp(join(tmpdir(), "novi-migrations-"));
  cleanup.push(() => rm(folder, { recursive: true, force: true }));
  await cp(FOLDER, folder, { recursive: true });
  const path = join(folder, "meta", "_journal.json");
  const journal = JSON.parse(await readFile(path, "utf8")) as Journal;
  const index = journal.entries.findIndex((entry) => entry.tag === tag);
  expect(index).toBeGreaterThan(0);
  journal.entries = journal.entries.slice(0, index);
  await writeFile(path, JSON.stringify(journal));
  return folder;
}

/** A database migrated up to, but not including, migration `tag`. */
async function databaseBefore(tag: string) {
  const folder = await migrationsBefore(tag);
  const client = new PGlite();
  cleanup.push(() => client.close());
  const db = drizzle({ client });
  await migrate(db, { migrationsFolder: folder });
  return { client, upgrade: () => migrate(db, { migrationsFolder: FOLDER }) };
}

/** What an upgrade test asks of a database, on PGlite or on a PostgreSQL server. */
interface Before {
  query<Row extends Record<string, unknown>>(
    text: string,
    params?: unknown[],
  ): Promise<{ rows: Row[] }>;
  /** Migrates it as Novi does when it starts. */
  upgrade(): Promise<void>;
}

/**
 * A database before migration `tag`: in PGlite, or a new database on the
 * PostgreSQL server `NOVI_TEST_POSTGRES_URL` names, dropped afterwards.
 */
async function before(kind: "pglite" | "postgres", tag: string): Promise<Before> {
  if (kind === "pglite") {
    const { client } = await databaseBefore(tag);
    return {
      query: (text, params) => client.query(text, params),
      upgrade: () => embeddedDatabase(client).migrate(),
    };
  }
  const server = new pg.Client({ connectionString: POSTGRES_URL as string });
  await server.connect();
  const name = `novi_upgrade_${randomBytes(6).toString("hex")}`;
  // Made here of letters and digits; quoted as an identifier all the same.
  await server.query(`create database "${name}"`);
  await server.end();
  const url = new URL(POSTGRES_URL as string);
  url.pathname = `/${name}`;
  const client = new pg.Client({ connectionString: url.toString() });
  await client.connect();
  let handle: DatabaseHandle | null = null;
  cleanup.push(async () => {
    await client.end();
    await handle?.close();
    const dropping = new pg.Client({ connectionString: POSTGRES_URL as string });
    await dropping.connect();
    await dropping.query(`drop database "${name}" with (force)`);
    await dropping.end();
  });
  await migratePostgres(drizzlePostgres({ client }), {
    migrationsFolder: await migrationsBefore(tag),
  });
  return {
    query: <Row extends Record<string, unknown>>(text: string, params?: unknown[]) =>
      client.query<Row>(text, params),
    async upgrade() {
      handle = await openPostgresDatabase(url.toString(), { poolSize: 2, name });
      await handle.migrate();
    },
  };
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

describe("names before they had sort keys", () => {
  it("are cleaned of control characters and keyed before the server answers", async () => {
    const { client } = await databaseBefore("0014_name_sort_keys");
    const user = "0193a000-0000-7000-8000-0000000000b1";
    const personal = "0193a000-0000-7000-8000-0000000000b2";
    const inside = "0193a000-0000-7000-8000-0000000000b3";
    const shared = "0193a000-0000-7000-8000-0000000000b4";
    await client.query(
      `INSERT INTO users (id, email, name, attributes, created_at, updated_at)
       VALUES ($1, 'zoe@example.com', $2, '{}', now(), now())`,
      [user, "Zoë\u0007 Zander"],
    );
    await client.query(
      `INSERT INTO collections (id, parent_id, owner_id, name, created_at, updated_at) VALUES
       ($1, NULL, $2, 'Zoë''s personal collection', now(), now()),
       ($3, $1, NULL, $4, now(), now()),
       ($5, '${ROOT_COLLECTION_ID}', NULL, $6, now(), now())`,
      [personal, user, inside, "Report\n10", shared, "\u0001\u0002"],
    );
    await embeddedDatabase(client).migrate();
    const rows = await client.query<{
      id: string;
      name: string;
      sort_key: string;
      personal_owner_id: string | null;
    }>("SELECT id, name, sort_key, personal_owner_id FROM collections ORDER BY id");
    const byId = new Map(rows.rows.map((row) => [row.id, row]));
    expect(byId.get(inside)).toMatchObject({ name: "Report 10", personal_owner_id: user });
    expect(byId.get(personal)).toMatchObject({ personal_owner_id: user });
    expect(byId.get(shared)).toMatchObject({ name: "Untitled", personal_owner_id: null });
    for (const row of rows.rows) expect(row.sort_key).toBe(nameSortKey(row.name));
    const people = await client.query<{ name: string; sort_key: string }>(
      "SELECT name, sort_key FROM users",
    );
    expect(people.rows).toEqual([{ name: "Zoë Zander", sort_key: nameSortKey("Zoë Zander") }]);
  });
});

describe("a dashboard's own questions on no card", () => {
  it("go to the trash at a new revision, with their history", async () => {
    const { client, upgrade } = await databaseBefore("0015_own_questions_on_cards");
    const board = "0193a000-0000-7000-8000-0000000000c1";
    const shown = "0193a000-0000-7000-8000-0000000000c2";
    const loose = "0193a000-0000-7000-8000-0000000000c3";
    const card = "0193a000-0000-7000-8000-0000000000c4";
    await client.query(
      `INSERT INTO dashboards (id, collection_id, name, sort_key, parameters, created_at, updated_at)
       VALUES ($1, '${ROOT_COLLECTION_ID}', 'Board', 'board', '[]', now(), now())`,
      [board],
    );
    for (const id of [shown, loose]) {
      await client.query(
        `INSERT INTO questions (id, dashboard_id, name, sort_key, query_type, query, visualization, result_columns, created_at, updated_at)
         VALUES ($1, $2, 'Own', 'own', 'native', '{}', '{}', '[]', now(), now())`,
        [id, board],
      );
      await client.query(
        `INSERT INTO revisions (id, entity_type, entity_id, revision, snapshot, created_at)
         VALUES (gen_random_uuid(), 'question', $1, 1, '{"version": 1, "name": "Own", "archived": false}', now())`,
        [id],
      );
    }
    await client.query(
      `INSERT INTO dashboard_cards (id, dashboard_id, kind, question_id, x, y, w, h, content, overrides, wiring)
       VALUES ($1, $2, 'question', $3, 0, 0, 4, 4, '{}', '{}', '[]')`,
      [card, board, shown],
    );
    await upgrade();
    const rows = await client.query<{ id: string; revision: number; archived: boolean }>(
      "SELECT id, revision, archived_at IS NOT NULL AS archived FROM questions ORDER BY id",
    );
    expect(rows.rows).toEqual([
      { id: shown, revision: 1, archived: false },
      { id: loose, revision: 2, archived: true },
    ]);
    const history = await client.query<{ revision: number; snapshot: Record<string, unknown> }>(
      "SELECT revision, snapshot FROM revisions WHERE entity_id = $1 ORDER BY revision",
      [loose],
    );
    expect(history.rows).toEqual([
      { revision: 1, snapshot: { version: 1, name: "Own", archived: false } },
      { revision: 2, snapshot: { version: 1, name: "Own", archived: true } },
    ]);
  });
});

describe.each(POSTGRES_URL === null ? (["pglite"] as const) : (["pglite", "postgres"] as const))(
  "addresses and providers saved before sign-in's security fixes, on %s",
  (kind) => {
    it("keep every address as verified and still unique, and give providers a week's sign-in", async () => {
      const database = await before(kind, "0019_signin_security");
      const ann = "0193a000-0000-7000-8000-0000000000d1";
      const bo = "0193a000-0000-7000-8000-0000000000d2";
      const provider = "0193a000-0000-7000-8000-0000000000d3";
      await database.query(
        `INSERT INTO users (id, email, name, sort_key, attributes, created_at, updated_at) VALUES
       ($1, 'ann@example.com', 'Ann', 'ann', '{}', now(), now()),
       ($2, 'bo@example.com', 'Bo', 'bo', '{}', now(), now())`,
        [ann, bo],
      );
      await database.query(
        `INSERT INTO sign_in_providers
       (id, type, name, slug, settings, admission, group_mappings, attribute_mappings, created_at, updated_at)
       VALUES ($1, 'oidc', 'Acme', 'acme', '{}', '{}', '[]', '[]', now(), now())`,
        [provider],
      );
      await database.upgrade();

      const people = await database.query<{
        id: string;
        email_verified: boolean;
        sessions_ended_at: Date | null;
      }>("SELECT id, email_verified, sessions_ended_at FROM users ORDER BY id");
      expect(people.rows).toEqual([
        { id: ann, email_verified: true, sessions_ended_at: null },
        { id: bo, email_verified: true, sessions_ended_at: null },
      ]);
      const providers = await database.query<{ session_hours: number }>(
        "SELECT session_hours FROM sign_in_providers",
      );
      expect(providers.rows).toEqual([{ session_hours: 168 }]);

      const another = (verified: boolean) =>
        database.query(
          `INSERT INTO users (id, email, email_verified, name, sort_key, attributes, created_at, updated_at)
         VALUES ($1, 'ann@example.com', $2, 'Ann again', 'ann again', '{}', now(), now())`,
          [
            verified
              ? "0193a000-0000-7000-8000-0000000000d4"
              : "0193a000-0000-7000-8000-0000000000d5",
            verified,
          ],
        );
      // The address stays Ann's: a verified one is refused, an unverified one stands beside it.
      await expect(another(true)).rejects.toThrow(/users_email_key/);
      await another(false);
    });
  },
);
