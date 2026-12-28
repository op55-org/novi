import { spawn } from "node:child_process";
import { chmod, cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { afterAll, describe, expect, it } from "vitest";
import { databaseFailure, openPostgresDatabase, RELEASE } from "../src/db/database.ts";
import { openDataDirectory } from "../src/platform/data-dir.ts";
import { memoryLogger } from "../src/platform/logger.ts";
import { POSTGRES_URL } from "./support/cluster.ts";
import { freePort } from "./support/ports.ts";
import { freshDatabase, hasPostgres, ON_REAL_SESSIONS } from "./support/postgres.ts";

/**
 * What whoever runs Novi reads when it cannot start: one line saying what
 * it was doing and to what, why in words, what it left, and what to do,
 * never a password or a whole connection string; and the process ends
 * holding nothing.
 */

const MAIN = fileURLToPath(new URL("../src/main.ts", import.meta.url));
const MIGRATIONS = fileURLToPath(new URL("../drizzle", import.meta.url));
const KEY = Buffer.alloc(32, 3).toString("base64");

const roots: string[] = [];
afterAll(async () => {
  for (const dir of roots) {
    await chmod(dir, 0o700).catch(() => {});
    await rm(dir, { recursive: true, force: true });
  }
});

async function scratch(within = tmpdir()): Promise<string> {
  const dir = await mkdtemp(join(within, "novi-start-"));
  roots.push(dir);
  return dir;
}

/** This process's environment without settings of Novi's: a server starts with those its test gives. */
const OUTSIDE = Object.fromEntries(
  Object.entries(process.env).filter(([name]) => !name.startsWith("NOVI_")),
);

/** Runs the server's command with `env`; what it printed, and how it ended. */
async function run(
  env: Record<string, string>,
  command = "serve",
  cwd?: string,
): Promise<{ code: number | null; output: string }> {
  const child = spawn(process.execPath, [MAIN, command], {
    env: { ...OUTSIDE, NOVI_LOG_LEVEL: "info", NOVI_HOST: "127.0.0.1", ...env },
    stdio: ["ignore", "pipe", "pipe"],
    ...(cwd === undefined ? {} : { cwd }),
  });
  let output = "";
  child.stdout.on("data", (chunk: Buffer) => {
    output += chunk.toString();
  });
  child.stderr.on("data", (chunk: Buffer) => {
    output += chunk.toString();
  });
  // A server that starts never exits by itself: stop it, so the test fails without leaving it behind.
  const timer = setTimeout(() => child.kill("SIGKILL"), 240_000);
  const code = await new Promise<number | null>((resolve) => child.on("exit", resolve));
  clearTimeout(timer);
  return { code, output };
}

/** What the server logged, a line at a time. */
function logged(output: string): { level: string; msg: string; [field: string]: unknown }[] {
  return (
    output
      .split("\n")
      // Node's own warnings are not the server's log.
      .filter((line) => line.startsWith("{"))
      .map((line) => JSON.parse(line) as { level: string; msg: string })
  );
}

/** The one line logged at `error` level, as written. */
function failure(output: string): string {
  const errors = logged(output).filter((line) => line.level === "error");
  expect(errors).toHaveLength(1);
  return errors[0]?.msg ?? "";
}

/** A port another process listens on: a server given it ends once everything before listening is done. */
async function portTaken(): Promise<{ port: number; free(): Promise<void> }> {
  const listening: Server = createServer();
  await new Promise<void>((resolve) => listening.listen(0, "127.0.0.1", resolve));
  const address = listening.address();
  if (address === null || typeof address === "string") throw new Error("No port.");
  return {
    port: address.port,
    free: () => new Promise((resolve) => listening.close(() => resolve())),
  };
}

describe("starting on PostgreSQL", () => {
  it("says nothing listens where the database should be, naming neither password nor URL", async () => {
    const port = await freePort();
    const { code, output } = await run({
      NOVI_DATABASE_URL: `postgres://novi:not-for-logs@127.0.0.1:${port}/novi_app`,
      NOVI_SECRET_KEY: KEY,
      NOVI_PORT: String(await freePort()),
    });
    expect(code).toBe(1);
    expect(failure(output)).toBe(
      `Novi could not start: connecting to the database at 127.0.0.1:${port}/novi_app failed: nothing is listening at that address and port. Check that PostgreSQL is running and that the host and port are right. Nothing was changed.`,
    );
    expect(output).not.toContain("not-for-logs");
    expect(output).not.toContain("postgres://");
  });

  it("does not take the rest of a password with a slash in it for the database's name", async () => {
    const port = await freePort();
    const { code, output } = await run({
      // The user is read as the host and the password's beginning as the port.
      NOVI_DATABASE_URL: `postgres://127.0.0.1:${port}/not-for-logs@db.internal/novi`,
      NOVI_SECRET_KEY: KEY,
      NOVI_PORT: String(await freePort()),
    });
    expect(code).toBe(1);
    expect(failure(output)).toContain(
      `connecting to the database at 127.0.0.1:${port}/(a name not shown here, as it may hold a secret) failed`,
    );
    expect(output).not.toContain("not-for-logs");
  });

  it("is not ready while the database does not answer, and says so", async () => {
    const database = await openPostgresDatabase(
      `postgres://novi@127.0.0.1:${await freePort()}/novi_app`,
      { logger: memoryLogger() },
    );
    try {
      expect(await database.ready()).toEqual({
        ok: false,
        reason:
          "The database could not be read: nothing is listening at that address and port. Check that PostgreSQL is running and that the host and port are right.",
        unreachable: true,
      });
    } finally {
      await database.close();
    }
  });
});

describe.skipIf(!hasPostgres)(`starting ${ON_REAL_SESSIONS}`, () => {
  it("says there is no such database", async () => {
    const url = new URL(POSTGRES_URL as string);
    url.pathname = "/novi_no_such_database";
    const { code, output } = await run({
      NOVI_DATABASE_URL: url.toString(),
      NOVI_SECRET_KEY: KEY,
      NOVI_PORT: String(await freePort()),
    });
    expect(code).toBe(1);
    expect(failure(output)).toBe(
      `Novi could not start: connecting to the database at ${url.host}/novi_no_such_database failed: there is no such database. Create it, or check its name in NOVI_DATABASE_URL. Nothing was changed.`,
    );
  });
});

describe("a server that never looks for work by itself again", () => {
  const TOLD = fileURLToPath(new URL("./support/told-jobs.ts", import.meta.url));

  /** Starts it on an empty database, until it has profiled the sample, which the sample's sync queues. */
  async function profiles(env: Record<string, string>): Promise<void> {
    const child = spawn(process.execPath, [TOLD], {
      env: { ...OUTSIDE, NOVI_HOST: "127.0.0.1", NOVI_PORT: String(await freePort()), ...env },
      stdio: ["ignore", "pipe", "inherit"],
    });
    let output = "";
    const ended = new Promise<void>((resolve) => child.on("exit", () => resolve()));
    try {
      await new Promise<void>((resolve, reject) => {
        child.stdout.on("data", (chunk: Buffer) => {
          output += chunk.toString();
          if (output.includes("Profiled a data source.")) resolve();
        });
        void ended.then(() => reject(new Error(`The server ended: ${output}`)));
      });
    } finally {
      child.kill();
      await ended;
    }
  }

  it("is told of the work it queues, embedded", async () => {
    await profiles({ NOVI_DATA_DIR: join(await scratch(), "data") });
  });

  it.skipIf(!hasPostgres)(`is told of the work it queues, ${ON_REAL_SESSIONS}`, async () => {
    const database = await freshDatabase();
    try {
      await profiles({
        NOVI_DATA_DIR: join(await scratch(), "data"),
        NOVI_DATABASE_URL: database.url,
        NOVI_SECRET_KEY: KEY,
      });
    } finally {
      await database.drop();
    }
  });
});

describe("what a database's refusal says", () => {
  const table: [string, string][] = [
    ["ECONNREFUSED", "nothing is listening at that address and port."],
    ["ENOTFOUND", "no host has that name."],
    ["EAI_AGAIN", "the host's name could not be looked up."],
    ["ETIMEDOUT", "the database did not answer in time."],
    ["ECONNRESET", "the database closed the connection."],
    ["28P01", "the database refused the password."],
    ["28000", "the database does not let this user connect from here."],
    ["3D000", "there is no such database."],
    ["42501", "the user may not do this."],
    ["53300", "the database has no connections left."],
    ["57P03", "the database is starting up or shutting down."],
  ];
  it.each(table)("%s: %s", (code, said) => {
    const error = Object.assign(new Error(`password authentication failed for "novi"`), { code });
    expect(databaseFailure(error).startsWith(said)).toBe(true);
    // As a query's wrapper carries it, with its statement and values.
    const wrapped = new Error("Failed query: select $1\nparams: secret-value", { cause: error });
    expect(databaseFailure(wrapped).startsWith(said)).toBe(true);
  });

  it("gives the database's own words for anything else, without the statement's values", () => {
    const error = Object.assign(new Error('relation "users" does not exist'), { code: "42P01" });
    const wrapped = new Error("Failed query: select $1\nparams: secret-value", { cause: error });
    expect(databaseFailure(wrapped)).toBe('relation "users" does not exist.');
  });
});

describe("starting embedded", () => {
  it("says the data directory cannot be written, and where", async () => {
    // Short enough to be plainly no key: the system's own folder for these may be longer.
    const root = await scratch("/tmp");
    await chmod(root, 0o500);
    const dir = join(root, "data");
    const { code, output } = await run({ NOVI_DATA_DIR: dir, NOVI_PORT: String(await freePort()) });
    expect(code).toBe(1);
    expect(failure(output)).toBe(
      `Novi could not start: opening its data directory ${dir} failed: the user Novi runs as may not write there. Give that user the directory, or set NOVI_DATA_DIR to one it may write. Novi stopped before opening its database.`,
    );
  });

  it("says the port is taken, and gives up the data directory", async () => {
    const dir = join(await scratch(), "data");
    const taken = await portTaken();
    try {
      const { code, output } = await run({ NOVI_DATA_DIR: dir, NOVI_PORT: String(taken.port) });
      expect(code).toBe(1);
      expect(failure(output)).toBe(
        `Novi could not start: listening on 127.0.0.1:${taken.port} failed: another process is listening on that port. Stop it, or set NOVI_PORT to a free port. Novi stopped before serving anything or running any background work.`,
      );
      expect(JSON.parse(await readFile(join(dir, "novi.lock.1"), "utf8"))).toMatchObject({
        released: true,
      });
    } finally {
      await taken.free();
    }
  });

  it.each([
    { name: "reports@west", starts: 2 },
    { name: "region=west", starts: 1 },
    { name: "a-folder-as-long-as-a-key-might-be", starts: 1 },
  ])(
    "starts $starts times on relative folders called $name, and names their settings instead",
    async ({ name, starts }) => {
      const cwd = await scratch();
      const taken = await portTaken();
      const env = {
        NOVI_DATA_DIR: name,
        NOVI_SYNC_DIR: `${name}-copies`,
        NOVI_FILE_ROOTS: `${name}-files`,
        NOVI_PORT: String(taken.port),
      };
      try {
        const keys: string[] = [];
        for (let start = 0; start < starts; start++) {
          const { code, output } = await run(env, "serve", cwd);
          expect(code).toBe(1);
          expect(failure(output)).toContain("another process is listening on that port");
          expect(output).toContain("PGlite in (the folder NOVI_DATA_DIR gives, not shown");
          expect(output).not.toContain(name);
          keys.push(await readFile(join(cwd, name, "secret.key"), "utf8"));
        }
        expect(new Set(keys).size).toBe(1);
        expect(await readdir(cwd)).toEqual(expect.arrayContaining([name, `${name}-copies`]));
      } finally {
        await taken.free();
      }
    },
  );

  it("never says a key given as its data directory, where it can be written and where not", async () => {
    // Made up: 32 bytes whose base64 begins with a slash, as one key in 64 does.
    const key = `/${Buffer.alloc(32, "novi").toString("base64").slice(1)}`;
    expect(Buffer.from(key, "base64")).toHaveLength(32);
    const writable = await scratch();
    const refused = await scratch();
    await chmod(refused, 0o500);
    const file = join(await scratch(), "file");
    await writeFile(file, "");
    // Past the longest name there may be: the file system's own words repeat the path.
    const long = `${key}${"x".repeat(300)}`;
    await Promise.all(
      [key, `${writable}${key}`, `${refused}${key}`, `${file}${key}`, long].map(async (dir) => {
        const { code, output } = await run({
          NOVI_DATA_DIR: dir,
          NOVI_PORT: "1",
          NOVI_HOST: "192.0.2.1",
        });
        expect(code).toBe(1);
        expect(failure(output)).toContain("Novi could not start:");
        expect(output).toContain("NOVI_DATA_DIR");
        expect(output).not.toContain(key.slice(1, 12));
      }),
    );
    // Only where whoever runs the tests may write at the root.
    await rm(key, { recursive: true, force: true });
  });

  it("does not repeat a host it cannot listen on that may be a secret put there", async () => {
    const { code, output } = await run({
      NOVI_DATA_DIR: join(await scratch(), "data"),
      NOVI_HOST: `${"notforlogs".repeat(4)}.invalid`,
      NOVI_PORT: "8080",
    });
    expect(code).toBe(1);
    expect(failure(output)).toBe(
      "Novi could not start: listening on the address NOVI_HOST gives (not shown here, as it may hold a secret) and port 8080 failed: the name could not be looked up. Set NOVI_HOST to one of this machine's addresses, or to 0.0.0.0 for all of them. Novi stopped before serving anything or running any background work.",
    );
    expect(output).not.toContain("notforlogs");
  });

  it("says which Novi it is, and names each setting it does not know but never its value", async () => {
    const taken = await portTaken();
    try {
      const { output } = await run({
        NOVI_DATA_DIR: join(await scratch(), "data"),
        NOVI_PORT: String(taken.port),
        NOVI_QUERY_TIMEOUT: "not-for-logs",
        NOVI_PUBLISH: "",
      });
      const [first, second] = logged(output);
      expect(first).toMatchObject({
        level: "info",
        msg: `Novi ${RELEASE} is starting.`,
        release: RELEASE,
        mode: "embedded",
      });
      expect(second).toMatchObject({ level: "warn", settings: ["NOVI_QUERY_TIMEOUT"] });
      expect(second?.msg).toBe(
        `Novi ${RELEASE} does not know this setting, so it does nothing: NOVI_QUERY_TIMEOUT. Check the spelling against the settings in the guide to running Novi.`,
      );
      expect(output).not.toContain("not-for-logs");
    } finally {
      await taken.free();
    }
  });

  it("says which Novi it is at every log level, and never a name that may hold a value", async () => {
    const taken = await portTaken();
    const pasted = "NOVI_DATABASE_URL: postgres://novi:not-for-logs@db/novi";
    try {
      const { output } = await run({
        NOVI_DATA_DIR: join(await scratch(), "data"),
        NOVI_PORT: String(taken.port),
        [pasted]: "x",
      });
      expect(logged(output)[1]).toMatchObject({ level: "warn", settings: [] });
      expect(output).toContain("this setting, so it does nothing: 1 whose name is not written");
      expect(output).not.toContain("not-for-logs");

      const quiet = await run({
        NOVI_DATA_DIR: join(await scratch(), "data"),
        NOVI_PORT: String(taken.port),
        NOVI_LOG_LEVEL: "error",
        NOVI_PROT: "x",
      });
      expect(logged(quiet.output).map((line) => line.level)).toEqual(["info", "error"]);
      expect(logged(quiet.output)[0]).toMatchObject({ release: RELEASE });
      expect(quiet.output).not.toContain("NOVI_PROT");
    } finally {
      await taken.free();
    }
  });

  it.each(["warn", "error"])(
    "says as much at %s when a setting is refused as when it starts",
    async (level) => {
      const { code, output } = await run({
        NOVI_LOG_LEVEL: level,
        NOVI_PORT: "none",
        NOVI_ALLOWED_HOSTS: "postgres://novi:not-for-logs@db.internal/novi",
        NOVI_SYNC_LOOPBACK_HTTP: "http://someone:not-for-logs@localhost:8080",
        NOVI_BASE_MAP_LOOPBACK_HTTP: "http://someone:not-for-logs@localhost:8080",
        NOVI_PROT: "x",
        ["NOVI_DATABASE_URL: postgres://novi:not-for-logs@db/novi"]: "x",
      });
      expect(code).toBe(1);
      const lines = logged(output);
      expect(lines[0]).toMatchObject({ msg: `Novi ${RELEASE} is starting.`, release: RELEASE });
      expect(lines.map((line) => line.level)).toEqual(
        level === "error" ? ["info", "error"] : ["info", "warn", "error"],
      );
      expect(output.includes("NOVI_PROT, 1 more whose name")).toBe(level !== "error");
      expect(lines.at(-1)?.msg).toContain('NOVI_PORT is "none"; it must be a port number');
      expect(lines.at(-1)?.msg).toContain("NOVI_ALLOWED_HOSTS: a value not shown here");
      expect(output).not.toContain("not-for-logs");
      // In the log, and nowhere beside it.
      expect(output).not.toMatch(/^Novi /m);
    },
  );

  it("takes a log level that is none for the usual one", async () => {
    const { code, output } = await run({ NOVI_LOG_LEVEL: "loud", NOVI_PROT: "x" });
    expect(code).toBe(1);
    expect(logged(output).map((line) => line.level)).toEqual(["info", "warn", "error"]);
    expect(output).toContain("NOVI_LOG_LEVEL is");
  });

  it("names a mistyped setting beside the one that seems to be missing", async () => {
    const { code, output } = await run({
      NOVI_DATABASE_URL: "postgres://novi@127.0.0.1:1/novi",
      NOVI_SECRET_KY: KEY,
    });
    expect(code).toBe(1);
    expect(output).toContain("NOVI_SECRET_KEY is required");
    expect(output).toContain("does not know this setting, so it does nothing: NOVI_SECRET_KY.");
    expect(output).not.toContain(KEY);
  });

  it("names the migration that failed, and leaves the database as it was", async () => {
    const dir = join(await scratch(), "data");
    await mkdir(dir);
    // The database as the release before this one left it, where recording a migration fails.
    const folder = await scratch();
    await cp(MIGRATIONS, folder, { recursive: true });
    const journalPath = join(folder, "meta", "_journal.json");
    const journal = JSON.parse(await readFile(journalPath, "utf8")) as {
      entries: { tag: string }[];
    };
    const newest = journal.entries.at(-1)?.tag ?? "";
    journal.entries = journal.entries.slice(0, -1);
    await writeFile(journalPath, JSON.stringify(journal));
    const directory = await openDataDirectory(dir, [], memoryLogger());
    const schemaOf = async (client: PGlite) =>
      (
        await client.query<{ shape: string }>(
          `select string_agg(conrelid::regclass || ' ' || pg_get_constraintdef(oid), '; ' order by 1) ||
             (select string_agg(table_name || '.' || column_name, ',' order by 1) from information_schema.columns where table_schema = 'public') as shape
           from pg_constraint where connamespace = 'public'::regnamespace`,
        )
      ).rows[0]?.shape;
    let before: string | undefined;
    {
      const client = new PGlite(directory.databasePath);
      await migrate(drizzle({ client }), { migrationsFolder: folder });
      await client.exec(`
        create function refuse() returns trigger language plpgsql as $$
          begin raise exception 'refused by the test'; end $$;
        create trigger refuse before insert on drizzle.__drizzle_migrations
          for each row execute function refuse();
      `);
      before = await schemaOf(client);
      await client.close();
    }
    await directory.release();

    const { code, output } = await run({ NOVI_DATA_DIR: dir, NOVI_PORT: String(await freePort()) });
    expect(code).toBe(1);
    expect(failure(output)).toBe(
      `Migration ${newest} failed: refused by the test. The database was left as it was: nothing of this upgrade was kept. Fix the cause and start Novi again, or restore the backup taken before the upgrade and start the release that made it.`,
    );

    const again = await openDataDirectory(dir, [], memoryLogger());
    const client = new PGlite(again.databasePath);
    try {
      expect(await schemaOf(client)).toBe(before);
      const recorded = await client.query<{ n: number }>(
        "select count(*)::int as n from drizzle.__drizzle_migrations",
      );
      expect(recorded.rows[0]?.n).toBe(journal.entries.length);
      const release = await client.query("select 1 from settings where key = 'schema-release'");
      expect(release.rows).toEqual([]);
    } finally {
      await client.close();
      await again.release();
    }
  });
});
