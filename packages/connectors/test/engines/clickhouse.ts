import { inject } from "vitest";
import { clickhouseDriver, runLabel } from "../../src/index.ts";
import type { ConformanceDescriptor, Engine, Lacking } from "../support/conformance.ts";
import { contextFor } from "../support/languages.ts";

/**
 * ClickHouse's part in the drivers' tests: the server started for the run
 * from NOVI_TEST_CLICKHOUSE (`scripts/clickhouse-test-server.mjs`), a
 * database and a reader of its own for each part of the tests.
 */

declare module "vitest" {
  export interface ProvidedContext {
    clickhouse: { url: string | null; reason: string | null };
  }
}

/** The ClickHouse server of the run, or why there is none. */
export const server = inject("clickhouse");
/** The password of every reader the tests make. */
export const PASSWORD = "secret-password";

/** Runs a statement as the server's administrator, apart from the driver. */
export async function admin(text: string): Promise<string> {
  const response = await fetch(`${server.url}/?session_timezone=UTC`, {
    method: "POST",
    body: text,
  });
  const output = await response.text();
  if (!response.ok) throw new Error(output);
  return output;
}

/** A database and a reader of its own for one part of the tests; dropped by `drop`. */
export async function fixture(
  name: string,
): Promise<{ database: string; user: string; drop(): Promise<void> }> {
  const database = `novi_${name}_${process.pid}`;
  const user = `novi_reader_${name}_${process.pid}`;
  const q = (identifier: string) => `\`${identifier}\``;
  await admin(`DROP DATABASE IF EXISTS ${q(database)}`);
  await admin(`CREATE DATABASE ${q(database)}`);
  for (const statement of [
    `CREATE TABLE ${q(database)}.customers (id Int32, name String COMMENT 'Full name')
       ENGINE = MergeTree ORDER BY id COMMENT 'People who buy'`,
    `CREATE TABLE ${q(database)}.orders (id Int32, customer_id Nullable(Int32),
       total Nullable(Decimal(12, 2)), created_at Nullable(DateTime))
       ENGINE = MergeTree PARTITION BY toYYYYMM(created_at) ORDER BY id
       SETTINGS allow_nullable_key = 1`,
    `CREATE VIEW ${q(database)}.big_orders AS SELECT * FROM ${q(database)}.orders WHERE total > 100`,
    `CREATE TABLE ${q(database)}.types_demo (id Int32, small_int Nullable(Int32),
       big_int Nullable(Int64), ratio Nullable(Float64), amount Nullable(Decimal(12, 2)),
       wide Nullable(Decimal(38, 6)), flag Nullable(Bool), day Nullable(Date),
       local_ts Nullable(DateTime64(3, 'UTC')), instant Nullable(DateTime64(3, 'UTC')),
       clock Nullable(String), doc Nullable(String), label Nullable(String))
       ENGINE = MergeTree ORDER BY id`,
    `INSERT INTO ${q(database)}.customers VALUES
       (1, 'Ann Okafor'), (2, 'Bo Lindqvist'), (3, 'O''Brien; DROP TABLE customers')`,
    `INSERT INTO ${q(database)}.orders VALUES
       (1, 1, 25.5, '2024-01-02 10:00:00'), (2, 1, 150, '2024-02-03 11:00:00'),
       (3, 2, 300.25, '2024-03-04 12:00:00')`,
    `INSERT INTO ${q(database)}.types_demo VALUES
       (1, 42, 9007199254740993, 1.25, 12345.67, '12345678901234567890.123', true, '2024-03-10',
        '2024-03-10 12:30:00', '2024-03-10 12:30:00', '13:45:30', '{"a": 1}', 'héllo'),
       (2, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL)`,
    `DROP USER IF EXISTS ${q(user)}`,
    `CREATE USER ${q(user)} IDENTIFIED WITH plaintext_password BY '${PASSWORD}'`,
    `GRANT SELECT ON ${q(database)}.* TO ${q(user)}`,
    // What running.md suggests: the query log, its own statements only.
    `GRANT SELECT ON system.query_log TO ${q(user)}`,
    `CREATE ROW POLICY OR REPLACE ${q(`${user}_own`)} ON system.query_log FOR SELECT USING user = currentUser() TO ${q(user)}`,
  ]) {
    await admin(statement);
  }
  return {
    database,
    user,
    async drop() {
      await admin(`DROP DATABASE IF EXISTS ${q(database)}`);
      await admin(`DROP ROW POLICY IF EXISTS ${q(`${user}_own`)} ON system.query_log`);
      await admin(`DROP USER IF EXISTS ${q(user)}`);
    },
  };
}

/** The server's port. */
export const port = (): number => Number(new URL(server.url ?? "http://127.0.0.1:1").port);

/** Settings that reach `database` as `user`, with `extra` over them. */
export const settings = (database: string, user: string, extra: Record<string, unknown> = {}) => ({
  host: "127.0.0.1",
  port: port(),
  database,
  user,
  password: PASSWORD,
  tls: "disable",
  maxConnections: 1,
  ...extra,
});

/** The ClickHouse type of a parameter of `kind`, as the dialect writes it. */
export const TYPES: Record<string, string> = {
  text: "String",
  integer: "Int64",
  number: "Float64",
  boolean: "Bool",
};

