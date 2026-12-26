import { randomBytes, randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import {
  type Pull,
  type PullBatch,
  type PullEnd,
  type SyncedKind,
  type SyncedTable,
  WorkingCopy,
} from "@novi/connectors";
import {
  type Json,
  nameSortKey,
  ROOT_COLLECTION_ID,
  runRoutes,
  SORT_KEY_VERSION,
} from "@novi/core";
import { drizzle as drizzleNodePg } from "drizzle-orm/node-postgres";
import { migrate as migrateNodePg } from "drizzle-orm/node-postgres/migrator";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import pg from "pg";
import { afterEach, describe, expect, it } from "vitest";
import { refreshQuestionReads } from "../src/content/reads.ts";
import { syncCopy } from "../src/datasources/synced.ts";
import { type DatabaseHandle, embeddedDatabase, openPostgresDatabase } from "../src/db/database.ts";
import { storedColumnsSchema } from "../src/db/result-columns.ts";
import { syncedEngine } from "../src/engines.ts";
import { memoryLogger } from "../src/platform/logger.ts";
// The PostgreSQL server of the run, which upgrades are also tried on; null where there is none.
import { POSTGRES_URL } from "./support/cluster.ts";
import { runResult } from "./support/sample-world.ts";
import { createTestServer } from "./support/server.ts";

/**
 * Migrations that change saved documents: a database at the release before
 * one is given rows as that release saved them, then upgraded.
 */

const FOLDER = fileURLToPath(new URL("../drizzle", import.meta.url));

type Journal = { entries: { tag: string }[] };

describe("the migrations a release ships", () => {
  // A server applies the migrations dated after the last one its database has, and reads the
  // last entry as the schema it expects: one out of order is never applied where a later one was.
  it("are numbered one after another, each dated after the one before", async () => {
    const journal = JSON.parse(await readFile(join(FOLDER, "meta", "_journal.json"), "utf8")) as {
      entries: { idx: number; when: number; tag: string }[];
    };
    expect(journal.entries.map((entry) => entry.idx)).toEqual(journal.entries.map((_, at) => at));
    for (const [at, entry] of journal.entries.entries()) {
      expect(entry.tag, entry.tag).toMatch(new RegExp(`^${String(at).padStart(4, "0")}_`));
      expect(entry.when, entry.tag).toBeGreaterThan(journal.entries[at - 1]?.when ?? 0);
    }
  });
});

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

/** A database migrated up to, but not including, migration `tag`; with every migration, given null. */
async function databaseBefore(tag: string | null) {
  const folder = tag === null ? FOLDER : await migrationsBefore(tag);
  const client = new PGlite();
  // A test server started on it closes it when it stops.
  cleanup.push(async () => {
    if (!client.closed) await client.close();
  });
  const db = drizzle({ client });
  await migrate(db, { migrationsFolder: folder });
  return { client, upgrade: () => migrate(db, { migrationsFolder: FOLDER }) };
}

type Query = (text: string, params?: unknown[]) => Promise<{ rows: Record<string, unknown>[] }>;

/**
 * A database made on the PostgreSQL server at `POSTGRES_URL`, migrated up
 * to, but not including, migration `tag` (with every migration, given
 * null); dropped after the test.
 */
async function postgresBefore(url: string, tag: string | null) {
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
  await migrateNodePg(drizzleNodePg({ client }), {
    migrationsFolder: tag === null ? FOLDER : await migrationsBefore(tag),
  });
  const query: Query = (text, params) => client.query(text, params);
  return { url: target.toString(), query };
}

it("breaks an in-flight comparison against an old layout without losing its columns", async () => {
  const { client, upgrade } = await databaseBefore("0042_question_column_reservations");
  const saved = {
    name: "amount",
    displayName: "amount",
    baseType: "integer",
    kind: "raw",
    role: "measure",
  };
  const retiredNames = ["a".repeat(64)];
  const full = Array.from({ length: 4097 }, (_, i) => i.toString(16).padStart(64, "0"));
  const layouts = [
    [],
    [saved],
    [{ ...saved, retiredNames }],
    [{ ...saved, retiredNames: full }],
    // SQL edited while it repeated a name, which has not run since.
    { version: 1, retiredNames },
    { version: 1, retiredNames: full },
  ];
  for (const columns of layouts) {
    await client.query(
      `INSERT INTO questions (id, collection_id, name, sort_key, query_type, query, visualization,
         result_columns, revision, created_at, updated_at)
       VALUES (gen_random_uuid(), $1, 'Sales', 'sales', 'native', '{}', '{}', $2::jsonb, 1, now(), now())`,
      [ROOT_COLLECTION_ID, JSON.stringify(columns)],
    );
  }
  await upgrade();
  for (const columns of layouts) {
    const late = await client.query(
      "UPDATE questions SET result_columns='[]' WHERE revision=1 AND result_columns=$1::jsonb RETURNING id",
      [JSON.stringify(columns)],
    );
    expect(late.rows).toEqual([]);
  }
  const { rows } = await client.query<{ result_columns: unknown }>(
    "SELECT result_columns FROM questions",
  );
  expect(rows.map((r) => r.result_columns)).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ columns: [], pending: false, retiredNames: [] }),
      expect.objectContaining({ columns: [saved], pending: false, retiredNames: [] }),
      expect.objectContaining({ columns: [saved], pending: false, retiredNames }),
      expect.objectContaining({ columns: [saved], pending: false, retiredNames: null }),
      expect.objectContaining({ columns: [], pending: true, retiredNames }),
      expect.objectContaining({ columns: [], pending: true, retiredNames: null }),
    ]),
  );
  expect(rows.every((r) => storedColumnsSchema.safeParse(r.result_columns).success)).toBe(true);
});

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

