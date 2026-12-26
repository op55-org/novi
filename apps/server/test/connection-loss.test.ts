import { type ChildProcess, spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { healthRoutes, routeUrl } from "@novi/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { freePort } from "./support/ports.ts";
import {
  type FreshDatabase,
  freshDatabase,
  hasPostgres,
  ON_REAL_SESSIONS,
  type TestSession,
  testSession,
  watch,
} from "./support/postgres.ts";
import { waitFor } from "./support/waiting.ts";

/**
 * The application database ending a connection (an administrator, a
 * restart, a failover, a proxy, the idle-in-transaction limit) fails the
 * work that held it, and nothing else: a real server process, with its
 * connections ended by `pg_terminate_backend` while a request's
 * transaction waits, while they are idle in the pool, and while its own
 * mechanisms hold them, goes on answering. A request whose connection was
 * lost is answered "try again"; one lost as it committed says its outcome
 * is not known.
 */

/** Novi as it ships, looking for background work often. */
const MAIN = fileURLToPath(new URL("./support/quick-jobs.ts", import.meta.url));
const KEY = Buffer.alloc(32, 5).toString("base64");
/** The PostgreSQL advisory lock migrations take (`database.ts`). */
const MIGRATION_LOCK = 7_366_840_111;

interface Running {
  child: ChildProcess;
  origin: string;
  /** Every line it wrote so far. */
  output(): string;
  /** Resolves with its exit code once it ends. */
  exited: Promise<number | null>;
  /** Resolves once a line matches. */
  printed(pattern: RegExp): Promise<string>;
}

async function startServer(url: string): Promise<Running> {
  const port = await freePort();
  // Its files (the sample data source's) go to a folder of its own.
  const dataDir = await mkdtemp(join(tmpdir(), "novi-lost-"));
  const child = spawn(process.execPath, [MAIN, "serve"], {
    env: {
      ...process.env,
      NOVI_DATABASE_URL: url,
      NOVI_SECRET_KEY: KEY,
      NOVI_HOST: "127.0.0.1",
      NOVI_PORT: String(port),
      NOVI_SITE_URL: `http://127.0.0.1:${port}`,
      NOVI_DATA_DIR: dataDir,
      NOVI_LOG_LEVEL: "info",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  const waiting: { pattern: RegExp; resolve: (line: string) => void }[] = [];
  const take = (chunk: Buffer) => {
    output += chunk.toString();
    for (const each of [...waiting]) {
      const line = output.split("\n").find((candidate) => each.pattern.test(candidate));
      if (line !== undefined) {
        waiting.splice(waiting.indexOf(each), 1);
        each.resolve(line);
      }
    }
  };
  child.stdout?.on("data", take);
  child.stderr?.on("data", take);
  const exited = new Promise<number | null>((resolve) => child.on("exit", resolve)).finally(() =>
    rm(dataDir, { recursive: true, force: true }),
  );
  return {
    child,
    origin: `http://127.0.0.1:${port}`,
    output: () => output,
    exited,
    printed: (pattern) =>
      new Promise((resolve, reject) => {
        const line = output.split("\n").find((candidate) => pattern.test(candidate));
        if (line !== undefined) return resolve(line);
        waiting.push({ pattern, resolve });
        void exited.then((code) => reject(new Error(`The server exited (${code}):\n${output}`)));
      }),
  };
}

/** A browser of the server's own site, keeping its session cookie. */
function browser(origin: string) {
  let cookie: string | null = null;
  return async (method: string, path: string, body?: unknown) => {
    const headers: Record<string, string> = {};
    if (method !== "GET") {
      headers.origin = origin;
      headers["x-novi-request"] = "1";
    }
    if (body !== undefined) headers["content-type"] = "application/json";
    if (cookie) headers.cookie = cookie;
    const response = await fetch(`${origin}${path}`, {
      method,
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const set = response.headers.get("set-cookie");
    if (set) cookie = set.split(";")[0] ?? null;
    const text = await response.text();
    let parsed: unknown = text;
    try {
      parsed = JSON.parse(text);
    } catch {
      // Not JSON: keep the text.
    }
    return { status: response.status, body: parsed as Record<string, unknown> };
  };
}

/**
 * The server's connection waiting for a lock, once the request or job
 * reaches it; fails if `done` says the work ended without waiting.
 */
async function waitingBackend(
  session: TestSession,
  name: string,
  done: () => boolean = () => false,
): Promise<number> {
  for (;;) {
    if (done()) throw new Error("The work ended without waiting for the lock.");
    await session.query("select pg_stat_clear_snapshot()");
    const rows = await session.query(
      "select pid from pg_stat_activity where datname = current_database() and application_name = $1 and wait_event_type = 'Lock'",
      [name],
    );
    if (rows.length > 0) return Number(rows[0]?.pid);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/**
 * Waits until the server has no background work waiting or running, which
 * would wait on the same rows. What a lost connection cut off waits half a
 * minute and more to be tried again, and a sync among it stands for one
 * asked for now: it is made due at once.
 */
async function quiet(session: TestSession): Promise<void> {
  for (;;) {
    await session.query(
      "update jobs set run_at = now() where status = 'queued' and run_at > now()",
    );
    const [row] = await session.query(
      "select count(*)::int as n from jobs where status in ('queued', 'running')",
    );
    if (Number(row?.n) === 0) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

async function end(session: TestSession, pid: number): Promise<void> {
  await session.query("select pg_terminate_backend($1)", [pid]);
}

describe.skipIf(!hasPostgres)(`losing connections to the database ${ON_REAL_SESSIONS}`, () => {
  let database: FreshDatabase;
  let server: Running;
  let session: TestSession;
  let call: ReturnType<typeof browser>;
  let sourceId: string;

  beforeAll(async () => {
    database = await freshDatabase();
    session = await testSession(database.url);
    server = await startServer(database.url);
    const link = await server.printed(/setupUrl/);
    const token = (JSON.parse(link) as { setupUrl: string }).setupUrl.split("#token=")[1];
    // In its own words: of a port that is taken it says that another process is listening on it.
    await server.printed(/Novi is listening on /);
    call = browser(server.origin);
    const setup = await call("POST", "/api/v1/setup", {
      token,
      email: "admin@example.com",
      name: "Ada Admin",
      password: "correct horse",
    });
    expect(setup.status).toBe(200);
    const listed = await call("GET", "/api/v1/datasources");
    const sources = listed.body.datasources as { id: string }[];
    sourceId = sources[0]?.id ?? "";
    expect(sourceId).not.toBe("");
  });

  afterAll(async () => {
    if (server && server.child.exitCode === null) {
      server.child.kill("SIGTERM");
      await server.exited;
    }
    await session?.end();
    await database?.drop();
  });

  /** The process is alive and answers another request. */
  const answers = async () => {
    expect(server.child.exitCode).toBeNull();
    const asked = await call("GET", `/api/v1/datasources/${sourceId}`);
    expect(asked.status).toBe(200);
    return asked.body;
  };

  /** How many idle connections the server has said an administrator ended (`57P01`). */
  const lostIdle = () =>
    server
      .output()
      .split("\n")
      .filter((line) => line.includes("A connection to the application database was lost"))
      .filter((line) => line.includes('"57P01"')).length;

  /**
   * Waits until the server has seen the connections of `pids` end. What it says of one is no
   * sign: where a statement of its own was ended, the pool closes the connection as the
   * statement fails, and nothing is said of its loss.
   */
  const seenEnded = async (pids: unknown[]) => {
    await waitFor(async () => {
      await session.query("select pg_stat_clear_snapshot()");
      const left = await session.query("select 1 from pg_stat_activity where pid = any($1)", [
        pids,
      ]);
      return left.length === 0;
    }, "the end of the connections");
    // Saying it is up asks nothing of the database, and is said after what its sockets had to say.
    const live = await fetch(`${server.origin}${routeUrl(healthRoutes.live.path)}`);
    expect(live.status).toBe(200);
  };

  it("fails a change whose transaction lost its connection, says try again, and answers the next", async () => {
    await quiet(session);
    const before = await answers();
    await session.query("begin");
    await session.query("select 1 from data_sources where id = $1 for update", [sourceId]);
    const renaming = watch(
      call("PATCH", `/api/v1/datasources/${sourceId}`, {
        name: "Renamed while lost",
        revision: before.revision,
      }),
    );
    await end(
      session,
      await waitingBackend(session, "novi", renaming.settled).catch(async (error) => {
        throw new Error(`${error}: ${JSON.stringify(await renaming.promise)}`);
      }),
    );
    const answer = await renaming.promise;
    await session.query("rollback");
    expect(answer.status).toBe(503);
    expect(answer.body.error).toMatchObject({
      code: "unavailable",
      message: expect.stringMatching(/nothing was changed.*try again/i),
    });
    const after = await answers();
    expect(after.name).toBe(before.name);
    expect(after.revision).toBe(before.revision);
    expect(server.output()).toMatch(/A connection to the application database was lost/);
    expect(server.output()).toMatch(/A request could not finish/);
    expect(server.output()).not.toMatch(/Renamed while lost/);
    expect(server.output()).not.toMatch(/"params"/);
  });

  it("says it cannot tell when the connection was lost as the change committed", async () => {
    await quiet(session);
    const before = await answers();
    // What the commit runs last waits for a lock the test holds, so it is ended committing.
    await session.query(`
      create function hold_commit() returns trigger language plpgsql as $$
        begin perform pg_advisory_xact_lock(4242); return null; end $$;
      create constraint trigger hold_commit after update on data_sources
        deferrable initially deferred for each row
        when (old.name is distinct from new.name) execute function hold_commit();
    `);
    try {
      await session.query("begin");
      await session.query("select pg_advisory_xact_lock(4242)");
      const renaming = watch(
        call("PATCH", `/api/v1/datasources/${sourceId}`, {
          name: "Renamed at commit",
          revision: before.revision,
        }),
      );
      await end(session, await waitingBackend(session, "novi", renaming.settled));
      const answer = await renaming.promise;
      await session.query("rollback");
      expect(answer.status).toBe(503);
      expect(answer.body.error).toMatchObject({
        code: "unavailable",
        message: expect.stringMatching(/cannot tell whether your change was saved/),
      });
      // Here the database had not committed it.
      expect((await answers()).name).toBe(before.name);
    } finally {
      await session.query("drop trigger hold_commit on data_sources; drop function hold_commit();");
    }
  });

  it("drops connections lost while idle in the pool, and answers the next request", async () => {
    const saidBefore = lostIdle();
    // One the database lists as idle may be the job runner's by then, and is lost with its
    // statement: ended again until the pool has lost one of its own.
    await waitFor(async () => {
      await answers();
      await session.query("select pg_stat_clear_snapshot()");
      const idle = await session.query(
        "select pid, pg_terminate_backend(pid) from pg_stat_activity where datname = current_database() and application_name = 'novi' and state = 'idle'",
      );
      await seenEnded(idle.map((row) => row.pid));
      return lostIdle() > saidBefore;
    }, "the loss of an idle connection");
    for (let round = 0; round < 3; round++) await answers();
  });

  it("goes on when its heartbeat's and its listener's connections are ended", async () => {
    await session.query("select pg_stat_clear_snapshot()");
    const ended = await session.query(
      "select application_name as name, pg_terminate_backend(pid) from pg_stat_activity where datname = current_database() and application_name in ('novi-heartbeat', 'novi-listen')",
    );
    // The heartbeat's connection is there between beats unless the pool closed it idle.
    expect(ended.map((row) => row.name)).toContain("novi-listen");
    await server.printed(/Listening for other servers' signals stopped/);
    // Its heartbeat goes on, on a new connection: two beats, one of which began after the end.
    const beat = async () =>
      (await session.query("select seen_at::text as at from servers"))[0]?.at;
    for (let beats = 0; beats < 2; beats++) {
      const seen = await beat();
      await waitFor(async () => (await beat()) !== seen, "the server's next heartbeat");
    }
    await answers();
  });

  it("goes on while every connection it has is ended again and again under requests and syncs", async () => {
    await call("POST", `/api/v1/datasources/${sourceId}/sync`);
    const asked: Promise<{ status: number }>[] = [];
    const pids: unknown[] = [];
    const endAll = async () => {
      const ended = await session.query(
        "select pid, pg_terminate_backend(pid) from pg_stat_activity where datname = current_database() and application_name like 'novi%'",
      );
      pids.push(...ended.map((row) => row.pid));
    };
    for (let round = 0; round < 15; round++) {
      asked.push(call("GET", `/api/v1/datasources/${sourceId}`));
      asked.push(call("GET", "/api/v1/datasources"));
      await endAll();
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    // Each was answered: as it should have been, or told to try again.
    for (const answer of await Promise.all(asked)) expect([200, 503]).toContain(answer.status);
    // It goes on. Ended once more with nothing asked, so that no request on its way is the one told
    // to try again: once it has seen the last of them go, each is answered, the first too.
    await waitFor(
      async () => (await call("GET", `/api/v1/datasources/${sourceId}`)).status === 200,
      "an answer, on a connection to end",
    );
    await endAll();
    await seenEnded(pids);
    for (let round = 0; round < 3; round++) await answers();
    expect(server.output()).not.toMatch(/Unhandled|triggerUncaughtException/);
    const levels = server
      .output()
      .split("\n")
      .filter((line) => line.startsWith("{"))
      .map((line) => JSON.parse(line) as { level: string; msg: string });
    expect(levels.filter((line) => line.level === "error").map((line) => line.msg)).toEqual([]);
  });

  it("goes on when a sync's page loses its connection", async () => {
    // Work whose end the test before kept from being written down is taken up again when its lease
    // of two minutes runs out: now.
    await session.query(
      "update jobs set lease_expires_at = now() - interval '1 second' where status = 'running'",
    );
    await quiet(session);
    await session.query("begin");
    await session.query("select 1 from data_sources where id = $1 for update", [sourceId]);
    const asked = await call("POST", `/api/v1/datasources/${sourceId}/sync`);
    expect(asked.status).toBe(200);
    const page = await waitingBackend(session, "novi");
    await end(session, page);
    await session.query("rollback");
    await seenEnded([page]);
    await answers();
  });

  it.each([
    {
      reads: "whether the schema is its own",
      table: "drizzle.__drizzle_migrations",
      says: "Background work is paused.",
    },
    { reads: "what work is due", table: "jobs", says: "The job runner" },
  ])(
    "goes on when its job runner loses its connection as it reads $reads, and warns of it",
    async ({ table, says }) => {
      await quiet(session);
      const written = server.output().length;
      /** What the server has said since. */
      const said = () =>
        server
          .output()
          .slice(written)
          .split("\n")
          .filter((line) => line.startsWith("{") && line.endsWith("}"))
          .map((line) => JSON.parse(line) as { level: string; msg: string; error?: unknown });
      // Each of its polls waits for the table, and is ended there.
      await session.query("begin");
      await session.query(`lock table ${table} in access exclusive mode`);
      while (!said().some((line) => line.msg.startsWith(says))) {
        await session.query("select pg_stat_clear_snapshot()");
        await session.query(
          "select pg_terminate_backend(pid) from pg_stat_activity where datname = current_database() and application_name = 'novi' and wait_event_type = 'Lock'",
        );
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      await session.query("rollback");
      // It polls again: a sync asked for now is run to its end.
      const asked = await call("POST", `/api/v1/datasources/${sourceId}/sync`);
      expect(asked.status).toBe(200);
      await quiet(session);
      await answers();
      expect(said().filter((line) => line.level === "error")).toEqual([]);
    },
  );
});

describe.skipIf(!hasPostgres)(
  `starting while the database ends a connection ${ON_REAL_SESSIONS}`,
  () => {
    it("says the migration's connection was ended, and exits without a trace", async () => {
      const database = await freshDatabase();
      const session = await testSession(database.url);
      try {
        await session.query("select pg_advisory_lock($1)", [MIGRATION_LOCK]);
        const server = await startServer(database.url);
        const pid = await waitingBackend(session, "novi");
        await end(session, pid);
        expect(await server.exited).toBe(1);
        const lines = server
          .output()
          .split("\n")
          .filter((line) => line.startsWith("{"))
          .map((line) => JSON.parse(line) as { level: string; msg: string });
        const where = new URL(database.url);
        expect(lines.filter((line) => line.level === "error").map((line) => line.msg)).toEqual([
          `Novi could not start: bringing the database at ${where.host}${where.pathname} up to date failed: the database ended the connection (an administrator, a restart, or a failover). Start Novi again once it is up. The database was left as it was: nothing of this upgrade was kept. Fix the cause and start Novi again.`,
        ]);
        expect(server.output()).not.toMatch(/Unhandled|node:events/);
      } finally {
        await session.end();
        await database.drop();
      }
    });
  },
);
