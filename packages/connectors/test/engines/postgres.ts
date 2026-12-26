import { randomBytes } from "node:crypto";
import { createServer } from "node:net";
import type { FormValue } from "@novi/core";
import pg from "pg";
import { inject } from "vitest";
import { postgresDriver, runLabel } from "../../src/index.ts";
import type { ConformanceDescriptor, Engine, Lacking } from "../support/conformance.ts";
import { contextFor } from "../support/languages.ts";
import { localhostLookup } from "../support/loopback.ts";
import { startPglite } from "../support/pglite.ts";

/**
 * PostgreSQL's part in the drivers' tests, on two engines, each with the
 * fixture below: PGlite, served over the wire protocol from a process of
 * its own, so the tests run the real `pg` client path; and a real
 * PostgreSQL server, the one started for the run
 * (`scripts/postgres-test-server.mjs`) or the one `NOVI_TEST_POSTGRES_URL`
 * names, in a database of its own, read by a role that may only read it.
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
CREATE TABLE branches (region integer NOT NULL, number integer NOT NULL, PRIMARY KEY (region, number));
CREATE TABLE visits (
  id integer PRIMARY KEY, region integer, branch integer,
  FOREIGN KEY (region, branch) REFERENCES branches (region, number)
);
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

/** The password of every reader the tests make. */
export const PASSWORD = "secret-password";

/** Settings that reach the server on `port`, with `extra` over them. */
export const settings = (port: number, extra: FormValue = {}) => ({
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
export interface Fixture {
  /** Settings that reach it, with `extra` over them. */
  settings(extra?: FormValue): FormValue;
  /** The authority that signed the server's certificate, where it offers TLS that way. */
  ca: string | null;
  /** How many statements of a run are active, as the engine lists them; or why it cannot be asked. */
  running: ((runId: string) => Promise<number | null>) | Lacking;
  stop(): Promise<void>;
}

/** The fixture on PGlite, over the wire. */
export async function pgliteFixture(): Promise<Fixture> {
  const { port, child } = await startPglite(FIXTURE);
  return {
    settings: (extra) => settings(port, extra),
    ca: null,
    running: {
      lacking:
        "PGlite answers one statement at a time: nothing can ask it what runs while one runs",
    },
    async stop() {
      child.kill("SIGTERM");
    },
  };
}

/** The PostgreSQL server of the run, or why there is none. */
export const provided = inject("postgres");

/**
 * The fixture in a database of its own on the PostgreSQL server of the run,
 * and a role that may only read it; both dropped by `stop`.
 */
export async function serverFixture(url: string): Promise<Fixture> {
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
    // The driver names each run in `application_name` (`runLabel`).
    async running(runId) {
      const found = await admin.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM pg_stat_activity WHERE application_name = $1 AND state = 'active'",
        [runLabel(runId)],
      );
      const n = found.rows[0]?.n ?? 0;
      return n === 0 ? null : n;
    },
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
 * exist; PGlite does neither. `ca` is the authority to verify the server
 * against, for a suite that runs encrypted: what the driver reads then is what
 * the encryption hands it, which is where its row gate has to count.
 */
export async function conformanceOn(
  fixture: Fixture,
  server: boolean,
  ca: string | null = null,
): Promise<Engine> {
  const unused = await closedPort();
  return {
    driver: postgresDriver(),
    // The certificate names the server localhost.
    config:
      ca === null
        ? fixture.settings()
        : fixture.settings({ tls: "verify", host: "localhost", caCertificate: ca }),
    context:
      ca === null ? contextFor("postgres") : contextFor("postgres", { lookup: localhostLookup }),
    param: (n) => `$${n}`,
    slowQuery: "SELECT pg_sleep(2)",
    engineLimit: "SELECT setting::integer AS ms FROM pg_settings WHERE name = 'statement_timeout'",
    // In the select list, the series streams: in FROM, it is made whole before its first row.
    manyRows: (count) =>
      `SELECT g AS x, 'row ' || g AS label FROM (SELECT generate_series(1, ${count}) AS g) AS s`,
    wideRows: (count, width) =>
      `SELECT g AS x, repeat('x', ${width}) AS label FROM generate_series(1, ${count}) AS g`,
    unevenRows: (count, most) =>
      `SELECT g AS x, repeat('x', (g * 7919) % ${most}) AS label FROM generate_series(1, ${count}) AS g`,
    denseRows: (count) =>
      `SELECT (g % 2)::numeric(1000, 0) AS x FROM generate_series(1, ${count}) AS g`,
    schema: "public",
    comments: true,
    wideDecimals: true,
    timeBounds: [
      ["SELECT DATE '0001-12-31 BC'", Date.parse("0000-12-31")],
      ["SELECT TIMESTAMP '0001-12-31 09:01:00 BC'", -62135650740000],
      ["SELECT TIMESTAMPTZ '0001-01-01 00:00:00+01'", -62135600400000],
      ["SELECT TIMESTAMP '10000-01-01 00:00:00'", Date.parse("+010000-01-01")],
      ["SELECT TIME '00:00:00'", "00:00:00"],
      ["SELECT TIME '24:00:00'", "24:00:00"],
      ["SELECT TIMETZ '00:00:00+14:59'", "00:00:00+14:59"],
      ["SELECT TIMETZ '24:00:00+00'", "24:00:00+00"],
      ["SELECT DATE '275760-09-13'", 8.64e15],
      ["SELECT TIMESTAMPTZ '275760-09-13 00:00:00+00'", 8.64e15],
      ...["DATE", "TIMESTAMP", "TIMESTAMPTZ"].flatMap((type) =>
        ["infinity", "-infinity"].map(
          (value) => [`SELECT ${type} '${value}'`, null] as [string, null],
        ),
      ),
      ["SELECT DATE '4714-11-24 BC'", Date.parse("-004713-11-24")],
      ["SELECT DATE '5874897-12-31'", null],
      ["SELECT TIMESTAMP '4714-11-24 00:00:00 BC'", Date.parse("-004713-11-24")],
      ["SELECT TIMESTAMP '294276-12-31 23:59:59.999999'", null],
      ["SELECT TIMESTAMPTZ '4714-11-24 00:00:00+00 BC'", Date.parse("-004713-11-24")],
      ["SELECT TIMESTAMPTZ '294276-12-31 23:59:59.999999+00'", null],
    ],
    createdAt: "local",
    stopWithinMs: 1500,
    rowPastRoom: "engine",
    confirmsStops: server
      ? true
      : {
          lacking:
            'PGlite ignores cancel requests: its stops are waited out to its own time limit (postgres.test.ts, "keeps a stopped run\'s place")',
        },
    running: fixture.running,
    failsAfterReading: { lacking: "PostgreSQL does not say what a statement read" },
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
        context: contextFor("postgres", { allowedHosts: ["db.internal"] }),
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

export const POSTGRES: ConformanceDescriptor = {
  id: "postgres",
  instances: [
    { name: "PostgreSQL", start: async () => conformanceOn(await pgliteFixture(), false) },
    {
      name: "PostgreSQL server",
      start: async () => {
        if (provided.url === null) return { lacking: provided.reason ?? "No PostgreSQL server." };
        return conformanceOn(await serverFixture(provided.url), true);
      },
    },
    {
      name: "PostgreSQL server over TLS",
      start: async () => {
        if (provided.url === null) return { lacking: provided.reason ?? "No PostgreSQL server." };
        if (provided.ca === null) return { lacking: "The PostgreSQL server here offers no TLS." };
        return conformanceOn(await serverFixture(provided.url), true, provided.ca);
      },
    },
  ],
};