describe("names keyed by other rules than this release's", () => {
  /** More than two batches of collections, so a batch starts where the one before ended. */
  const MANY = 2345;

  /**
   * Gives the database names whose keys other rules wrote, and no record
   * of the rules' version, upgrades it with `upgrade` (the way servers do
   * at start), and checks every key is this release's and its version
   * recorded, so keys are not read again at the next start.
   */
  async function rekeys(query: Query, upgrade: () => Promise<void>) {
    await query(
      `INSERT INTO users (id, email, name, sort_key, attributes, created_at, updated_at)
       VALUES ('0193a000-0000-7000-8000-0000000000e1', 'kamal@example.com', 'कमल', 'कमल', '{}', now(), now())`,
    );
    await query(
      `INSERT INTO collections (id, parent_id, name, sort_key, created_at, updated_at)
       SELECT gen_random_uuid(), $1, (ARRAY['कू', 'कब', 'काम', 'कमल', 'ধান', 'ก่า'])[1 + n % 6] || ' ' || n, 'other rules', now(), now()
       FROM generate_series(1, ${MANY}) AS n`,
      [ROOT_COLLECTION_ID],
    );
    await upgrade();
    const named = async () =>
      (
        await query(
          "SELECT name, sort_key FROM collections UNION ALL SELECT name, sort_key FROM users",
        )
      ).rows as { name: string; sort_key: string }[];
    const rows = await named();
    expect(rows.length).toBeGreaterThan(MANY);
    expect(rows.filter((row) => row.sort_key !== nameSortKey(row.name))).toEqual([]);
    const version = await query("SELECT value FROM settings WHERE key = 'sort-keys'");
    expect(version.rows).toEqual([{ value: { version: SORT_KEY_VERSION } }]);
    // Keys of this release's version are not read again.
    await query("UPDATE users SET sort_key = 'left as it is'");
    await upgrade();
    expect((await query("SELECT sort_key FROM users")).rows).toEqual([
      { sort_key: "left as it is" },
    ]);
  }

  it("writes them again on an embedded database", async () => {
    const { client } = await databaseBefore(null);
    const database = embeddedDatabase(client);
    await rekeys(
      (text, params) => client.query(text, params),
      () => database.migrate(),
    );
  });

  it.skipIf(POSTGRES_URL === null)(
    "writes them again on a PostgreSQL database, two servers starting at once",
    async () => {
      const { url, query } = await postgresBefore(POSTGRES_URL as string, null);
      const servers = await Promise.all(
        [1, 2].map((n) => openPostgresDatabase(url, { poolSize: 2, name: `novi-rekey-${n}` })),
      );
      cleanup.unshift(async () => {
        for (const server of servers) await server.close();
      });
      await rekeys(query, async () => {
        await Promise.all(servers.map((server) => server.migrate()));
      });
    },
  );
});

describe("a dashboard's own questions on no card", () => {
  it("go to the trash at a new revision, with their history", async () => {
    const { client, upgrade } = await databaseBefore("0015_own_questions_on_cards");
    const board = "0193a000-0000-7000-8000-0000000000c1";
    const shown = "0193a000-0000-7000-8000-0000000000c2";
    const loose = "0193a000-0000-7000-8000-0000000000c3";
    const card = "0193a000-0000-7000-8000-0000000000c4";
    // One with no history at all, as a release before snapshots of own questions left it.
    const bare = "0193a000-0000-7000-8000-0000000000c5";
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
      `INSERT INTO questions (id, dashboard_id, name, sort_key, description, query_type, query, visualization, result_columns, created_at, updated_at)
       VALUES ($1, $2, 'Bare', 'bare', 'Never saved since', 'native', '{"type": "native"}', '{"type": "table"}', '[]', now(), now())`,
      [bare, board],
    );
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
      { id: bare, revision: 2, archived: true },
    ]);
    const history = await client.query<{ revision: number; snapshot: Record<string, unknown> }>(
      "SELECT revision, snapshot FROM revisions WHERE entity_id = $1 ORDER BY revision",
      [loose],
    );
    expect(history.rows).toEqual([
      { revision: 1, snapshot: { version: 1, name: "Own", archived: false } },
      { revision: 2, snapshot: { version: 1, name: "Own", archived: true } },
    ]);
    // Whatever put it in the trash wrote the snapshot of the revision it is there at.
    const made = await client.query<{ revision: number; snapshot: unknown; superseded: boolean }>(
      "SELECT revision, snapshot, superseded FROM revisions WHERE entity_id = $1 ORDER BY revision",
      [bare],
    );
    expect(made.rows).toEqual([
      {
        revision: 2,
        superseded: false,
        snapshot: {
          version: 1,
          name: "Bare",
          description: "Never saved since",
          collectionId: null,
          dashboardId: board,
          query: { type: "native" },
          visualization: { type: "table" },
          resultColumns: [],
          archived: true,
        },
      },
    ]);
    const followed = await client.query<{ revision: number; superseded: boolean }>(
      "SELECT revision, superseded FROM revisions WHERE entity_id = $1 ORDER BY revision",
      [loose],
    );
    expect(followed.rows).toEqual([
      { revision: 1, superseded: true },
      { revision: 2, superseded: false },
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
    const { client } = await databaseBefore("0022_signin_security");
    const database = embeddedDatabase(client);
    await upgradesKeepingAddresses(
      (text, params) => client.query(text, params),
      () => database.migrate(),
    );
  });

  it.skipIf(POSTGRES_URL === null)("upgrades a PostgreSQL database", async () => {
    const { url, query } = await postgresBefore(POSTGRES_URL as string, "0022_signin_security");
    const database = await openPostgresDatabase(url, { poolSize: 2, name: "novi-upgrade-test" });
    cleanup.unshift(() => database.close());
    await upgradesKeepingAddresses(query, () => database.migrate());
  });
});

