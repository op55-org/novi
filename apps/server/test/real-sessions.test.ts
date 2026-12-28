import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  ADMIN_GROUP_ID,
  datasourceRoutes,
  groupRoutes,
  metadataRoutes,
  newId,
  type TableMetadata,
  userRoutes,
} from "@novi/core";
import { and, eq, sql } from "drizzle-orm";
import { drizzle as drizzleNodePg } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { syncDatasource } from "../src/datasources/sync.ts";
import { OLDER_SERVER_MESSAGE, rowsOf } from "../src/db/database.ts";
import { auditEvents, fields, jobs, queryExecutions, tables } from "../src/db/schema.ts";
import { ADMIN_LOCK } from "../src/identity/administrators.ts";
import { memoryLogger } from "../src/platform/logger.ts";
import type { FakeTable } from "./support/fake-driver.ts";
import {
  type FreshDatabase,
  freshDatabase,
  hasPostgres,
  ON_REAL_SESSIONS,
  type TestSession,
  testSession,
  watch,
} from "./support/postgres.ts";
import { createTestServer, makeGroup, type TestClient, type TestServer } from "./support/server.ts";
import { sqlStateOf } from "./support/sql-state.ts";
import { readField, tablesWithFields } from "./support/tables.ts";
import { inRounds, waitFor } from "./support/waiting.ts";

/**
 * What only concurrent sessions show, on a PostgreSQL server: PGlite runs
 * one statement at a time, so there each of these passes whatever the
 * mechanism. Each test holds a lock of its own in a session of its own
 * where the race needs a writer to wait, and waits for the database to say
 * who is waiting, never for a time.
 *
 * - Changes to a source's tables and fields hold the source's row first
 *   (`FOR NO KEY UPDATE`): a sync's page and an administrator's edits wait
 *   for each other and none is written over, and a run recording an
 *   execution on the source does not wait for a page.
 * - A data source's save reads it under its row's lock.
 * - The last administrator is kept by one lock all such changes take.
 * - People and memberships are changed in one order, so no two changes
 *   deadlock.
 * - Migrations run one at a time under the migration lock.
 * - A transaction that may write reads the record of the schema's release
 *   for share, which a migration holds for update from its start: one of
 *   a server the migration made older is refused from its commit on, and
 *   one begun during a migration waits for it instead of deadlocking it.
 */

const MIGRATIONS = fileURLToPath(new URL("../drizzle", import.meta.url));

const columns = (descriptions: [string, string]): FakeTable["columns"] => [
  { name: "id", baseType: "integer", primaryKey: true, description: descriptions[0] },
  { name: "status", baseType: "string", description: descriptions[1] },
];

