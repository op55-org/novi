import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createServer } from "node:net";
import { fileURLToPath } from "node:url";
import { type FormValue, valueAt } from "@novi/core";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import {
  type Connection,
  collect,
  createConnectContext,
  postgresDriver,
  type StopOutcome,
} from "../src/index.ts";
import { describeConformance, type Engine } from "./support/conformance.ts";
import { startPglite } from "./support/pglite.ts";
import { TEST_RUN } from "./support/run-id.ts";

/**
 * The PostgreSQL driver against two engines, each with the fixture below:
 *
 * - PGlite, served over the wire protocol from a process of its own, so
 *   these tests run the real `pg` client path. It runs one statement at a
 *   time, has no TLS, and does not act on cancel requests, so a stopped
 *   statement is ended by destroying the connection.
 * - A real PostgreSQL server: the one started for the run
 *   (`scripts/postgres-test-server.mjs`), or the one
 *   `NOVI_TEST_POSTGRES_URL` names, in a database of this file's own, read
 *   by a role that may only read it, as `docs/running.md` asks an
 *   administrator to make. Without one, its tests are skipped and say how
 *   to get one.
 */

declare module "vitest" {
  export interface ProvidedContext {
    /**
     * The PostgreSQL server of the run (`scripts/postgres-test-server.mjs`):
     * the one `NOVI_TEST_POSTGRES_URL` names, or one started for the run;
     * or why there is none.
     */
    postgres: {
      url: string | null;
      ca: string | null;
      version: string | null;
      locale: string | null;
      reason: string | null;
    };
  }
}

const FIXTURE = `
CREATE TABLE customers (id integer PRIMARY KEY, name text NOT NULL);
COMMENT ON TABLE customers IS 'People who buy';
COMMENT ON COLUMN customers.name IS 'Full name';
CREATE TABLE orders (
  id integer PRIMARY KEY,
  customer_id integer REFERENCES customers (id),
  total numeric(12, 2),
  created_at timestamp
);
CREATE VIEW big_orders AS SELECT * FROM orders WHERE total > 100;
CREATE TABLE types_demo (
  id integer PRIMARY KEY, small_int integer, big_int bigint, ratio double precision,
  amount numeric(12, 2), wide numeric(38, 6), flag boolean, day date, local_ts timestamp,
  instant timestamptz, clock time, doc jsonb, bytes bytea, label text
);
INSERT INTO customers VALUES (1, 'Ann Okafor'), (2, 'Bo Lindqvist'), (3, 'O''Brien; DROP TABLE customers');
INSERT INTO orders VALUES
  (1, 1, 25.5, '2024-01-02 10:00:00'), (2, 1, 150, '2024-02-03 11:00:00'), (3, 2, 300.25, '2024-03-04 12:00:00');
INSERT INTO types_demo VALUES
  (1, 42, 9007199254740993, 1.25, 12345.67, 12345678901234567890.123, true, '2024-03-10',
   '2024-03-10 12:30:00', '2024-03-10 12:30:00+00', '13:45:30', '{"a": 1}', '\\x0102', 'héllo'),
  (2, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL);
`;

/** A local port with nothing listening on it. */
function closedPort(): Promise<number> {
  return new Promise((resolve) => {
    const server = createServer();
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address !== null ? address.port : 1;
      server.close(() => resolve(port));
    });
  });
}

const PASSWORD = "secret-password";

const settings = (port: number, extra: FormValue = {}) => ({
  host: "127.0.0.1",
  port,
  database: "postgres",
  user: "postgres",
  password: PASSWORD,
  tls: "disable",
  maxConnections: 1,
  ...extra,
});

/** How a fixture is reached, and how its process or database ends. */
interface Fixture {
  /** Settings that reach it, with `extra` over them. */
  settings(extra?: FormValue): FormValue;
  /** The authority that signed the server's certificate, where it offers TLS that way. */
  ca: string | null;
  stop(): Promise<void>;
}