describe("collections, questions, and history saved before lists decided access in SQL", () => {
  const ann = "0193a000-0000-7000-8000-0000000000f1";
  const own = "0193a000-0000-7000-8000-0000000000f2";
  const inOwn = "0193a000-0000-7000-8000-0000000000f3";
  const shared = "0193a000-0000-7000-8000-0000000000f4";
  const deep = "0193a000-0000-7000-8000-0000000000f5";
  const base = "0193a000-0000-7000-8000-0000000000f6";
  const built = "0193a000-0000-7000-8000-0000000000f7";
  const native = "0193a000-0000-7000-8000-0000000000f8";
  const newer = "0193a000-0000-7000-8000-0000000000f9";
  const source = "0193a000-0000-7000-8000-0000000000fa";

  /**
   * Gives the database a tree, questions of each kind, and history as the
   * release before saved them, upgrades it, and checks each collection's
   * path, what each question's query names, and which snapshots a newer
   * one follows.
   */
  async function upgradesTreeAndHistory(query: Query, upgrade: () => Promise<void>) {
    await query(
      `INSERT INTO users (id, email, name, sort_key, attributes, created_at, updated_at)
       VALUES ($1, 'ann@example.com', 'Ann', 'ann', '{}', now(), now())`,
      [ann],
    );
    await query(
      `INSERT INTO collections (id, parent_id, owner_id, personal_owner_id, name, sort_key, created_at, updated_at) VALUES
       ($1, null, $2, $2, 'Ann''s personal collection', 'ann', now(), now()),
       ($3, $1, null, $2, 'Mine', 'mine', now(), now()),
       ($4, $5, null, null, 'Shared', 'shared', now(), now()),
       ($6, $4, null, null, 'Deep', 'deep', now(), now())`,
      [own, ann, inOwn, shared, ROOT_COLLECTION_ID, deep],
    );
    const table = (name: string) =>
      JSON.stringify({
        type: "structured",
        version: 1,
        datasourceId: source,
        source: { type: "table", schema: "public", table: name },
        stages: [{}],
      });
    const questionRow = (id: string, collection: string, type: string, queryJson: string) =>
      query(
        `INSERT INTO questions (id, collection_id, name, sort_key, datasource_id, query_type, query, visualization, result_columns, revision, created_at, updated_at)
         VALUES ($1, $2, 'Q', 'q', null, $3, $4::jsonb, '{"type":"table"}', '[]', 1, now(), now())`,
        [id, collection, type, queryJson],
      );
    await questionRow(base, deep, "structured", table("orders"));
    await questionRow(
      built,
      deep,
      "structured",
      JSON.stringify({
        type: "structured",
        version: 1,
        datasourceId: source,
        source: { type: "question", questionId: base },
        stages: [{}],
      }),
    );
    await questionRow(
      native,
      inOwn,
      "native",
      JSON.stringify({
        type: "native",
        version: 1,
        datasourceId: source,
        text: "select 1",
        tags: [],
      }),
    );
    await questionRow(
      newer,
      deep,
      "structured",
      JSON.stringify({ type: "structured", version: 99 }),
    );
    for (const [entity, revision] of [
      [base, 1],
      [base, 2],
      [base, 3],
      [built, 1],
    ] as const) {
      await query(
        `INSERT INTO revisions (id, entity_type, entity_id, revision, snapshot, created_at)
         VALUES (gen_random_uuid(), 'question', $1, $2, '{}', now())`,
        [entity, revision],
      );
    }
    await upgrade();
    const paths = await query("SELECT id, path::text[] AS path FROM collections ORDER BY id");
    expect(Object.fromEntries(paths.rows.map((row) => [row.id, row.path]))).toEqual({
      [ROOT_COLLECTION_ID]: [ROOT_COLLECTION_ID],
      [own]: [own],
      [inOwn]: [own, inOwn],
      [shared]: [ROOT_COLLECTION_ID, shared],
      [deep]: [ROOT_COLLECTION_ID, shared, deep],
    });
    const reads = await query(
      "SELECT id, read_tables, reads_basis, built_on::text[] AS built_on, depth FROM questions ORDER BY id",
    );
    expect(
      Object.fromEntries(
        reads.rows.map((row) => [
          row.id,
          [row.read_tables, row.reads_basis, row.built_on, row.depth],
        ]),
      ),
    ).toEqual({
      [base]: [[{ schema: "public", table: "orders" }], null, null, 0],
      [built]: [[], null, [base], 1],
      [native]: [[], null, null, 0],
      // A query this release cannot read is hidden by lists from all but its own person.
      [newer]: [null, null, null, null],
    });
    const history = await query(
      "SELECT entity_id, revision, superseded FROM revisions ORDER BY entity_id, revision",
    );
    expect(history.rows.map((row) => [row.entity_id, row.revision, row.superseded])).toEqual([
      [base, 1, true],
      [base, 2, true],
      [base, 3, false],
      [built, 1, false],
    ]);
  }

  it("upgrades an embedded database", async () => {
    const { client } = await databaseBefore("0023_list_access");
    const database = embeddedDatabase(client);
    await upgradesTreeAndHistory(
      (text, params) => client.query(text, params),
      () => database.migrate(),
    );
  });

  it.skipIf(POSTGRES_URL === null)("upgrades a PostgreSQL database", async () => {
    const { url, query } = await postgresBefore(POSTGRES_URL as string, "0023_list_access");
    const database = await openPostgresDatabase(url, { poolSize: 2, name: "novi-upgrade-test" });
    cleanup.unshift(() => database.close());
    await upgradesTreeAndHistory(query, () => database.migrate());
  });
});