describe.skipIf(!hasPostgres)(`sync and edits ${ON_REAL_SESSIONS}`, () => {
  let database: FreshDatabase;
  let server: TestServer;
  let admin: TestClient;
  let session: TestSession;

  beforeAll(async () => {
    database = await freshDatabase();
    server = await createTestServer({ database: await database.open({ poolSize: 10 }) });
    admin = await server.setupAdmin();
    server.fake.password = "pw";
    session = await testSession(database.url);
  });
  afterAll(async () => {
    await session?.end();
    await server?.stop();
    await database?.drop();
  });
  // A test that failed while this session held a lock lets it go.
  afterEach(async () => {
    await session.query("rollback");
  });

  async function addSource(name: string): Promise<string> {
    const source = await admin.ok(datasourceRoutes.create, {
      body: {
        name,
        engine: "fake",
        settings: { host: "h", database: "d", password: "pw" },
        access: "query",
      },
    });
    await server.services.db.delete(jobs);
    return source.id;
  }

  async function fieldIds(datasourceId: string): Promise<{ id: string; status: string }> {
    const rows = await server.services.db
      .select({ id: fields.id, name: fields.name })
      .from(fields)
      .innerJoin(tables, eq(tables.id, fields.tableId))
      .where(eq(tables.datasourceId, datasourceId));
    const of = (name: string) => rows.find((row) => row.name === name)?.id as string;
    return { id: of("id"), status: of("status") };
  }

  /**
   * Starts a sync pass that stops inside its page's transaction, at its
   * write of the `id` field, which this session holds; resolves once it
   * waits there. `release` lets it go on.
   */
  async function pageHeldAt(datasourceId: string, idField: string) {
    await session.query("begin");
    await session.query("select 1 from fields where id = $1 for share", [idField]);
    const pass = watch(syncDatasource(server.services, datasourceId));
    expect(await session.settledOrWaiting(pass.settled, 1)).toBe(false);
    return {
      pass,
      async release() {
        await session.query("commit");
        await pass.promise;
      },
    };
  }

  it("refuses an edit based on a description a concurrent sync changed", async () => {
    server.fake.tables = [{ schema: "a", name: "orders", columns: columns(["Key", "State"]) }];
    const id = await addSource("Edited during a page");
    await syncDatasource(server.services, id);
    const field = await fieldIds(id);
    const shown = await readField(admin, id, field.status);
    // The database's comments change, so the next page writes both fields.
    server.fake.tables = [{ schema: "a", name: "orders", columns: columns(["Key 2", "State 2"]) }];

    const page = await pageHeldAt(id, field.id);
    const edit = watch(
      admin.call(metadataRoutes.updateField, {
        params: { id: field.status },
        body: { expected: shown, description: "Where the order is" },
      }),
    );
    // The edit waits for the page (two sessions waiting), or it has finished: either way, go on.
    await session.settledOrWaiting(edit.settled, 2);
    await page.release();
    expect((await edit.promise).status).toBe(409);

    const [row] = await server.services.db
      .select({ description: fields.description, edited: fields.edited })
      .from(fields)
      .where(eq(fields.id, field.status));
    expect(row).toEqual({ description: "State 2", edited: [] });
  });

  it("does not hold up a run recording an execution on the source while a page is written", async () => {
    server.fake.tables = [{ schema: "a", name: "orders", columns: columns(["Key", "State"]) }];
    const id = await addSource("Runs during a page");
    await syncDatasource(server.services, id);
    const field = await fieldIds(id);
    server.fake.tables = [{ schema: "a", name: "orders", columns: columns(["Key 2", "State 2"]) }];

    const page = await pageHeldAt(id, field.id);
    const recorded = watch(
      server.services.db.insert(queryExecutions).values({
        id: newId(),
        startedAt: new Date(),
        datasourceId: id,
        context: "ad-hoc",
      }),
    );
    // Recorded at once: the insert does not join the page among those waiting.
    expect(await session.settledOrWaiting(recorded.settled, 2)).toBe(true);
    await recorded.promise;
    await page.release();
  });

  it("refuses the second concurrent edit and keeps both edits once made from the saved values", async () => {
    server.fake.tables = [{ schema: "a", name: "orders", columns: columns(["Key", "State"]) }];
    const id = await addSource("Two edits");
    await syncDatasource(server.services, id);
    const field = await fieldIds(id);

    const shown = await readField(admin, id, field.status);
    // The first edit has read the field and waits to write it, at a lock on its row this
    // session holds; the second is made meanwhile.
    await session.query("begin");
    await session.query("select 1 from fields where id = $1 for share", [field.status]);
    const describing = watch(
      admin.call(metadataRoutes.updateField, {
        params: { id: field.status },
        body: { expected: shown, description: "Where the order is" },
      }),
    );
    expect(await session.settledOrWaiting(describing.settled, 1)).toBe(false);
    const typing = watch(
      admin.call(metadataRoutes.updateField, {
        params: { id: field.status },
        body: { expected: shown, semanticType: "name" },
      }),
    );
    await session.settledOrWaiting(typing.settled, 2);
    await session.query("commit");
    expect((await describing.promise).status).toBe(200);
    expect((await typing.promise).status).toBe(409);
    await admin.ok(metadataRoutes.updateField, {
      params: { id: field.status },
      body: { expected: await readField(admin, id, field.status), semanticType: "name" },
    });

    const read = async () => {
      const orders = (await tablesWithFields(admin, id)).find(
        (each: TableMetadata) => each.name === "orders",
      );
      return orders?.fields.find((each) => each.name === "status");
    };
    expect((await read())?.edited).toEqual(["description", "semanticType"]);
    await syncDatasource(server.services, id);
    expect(await read()).toMatchObject({ semanticType: "name", description: "Where the order is" });
  });

  it("answers every edit made while pages are written, none failing", async () => {
    const wide = Array.from({ length: 60 }, (_, index) => ({
      schema: "wide",
      name: `t${String(index).padStart(3, "0")}`,
      columns: columns(["Key", "State"]),
    }));
    server.fake.tables = wide;
    server.fake.pageSize = 20;
    const id = await addSource("Wide");
    await syncDatasource(server.services, id);
    const statusFields = (
      await server.services.db
        .select({ id: fields.id })
        .from(fields)
        .innerJoin(tables, eq(tables.id, fields.tableId))
        .where(and(eq(tables.datasourceId, id), eq(fields.name, "status")))
    ).map((row) => row.id);
    const before = await deadlocks(session);
    const statuses: number[] = [];
    for (let round = 0; round < 4; round++) {
      // The comments change each round, so every page writes every field.
      server.fake.tables = wide.map((each) => ({
        ...each,
        columns: columns([`Key ${round}`, `State ${round}`]),
      }));
      const snapshot = (await tablesWithFields(admin, id))
        .flatMap((t) => t.fields)
        .filter((f) => f.name === "status");
      const edits: Promise<void>[] = [];
      server.fake.beforePage = () => {
        for (let n = 0; n < 6; n++) {
          const fieldId = statusFields[(round * 7 + n * 11) % statusFields.length] as string;
          const shown = snapshot.find((f) => f.id === fieldId);
          if (!shown) throw Error();
          edits.push(
            admin
              .call(metadataRoutes.updateField, {
                params: { id: fieldId },
                body: { expected: shown, description: `r${round} n${n}` },
              })
              .then((answer) => {
                statuses.push(answer.status);
              }),
          );
        }
      };
      await syncDatasource(server.services, id);
      await Promise.all(edits);
    }
    delete server.fake.beforePage;
    delete server.fake.pageSize;
    expect(statuses.length).toBeGreaterThan(0);
    expect(statuses.filter((status) => status !== 200 && status !== 409)).toEqual([]);
    expect(await deadlocks(session)).toBe(before);
  });
});

