import { type ChildProcess, spawn } from "node:child_process";
import { createServer } from "node:net";
import { fileURLToPath } from "node:url";
import { valueAt } from "@novi/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  type Connection,
  collect,
  createConnectContext,
  postgresDriver,
  type StopOutcome,
} from "../src/index.ts";
import { describeConformance, type Engine } from "./support/conformance.ts";
import { TEST_RUN } from "./support/run-id.ts";

/**
 * The PostgreSQL driver against PGlite, served over the wire protocol from a
 * process of its own, so these tests run the real `pg` client path. PGlite
 * runs one statement at a time, has no TLS, and does not act on cancel
 * requests, so a stopped statement is ended by destroying the connection.
 */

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

const helper = fileURLToPath(new URL("./support/pglite-server.ts", import.meta.url));

/** Starts PGlite's server with `fixture` loaded; resolves with its port and the process. */
function startPglite(fixture: string): Promise<{ port: number; child: ChildProcess }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--no-warnings", helper, fixture], {
      stdio: ["ignore", "pipe", "inherit"],
    });
    let output = "";
    child.stdout?.on("data", (chunk: Buffer) => {
      output += chunk.toString();
      const line = output.split("\n")[0];
      if (output.includes("\n") && line !== undefined) {
        resolve({ port: (JSON.parse(line) as { port: number }).port, child });
      }
    });
    child.on("error", reject);
    child.on("exit", (code) => reject(new Error(`PGlite exited with ${code}`)));
  });
}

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

const settings = (port: number) => ({
  host: "127.0.0.1",
  port,
  database: "postgres",
  user: "postgres",
  password: "secret-password",
  tls: "disable",
  maxConnections: 1,
});

describeConformance("PostgreSQL", async (): Promise<Engine> => {
  const { port, child } = await startPglite(FIXTURE);
  const unused = await closedPort();
  return {
    driver: postgresDriver(),
    config: settings(port),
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
    confirmsStops: false,
    failures: [
      {
        name: "a port nothing listens on",
        config: settings(unused),
        code: "datasource-unavailable",
        message: new RegExp(`127.0.0.1:${unused}`),
      },
      {
        name: "a cloud metadata address",
        config: { ...settings(5432), host: "169.254.169.254" },
        code: "forbidden",
        message: /link-local/,
      },
      {
        name: "a host the operator does not allow",
        config: settings(port),
        context: createConnectContext({ allowedHosts: ["db.internal"] }),
        code: "forbidden",
        message: /NOVI_ALLOWED_HOSTS/,
      },
      {
        name: "encryption a server does not offer",
        config: { ...settings(port), tls: "require" },
        code: "datasource-unavailable",
        message: /closed|encrypt/,
      },
      {
        name: "a host name that does not exist",
        config: { ...settings(port), host: "nowhere.invalid" },
        code: "datasource-unavailable",
        message: /could not find the host/,
      },
      {
        name: "no host",
        config: { ...settings(port), host: "" },
        code: "invalid-request",
        message: /host/,
      },
    ],
    stop: async () => {
      child.kill("SIGTERM");
    },
  };
});

describe("PostgreSQL specifics", { timeout: 30_000 }, () => {
  let child: ChildProcess;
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
    const started = await startPglite(FIXTURE);
    child = started.child;
    connection = await postgresDriver().connect(settings(started.port), createConnectContext());
  }, 30_000);
  afterAll(async () => {
    await connection?.close();
    child?.kill("SIGTERM");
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
    });
  });

  it("takes errors from the protocol only, never from the data", async () => {
    const text = "ERROR:  Query (150) canceled on user's request (SQLSTATE 57014)";
    expect(await value(`SELECT '${text.replaceAll("'", "''")}' AS message`)).toBe(text);
  });

  it("keeps a stopped run's place until its statement has ended", async () => {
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
    for await (const page of connection.introspect({ schemas: ["nothing_here"] })) pages.push(page);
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