describe("questions saved before lists read the tables a query reaches through keys", () => {
  const source = "0193a000-0000-7000-8000-000000000101";
  const orders = "0193a000-0000-7000-8000-000000000102";
  const customers = "0193a000-0000-7000-8000-000000000103";
  const plain = "0193a000-0000-7000-8000-000000000111";
  const keyed = "0193a000-0000-7000-8000-000000000112";
  const throughBase = "0193a000-0000-7000-8000-000000000113";
  const nowhere = "0193a000-0000-7000-8000-000000000114";
  const native = "0193a000-0000-7000-8000-000000000115";

  /**
   * Gives the database a data source whose orders refer to its customers,
   * and questions as the release before saved them (with only what they
   * name); upgrades it, and checks what each is written with: what it
   * names, and for one that follows a key a basis that is never current;
   * then works those out as the server's job does.
   */
  async function upgradesReads(
    query: Query,
    upgrade: () => Promise<void>,
    services: () => Parameters<typeof refreshQuestionReads>[0],
  ) {
    await query(
      `INSERT INTO data_sources (id, name, engine, settings, secrets, created_at, updated_at)
       VALUES ($1, 'Shop', 'fake', '{}', '{}', now(), now())`,
      [source],
    );
    await query(
      `INSERT INTO tables (id, datasource_id, schema, name, display_name, kind, edited, created_at, updated_at)
       VALUES ($1, $3, 'public', 'orders', 'Orders', 'table', '[]', now(), now()),
              ($2, $3, 'public', 'customers', 'Customers', 'table', '[]', now(), now())`,
      [orders, customers, source],
    );
    const key = JSON.stringify({
      schema: "public",
      table: "customers",
      column: "id",
      declaredBy: "database",
    });
    await query(
      `INSERT INTO fields (id, table_id, name, display_name, database_type, base_type, position,
         nullable, primary_key, foreign_key, edited, created_at, updated_at)
       VALUES (gen_random_uuid(), $1, 'id', 'ID', 'integer', 'integer', 0, false, true, null, '[]', now(), now()),
              (gen_random_uuid(), $1, 'customer_id', 'Customer', 'integer', 'integer', 1, true, false, $3::jsonb, '[]', now(), now()),
              (gen_random_uuid(), $2, 'id', 'ID', 'integer', 'integer', 0, false, true, null, '[]', now(), now()),
              (gen_random_uuid(), $2, 'name', 'Name', 'text', 'text', 1, true, false, null, '[]', now(), now())`,
      [orders, customers, key],
    );
    const structured = (from: unknown, stages: unknown[] = [{}]) =>
      JSON.stringify({
        type: "structured",
        version: 1,
        datasourceId: source,
        source: from,
        stages,
      });
    const ordersTable = { type: "table", schema: "public", table: "orders" };
    const byCustomer = [
      {
        breakouts: [
          { name: "customer", expr: { type: "column", name: "name", via: ["customer_id"] } },
        ],
      },
    ];
    const questionRow = (id: string, type: string, queryJson: string, named: unknown) =>
      query(
        `INSERT INTO questions (id, collection_id, name, sort_key, datasource_id, query_type, query,
           named_tables, built_on, visualization, result_columns, revision, created_at, updated_at)
         VALUES ($1, $2, 'Q', 'q', $3, $4, $5::jsonb, $6::jsonb, $7::uuid[], '{"type":"table","settings":{}}', '[]', 1, now(), now())`,
        [
          id,
          ROOT_COLLECTION_ID,
          source,
          type,
          queryJson,
          JSON.stringify(named),
          id === throughBase ? `{${plain}}` : null,
        ],
      );
    await questionRow(plain, "structured", structured(ordersTable), [
      { schema: "public", table: "orders" },
    ]);
    await questionRow(keyed, "structured", structured(ordersTable, byCustomer), [
      { schema: "public", table: "orders" },
    ]);
    await questionRow(
      throughBase,
      "structured",
      structured({ type: "question", questionId: plain }, byCustomer),
      [],
    );
    // A key that is not there: it does not resolve.
    await questionRow(
      nowhere,
      "structured",
      structured(ordersTable, [
        { breakouts: [{ name: "x", expr: { type: "column", name: "name", via: ["id"] } }] },
      ]),
      [{ schema: "public", table: "orders" }],
    );
    await questionRow(
      native,
      "native",
      JSON.stringify({
        type: "native",
        version: 1,
        datasourceId: source,
        text: "select 1",
        tags: [],
      }),
      [],
    );

    await upgrade();
    const read = async () =>
      Object.fromEntries(
        (
          await query(
            "SELECT id, read_tables, reads_basis, built_on::text[] AS built_on FROM questions ORDER BY id",
          )
        ).rows.map((row) => [row.id, [row.read_tables, row.reads_basis, row.built_on]]),
      );
    const ordersRef = { schema: "public", table: "orders" };
    const customersRef = { schema: "public", table: "customers" };
    const notWorkedOut = { generation: 0, questions: [], resolved: false };
    expect(await read()).toEqual({
      [plain]: [[ordersRef], null, null],
      [keyed]: [[ordersRef], notWorkedOut, null],
      [throughBase]: [[], notWorkedOut, [plain]],
      [nowhere]: [[ordersRef], notWorkedOut, null],
      [native]: [[], null, null],
    });
    const columns = await query(
      "SELECT column_name FROM information_schema.columns WHERE table_name = 'questions' AND column_name = 'named_tables'",
    );
    expect(columns.rows).toEqual([]);

    // The server's job works out what each one following a key reaches through it.
    expect(await refreshQuestionReads(services(), source)).toBe(3);
    expect(await read()).toEqual({
      [plain]: [[ordersRef], null, null],
      [keyed]: [[ordersRef, customersRef], { generation: 1, questions: [], resolved: true }, null],
      [throughBase]: [
        [customersRef],
        { generation: 1, questions: [{ id: plain, revision: 1 }], resolved: true },
        [plain],
      ],
      [nowhere]: [[ordersRef], { generation: 1, questions: [], resolved: true }, null],
      [native]: [[], null, null],
    });
    // Nothing is due after: a second run writes nothing.
    expect(await refreshQuestionReads(services(), source)).toBe(0);
  }

  it("upgrades an embedded database", async () => {
    const { client } = await databaseBefore("0030_read_tables");
    const database = embeddedDatabase(client);
    await upgradesReads(
      (text, params) => client.query(text, params),
      () => database.migrate(),
      () => ({ db: database.db, logger: memoryLogger() }),
    );
  });

  it.skipIf(POSTGRES_URL === null)("upgrades a PostgreSQL database", async () => {
    const { url, query } = await postgresBefore(POSTGRES_URL as string, "0030_read_tables");
    const database = await openPostgresDatabase(url, { poolSize: 2, name: "novi-upgrade-test" });
    cleanup.unshift(() => database.close());
    await upgradesReads(
      query,
      () => database.migrate(),
      () => ({ db: database.db, logger: memoryLogger() }),
    );
  });
});