export const CLICKHOUSE: ConformanceDescriptor = {
  id: "clickhouse",
  instances: [{ name: "ClickHouse", start }],
};

/** The fixture in a database of its own, and a reader that may only read it. */
async function start(): Promise<Engine | Lacking> {
  if (server.url === null) return { lacking: server.reason ?? "No ClickHouse server." };
  const { database, user, drop } = await fixture("conformance");
  // A user whose profile is read-only at level 1, which forbids every setting.
  const locked = `novi_locked_${process.pid}`;
  await admin(`DROP USER IF EXISTS \`${locked}\``);
  await admin(
    `CREATE USER \`${locked}\` IDENTIFIED WITH plaintext_password BY '${PASSWORD}' SETTINGS readonly = 1`,
  );
  await admin(`GRANT SELECT ON \`${database}\`.* TO \`${locked}\``);
  return {
    driver: clickhouseDriver(),
    config: settings(database, user),
    context: contextFor("clickhouse"),
    param: (n, kind) => `{p${n}:${TYPES[kind] ?? "String"}}`,
    // Reads numbers all along, for many seconds, and returns one row at the end.
    slowQuery: "SELECT sum(sipHash64(number)) FROM numbers(5000000000)",
    engineLimit: "SELECT getSetting('max_execution_time') * 1000 AS ms",
    manyRows: (count) =>
      `SELECT number + 1 AS x, concat('row ', toString(number + 1)) AS label FROM numbers(${count})`,
    // `repeat` makes at most a million copies: long text is made of kilobytes.
    wideRows: (count, width) =>
      `SELECT number + 1 AS x, concat(repeat(repeat('x', 1024), ${Math.floor(width / 1024)}), repeat('x', ${width % 1024})) AS label FROM numbers(${count})`,
    unevenRows: (count, most) =>
      `SELECT number + 1 AS x, repeat('x', toUInt64(((number + 1) * 7919) % ${most})) AS label FROM numbers(${count})`,
    // 33 bytes to ClickHouse (a 256-bit number and its null flag), 4 to Novi ("0",).
    denseRows: (count) => `SELECT toNullable(toUInt256(number % 2)) AS x FROM numbers(${count})`,
    schema: database,
    comments: true,
    wideDecimals: true,
    timeBounds: [
      ["SELECT toDate(0)", 0],
      ["SELECT toDate(65535)", 65535 * 86400000],
      ["SELECT toDate32('1900-01-01')", Date.parse("1900-01-01")],
      ["SELECT toDate32('2299-12-31')", Date.parse("2299-12-31")],
      ["SELECT toDateTime(0,'UTC')", 0],
      ["SELECT toDateTime(4294967295,'UTC')", 4294967295000],
      ["SELECT toDateTime64('1900-01-01 00:00:00',3,'UTC')", Date.parse("1900-01-01")],
      [
        "SELECT toDateTime64('2299-12-31 23:59:59.999',3,'UTC')",
        Date.parse("2299-12-31T23:59:59.999Z"),
      ],
    ],
    createdAt: "instant",
    lacks: {
      bytes: "ClickHouse has no binary type",
      clock: "ClickHouse's Time is not yet on by default",
    },
    rowPastRoom: "engine",
    confirmsStops: true,
    stopWithinMs: 3000,
    // Fails in the block that holds 300,000, after reading those before it.
    failsAfterReading:
      "SELECT number AS x, throwIf(number = 300000, 'Stopped on purpose') AS failed FROM numbers(1000000)",
    running: async (runId) => {
      const output = await admin(
        `SELECT read_rows FROM system.processes WHERE startsWith(query_id, '${runLabel(runId)}') FORMAT TSV`,
      );
      return output.trim() === "" ? null : Number(output.trim());
    },
    failures: [
      {
        name: "a port nothing listens on",
        config: settings(database, user, { port: 1 }),
        code: "datasource-unavailable",
        message: /127\.0\.0\.1:1\b/,
      },
      {
        name: "a cloud metadata address",
        config: settings(database, user, { host: "169.254.169.254" }),
        code: "forbidden",
        message: /link-local/,
      },
      {
        name: "a host the operator does not allow",
        config: settings(database, user),
        context: contextFor("clickhouse", { allowedHosts: ["db.internal"] }),
        code: "forbidden",
        message: /NOVI_ALLOWED_HOSTS/,
      },
      {
        name: "a wrong password",
        config: settings(database, user, { password: "not-the-password" }),
        code: "datasource-unavailable",
        message: /refused the user name or password/,
      },
      {
        name: "encryption a server does not offer",
        config: settings(database, user, { tls: "require" }),
        code: "datasource-unavailable",
        message: /TLS|closed/,
      },
      {
        name: "a profile that forbids the settings Novi sends",
        config: settings(database, locked),
        code: "datasource-unavailable",
        message: /readonly = 2/,
      },
      {
        name: "a database that is not there",
        config: settings("nowhere", user),
        code: "datasource-unavailable",
        message: /no database named "nowhere"/,
      },
      {
        name: "no host",
        config: settings(database, user, { host: "" }),
        code: "invalid-request",
        message: /host/,
      },
    ],
    stop: async () => {
      await drop();
      await admin(`DROP USER IF EXISTS \`${locked}\``);
    },
  };
}
