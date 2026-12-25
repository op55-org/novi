import { createServer } from "node:net";
import pg from "pg";
import { redshiftDriver } from "../../src/index.ts";
import type { ConformanceDescriptor, Engine } from "../support/conformance.ts";
import { contextFor } from "../support/languages.ts";

/**
 * Redshift's part in the drivers' tests: the conformance suite on a cluster
 * `NOVI_TEST_REDSHIFT_URL` names, in a schema of this process's own. With
 * none, its cases are skipped and say so; Redshift's own tests run on a
 * stand-in (`redshift.test.ts`).
 */

/** The settings the Redshift dialect declares (`@novi/sql`'s `redshift.session`). */
export const DIALECT_SETTINGS = {
  timezone: "UTC",
  extra_float_digits: 2,
  enable_numeric_rounding: "on",
  enable_case_sensitive_identifier: "true",
};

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

export const REDSHIFT: ConformanceDescriptor = {
  id: "redshift",
  instances: [
    {
      name: "Redshift",
      start: async () => {
        const cluster = process.env.NOVI_TEST_REDSHIFT_URL;
        if (cluster === undefined || cluster === "") {
          return { lacking: "No Redshift cluster: set NOVI_TEST_REDSHIFT_URL to run it on one" };
        }
        return startCluster(cluster);
      },
    },
  ],
};

/**
 * The whole numbers from 1 to `count`, as `g`, made from the fixture's
 * `digits` table: Redshift runs `GENERATE_SERIES` on the leader node only.
 */
function numbers(count: number): string {
  const places = Math.max(1, Math.ceil(Math.log10(count + 1)));
  const tables = Array.from({ length: places }, (_, place) => `digits p${place}`).join(", ");
  const value = Array.from({ length: places }, (_, place) => `p${place}.d * ${10 ** place}`);
  return `(SELECT ${value.join(" + ")} + 1 AS g FROM ${tables}) AS numbers WHERE g <= ${count}`;
}

/**
 * The conformance fixture on a cluster, in a schema of this process's own:
 * keys are declared (Redshift does not enforce them) and `customers` is
 * sorted by `id`.
 */