describe("subscriptions after public link references", () => {
  const tag = "0041_subscriptions";

  // Compare definitions by name. Object ids differ between installations.
  async function schema(query: Query) {
    const columns =
      await query(`SELECT table_name, column_name, ordinal_position, udt_name, is_nullable, column_default
      FROM information_schema.columns WHERE table_schema='public' ORDER BY table_name, ordinal_position`);
    const constraints =
      await query(`SELECT conrelid::regclass::text AS relation, conname, pg_get_constraintdef(oid) AS definition
      FROM pg_constraint WHERE connamespace='public'::regnamespace ORDER BY relation, conname`);
    const indexes = await query(
      `SELECT indexname, indexdef FROM pg_indexes WHERE schemaname='public' ORDER BY indexname`,
    );
    const sequences = await query(
      `SELECT sequencename, start_value, increment_by FROM pg_sequences WHERE schemaname='public' ORDER BY sequencename`,
    );
    return {
      columns: columns.rows,
      constraints: constraints.rows,
      indexes: indexes.rows,
      sequences: sequences.rows,
    };
  }

  async function compare(query: Query, database: DatabaseHandle, fresh: Query) {
    const before = await schema(query);
    expect(before.columns).toContainEqual(
      expect.objectContaining({ table_name: "public_links", column_name: "number" }),
    );
    expect(before.columns.some((c) => c.table_name === "subscriptions")).toBe(false);
    await database.migrate();
    const after = await schema(query);
    expect(after.columns).toContainEqual(
      expect.objectContaining({ table_name: "subscriptions", column_name: "spec" }),
    );
    expect(after).toEqual(await schema(fresh));
  }

  it("matches a fresh PGlite schema after upgrading 0040", async () => {
    const { client } = await databaseBefore(tag);
    const fresh = await databaseBefore(null);
    await compare(
      (text, params) => client.query(text, params),
      embeddedDatabase(client),
      (text, params) => fresh.client.query(text, params),
    );
  });
  it.skipIf(POSTGRES_URL === null)(
    "matches a fresh PostgreSQL schema after upgrading 0040",
    async () => {
      const { url, query } = await postgresBefore(POSTGRES_URL as string, tag);
      const fresh = await postgresBefore(POSTGRES_URL as string, null);
      const db = await openPostgresDatabase(url, { poolSize: 2, name: "novi-upgrade-test" });
      cleanup.unshift(() => db.close());
      await compare(query, db, fresh.query);
    },
  );
});

describe("how far a subscription is settled", () => {
  const tag = "0044_subscription_settled";
  const DAY = 24 * 60 * 60;
  /**
   * What was left of a daily report, in seconds from an instant just before
   * the upgrade: its next time, when its last sending ended, the time one
   * that waits is for, and when either was queued. The servers' clocks may be
   * ahead of the database's, so a time they sent may still be to come here.
   * `settled` is the least that has to be settled, and 0 stands for the
   * upgrade itself.
   */
  interface Left {
    next: number;
    ended?: number;
    waiting?: number;
    queued?: number;
    /** The job's key was given back, and only the copy handed over names the subscription. */
    keyless?: true;
    settled: number;
  }
  const left: Record<string, Left> = {
    "never sent": { next: DAY, settled: 0 },
    "sent this morning": { next: DAY, queued: -300, ended: -290, settled: 0 },
    "sent by a clock ahead": { next: DAY, queued: 500, ended: 600, settled: 600 },
    "queued by a clock ahead, sent by another": { next: DAY, queued: 500, ended: 20, settled: 500 },
    "queued by a clock ahead, its key given back": {
      next: DAY,
      queued: 500,
      ended: 20,
      keyless: true,
      settled: 500,
    },
    "waiting to be sent": { next: DAY, waiting: 400, queued: 500, settled: 500 },
    "waiting, its job gone": { next: DAY, waiting: 400, settled: 400 },
    // A time already due is still to be sent, whatever was sent by hand since.
    due: { next: -60, settled: -61 },
    "due, and sent by hand after it": { next: -60, queued: -30, ended: -20, settled: -61 },
    "due, with one by hand waiting": { next: -60, waiting: -30, queued: -30, settled: -61 },
  };
  async function settles(query: Query, db: DatabaseHandle) {
    const [person] = (
      await query(`INSERT INTO users (id,email,name,sort_key,attributes,created_at,updated_at)
        VALUES (gen_random_uuid(),'a@example.org','A','a','{}',now(),now())
        RETURNING id, now() AS now`)
    ).rows;
    if (!person) throw new Error("Nobody was made.");
    const owner = person.id;
    const start = (person.now as Date).getTime();
    const at = (seconds: number | undefined) =>
      seconds === undefined ? null : new Date(start + seconds * 1000).toISOString();
    for (const [name, { next, ended, waiting, queued, keyless }] of Object.entries(left)) {
      const id = randomUUID();
      const job = randomUUID();
      await query(
        `INSERT INTO subscriptions (id,owner_id,spec,zone,next_at,last_at)
         VALUES ($1,$2,'{}',$3,$4,$5)`,
        [id, owner, name, at(next), at(ended)],
      );
      if (queued !== undefined)
        await query(
          `INSERT INTO jobs (id,kind,payload,status,run_at,dedupe_key,created_at)
           VALUES ($1,'subscription','{}',$2,now(),$3,$4)`,
          [
            job,
            waiting === undefined ? "done" : "queued",
            keyless ? null : `subscription:${id}`,
            at(queued),
          ],
        );
      if (keyless)
        await query(
          `INSERT INTO deliveries (id,job_id,subscription_id,user_id,token_hash,outcome,started_at,finished_at)
           VALUES (gen_random_uuid(),$1,$2,$3,'digest','sent',$4,$4)`,
          [job, id, owner, at(ended)],
        );
      if (waiting !== undefined)
        await query(
          `INSERT INTO sendings (job_id,subscription_id,revision,requested_by,item_id,item_kind,due_at)
           VALUES ($1,$2,1,$3,gen_random_uuid(),'question',$4)`,
          [job, id, owner, at(waiting)],
        );
    }
    await db.migrate();
    const { rows } = await query(
      "SELECT zone AS name, next_at, settled_at, now() AS now FROM subscriptions",
    );
    expect(rows).toHaveLength(Object.keys(left).length);
    for (const row of rows) {
      const name = String(row.name);
      const time = (key: string) => (row[key] as Date).getTime();
      const least = start + (left[name]?.settled ?? Number.NaN) * 1000;
      expect(time("settled_at"), name).toBeGreaterThanOrEqual(least);
      // Nothing beyond that is settled but the time the upgrade itself took, and what is due stays so.
      expect(time("settled_at"), name).toBeLessThanOrEqual(Math.max(least, time("now")));
      expect(time("settled_at"), name).toBeLessThan(time("next_at"));
    }
  }
  it("is every time sent or waiting, and none that is due, on PGlite", async () => {
    const { client } = await databaseBefore(tag);
    await settles((text, params) => client.query(text, params), embeddedDatabase(client));
  });
  it.skipIf(POSTGRES_URL === null)(
    "is every time sent or waiting, and none that is due, on PostgreSQL",
    async () => {
      const { url, query } = await postgresBefore(POSTGRES_URL as string, tag);
      const db = await openPostgresDatabase(url, { poolSize: 2, name: "novi-upgrade-test" });
      cleanup.unshift(() => db.close());
      await settles(query, db);
    },
  );
});