/** The fixture on PGlite, over the wire. */
async function pgliteFixture(): Promise<Fixture> {
  const { port, child } = await startPglite(FIXTURE);
  return {
    settings: (extra) => settings(port, extra),
    ca: null,
    async stop() {
      child.kill("SIGTERM");
    },
  };
}

const provided = inject("postgres");

/**
 * The fixture in a database of its own on the PostgreSQL server of the run,
 * and a role that may only read it; both dropped by `stop`.
 */
async function serverFixture(url: string): Promise<Fixture> {
  const admin = new pg.Client({ connectionString: url });
  await admin.connect();
  // Letters and digits only; quoted as identifiers all the same.
  const suffix = `${process.pid}_${randomBytes(4).toString("hex")}`;
  const database = `novi_fixture_${suffix}`;
  const user = `novi_reader_${suffix}`;
  await admin.query(`CREATE DATABASE "${database}"`);
  await admin.query(`CREATE ROLE "${user}" LOGIN PASSWORD '${PASSWORD}'`);
  const address = new URL(url);
  address.pathname = `/${database}`;
  const owner = new pg.Client({ connectionString: address.toString() });
  await owner.connect();
  try {
    await owner.query(FIXTURE);
    // What docs/running.md asks an administrator to run.
    await owner.query(`GRANT CONNECT ON DATABASE "${database}" TO "${user}"`);
    await owner.query(`GRANT USAGE ON SCHEMA public TO "${user}"`);
    await owner.query(`GRANT SELECT ON ALL TABLES IN SCHEMA public TO "${user}"`);
  } finally {
    await owner.end();
  }
  const port = Number(address.port || 5432);
  return {
    settings: (extra) => ({
      ...settings(port, extra),
      host: address.hostname,
      database,
      user,
      ...extra,
    }),
    ca: provided.ca,
    async stop() {
      await admin.query(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`);
      await admin.query(`DROP ROLE IF EXISTS "${user}"`);
      await admin.end();
    },
  };
}

/**
 * The conformance suite on a fixture. `server` says it is a real server: it
 * confirms stops, and refuses a wrong password and a database that does not
 * exist; PGlite does neither.
 */
async function conformanceOn(fixture: Fixture, server: boolean): Promise<Engine> {
  const unused = await closedPort();
  return {
    driver: postgresDriver(),
    config: fixture.settings(),
    context: createConnectContext(),
    param: (n) => `$${n}`,
    slowQuery: "SELECT pg_sleep(2)",
    engineLimit: "SELECT setting::integer AS ms FROM pg_settings WHERE name = 'statement_timeout'",
    manyRows: (count) =>
      `SELECT g AS x, 'row ' || g AS label FROM generate_series(1, ${count}) AS g`,
    wideRows: (count, width) =>
      `SELECT g AS x, repeat('x', ${width}) AS label FROM generate_series(1, ${count}) AS g`,
    denseRows: (count) =>
      `SELECT (g % 2)::numeric(1000, 0) AS x FROM generate_series(1, ${count}) AS g`,
    schema: "public",
    comments: true,
    wideDecimals: true,
    createdAt: "local",
    stopWithinMs: 1500,
    // PGlite ignores cancel requests (see "keeps a stopped run's place" below).
    ...(server ? {} : { confirmsStops: false as const }),
    failures: [
      {
        name: "a port nothing listens on",
        config: fixture.settings({ host: "127.0.0.1", port: unused }),
        code: "datasource-unavailable",
        message: new RegExp(`127.0.0.1:${unused}`),
      },
      {
        name: "a cloud metadata address",
        config: fixture.settings({ host: "169.254.169.254", port: 5432 }),
        code: "forbidden",
        message: /link-local/,
      },
      {
        name: "a host the operator does not allow",
        config: fixture.settings(),
        context: createConnectContext({ allowedHosts: ["db.internal"] }),
        code: "forbidden",
        message: /NOVI_ALLOWED_HOSTS/,
      },
      ...(fixture.ca === null
        ? [
            {
              name: "encryption a server does not offer",
              config: fixture.settings({ tls: "require" }),
              code: "datasource-unavailable",
              message: /closed|encrypt/,
            },
          ]
        : [
            {
              name: "a certificate no authority it trusts signed",
              config: fixture.settings({ tls: "verify" }),
              code: "datasource-unavailable",
              message: /certificate/i,
            },
          ]),
      ...(server
        ? [
            {
              name: "a wrong password",
              config: fixture.settings({ password: "not-the-password" }),
              code: "datasource-unavailable",
              message: /refused the user name or password/,
            },
            {
              name: "a database that does not exist",
              config: fixture.settings({ database: "novi_no_such_database" }),
              code: "datasource-unavailable",
              message: /no database named "novi_no_such_database"/,
            },
          ]
        : []),
      {
        name: "a host name that does not exist",
        config: fixture.settings({ host: "nowhere.invalid" }),
        code: "datasource-unavailable",
        message: /could not find the host/,
      },
      {
        name: "no host",
        config: fixture.settings({ host: "" }),
        code: "invalid-request",
        message: /host/,
      },
    ],
    stop: () => fixture.stop(),
  };
}

describeConformance("PostgreSQL", async () => conformanceOn(await pgliteFixture(), false));

if (provided.url === null) {
  describe.skip(`PostgreSQL server (${provided.reason})`, () => {
    it("is skipped", () => undefined);
  });
} else {
  const url = provided.url;
  describeConformance("PostgreSQL server", async () =>
    conformanceOn(await serverFixture(url), true),
  );
}

/** Waits until `check` holds, looking every 50 ms, for at most `ms`. */
async function until(check: () => Promise<boolean>, ms = 20_000): Promise<void> {
  const ends = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > ends) throw new Error("Timed out waiting.");
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

/** What the driver does on PostgreSQL that the conformance suite does not ask of every engine. */
function describeSpecifics(name: string, open: () => Promise<Fixture>, server: boolean): void {
  describe(`${name} specifics`, { timeout: 30_000 }, () => {
    let fixture: Fixture;
    let connection: Connection;
    const limits = { maxRows: 100, maxBytes: 1_000_000, timeZone: "UTC", sourceTimeZone: "UTC" };
    const value = async (text: string) => {
      const handle = await connection.run(
        { kind: "sql", text, params: [] },
        { runId: TEST_RUN, signal: new AbortController().signal, timeoutMs: 10_000 },
      );
      const result = await collect(handle, limits);
      return valueAt(result.columns[0]?.data ?? [], 0);
    };

    beforeAll(async () => {
      fixture = await open();
      connection = await postgresDriver().connect(fixture.settings(), createConnectContext());
    }, 30_000);
    afterAll(async () => {
      await connection?.close();
      await fixture?.stop();
    });

    it("resets the session between runs", async () => {
      expect(await value("SELECT set_config('TimeZone', 'Asia/Tokyo', false)")).toBe("Asia/Tokyo");
      expect(await value("SELECT current_setting('TimeZone')")).toBe("UTC");
      expect(await value("SELECT pg_advisory_lock(42)::text")).toBe("");
      expect(await value("SELECT count(*) FROM pg_locks WHERE locktype = 'advisory'")).toBe(0);
    });

    it("runs every statement in a read-only transaction", async () => {
      expect(await value("SELECT current_setting('transaction_read_only')")).toBe("on");
      await expect(
        connection.run(
          {
            kind: "sql",
            text: "WITH gone AS (DELETE FROM orders RETURNING *) SELECT count(*) FROM gone",
            params: [],
          },
          { runId: TEST_RUN, signal: new AbortController().signal, timeoutMs: 5000 },
        ),
      ).rejects.toMatchObject({ code: "invalid-query" });
      await expect(
        connection.run(
          { kind: "sql", text: "SELECT nextval('x')", params: [] },
          { runId: TEST_RUN, signal: new AbortController().signal, timeoutMs: 5000 },
        ),
      ).rejects.toMatchObject({ code: "query-failed" });
      expect(await value("SELECT count(*) FROM orders")).toBe(3);
    });

    it("reads values in UTC with ISO dates, whatever the server's settings", async () => {
      expect(await value("SELECT current_setting('DateStyle')")).toBe("ISO, YMD");
      expect(await value("SELECT '2024-03-10 12:30:00+05'::timestamptz")).toBe(
        Date.parse("2024-03-10T07:30:00Z"),
      );
    });

    it("keeps the database's own message out of the error message, and in its details", async () => {
      const error = await connection
        .run(
          { kind: "sql", text: "SELECT missing_column FROM orders", params: [] },
          { runId: TEST_RUN, signal: new AbortController().signal, timeoutMs: 5000 },
        )
        .catch(
          (caught: unknown) =>
            caught as { code: string; message: string; details?: Record<string, unknown> },
        );
      expect(error).toMatchObject({ code: "query-failed" });
      expect((error as { message: string }).message).not.toMatch(/missing_column/);
      expect((error as { details?: Record<string, unknown> }).details).toMatchObject({
        databaseMessage: expect.stringMatching(/missing_column/),
        databaseCode: "42703",
        // Where the server says it failed: characters from 1 into the statement.
        databasePosition: 8,
        databasePositionUnit: "character",
      });
    });

    it("reads a real as the double that is exactly its value", async () => {
      // Its shortest text, 0.1, would be another number, which a filter by it would not find.
      expect(await value("SELECT CAST(0.1 AS real)")).toBe(Math.fround(0.1));
      expect(await value("SELECT CAST('3.4028234663852886e38' AS real)")).toBe(
        3.4028234663852886e38,
      );
      expect(await value("SELECT CAST(0.1 AS double precision)")).toBe(0.1);
    });

    it("takes errors from the protocol only, never from the data", async () => {
      const text = "ERROR:  Query (150) canceled on user's request (SQLSTATE 57014)";
      expect(await value(`SELECT '${text.replaceAll("'", "''")}' AS message`)).toBe(text);
    });

    it.runIf(server)("stops a statement at once, and says it ended", async () => {
      const controller = new AbortController();
      let stopped: Promise<StopOutcome> | undefined;
      const started = Date.now();
      const work = connection.run(
        { kind: "sql", text: "SELECT pg_sleep(20)", params: [] },
        {
          runId: TEST_RUN,
          signal: controller.signal,
          timeoutMs: 30_000,
          lingering: (promise) => {
            stopped = promise;
          },
        },
      );
      setTimeout(() => controller.abort(), 200);
      await expect(work).rejects.toMatchObject({ code: "query-cancelled" });
      expect(Date.now() - started).toBeLessThan(1000);
      // The server acts on the cancel request: the statement ended, and says so.
      expect(await stopped).toMatchObject({ confirmed: true });
      expect(Date.now() - started).toBeLessThan(3000);
      expect(await value("SELECT 1")).toBe(1);
    });

    it.runIf(server)(
      "ends a statement whose client died within seconds, not at its own end",
      async () => {
        // How many statements of the dead client are running, as the server lists them.
        const running = async () =>
          Number(
            await value(
              "SELECT count(*)::int FROM pg_stat_activity WHERE state = 'active' AND query LIKE 'SELECT pg_sleep(60) AS novi_dead%'",
            ),
          );
        const child = spawn(
          process.execPath,
          [fileURLToPath(new URL("./support/dead-client.ts", import.meta.url))],
          { stdio: ["pipe", "pipe", "inherit"] },
        );
        try {
          child.stdin.end(JSON.stringify(fixture.settings()));
          await new Promise<void>((resolve, reject) => {
            child.stdout.on("data", (chunk: Buffer) => {
              if (chunk.toString().includes("RUNNING")) resolve();
            });
            child.on("exit", () => reject(new Error("The client ended before its statement ran.")));
          });
          await until(async () => (await running()) === 1);
          child.kill("SIGKILL");
          const died = Date.now();
          // A minute's statement, ended once the server sees its client is gone.
          await until(async () => (await running()) === 0);
          expect(Date.now() - died).toBeLessThan(10_000);
        } finally {
          child.kill("SIGKILL");
        }
      },
    );

    it.runIf(server && provided.ca !== null)(
      "encrypts, and verifies the server against an authority",
      async () => {
        // localhost is the server's loopback address, as its certificate says.
        const loopback = createConnectContext({
          lookup: async () => [{ address: "127.0.0.1", family: 4 }],
        });
        const encrypted = async (extra: FormValue) => {
          const source = await postgresDriver().connect(fixture.settings(extra), loopback);
          try {
            const handle = await source.run(
              {
                kind: "sql",
                text: "SELECT ssl::text FROM pg_stat_ssl WHERE pid = pg_backend_pid()",
                params: [],
              },
              { runId: TEST_RUN, signal: new AbortController().signal, timeoutMs: 10_000 },
            );
            const result = await collect(handle, limits);
            return valueAt(result.columns[0]?.data ?? [], 0);
          } finally {
            await source.close();
          }
        };
        expect(await encrypted({ tls: "require" })).toBe("true");
        // The certificate names the server localhost, and 127.0.0.1.
        const verified = { tls: "verify", host: "localhost", caCertificate: provided.ca ?? "" };
        expect(await encrypted(verified)).toBe("true");
        expect(await encrypted({ ...verified, host: "127.0.0.1" })).toBe("true");
        // Another authority's certificate does not vouch for this server.
        await expect(encrypted({ ...verified, caCertificate: "" })).rejects.toMatchObject({
          code: "datasource-unavailable",
          message: expect.stringMatching(/certificate/i),
        });
      },
    );

    it.runIf(!server)("keeps a stopped run's place until its statement has ended", async () => {
      const controller = new AbortController();
      let stopped: Promise<StopOutcome> | undefined;
      const started = Date.now();
      const work = connection.run(
        { kind: "sql", text: "SELECT pg_sleep(2)", params: [] },
        {
          runId: TEST_RUN,
          signal: controller.signal,
          timeoutMs: 3000,
          lingering: (promise) => {
            stopped = promise;
          },
        },
      );
      setTimeout(() => controller.abort(), 200);
      await expect(work).rejects.toMatchObject({ code: "query-cancelled" });
      // The run ends for its caller at once.
      expect(Date.now() - started).toBeLessThan(1000);
      expect(stopped).toBeDefined();
      let settled = false;
      void stopped?.then(() => {
        settled = true;
      });
      // PGlite ignores cancel requests, so the connection is cut after the
      // grace period; nothing then says the statement ended, so the run keeps
      // its place until PostgreSQL's own limit would have ended it (the run's
      // 3 s and a margin of 2 s).
      await new Promise((resolve) => setTimeout(resolve, 2500));
      expect(settled).toBe(false);
      // Reported as what it is: not confirmed, and waited out.
      expect(await stopped).toMatchObject({ confirmed: false, reason: /time limit/ });
      expect(Date.now() - started).toBeGreaterThanOrEqual(4900);
      expect(await value("SELECT 1")).toBe(1);
    });

    it("filters introspection by schema", async () => {
      const pages = [];
      for await (const page of connection.introspect({ schemas: ["nothing_here"] }))
        pages.push(page);
      expect(pages).toEqual([]);
      const tables = [];
      for await (const page of connection.introspect({ schemas: ["public"] })) tables.push(...page);
      expect(tables.map((table) => table.name).sort()).toEqual([
        "big_orders",
        "customers",
        "orders",
        "types_demo",
      ]);
    });
  });
}

describeSpecifics("PostgreSQL", pgliteFixture, false);
if (provided.url !== null) {
  const url = provided.url;
  describeSpecifics("PostgreSQL server", () => serverFixture(url), true);
}
