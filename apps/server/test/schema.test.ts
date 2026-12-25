import { spawn } from "node:child_process";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { ADMIN_GROUP_ID, authRoutes, healthRoutes, meRoutes } from "@novi/core";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { afterAll, describe, expect, it } from "vitest";
import {
  type Database,
  type DatabaseHandle,
  embeddedDatabase,
  openEmbeddedDatabase,
  OLDER_SERVER_MESSAGE,
  RELEASE,
  type Readiness,
  rowsOf,
  SchemaError,
} from "../src/db/database.ts";
import { jobs } from "../src/db/schema.ts";
import { createSchemaWatch } from "../src/db/schema-watch.ts";
import { openDataDirectory } from "../src/platform/data-dir.ts";
import { memoryLogger } from "../src/platform/logger.ts";
import { createTestServer } from "./support/server.ts";

/**
 * A server never writes to a database a newer release has upgraded: it
 * refuses to start, saying which release the database needs, and a running
 * server's background work pauses once the database moves ahead.
 */

const MAIN = fileURLToPath(new URL("../src/main.ts", import.meta.url));

/** Makes the database look upgraded by Novi `release`: one migration newer than this release knows. */
async function upgradeByNewerRelease(db: Database, release = "9.9.9"): Promise<void> {
  await db.execute(
    sql`insert into drizzle.__drizzle_migrations (hash, created_at)
        select 'future', max(created_at) + 1000 from drizzle.__drizzle_migrations`,
  );
  await db.execute(
    sql`update settings set value = ${JSON.stringify({ release, migration: "0099_future" })}::jsonb
        where key = 'schema-release'`,
  );
}

/** The newest migration this release ships. */
async function newestMigration(): Promise<string> {
  const file = fileURLToPath(new URL("../drizzle/meta/_journal.json", import.meta.url));
  const journal = JSON.parse(await readFile(file, "utf8")) as { entries: { tag: string }[] };
  return journal.entries.at(-1)?.tag ?? "";
}

async function undoUpgrade(db: Database): Promise<void> {
  await db.execute(sql`delete from drizzle.__drizzle_migrations where hash = 'future'`);
}

/** A port nothing listens on now. */
async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const address = probe.address();
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  if (address === null || typeof address === "string") throw new Error("No port.");
  return address.port;
}

const roots: string[] = [];
afterAll(async () => {
  for (const dir of roots) await rm(dir, { recursive: true, force: true });
});