describe("public link references", () => {
  const tag = "0040_public_link_numbers";
  async function numbers(query: Query, db: DatabaseHandle) {
    await query(`WITH maker AS (INSERT INTO users (id,email,name,sort_key,attributes,created_at,updated_at) VALUES (gen_random_uuid(),'a@example.org','A','a','{}',now(),now()) RETURNING id)
      INSERT INTO public_links (id,digest,label,kind,target_id,maker_id,published_at,publication_id,copy,lifetime)
      SELECT gen_random_uuid(),gen_random_uuid()::text,'Same','question',gen_random_uuid(),maker.id,now(),gen_random_uuid(),'{"version":1}',60 FROM maker,generate_series(1,3)`);
    await db.migrate();
    expect((await query("SELECT number FROM public_links ORDER BY number")).rows).toEqual([
      { number: 1 },
      { number: 2 },
      { number: 3 },
    ]);
  }
  it("numbers existing addresses once on PGlite", async () => {
    const { client } = await databaseBefore(tag);
    await numbers((text, params) => client.query(text, params), embeddedDatabase(client));
  });
  it.skipIf(POSTGRES_URL === null)("numbers existing addresses once on PostgreSQL", async () => {
    const { url, query } = await postgresBefore(POSTGRES_URL as string, tag);
    const db = await openPostgresDatabase(url, { poolSize: 2, name: "novi-upgrade-test" });
    cleanup.unshift(() => db.close());
    await numbers(query, db);
  });
});
describe("a database taking uploaded files for the first time", () => {
  const tag = "0039_uploads";

  async function upgrade(query: Query, database: DatabaseHandle) {
    await query(`INSERT INTO groups (id, name, created_at, updated_at)
      VALUES (gen_random_uuid(), 'Operations', now(), now())`);
    await query(`WITH source AS (
        INSERT INTO data_sources (id, name, engine, settings, secrets, created_at, updated_at)
        VALUES (gen_random_uuid(), 'Shop', 'fake', '{}', '{}', now(), now()) RETURNING id
      ) INSERT INTO tables (id, datasource_id, name, display_name, kind, edited, created_at, updated_at)
      SELECT gen_random_uuid(), id, 'orders', 'Orders', 'table', '[]', now(), now() FROM source`);
    await database.migrate();
    expect((await query("SELECT id, revision, source FROM upload_settings")).rows).toEqual([
      { id: 1, revision: 0, source: null },
    ]);
    expect((await query("SELECT group_id FROM upload_grants")).rows).toEqual([]);
    expect((await query("SELECT uploaded_by, upload_revision FROM tables")).rows).toEqual([
      { uploaded_by: null, upload_revision: 0 },
    ]);
  }

  it("leaves existing groups and tables without upload authority on PGlite", async () => {
    const { client } = await databaseBefore(tag);
    await upgrade((text, params) => client.query(text, params), embeddedDatabase(client));
  });

  it.skipIf(POSTGRES_URL === null)(
    "leaves existing groups and tables without upload authority on PostgreSQL",
    async () => {
      const { url, query } = await postgresBefore(POSTGRES_URL as string, tag);
      const database = await openPostgresDatabase(url, { poolSize: 2, name: "novi-upgrade-test" });
      cleanup.unshift(() => database.close());
      await upgrade(query, database);
    },
  );
});

describe("drafts saved before openings were written down", () => {
  const ann = "0193a000-0000-7000-8000-000000000101";
  const draft = "0193a000-0000-7000-8000-000000000102";

  /** Gives the database a draft as the release before saved it, upgrades it, and checks it waits to be opened as it did. */
  async function upgradesKeepingDrafts(query: Query, upgrade: () => Promise<void>) {
    await query(
      `INSERT INTO users (id, email, name, sort_key, attributes, created_at, updated_at)
       VALUES ($1, 'ann@example.com', 'Ann', 'ann', '{}', now(), now())`,
      [ann],
    );
    await query(
      `INSERT INTO drafts (id, user_id, kind, document, tool, created_at, expires_at)
       VALUES ($1, $2, 'question', '{"version": 1}', 'draft_question', now(), '2030-01-01T00:00:00Z')`,
      [draft, ann],
    );
    await upgrade();
    const rows = await query("SELECT id, opened_at, expires_at FROM drafts");
    expect(rows.rows).toEqual([
      { id: draft, opened_at: null, expires_at: new Date("2030-01-01T00:00:00Z") },
    ]);
  }

  it("upgrades an embedded database", async () => {
    const { client } = await databaseBefore("0026_drafts_opened");
    const database = embeddedDatabase(client);
    await upgradesKeepingDrafts(
      (text, params) => client.query(text, params),
      () => database.migrate(),
    );
  });

  it.skipIf(POSTGRES_URL === null)("upgrades a PostgreSQL database", async () => {
    const { url, query } = await postgresBefore(POSTGRES_URL as string, "0026_drafts_opened");
    const database = await openPostgresDatabase(url, { poolSize: 2, name: "novi-upgrade-test" });
    cleanup.unshift(() => database.close());
    await upgradesKeepingDrafts(query, () => database.migrate());
  });
});

