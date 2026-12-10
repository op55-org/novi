import { randomBytes } from "node:crypto";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { nameSortKey, ROOT_COLLECTION_ID } from "@novi/core";
import { drizzle as drizzleNodePg } from "drizzle-orm/node-postgres";
import { migrate as migrateNodePg } from "drizzle-orm/node-postgres/migrator";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import pg from "pg";
import { afterEach, describe, expect, it } from "vitest";
import { embeddedDatabase, openPostgresDatabase } from "../src/db/database.ts";

/**
 * Migrations that change saved documents: a database at the release before
 * one is given rows as that release saved them, then upgraded.
 */

const FOLDER = fileURLToPath(new URL("../drizzle", import.meta.url));

/** The PostgreSQL server upgrades are also tried on; null when none is named. */
const POSTGRES_URL: string | null = process.env.NOVI_TEST_POSTGRES_URL ?? null;

type Journal = { entries: { tag: string }[] };

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const step of cleanup.splice(0)) await step();
});

/** A copy of the migrations folder that ends before migration `tag`. */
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

type Query = (text: string, params?: unknown[]) => Promise<{ rows: Record<string, unknown>[] }>;

/**
 * A database made on the PostgreSQL server at `POSTGRES_URL`, migrated up
 * to, but not including, migration `tag`; dropped after the test.
 */
async function postgresBefore(url: string, tag: string) {
  const admin = new pg.Client({ connectionString: url });
  await admin.connect();
  const name = `novi_test_${randomBytes(6).toString("hex")}`;
  // The name is made here of letters and digits; quoted as an identifier all the same.
  await admin.query(`create database "${name}"`);
  const target = new URL(url);
  target.pathname = `/${name}`;
  const client = new pg.Client({ connectionString: target.toString() });
  await client.connect();
  cleanup.push(async () => {
    await client.end();
    await admin.query(`drop database "${name}" with (force)`);
    await admin.end();
  });
  await migrateNodePg(drizzleNodePg({ client }), { migrationsFolder: await migrationsBefore(tag) });
  const query: Query = (text, params) => client.query(text, params);
  return { url: target.toString(), query };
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

describe("synced copies, on a database at the release before them", () => {
  const source = "0193a000-0000-7000-8000-0000000000d1";

  /**
   * Gives the database a data source as the release before saved one,
   * upgrades it with `upgrade` (the way a server does at start), and checks
   * the source is kept, has no copy, and takes its copy with it when removed.
   */
  async function upgradesKeepingSources(
    query: Query,
    upgrade: () => Promise<void>,
    ready: () => Promise<{ ok: boolean }>,
  ) {
    await query(
      `INSERT INTO data_sources (id, name, engine, settings, secrets, created_at, updated_at)
       VALUES ($1, 'Ledger', 'ledger', '{"book": "main"}', '{}', now(), now())`,
      [source],
    );
    expect(await ready()).toMatchObject({ ok: false });
    await upgrade();
    expect(await ready()).toEqual({ ok: true });
    const sources = await query("SELECT id, settings FROM data_sources");
    expect(sources.rows).toEqual([{ id: source, settings: { book: "main" } }]);
    expect((await query("SELECT * FROM synced_copies")).rows).toEqual([]);
    await query(
      `INSERT INTO synced_copies (datasource_id, marks, superseded, updated_at)
       VALUES ($1, '{}', '[]', now())`,
      [source],
    );
    const copies = await query("SELECT generation, file, as_of FROM synced_copies");
    expect(copies.rows).toEqual([{ generation: 0, file: null, as_of: null }]);
    await query("DELETE FROM data_sources WHERE id = $1", [source]);
    expect((await query("SELECT * FROM synced_copies")).rows).toEqual([]);
  }

  it("upgrades an embedded database", async () => {
    const { client } = await databaseBefore("0019_synced_copies");
    const database = embeddedDatabase(client);
    await upgradesKeepingSources(
      (text, params) => client.query(text, params),
      () => database.migrate(),
      () => database.ready(),
    );
  });

  it.skipIf(POSTGRES_URL === null)("upgrades a PostgreSQL database", async () => {
    const { url, query } = await postgresBefore(POSTGRES_URL as string, "0019_synced_copies");
    const database = await openPostgresDatabase(url, { poolSize: 2, name: "novi-upgrade-test" });
    cleanup.unshift(() => database.close());
    await upgradesKeepingSources(
      query,
      () => database.migrate(),
      () => database.ready(),
    );
  });
});

describe("addresses and providers saved before sign-in's security fixes", () => {
  const ann = "0193a000-0000-7000-8000-0000000000e1";
  const bo = "0193a000-0000-7000-8000-0000000000e2";

  /**
   * Gives the database people and a provider as the release before saved
   * them, upgrades it with `upgrade` (the way a server does at start), and
   * checks every address is kept as verified and still unique, and the
   * provider has a week's sign-in.
   */
  async function upgradesKeepingAddresses(query: Query, upgrade: () => Promise<void>) {
    await query(
      `INSERT INTO users (id, email, name, sort_key, attributes, created_at, updated_at) VALUES
       ($1, 'ann@example.com', 'Ann', 'ann', '{}', now(), now()),
       ($2, 'bo@example.com', 'Bo', 'bo', '{}', now(), now())`,
      [ann, bo],
    );
    await query(
      `INSERT INTO sign_in_providers
       (id, type, name, slug, settings, admission, group_mappings, attribute_mappings, created_at, updated_at)
       VALUES ('0193a000-0000-7000-8000-0000000000e3', 'oidc', 'Acme', 'acme', '{}', '{}', '[]', '[]', now(), now())`,
    );
    await upgrade();
    const people = await query(
      "SELECT id, email_verified, sessions_ended_at FROM users ORDER BY id",
    );
    expect(people.rows).toEqual([
      { id: ann, email_verified: true, sessions_ended_at: null },
      { id: bo, email_verified: true, sessions_ended_at: null },
    ]);
    const providers = await query("SELECT session_hours FROM sign_in_providers");
    expect(providers.rows).toEqual([{ session_hours: 168 }]);
    const another = (id: string, verified: boolean) =>
      query(
        `INSERT INTO users (id, email, email_verified, name, sort_key, attributes, created_at, updated_at)
         VALUES ($1, 'ann@example.com', $2, 'Ann again', 'ann again', '{}', now(), now())`,
        [id, verified],
      );
    // The address stays Ann's: a verified one is refused, an unverified one stands beside it.
    await expect(another("0193a000-0000-7000-8000-0000000000e4", true)).rejects.toThrow(
      /users_email_key/,
    );
    await another("0193a000-0000-7000-8000-0000000000e5", false);
  }

  it("upgrades an embedded database", async () => {
    const { client } = await databaseBefore("0020_signin_security");
    const database = embeddedDatabase(client);
    await upgradesKeepingAddresses(
      (text, params) => client.query(text, params),
      () => database.migrate(),
    );
  });

  it.skipIf(POSTGRES_URL === null)("upgrades a PostgreSQL database", async () => {
    const { url, query } = await postgresBefore(POSTGRES_URL as string, "0020_signin_security");
    const database = await openPostgresDatabase(url, { poolSize: 2, name: "novi-upgrade-test" });
    cleanup.unshift(() => database.close());
    await upgradesKeepingAddresses(query, () => database.migrate());
  });
});