/** How many deadlocks the database has broken so far. */
async function deadlocks(session: TestSession): Promise<number> {
  const [row] = await session.query(
    "select deadlocks::int as n from pg_stat_database where datname = current_database()",
  );
  return Number(row?.n ?? 0);
}

describe.skipIf(!hasPostgres)(`data sources and people ${ON_REAL_SESSIONS}`, () => {
  let database: FreshDatabase;
  let server: TestServer;
  let ada: TestClient;
  let bea: TestClient;
  let adaId: string;
  let beaId: string;
  let session: TestSession;

  beforeAll(async () => {
    database = await freshDatabase();
    server = await createTestServer({ database: await database.open({ poolSize: 10 }) });
    ada = await server.setupAdmin();
    bea = await server.addUser(ada, {
      email: "bea@example.com",
      name: "Bea Admin",
      groupIds: [ADMIN_GROUP_ID],
    });
    adaId = (await ada.me()).user.id;
    beaId = (await bea.me()).user.id;
    server.fake.password = "pw";
    session = await testSession(database.url);
  });
  afterAll(async () => {
    await session?.end();
    await server?.stop();
    await database?.drop();
  });

  it("takes one of two changes of a source's connection made from one revision, whole", async () => {
    const source = await ada.ok(datasourceRoutes.create, {
      body: {
        name: "Shop",
        engine: "fake",
        settings: { host: "h0", database: "d", password: "pw" },
        access: "query",
      },
    });
    await server.services.db.delete(jobs);
    const outcomes: string[] = [];
    for (let round = 0; round < 15; round++) {
      const current = await ada.ok(datasourceRoutes.get, { params: { id: source.id } });
      const answers = await Promise.all([
        ada.call(datasourceRoutes.update, {
          params: { id: source.id },
          body: {
            settings: { host: `a${round}`, database: "d", password: `pa${round}` },
            settingsVersion: current.settingsVersion,
          },
        }),
        bea.call(datasourceRoutes.update, {
          params: { id: source.id },
          body: {
            settings: { host: `b${round}`, database: "d" },
            settingsVersion: current.settingsVersion,
          },
        }),
      ]);
      outcomes.push(
        answers
          .map((answer) => answer.status)
          .sort()
          .join("+"),
      );
      const after = await ada.ok(datasourceRoutes.get, { params: { id: source.id } });
      expect(after.settingsVersion).toBe(current.settingsVersion + 1);
    }
    expect([...new Set(outcomes)]).toEqual(["200+409"]);
  });

  /** Both active administrators again, as the database has them. */
  async function bothAdministrators(): Promise<void> {
    await server.services.db.execute(
      sql`update users set active = true, deactivated_at = null where id in (${adaId}, ${beaId})`,
    );
    for (const id of [adaId, beaId]) {
      await server.services.db.execute(
        sql`insert into memberships (group_id, user_id, origin, created_at) values (${ADMIN_GROUP_ID}, ${id}, 'manual', now()) on conflict do nothing`,
      );
    }
  }

  async function activeAdministrators(): Promise<number> {
    const rows = rowsOf(
      await server.services.db.execute(
        sql`select count(distinct u.id)::int as n from memberships m join users u on u.id = m.user_id where m.group_id = ${ADMIN_GROUP_ID} and u.active`,
      ),
    );
    return Number(rows[0]?.n);
  }

  it("never leaves no administrator when two take each other out of Administrators at once", async () => {
    // How many sessions of this database wait for an advisory lock.
    const waitingForTheLock = async () => {
      const [row] = await session.query(
        "select count(*)::int as n from pg_locks l join pg_database d on d.oid = l.database where d.datname = current_database() and l.locktype = 'advisory' and not l.granted",
      );
      return Number(row?.n ?? 0);
    };
    const left: number[] = [];
    for (let round = 0; round < 5; round++) {
      await bothAdministrators();
      // Both pass their access checks and wait at the administrators' lock, held here: the one
      // judged second sees the first's change, and is refused for what it would leave.
      await session.query("begin");
      await session.query("select pg_advisory_xact_lock($1)", [ADMIN_LOCK]);
      const answers = Promise.all([
        ada.call(groupRoutes.removeMember, { params: { id: ADMIN_GROUP_ID, userId: beaId } }),
        bea.call(groupRoutes.removeMember, { params: { id: ADMIN_GROUP_ID, userId: adaId } }),
      ]);
      while ((await waitingForTheLock()) < 2) await new Promise((done) => setTimeout(done, 5));
      await session.query("commit");
      expect(
        (await answers)
          .map((answer) => answer.status)
          .sort()
          .join("+"),
      ).toBe("200+409");
      left.push(await activeAdministrators());
    }
    // Asked after the other's change, the access check refuses it: no longer an administrator.
    await bothAdministrators();
    await ada.ok(groupRoutes.removeMember, { params: { id: ADMIN_GROUP_ID, userId: beaId } });
    const late = await bea.call(groupRoutes.removeMember, {
      params: { id: ADMIN_GROUP_ID, userId: adaId },
    });
    expect(late.status).toBe(403);
    await bothAdministrators();
    expect([...new Set(left)]).toEqual([1]);
  });

  it("changes a person's groups and a group's members at once without a deadlock or a failure", async () => {
    await bothAdministrators();
    const group = await makeGroup(ada, "Analysts");
    const other = await makeGroup(ada, "Sales");
    const person = await ada.ok(userRoutes.create, {
      body: { email: "pat@example.com", name: "Pat Person" },
    });
    const before = await deadlocks(session);
    const statuses: number[] = [];
    for (let round = 0; round < 16; round++) {
      const { revision } = await ada.ok(userRoutes.get, { params: { id: person.user.id } });
      const answers = await Promise.all([
        ada.call(userRoutes.update, {
          params: { id: person.user.id },
          body: { revision, groupIds: round % 2 === 0 ? [group, other] : [] },
        }),
        round % 2 === 0
          ? bea.call(groupRoutes.addMember, { params: { id: group, userId: person.user.id } })
          : bea.call(groupRoutes.removeMember, { params: { id: group, userId: person.user.id } }),
      ]);
      statuses.push(...answers.map((answer) => answer.status));
    }
    // A save over a newer revision is refused; nothing fails, and nothing deadlocks.
    expect(statuses.filter((status) => status !== 200 && status !== 409)).toEqual([]);
    expect(await deadlocks(session)).toBe(before);

    const temp = await ada.ok(userRoutes.create, {
      body: { email: "quin@example.com", name: "Quin Person" },
    });
    const deleting: number[] = [];
    for (let round = 0; round < 12; round++) {
      const id = await makeGroup(ada, `Temp ${round}`);
      await ada.ok(groupRoutes.addMember, { params: { id, userId: temp.user.id } });
      const answers = await Promise.all([
        ada.call(groupRoutes.delete, { params: { id } }),
        bea.call(groupRoutes.removeMember, { params: { id, userId: temp.user.id } }),
      ]);
      deleting.push(...answers.map((answer) => answer.status));
    }
    expect(deleting.filter((status) => status !== 200 && status !== 404)).toEqual([]);
    expect(await deadlocks(session)).toBe(before);
  });
});