describe("drafts saved before the questions they use were written down", () => {
  const id = (last: string) => `0193a000-0000-7000-8000-0000000001${last}`;
  const [bo, source, shown, base, mentioned, own] = ["11", "12", "13", "14", "15", "16"].map(id);
  const [board, question, foreign] = ["21", "22", "23"].map(id);

  /** Gives the database drafts as the release before saved them, upgrades it, and checks what each uses. */
  async function readsWhatTheyUse(query: Query, upgrade: () => Promise<void>) {
    await query(
      `INSERT INTO users (id, email, name, sort_key, attributes, created_at, updated_at)
       VALUES ($1, 'bo@example.com', 'Bo', 'bo', '{}', now(), now())`,
      [bo],
    );
    const builtOn = {
      type: "structured",
      version: 1,
      datasourceId: source,
      source: { type: "question", questionId: base },
      stages: [{}],
    };
    const visualization = { type: "table", version: 1, settings: {} };
    const card = (at: string, questionId: unknown) => ({
      id: id(at),
      tabId: null,
      kind: "question",
      questionId,
      x: 0,
      y: 0,
      w: 6,
      h: 4,
    });
    const texts = { name: `After ${mentioned}`, description: `See the note on ${mentioned}.` };
    const documents: [unknown, string, unknown][] = [
      [
        board,
        "dashboard",
        {
          version: 1,
          ...texts,
          parameters: [],
          tabs: [],
          cards: [
            card("31", shown),
            card("32", own),
            { ...card("33", ""), kind: "text", questionId: undefined, text: `As ${mentioned} did` },
          ],
          questions: [{ id: own, ...texts, query: builtOn, visualization }],
        },
      ],
      [question, "question", { version: 1, ...texts, query: builtOn, visualization }],
      // Of a version this release does not know: it is not guessed at, and does not open either.
      [foreign, "question", { version: 99, questionId: mentioned }],
    ];
    for (const [draft, kind, document] of documents) {
      await query(
        `INSERT INTO drafts (id, user_id, kind, document, tool, created_at, expires_at)
         VALUES ($1, $2, $3, $4, 'draft', now(), '2030-01-01T00:00:00Z')`,
        [draft, bo, kind, JSON.stringify(document)],
      );
    }
    await upgrade();
    const rows = await query("SELECT id::text AS id, uses::text AS uses FROM drafts ORDER BY id");
    expect(rows.rows).toEqual([
      { id: board, uses: `{${shown},${base}}` },
      { id: question, uses: `{${base}}` },
      { id: foreign, uses: null },
    ]);
  }

  it("upgrades an embedded database", async () => {
    const { client } = await databaseBefore("0048_delete_for_good");
    const database = embeddedDatabase(client);
    await readsWhatTheyUse(
      (text, params) => client.query(text, params),
      () => database.migrate(),
    );
  });

  it.skipIf(POSTGRES_URL === null)("upgrades a PostgreSQL database", async () => {
    const { url, query } = await postgresBefore(POSTGRES_URL as string, "0048_delete_for_good");
    const database = await openPostgresDatabase(url, { poolSize: 2, name: "novi-upgrade-test" });
    cleanup.unshift(() => database.close());
    await readsWhatTheyUse(query, () => database.migrate());
  });
});

describe("results kept before they named their question", () => {
  const source = "0193a000-0000-7000-8000-000000000141";

  /** Gives the database results as the release before kept them, upgrades it, and checks that none is left. */
  async function keepsNone(query: Query, upgrade: () => Promise<void>) {
    await query(
      `INSERT INTO data_sources (id, name, engine, settings, secrets, created_at, updated_at)
       VALUES ($1, 'Shop', 'postgres', '{}', '{}', now(), now())`,
      [source],
    );
    const kept = [
      ["0193a000-0000-7000-8000-000000000142", "cache"],
      // On its way from the server that computed it to the runs of others.
      ["0193a000-0000-7000-8000-000000000143", "handover"],
    ];
    for (const [id, kind] of kept) {
      await query(
        `INSERT INTO stored_results (id, key, kind, datasource_id, settings_version,
           metadata_generation, result_bytes, stored_bytes, chunks, computed_at, expires_at, used_at)
         VALUES ($1, $2, $2, $3, 1, 1, 1, 1, 1, now(), now() + interval '1 day', now())`,
        [id, kind, source],
      );
      await query("INSERT INTO stored_result_chunks (result_id, seq, data) VALUES ($1, 0, $2)", [
        id,
        Buffer.from("sealed"),
      ]);
    }
    await upgrade();
    for (const table of ["stored_results", "stored_result_chunks", "data_sources"]) {
      const { rows } = await query(`SELECT count(*)::int AS left FROM ${table}`);
      expect([table, rows[0]?.left]).toEqual([table, table === "data_sources" ? 1 : 0]);
    }
  }

  it("upgrades an embedded database", async () => {
    const { client } = await databaseBefore("0048_delete_for_good");
    const database = embeddedDatabase(client);
    await keepsNone(
      (text, params) => client.query(text, params),
      () => database.migrate(),
    );
  });

  it.skipIf(POSTGRES_URL === null)("upgrades a PostgreSQL database", async () => {
    const { url, query } = await postgresBefore(POSTGRES_URL as string, "0048_delete_for_good");
    const database = await openPostgresDatabase(url, { poolSize: 2, name: "novi-upgrade-test" });
    cleanup.unshift(() => database.close());
    await keepsNone(query, () => database.migrate());
  });
});