describe("a database a newer release upgraded", () => {
  let database: DatabaseHandle;

  it("is not ready, and says which release it needs", async () => {
    database = await openEmbeddedDatabase(null);
    await database.migrate();
    expect(await database.ready()).toEqual({ ok: true });
    await upgradeByNewerRelease(database.db);
    const state = await database.ready();
    expect(state.ok).toBe(false);
    expect(!state.ok && state.reason).toMatch(
      /upgraded by Novi 9\.9\.9 \(schema 0099_future\).*Start Novi 9\.9\.9 or a later one/,
    );
  });

  it("refuses to be migrated, changing nothing", async () => {
    await expect(database.migrate()).rejects.toThrow(SchemaError);
    const [row] = rowsOf(
      await database.db.execute(sql`select value from settings where key = 'schema-release'`),
    );
    expect(row?.value).toEqual({ release: "9.9.9", migration: "0099_future" });
    await database.close();
  });

  // Two images made from different commits of one release have one number between them.
  it("names the schemas where both builds have the same release", async () => {
    const mine = await newestMigration();
    const server = await createTestServer();
    try {
      const admin = await server.setupAdmin();
      await upgradeByNewerRelease(server.services.db, RELEASE);
      const state = await server.database.ready();
      expect(!state.ok && state.reason).toBe(
        `The database was upgraded by a newer build of Novi ${RELEASE}, whose newest database schema is 0099_future; this server is an older build of Novi ${RELEASE}, whose newest is ${mine}. Start the build that upgraded it, or a later one. To go back to this build, restore the backup taken before the upgrade.`,
      );
      await server.services.schema.refresh();
      expect((await admin.fails(meRoutes.get, {}, "unavailable")).message).toBe(
        OLDER_SERVER_MESSAGE,
      );
    } finally {
      await server.stop();
    }
  });

  it("pauses a running server's background work until it matches again", async () => {
    const server = await createTestServer();
    try {
      const id = await server.services.jobs.enqueue(server.services.db, { kind: "prune" });
      await upgradeByNewerRelease(server.services.db);
      expect(await server.services.jobs.runDue()).toBe(0);
      const [waiting] = await server.services.db
        .select({ status: jobs.status })
        .from(jobs)
        .where(sql`${jobs.id} = ${id}`);
      expect(waiting?.status).toBe("queued");
      expect(server.logs.lines.some((line) => line.msg === "Background work is paused.")).toBe(
        true,
      );
      await undoUpgrade(server.services.db);
      expect(await server.services.jobs.runDue()).toBeGreaterThan(0);
    } finally {
      await server.stop();
    }
  });

  it.each([RELEASE, "9.9.9"])(
    "tells a visitor neither release nor schema when Novi %s upgraded it, and the log both",
    async (release) => {
      const mine = await newestMigration();
      const server = await createTestServer();
      try {
        await server.setupAdmin();
        await upgradeByNewerRelease(server.services.db, release);
        const answers = async () =>
          await Promise.all(
            ["/api/v1/health/ready", "/api/v1/settings/release", "/api/v1/me", "/mcp"].map(
              async (path) => {
                const answer = await server.app.request(path);
                return { path, status: answer.status, text: await answer.text() };
              },
            ),
          );
        // Readiness looks at the database itself, so it says so before the server next looks.
        const [ready] = await answers();
        expect(ready).toMatchObject({ status: 503 });
        expect(ready?.text).toContain(OLDER_SERVER_MESSAGE);
        await server.services.schema.refresh();
        for (const answer of await answers()) {
          expect(answer).toMatchObject({ status: 503 });
          expect(answer.text).toContain(OLDER_SERVER_MESSAGE);
          for (const name of [release, RELEASE, "0099_future", mine]) {
            expect(answer.text, answer.path).not.toContain(name);
          }
        }
        const line = server.logs.lines.find((each) =>
          String(each.msg).startsWith("A newer release of Novi upgraded"),
        );
        expect(line?.reason).toContain(`Novi ${release}`);
        expect(line?.reason).toContain("0099_future");
        expect(line?.reason).toContain(mine);
      } finally {
        await server.stop();
      }
    },
  );

  it("makes a running server refuse every request but its health", async () => {
    const server = await createTestServer();
    try {
      const admin = await server.setupAdmin();
      await admin.ok(meRoutes.get, {});
      const [record] = rowsOf(
        await server.services.db.execute(
          sql`select value from settings where key = 'schema-release'`,
        ),
      );
      await upgradeByNewerRelease(server.services.db);
      await server.services.schema.refresh();
      const refused = await admin.fails(meRoutes.get, {}, "unavailable");
      expect(refused.message).toBe(OLDER_SERVER_MESSAGE);
      expect((await admin.call(meRoutes.get, {})).status).toBe(503);
      await server
        .client()
        .fails(
          authRoutes.signIn,
          { body: { email: "admin@example.com", password: "correct horse" } },
          "unavailable",
        );
      // Its agents' endpoint and its sign-ins say so in plain words.
      for (const path of ["/mcp", "/auth/company/callback?code=c&state=s"]) {
        const response = await server.app.request(path, { method: "GET" });
        expect({ path, status: response.status, text: await response.text() }).toEqual({
          path,
          status: 503,
          text: refused.message,
        });
      }
      expect((await server.client().call(healthRoutes.live, {})).status).toBe(200);
      expect((await server.client().call(healthRoutes.ready, {})).status).toBe(503);
      expect(
        server.logs.lines.filter((line) =>
          String(line.msg).startsWith("A newer release of Novi upgraded"),
        ),
      ).toHaveLength(1);

      await undoUpgrade(server.services.db);
      await server.services.db.execute(
        sql`update settings set value = ${JSON.stringify(record?.value)}::jsonb where key = 'schema-release'`,
      );
      await server.services.schema.refresh();
      await admin.ok(meRoutes.get, {});
    } finally {
      await server.stop();
    }
  });

  it("stops a server from starting, before it serves or runs anything", async () => {
    const dir = await mkdtemp(join(tmpdir(), "novi-schema-"));
    roots.push(dir);
    const directory = await openDataDirectory(dir, [], memoryLogger());
    const embedded = await openEmbeddedDatabase(directory.databasePath);
    await embedded.migrate();
    await upgradeByNewerRelease(embedded.db);
    await embedded.close();
    await directory.release();

    const child = spawn(process.execPath, [MAIN, "serve"], {
      env: {
        ...process.env,
        NOVI_DATA_DIR: dir,
        NOVI_PORT: String(await freePort()),
        NOVI_LOG_LEVEL: "info",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    child.stdout.on("data", (chunk: Buffer) => {
      output += chunk.toString();
    });
    child.stderr.on("data", (chunk: Buffer) => {
      output += chunk.toString();
    });
    // A server that starts never exits by itself: stop it, so the test fails without leaving it behind.
    const timer = setTimeout(() => child.kill("SIGKILL"), 30_000);
    const code = await new Promise<number | null>((resolve) => child.on("exit", resolve));
    clearTimeout(timer);
    expect(code).toBe(1);
    expect(output).toMatch(/upgraded by Novi 9\.9\.9/);
    expect(output).not.toMatch(/is listening/);
    expect(output).not.toMatch(/sample data source/);
  }, 60_000);
});

describe("what a server sees of its database's schema", () => {
  const newer: Readiness = { ok: false, reason: "Upgraded.", needs: { release: "9.9.9" } };
  const unreachable: Readiness = { ok: false, reason: "The database could not be read." };

  it("keeps refusing while the database does not answer, and serves once it matches", async () => {
    const answers: Readiness[] = [newer, unreachable, { ok: true }, unreachable];
    const watch = createSchemaWatch(async () => answers.shift() ?? { ok: true }, memoryLogger());
    expect(watch.needs()).toBeNull();
    await watch.refresh();
    expect(watch.needs()).toEqual({ release: "9.9.9" });
    // A database that does not answer says nothing of its schema: what was seen stands.
    await watch.refresh();
    expect(watch.needs()).toEqual({ release: "9.9.9" });
    await watch.refresh();
    expect(watch.needs()).toBeNull();
    await watch.refresh();
    expect(watch.needs()).toBeNull();
  });

  it("looks again every few seconds once started", async () => {
    let looks = 0;
    const watch = createSchemaWatch(
      async () => {
        looks += 1;
        return newer;
      },
      memoryLogger(),
      20,
    );
    watch.start();
    await new Promise((resolve) => setTimeout(resolve, 150));
    watch.stop();
    expect(looks).toBeGreaterThan(1);
    expect(watch.needs()).toEqual({ release: "9.9.9" });
    const after = looks;
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(looks).toBe(after);
  });
});

describe("migrating memberships to origins", () => {
  it("makes an administrator's membership manual and a provider's its own", async () => {
    // The migrations before memberships had origins, applied alone.
    const folder = fileURLToPath(new URL("../drizzle", import.meta.url));
    const before = await mkdtemp(join(tmpdir(), "novi-migrations-"));
    roots.push(before);
    await cp(folder, before, { recursive: true });
    const journalPath = join(before, "meta", "_journal.json");
    const journal = JSON.parse(await readFile(journalPath, "utf8")) as {
      entries: { tag: string }[];
    };
    const at = journal.entries.findIndex((entry) => entry.tag === "0008_membership_origins");
    expect(at).toBeGreaterThan(0);
    await writeFile(
      journalPath,
      JSON.stringify({ ...journal, entries: journal.entries.slice(0, at) }),
    );

    const client = await PGlite.create();
    await migrate(drizzle({ client }), { migrationsFolder: before });
    await client.exec(`
      insert into users (id, email, name, attributes, created_at, updated_at)
        values ('00000000-0000-7000-8000-0000000000a1', 'ada@example.com', 'Ada', '{}', now(), now());
      insert into sign_in_providers (id, type, name, slug, settings, admission, group_mappings, attribute_mappings, created_at, updated_at)
        values ('00000000-0000-7000-8000-0000000000b1', 'oidc', 'Company', 'company', '{}', '{}', '{}', '{}', now(), now());
      insert into groups (id, name, created_at, updated_at)
        values ('00000000-0000-7000-8000-0000000000c1', 'Finance', now(), now());
      insert into memberships (group_id, user_id, source, created_at)
        values ('${ADMIN_GROUP_ID}', '00000000-0000-7000-8000-0000000000a1', 'person', now());
      insert into memberships (group_id, user_id, source, provider_id, created_at)
        values ('00000000-0000-7000-8000-0000000000c1', '00000000-0000-7000-8000-0000000000a1', 'provider', '00000000-0000-7000-8000-0000000000b1', now());
    `);

    const database = embeddedDatabase(client);
    await database.migrate();
    const rows = rowsOf(
      await database.db.execute(
        sql`select group_id, origin, provider_id from memberships order by origin`,
      ),
    );
    expect(rows).toEqual([
      {
        group_id: "00000000-0000-7000-8000-0000000000c1",
        origin: "00000000-0000-7000-8000-0000000000b1",
        provider_id: "00000000-0000-7000-8000-0000000000b1",
      },
      { group_id: ADMIN_GROUP_ID, origin: "manual", provider_id: null },
    ]);
    await database.close();
  });
});