describe.skipIf(!hasPostgres)(`migrations ${ON_REAL_SESSIONS}`, () => {
  it("lets four servers starting at once migrate an empty database, one at a time", async () => {
    const database = await freshDatabase();
    try {
      const servers = await Promise.all([0, 1, 2, 3].map(() => database.open({ poolSize: 2 })));
      const outcomes = await Promise.allSettled(servers.map((each) => each.migrate()));
      expect(outcomes.map((outcome) => outcome.status)).toEqual([
        "fulfilled",
        "fulfilled",
        "fulfilled",
        "fulfilled",
      ]);
      for (const each of servers) expect(await each.ready()).toEqual({ ok: true });
    } finally {
      await database.drop();
    }
  });

  it("refuses an older server's transactions from the moment a newer release's migration commits", async () => {
    const database = await freshDatabase();
    const migration = await testSession(database.url);
    try {
      const older = await database.open({ poolSize: 2 });
      await older.migrate();
      // What a newer release's migration takes first.
      await migration.query("begin");
      await migration.query("select 1 from settings where key = 'schema-release' for update");
      const write = watch(
        older.db.transaction(async (tx) => {
          await tx.execute(
            sql`insert into settings (key, value, updated_at) values ('written', '1'::jsonb, now())`,
          );
        }),
      );
      expect(await migration.settledOrWaiting(write.settled, 1)).toBe(false);
      await migration.query(
        "insert into drizzle.__drizzle_migrations (hash, created_at) select 'future', max(created_at) + 1000 from drizzle.__drizzle_migrations",
      );
      await migration.query(
        `update settings set value = '{"release":"9.9.9","migration":"0099_future"}'::jsonb where key = 'schema-release'`,
      );
      await migration.query("commit");
      const message = OLDER_SERVER_MESSAGE;
      await expect(write.promise).rejects.toMatchObject({ code: "unavailable", message });
      // Before it next looks at the schema, too.
      await expect(
        older.db.transaction(async (tx) => {
          await tx.execute(sql`delete from settings where key = 'schema-release'`);
        }),
      ).rejects.toMatchObject({ code: "unavailable", message });
      expect(
        await migration.query(
          "select key from settings where key in ('written', 'schema-release')",
        ),
      ).toEqual([{ key: "schema-release" }]);
    } finally {
      await migration.end();
      await database.drop();
    }
  });

  it("lets a transaction begun during a migration wait for it, never deadlocking it", async () => {
    const database = await freshDatabase();
    const blocker = await testSession(database.url);
    try {
      // The database as the release before this one left it.
      const folder = await mkdtemp(join(tmpdir(), "novi-migrations-"));
      let newest = "";
      try {
        await cp(MIGRATIONS, folder, { recursive: true });
        const journalPath = join(folder, "meta", "_journal.json");
        const journal = JSON.parse(await readFile(journalPath, "utf8")) as {
          entries: { tag: string }[];
        };
        newest = journal.entries.at(-1)?.tag ?? "";
        journal.entries = journal.entries.slice(0, -1);
        await writeFile(journalPath, JSON.stringify(journal));
        const client = new pg.Client({ connectionString: database.url });
        await client.connect();
        try {
          await migrate(drizzleNodePg({ client }), { migrationsFolder: folder });
        } finally {
          await client.end();
        }
      } finally {
        await rm(folder, { recursive: true, force: true });
      }
      // Its record of the release, naming this release's schema so that the running server's
      // transaction is not refused as older: what is tested here is who waits for whom.
      await blocker.query(
        "insert into settings (key, value, updated_at) values ('schema-release', $1::jsonb, now())",
        [JSON.stringify({ release: "earlier", migration: newest })],
      );
      const names = (
        await blocker.query("select tablename from pg_tables where schemaname = 'public'")
      ).map((row) => String(row.tablename));
      const running = await database.open({ poolSize: 2 });
      const upgrading = await database.open({ poolSize: 2 });

      // Holds the migration at its last step, recording its release, after it changed tables.
      await blocker.query("begin");
      await blocker.query("lock table settings in share mode");
      const migrating = watch(upgrading.migrate());
      expect(await blocker.settledOrWaiting(migrating.settled, 1)).toBe(false);
      // A running server's transaction that reads every table.
      const reading = watch(
        running.db.transaction(async (tx) => {
          for (const name of names) {
            await tx.execute(sql`select 1 from ${sql.identifier(name)} limit 0`);
          }
        }),
      );
      expect(await blocker.settledOrWaiting(reading.settled, 2)).toBe(false);
      await blocker.query("commit");
      await migrating.promise;
      await reading.promise;
      expect(await upgrading.ready()).toEqual({ ok: true });
    } finally {
      await blocker.end();
      await database.drop();
    }
  });
});