describe("a synced copy made by the release before syncs owned their copies", () => {
  const source = "0193a000-0000-7000-8000-0000000000e1";
  const ENTRIES: SyncedTable = {
    name: "entries",
    key: ["id"],
    columns: [
      { name: "id", type: "integer" },
      { name: "amount", type: "integer" },
    ],
  };
  /** The marks pulls were given, and the rows the service has. */
  const seen = { marks: [] as Json[], rows: [] as { id: number; amount: number }[] };
  const ledger: SyncedKind = {
    id: "ledger",
    displayName: "Ledger",
    experimental: false,
    form: { sections: [{ controls: [{ key: "book", kind: "text", label: "Book" }] }] },
    limits: { defaultIntervalMinutes: 30, minIntervalMinutes: 10 },
    scope: (config) => ({ book: String(config.book ?? "") }),
    async connect() {
      return {
        test: async () => ({ version: "ledger 1" }),
        tables: async () => [ENTRIES],
        async pull(_table, request): Promise<Pull> {
          seen.marks.push(request.mark);
          const rows = [...seen.rows];
          async function* batches(): AsyncGenerator<PullBatch, PullEnd> {
            if (request.resume === null) yield { rows, resume: rows.length };
            return { mark: { version: rows.length } };
          }
          // Given the mark the copy before ended with, only what changed since replaces rows.
          return {
            replaces: request.mark === null ? { kind: "table" } : { kind: "rows" },
            batches: batches(),
          };
        },
        async close() {},
      };
    },
  };

  /**
   * Gives the database a ledger source and its copy as the release before
   * saved them (the copy's file, its declaration with no release named, and
   * its row with no claim), upgrades it by starting a server on it, and
   * checks questions read the copy and the next sync builds on its marks.
   */
  async function keepsTheCopy(database: DatabaseHandle, query: Query) {
    const syncDir = await mkdtemp(join(tmpdir(), "novi-upgrade-copy-"));
    cleanup.push(() => rm(syncDir, { recursive: true, force: true }));
    await query(
      `INSERT INTO data_sources (id, name, engine, settings, secrets, created_at, updated_at)
       VALUES ($1, 'Ledger', 'ledger', '{"book": "main"}', '{}', now(), now())`,
      [source],
    );
    // The copy as that release wrote it: a file of the source's folder, its declaration beside it.
    const folder = join(syncDir, source);
    mkdirSync(folder, { recursive: true });
    const working = join(folder, "work-1.duckdb");
    const copy = await WorkingCopy.open({ file: working, base: null, tempDirectory: folder });
    await copy.declare([ENTRIES]);
    await copy.start(ENTRIES);
    await copy.begin("entries", { kind: "table" });
    await copy.write("entries", {
      rows: [
        { id: 1, amount: 10 },
        { id: 2, amount: 20 },
      ],
      resume: 2,
    });
    await copy.end("entries", { mark: { version: 2 } });
    const declaration = await copy.finish();
    const file = "copy-1-0a1b2c3d4e5f6a7b.duckdb";
    await cp(working, join(folder, file));
    await rm(working);
    await writeFile(
      join(folder, `${file}.json`),
      JSON.stringify({ version: 1, tables: declaration.tables }),
    );
    await query(
      `INSERT INTO synced_copies (datasource_id, generation, file, as_of, bytes, scope, marks, working, superseded, last_run, updated_at)
       VALUES ($1, 1, $2, '2026-12-01T08:00:00Z', 1024, '{"book": "main"}', $3, null, '{"version": 1, "files": []}', $4, now())`,
      [
        source,
        file,
        JSON.stringify({ version: 1, tables: { entries: { version: 2 } } }),
        JSON.stringify({
          version: 1,
          startedAt: "2026-12-01T08:00:00Z",
          endedAt: "2026-12-01T08:00:05Z",
          rows: 2,
          requests: 3,
          outcome: "published",
        }),
      ],
    );

    const server = await createTestServer({
      database,
      engines: [syncedEngine(ledger)],
      env: { NOVI_SYNC_DIR: syncDir },
    });
    cleanup.unshift(() => server.stop());
    const admin = await server.setupAdmin();
    const total = async () => {
      const result = await runResult(admin, runRoutes.adHoc, {
        body: {
          query: {
            type: "native",
            version: 1,
            datasourceId: source,
            text: "SELECT sum(amount) AS total FROM entries",
            tags: [],
          },
          fresh: true,
        },
      });
      return Number((result.data[0] as unknown[])[0]);
    };
    // Read as it was.
    expect(await total()).toBe(30);
    expect(
      (
        await query(
          "SELECT c.claim, d.copy_limit_gb FROM synced_copies c JOIN data_sources d ON d.id = c.datasource_id",
        )
      ).rows,
    ).toEqual([{ claim: null, copy_limit_gb: null }]);

    // The next sync goes on from the marks the copy before ended with, and publishes.
    seen.marks = [];
    seen.rows = [{ id: 3, amount: 30 }];
    const outcome = await syncCopy(server.services, source, {
      jobId: "0193b000-0000-7000-8000-0000000000e2",
      signal: new AbortController().signal,
    });
    expect(outcome).toBe("published");
    expect(seen.marks).toEqual([{ version: 2 }]);
    expect(await total()).toBe(60);
    const [row] = (await query("SELECT generation, claim FROM synced_copies")).rows;
    expect(row).toEqual({ generation: 2, claim: null });
  }

  it("upgrades an embedded database, and the copy reads and syncs on", async () => {
    const { client } = await databaseBefore("0027_synced_claims");
    await keepsTheCopy(embeddedDatabase(client), (text, params) => client.query(text, params));
  });

  it.skipIf(POSTGRES_URL === null)(
    "upgrades a PostgreSQL database, and the copy reads and syncs on",
    async () => {
      const { url, query } = await postgresBefore(POSTGRES_URL as string, "0027_synced_claims");
      // Closed by the test server started on it.
      const database = await openPostgresDatabase(url, { poolSize: 4, name: "novi-upgrade-test" });
      await keepsTheCopy(database, query);
    },
  );
});

describe("downloads recorded before what cut them was kept", () => {
  const tag = "0046_download_cut";
  const whole = "0193a000-0000-7000-8000-000000000201";
  const failed = "0193a000-0000-7000-8000-000000000202";

  /** Records two downloads as the release before did, upgrades, and checks neither reads as cut. */
  async function upgradesKeepingRuns(query: Query, upgrade: () => Promise<void>) {
    await query(
      `INSERT INTO query_executions (id, started_at, context, row_count, error_code)
       VALUES ($1, now(), 'download', 1000000, NULL), ($2, now(), 'download', 7, 'query-timeout')`,
      [whole, failed],
    );
    await upgrade();
    const rows = await query(
      "SELECT id, row_count, error_code, cut FROM query_executions ORDER BY id",
    );
    expect(rows.rows).toEqual([
      { id: whole, row_count: 1_000_000, error_code: null, cut: null },
      { id: failed, row_count: 7, error_code: "query-timeout", cut: null },
    ]);
  }

  it("upgrades an embedded database", async () => {
    const { client } = await databaseBefore(tag);
    const database = embeddedDatabase(client);
    await upgradesKeepingRuns(
      (text, params) => client.query(text, params),
      () => database.migrate(),
    );
  });

  it.skipIf(POSTGRES_URL === null)("upgrades a PostgreSQL database", async () => {
    const { url, query } = await postgresBefore(POSTGRES_URL as string, tag);
    const database = await openPostgresDatabase(url, { poolSize: 2, name: "novi-upgrade-test" });
    cleanup.unshift(() => database.close());
    await upgradesKeepingRuns(query, () => database.migrate());
  });
});