async function startCluster(url: string): Promise<Engine> {
  const target = new URL(url);
  const schema = `novi_conformance_${process.pid}`;
  const admin = new pg.Client({ connectionString: url });
  await admin.connect();
  const fixture = `
DROP SCHEMA IF EXISTS ${schema} CASCADE;
CREATE SCHEMA ${schema};
SET search_path TO ${schema};
CREATE TABLE customers (id integer NOT NULL, name varchar(256) NOT NULL, PRIMARY KEY (id)) SORTKEY (id);
COMMENT ON TABLE customers IS 'People who buy';
COMMENT ON COLUMN customers.name IS 'Full name';
CREATE TABLE orders (
  id integer NOT NULL PRIMARY KEY,
  customer_id integer REFERENCES customers (id),
  total numeric(12, 2),
  created_at timestamp
);
CREATE VIEW big_orders AS SELECT * FROM orders WHERE total > 100;
CREATE TABLE branches (
  region integer NOT NULL, number integer NOT NULL, PRIMARY KEY (region, number)
);
CREATE TABLE visits (
  id integer NOT NULL PRIMARY KEY, region integer, branch integer,
  FOREIGN KEY (region, branch) REFERENCES branches (region, number)
);
CREATE TABLE types_demo (
  id integer, small_int integer, big_int bigint, ratio double precision,
  amount numeric(12, 2), wide numeric(38, 6), flag boolean, day date, local_ts timestamp,
  instant timestamptz, clock time, doc super, bytes varbyte(16), label varchar(64)
);
CREATE TABLE digits (d integer);
INSERT INTO digits VALUES (0), (1), (2), (3), (4), (5), (6), (7), (8), (9);
INSERT INTO customers VALUES (1, 'Ann Okafor'), (2, 'Bo Lindqvist'), (3, 'O''Brien; DROP TABLE customers');
INSERT INTO orders VALUES
  (1, 1, 25.5, '2024-01-02 10:00:00'), (2, 1, 150, '2024-02-03 11:00:00'), (3, 2, 300.25, '2024-03-04 12:00:00');
INSERT INTO types_demo VALUES
  (1, 42, 9007199254740993, 1.25, 12345.67, 12345678901234567890.123, true, '2024-03-10',
   '2024-03-10 12:30:00', '2024-03-10 12:30:00+00', '13:45:30', JSON_PARSE('{"a": 1}'), FROM_HEX('0102'), 'héllo'),
  (2, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL);
`;
  await admin.query(fixture);
  const unused = await closedPort();
  const config = {
    host: target.hostname,
    port: Number(target.port || 5439),
    database: target.pathname.replace(/^\//, ""),
    user: decodeURIComponent(target.username),
    password: decodeURIComponent(target.password),
    tls: "verify",
    maxConnections: 1,
  };
  // The fixture's schema first, so its tables are found by their names alone.
  const context = contextFor("redshift", {
    session: { settings: { ...DIALECT_SETTINGS, search_path: schema } },
  });
  // Eight digits a row: 10^9 rows to count, which takes a cluster several seconds.
  const nine = Array.from({ length: 9 }, (_, index) => `digits d${index}`).join(", ");
  return {
    driver: redshiftDriver(),
    config,
    context,
    param: (n) => `$${n}`,
    slowQuery: `SELECT COUNT(*) FROM ${nine}`,
    engineLimit:
      "SELECT CAST(setting AS integer) AS ms FROM pg_settings WHERE name = 'statement_timeout'",
    manyRows: (count) =>
      `SELECT g AS x, 'row ' || CAST(g AS VARCHAR(20)) AS label FROM ${numbers(count)} ORDER BY g`,
    wideRows: (count, width) =>
      `SELECT g AS x, REPEAT('x', ${width}) AS label FROM ${numbers(count)} ORDER BY g`,
    unevenRows: (count, most) =>
      `SELECT g AS x, REPEAT('x', (g * 7919) % ${most}) AS label FROM ${numbers(count)} ORDER BY g`,
    denseRows: (count) => `SELECT CAST(g % 2 AS DECIMAL(38, 0)) AS x FROM ${numbers(count)}`,
    schema,
    comments: true,
    wideDecimals: true,
    timeBounds: [
      ["SELECT DATE '0001-12-31 BC'", Date.parse("0000-12-31")],
      ["SELECT TIMESTAMP '0001-12-31 09:01:00 BC'", -62135650740000],
      ["SELECT TIMESTAMPTZ '0001-01-01 00:00:00+01'", -62135600400000],
      ["SELECT TIMESTAMP '10000-01-01 00:00:00'", Date.parse("+010000-01-01")],
      ["SELECT TIME '00:00:00'", "00:00:00"],
      ["SELECT TIME '24:00:00'", "24:00:00"],
      ["SELECT DATE '4713-01-01 BC'", Date.parse("-004712-01-01")],
      ["SELECT DATE '294276-12-31'", null],
      ["SELECT TIMESTAMP '294276-12-31 23:59:59.999999'", null],
    ],
    createdAt: "local",
    declaresKeys: true,
    stopWithinMs: 3000,
    rowPastRoom: "engine",
    confirmsStops: true,
    running: {
      lacking:
        "No reader of a cluster's running statements is written: none could be checked against a cluster here",
    },
    // Reads the digits, then divides by zero at 500.
    failsAfterReading:
      "SELECT 1 / (a.d * 100 + b.d * 10 + c.d - 500) AS x FROM digits a, digits b, digits c",
    failures: [
      {
        name: "a port nothing listens on",
        config: { ...config, host: "127.0.0.1", port: unused, tls: "disable" },
        context: contextFor("redshift", { session: { settings: DIALECT_SETTINGS } }),
        code: "datasource-unavailable",
        message: new RegExp(`127.0.0.1:${unused}`),
      },
      {
        name: "a cloud metadata address",
        config: { ...config, host: "169.254.169.254" },
        code: "forbidden",
        message: /link-local/,
      },
      {
        name: "a host the operator does not allow",
        config,
        context: contextFor("redshift", { allowedHosts: ["db.internal"] }),
        code: "forbidden",
        message: /NOVI_ALLOWED_HOSTS/,
      },
      {
        name: "a wrong password",
        config: { ...config, password: "not-the-password" },
        code: "datasource-unavailable",
        message: /user name or password/,
      },
      {
        name: "no host",
        config: { ...config, host: "" },
        code: "invalid-request",
        message: /host/,
      },
    ],
    stop: async () => {
      await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await admin.end();
    },
  };
}