describe.skipIf(!hasPostgres)(`waits that run out ${ON_REAL_SESSIONS}`, () => {
  let database: FreshDatabase;
  let server: TestServer;
  let session: TestSession;
  let admin: TestClient;
  let sourceId: string;
  /** What the server's pool of connections said. */
  const poolLog = memoryLogger();
  beforeAll(async () => {
    database = await freshDatabase();
    session = await testSession(database.url);
    server = await createTestServer({
      database: await database.open({ poolSize: 4, logger: poolLog, name: "waiting" }),
    });
    admin = await server.setupAdmin();
    server.fake.password = "pw";
    const source = await admin.ok(datasourceRoutes.create, {
      body: {
        name: "Shop",
        engine: "fake",
        settings: { host: "h", database: "d", password: "pw" },
        access: "query",
      },
    });
    sourceId = source.id;
  });
  afterAll(async () => {
    await session?.end();
    await server?.stop();
    await database?.drop();
  });

  /** A rename made while the test holds the source's row; `during` runs once it waits for it. */
  async function renameWhileHeld(during?: (pid: number) => Promise<void>) {
    const { revision } = await admin.ok(datasourceRoutes.get, { params: { id: sourceId } });
    await session.query("begin");
    await session.query("select 1 from data_sources where id = $1 for update", [sourceId]);
    try {
      const renaming = watch(
        admin.call(datasourceRoutes.update, {
          params: { id: sourceId },
          body: { name: "Renamed", revision },
        }),
      );
      if (during) {
        expect(await session.settledOrWaiting(renaming.settled, 1)).toBe(false);
        const [waiter] = await session.query(
          "select pid from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock' and pid <> pg_backend_pid()",
        );
        await during(Number(waiter?.pid));
      }
      return await renaming.promise;
    } finally {
      await session.query("rollback");
    }
  }

  const tryAgain = {
    status: 503,
    body: {
      error: {
        code: "unavailable",
        message: "Someone else was changing the same things at the same moment. Try again.",
      },
    },
  };

  it("has none of its statements compiled first, which would take longer than any of them", async () => {
    // On is PostgreSQL's own default, whether or not this one was built with a compiler.
    const session = await server.services.db.execute(sql`show jit`);
    expect(rowsOf(session)).toEqual([{ jit: "off" }]);
  });

  it("answers a statement cancelled while it waited with try again", async () => {
    // As the statement limit cancels one (`57014`).
    const answer = await renameWhileHeld(async (pid) => {
      await session.query("select pg_cancel_backend($1)", [pid]);
    });
    expect(answer).toMatchObject(tryAgain);
    expect((await admin.ok(datasourceRoutes.get, { params: { id: sourceId } })).name).toBe("Shop");
  });

  it("answers a wait that lock_timeout ended with try again", async () => {
    // A wait for a lock ends here as a content route's `lock_timeout` would end it (`55P03`):
    // set for the database, and taken up by the connections the server opens next.
    const name = new URL(database.url).pathname.slice(1);
    await session.query(`alter database "${name}" set lock_timeout = '1s'`);
    const ended = await session.query(
      "select pg_terminate_backend(pid) from pg_stat_activity where datname = current_database() and application_name = 'waiting' and state = 'idle'",
    );
    // Until the server sees them closed, a request may be given one and be told to try again.
    await waitFor(
      () => poolLog.lines.filter((line) => line.code === "57P01").length >= ended.length,
      "the server sees its connections closed",
    );
    const saidBefore = server.logs.lines.length;
    const answer = await renameWhileHeld();
    expect(answer).toMatchObject(tryAgain);
    // Its wait for the row was ended by that limit, and by nothing else that answers so.
    expect(
      server.logs.lines
        .slice(saidBefore)
        .filter((line) => String(line.msg).startsWith("A request could not finish"))
        .map((line) => (line.error as { sqlState?: string }).sqlState),
    ).toEqual(["55P03"]);
    expect((await admin.ok(datasourceRoutes.get, { params: { id: sourceId } })).name).toBe("Shop");
  });
});

describe.skipIf(!hasPostgres)(
  `an administrator's write the database gives up ${ON_REAL_SESSIONS}`,
  () => {
    /**
     * A server whose administrator renames a data source while the test's
     * session holds what the rename needs; `before` prepares the database
     * before the server opens its connections.
     */
    async function renaming(
      before: (session: TestSession, name: string) => Promise<void>,
      options: { isolation?: "repeatable read" } = {},
    ) {
      const database = await freshDatabase();
      const session = await testSession(database.url);
      await before(session, new URL(database.url).pathname.slice(1));
      const server = await createTestServer({ database: await database.open({ poolSize: 4 }) });
      // Each try of a transaction the database gives up for a serialization failure, counted;
      // and every transaction at `options.isolation`, as one that asks for it would run.
      let serializationFailures = 0;
      type Work = (tx: unknown) => Promise<unknown>;
      const db = server.services.db as unknown as {
        transaction: (work: Work, config?: Record<string, unknown>) => Promise<unknown>;
      };
      const original = db.transaction.bind(db);
      db.transaction = async (work, config) => {
        try {
          return await original(
            work,
            options.isolation ? { ...config, isolationLevel: options.isolation } : config,
          );
        } catch (error) {
          if (sqlStateOf(error) === "40001") serializationFailures++;
          throw error;
        }
      };
      const admin = await server.setupAdmin();
      server.fake.password = "pw";
      const source = await admin.ok(datasourceRoutes.create, {
        body: {
          name: "Shop",
          engine: "fake",
          settings: { host: "h", database: "d", password: "pw" },
          access: "query",
        },
      });
      const rename = () =>
        watch(
          admin.call(datasourceRoutes.update, {
            params: { id: source.id },
            body: { name: "Shop orders", revision: source.revision },
          }),
        );
      /** The audit events of the rename: one, whatever its tries. */
      const renames = async () =>
        (
          await server.services.db
            .select({ details: auditEvents.details })
            .from(auditEvents)
            .where(
              and(eq(auditEvents.action, "datasource.update"), eq(auditEvents.entityId, source.id)),
            )
        ).length;
      const read = () => admin.ok(datasourceRoutes.get, { params: { id: source.id } });
      const end = async () => {
        await session.end();
        await server.stop();
        await database.drop();
      };
      return {
        session,
        source,
        rename,
        renames,
        read,
        end,
        serializationFailures: () => serializationFailures,
      };
    }

    it("runs a write given up in a deadlock again, and keeps one audit event of it", async () => {
      const { session, source, rename, renames, read, end } = await renaming(async () => {});
      try {
        const before = await deadlocks(session);
        // The test's session waits longest to look for a deadlock, so the rename is the one given up.
        await session.query("set deadlock_timeout = '30s'");
        await session.query("begin");
        await session.query("select 1 from data_sources where id = $1 for update", [source.id]);
        const renamed = rename();
        // The rename holds the record of the schema's release (its fence) and waits for the source.
        expect(await session.settledOrWaiting(renamed.settled, 1)).toBe(false);
        // The session now waits for the rename: the database gives the rename up.
        await session.query("select 1 from settings where key = 'schema-release' for update");
        await session.query("commit");
        const answer = await renamed.promise;
        expect(answer.status).toBe(200);
        expect((await read()).name).toBe("Shop orders");
        expect(await renames()).toBe(1);
        // The database counts it a moment after it ends it.
        const counted = await inRounds(
          () => deadlocks(session),
          (count) => count !== before,
          "The database counted no deadlock",
        );
        expect(counted).toBe(before + 1);
      } finally {
        await end();
      }
    });

    /**
     * The test's session changes the source and holds the change; the rename
     * begins, takes its snapshot, and waits for the source's row; the session
     * commits. At repeatable read, a row changed after a transaction's first
     * statement cannot be locked by it (`40001`); at read committed, the
     * rename reads the row as committed and goes on.
     */
    async function renameAfterAChange(on: Awaited<ReturnType<typeof renaming>>) {
      const { session, source, rename, renames, read } = on;
      await session.query("begin");
      await session.query("update data_sources set description = 'Kept' where id = $1", [
        source.id,
      ]);
      const renamed = rename();
      expect(await session.settledOrWaiting(renamed.settled, 1)).toBe(false);
      await session.query("commit");
      const answer = await renamed.promise;
      expect(answer.status).toBe(200);
      expect(await read()).toMatchObject({ name: "Shop orders", description: "Kept" });
      expect(await renames()).toBe(1);
    }

    it("runs a write given up for a serialization failure again, and keeps one audit event of it", async () => {
      // Its transaction asks for repeatable read itself, as a write that needs one snapshot would.
      const on = await renaming(async () => {}, { isolation: "repeatable read" });
      try {
        await renameAfterAChange(on);
        expect(on.serializationFailures()).toBe(1);
      } finally {
        await on.end();
      }
    });

    it("reads what is committed where the database's default is repeatable read: a write is given up for nothing", async () => {
      // Every connection the server opens reads committed unless a transaction asks otherwise.
      const on = await renaming(async (session, name) => {
        await session.query(
          `alter database "${name}" set default_transaction_isolation = 'repeatable read'`,
        );
      });
      try {
        await renameAfterAChange(on);
        expect(on.serializationFailures()).toBe(0);
      } finally {
        await on.end();
      }
    });
  },
);
