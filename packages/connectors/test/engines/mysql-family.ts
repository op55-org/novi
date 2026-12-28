import type { FormValue, SessionNeeds } from "@novi/core";
import mysql from "mysql2/promise";
import { inject } from "vitest";
import { GATE_SQL_MODE } from "../../src/drivers/mysql-family/driver.ts";
import { type Driver, mariadbDriver, mysqlDriver, runLabel } from "../../src/index.ts";
import type { Engine, Lacking } from "../support/conformance.ts";
import { contextFor } from "../support/languages.ts";
import { localhostLookup } from "../support/loopback.ts";

/**
 * The MySQL family's part in the drivers' tests: the MariaDB server started
 * for the run (`scripts/mariadb-test-server.mjs`) with its own zone New
 * York, so that nothing may depend on it, and a MySQL server where
 * NOVI_TEST_MYSQL_URL names one; a database and a reader of its own for
 * each part of the tests. MariaDB's and MySQL's files (`mariadb.ts`,
 * `mysql.ts`) register each.
 */

declare module "vitest" {
  export interface ProvidedContext {
    mariadb: {
      server: {
        host: string;
        port: number;
        user: string;
        password: string;
        ca: string | null;
      } | null;
      reason: string | null;
    };
  }
}

/** The password of every reader the tests make. */
export const PASSWORD = "secret-password";

/** A server of the family the tests reach, and how the product differs. */
export interface Target {
  /** The engine's id, as the server registers it. */
  id: "mariadb" | "mysql";
  name: "MariaDB" | "MySQL";
  driver: () => Driver;
  /** The other product's driver, which must refuse this server. */
  other: () => Driver;
  admin: mysql.ConnectionOptions;
  host: string;
  port: number;
  /** The choice of encryption the tests connect with, unless they say. */
  tls: "disable" | "require";
  /** The authority that signed the server's certificate, where it offers TLS that way. */
  ca: string | null;
  /** What the product's dialect asks of each session (`Dialect.session`). */
  session: SessionNeeds;
  /** One statement that returns `count` rows of `(number, text of width characters)`. */
  rows(count: number, width: number | null): string;
  /** The statement's own time limit in milliseconds. */
  limit: string;
}

/** The MariaDB server of the run, or why there is none. */
export function mariadbTarget(): Target | string {
  const provided = inject("mariadb");
  const server = provided.server;
  if (server === null) return provided.reason ?? "No MariaDB server.";
  return {
    id: "mariadb",
    name: "MariaDB",
    driver: mariadbDriver,
    other: mysqlDriver,
    admin: { host: server.host, port: server.port, user: server.user, password: server.password },
    host: server.host,
    port: server.port,
    tls: "disable",
    ca: server.ca,
    session: {
      settings: {
        time_zone: "+00:00",
        sql_mode: GATE_SQL_MODE,
        collation_connection: "utf8mb4_nopad_bin",
      },
    },
    // The sequence engine's tables: every whole number from 1 to `count`.
    rows: (count, width) =>
      `SELECT seq AS x, ${width === null ? "CONCAT('row ', seq)" : `REPEAT('x', ${width})`} AS label FROM seq_1_to_${count}`,
    limit: "SELECT @@max_statement_time * 1000 AS ms",
  };
}

/** The MySQL server `NOVI_TEST_MYSQL_URL` names, or why there is none. */
export function mysqlTarget(): Target | string {
  const url = process.env.NOVI_TEST_MYSQL_URL;
  if (url === undefined || url === "") {
    return "MySQL tests skipped: set NOVI_TEST_MYSQL_URL to an administrator's address (mysql://user:password@host:port) on MySQL 8.0.28 or later; docs/running.md says how.";
  }
  const parsed = new URL(url);
  return {
    id: "mysql",
    name: "MySQL",
    driver: mysqlDriver,
    other: mariadbDriver,
    admin: { uri: url },
    host: parsed.hostname,
    port: Number(parsed.port || 3306),
    // Its accounts' passwords are sent over TLS alone, with the certificate it made itself.
    tls: "require",
    ca: null,
    session: {
      settings: {
        time_zone: "+00:00",
        sql_mode: GATE_SQL_MODE,
        collation_connection: "utf8mb4_0900_bin",
      },
    },
    // The numbers of as many digits as `count` needs, from a table of digits, in order: the
    // first place outermost, and no join that reads its rows in blocks.
    rows: (count, width) => {
      const places = Array.from({ length: String(count - 1).length }, (_, place) => place);
      const n = `(1 + ${places.map((place) => `${10 ** place} * d${place}.d`).join(" + ")})`;
      return `SELECT /*+ NO_BNL() */ ${n} AS x, ${width === null ? `CONCAT('row ', ${n})` : `REPEAT('x', ${width})`} AS label FROM ${places
        .map((place) => `digits AS d${place}`)
        .reverse()
        .join(" STRAIGHT_JOIN ")} WHERE ${n} <= ${count}`;
    },
    limit: "SELECT @@max_execution_time AS ms",
  };
}

/** Runs statements as the server's administrator, apart from the driver. */
export async function administer(target: Target): Promise<mysql.Connection> {
  const connection = await mysql.createConnection({
    ...target.admin,
    multipleStatements: false,
    dateStrings: true,
    supportBigNumbers: true,
    bigNumberStrings: true,
  });
  await connection.query("SET time_zone = '+00:00'");
  return connection;
}

/** A database and a reader of its own for one part of the tests; dropped by `drop`. */
export async function fixture(
  target: Target,
  name: string,
  statements: (q: (identifier: string) => string) => string[] = () => [],
): Promise<{
  database: string;
  user: string;
  admin: mysql.Connection;
  drop(): Promise<void>;
}> {
  const admin = await administer(target);
  const database = `novi_${name}_${process.pid}`;
  const user = `novi_reader_${name}_${process.pid}`;
  const q = (identifier: string) => `\`${identifier}\``;
  const reader = `'${user}'@'%'`;
  await admin.query(`DROP DATABASE IF EXISTS ${q(database)}`);
  await admin.query(`CREATE DATABASE ${q(database)} CHARACTER SET utf8mb4`);
  await admin.query(`DROP USER IF EXISTS ${reader}`);
  // What docs/running.md asks an administrator to run.
  await admin.query(`CREATE USER ${reader} IDENTIFIED BY '${PASSWORD}'`);
  await admin.query(`GRANT SELECT ON ${q(database)}.* TO ${reader}`);
  await admin.query(`USE ${q(database)}`);
  for (const statement of statements(q)) await admin.query(statement);
  return {
    database,
    user,
    admin,
    async drop() {
      await admin.query(`DROP DATABASE IF EXISTS ${q(database)}`);
      await admin.query(`DROP USER IF EXISTS ${reader}`);
      await admin.end();
    },
  };
}

/** The fixture of the conformance suite (`support/conformance.ts`), in the family's SQL. */
export const CONFORMANCE = (): string[] => [
  `CREATE TABLE customers (id INT PRIMARY KEY, name VARCHAR(100) NOT NULL COMMENT 'Full name')
     COMMENT 'People who buy'`,
  `CREATE TABLE orders (id INT PRIMARY KEY, customer_id INT, total DECIMAL(12, 2),
     created_at DATETIME, FOREIGN KEY (customer_id) REFERENCES customers (id))`,
  "CREATE VIEW big_orders AS SELECT * FROM orders WHERE total > 100",
  `CREATE TABLE branches (region INT NOT NULL, number INT NOT NULL, PRIMARY KEY (region, number))`,
  `CREATE TABLE visits (id INT PRIMARY KEY, region INT, branch INT,
     FOREIGN KEY (region, branch) REFERENCES branches (region, number))`,
  `CREATE TABLE types_demo (id INT PRIMARY KEY, small_int INT, big_int BIGINT, ratio DOUBLE,
     amount DECIMAL(12, 2), wide DECIMAL(38, 6), flag BOOLEAN, day DATE, local_ts DATETIME,
     instant TIMESTAMP NULL, clock TIME, bytes VARBINARY(10), doc JSON, label VARCHAR(50))`,
  "CREATE TABLE digits (d INT PRIMARY KEY)",
  "INSERT INTO digits VALUES (0), (1), (2), (3), (4), (5), (6), (7), (8), (9)",
  `INSERT INTO customers VALUES
     (1, 'Ann Okafor'), (2, 'Bo Lindqvist'), (3, 'O''Brien; DROP TABLE customers')`,
  `INSERT INTO orders VALUES
     (1, 1, 25.5, '2024-01-02 10:00:00'), (2, 1, 150, '2024-02-03 11:00:00'),
     (3, 2, 300.25, '2024-03-04 12:00:00')`,
  `INSERT INTO types_demo VALUES
     (1, 42, 9007199254740993, 1.25, 12345.67, '12345678901234567890.123', TRUE, '2024-03-10',
      '2024-03-10 12:30:00', '2024-03-10 12:30:00', '13:45:30', X'0102', '{"a": 1}', 'héllo'),
     (2, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL)`,
];

/** Settings that reach `database` on `target` as `user`, with `extra` over them. */
export const settings = (
  target: Target,
  database: string,
  user: string,
  extra: FormValue = {},
) => ({
  host: target.host,
  port: target.port,
  database,
  user,
  password: PASSWORD,
  tls: target.tls,
  maxConnections: 1,
  ...extra,
});

/** The process list's statements of the run `id`, apart from the asking one. */
export async function running(admin: mysql.Connection, id: string): Promise<number> {
  const [rows] = await admin.query(
    "SELECT COUNT(*) AS n FROM information_schema.PROCESSLIST WHERE INFO LIKE ? AND ID <> CONNECTION_ID()",
    [`/* ${runLabel(id)} */%`],
  );
  return Number((rows as { n: unknown }[])[0]?.n ?? 0);
}

/**
 * The conformance suite on a server of the family: the fixture in a database
 * of its own, and a reader that may only read it. `encrypted` runs it over
 * TLS, verified against the server's authority: what the driver reads then is
 * what the encryption hands it, which is where its packet gate has to count.
 */
export async function startFamily(
  found: Target | string,
  encrypted = false,
): Promise<Engine | Lacking> {
  if (typeof found === "string") return { lacking: found };
  const target = found;
  if (encrypted && target.ca === null) return { lacking: `The ${target.name} here offers no TLS.` };
  const context = () =>
    contextFor(target.id, {
      session: target.session,
      // The certificate names the server localhost.
      ...(encrypted ? { lookup: localhostLookup } : {}),
    });
  const { database, user, admin, drop } = await fixture(target, "conformance", CONFORMANCE);
  const lastSecond = 2147483647;
  await admin.query(
    "CREATE TABLE time_bounds (first_stamp TIMESTAMP NULL, last_stamp TIMESTAMP NULL)",
  );
  await admin.query("INSERT INTO time_bounds VALUES (FROM_UNIXTIME(1),FROM_UNIXTIME(?))", [
    lastSecond,
  ]);
  return {
    driver: target.driver(),
    config: settings(
      target,
      database,
      user,
      encrypted ? { tls: "verify", host: "localhost", caCertificate: target.ca ?? "" } : {},
    ),
    context: context(),
    param: () => "?",
    // Ten thousand million rows of a join, counted: no row before it ends.
    slowQuery:
      "SELECT COUNT(*) FROM digits a, digits b, digits c, digits d, digits e, digits f, digits g, digits h, digits i, digits j WHERE a.d + b.d + c.d + d.d + e.d + f.d + g.d + h.d + i.d + j.d = 95",
    engineLimit: target.limit,
    manyRows: (count) => target.rows(count, null),
    wideRows: (count, width) => target.rows(count, width),
    unevenRows: (count, most) =>
      `SELECT x, REPEAT('x', (x * 7919) % ${most}) AS label FROM (${target.rows(count, 0)}) AS t`,
    // Eight bytes a value on the wire, a few to Novi.
    denseRows: (count) =>
      `SELECT CAST(x % 2 AS UNSIGNED) AS x FROM (${target.rows(count, 0)}) AS t`,
    schema: database,
    comments: true,
    wideDecimals: true,
    timeBounds: [
      ["SELECT first_stamp FROM time_bounds", 1000],
      ["SELECT last_stamp FROM time_bounds", lastSecond * 1000],
      ["SELECT DATE '1000-01-01'", Date.parse("1000-01-01")],
      ["SELECT DATE '9999-12-31'", Date.parse("9999-12-31")],
      ["SELECT TIMESTAMP '1000-01-01 00:00:00'", Date.parse("1000-01-01")],
      ["SELECT TIMESTAMP '9999-12-31 23:59:59.999999'", Date.parse("9999-12-31T23:59:59.999Z")],
      ["SELECT CAST('-838:59:59' AS TIME)", "-838:59:59"],
      ["SELECT CAST('838:59:59' AS TIME)", "838:59:59"],
    ],
    createdAt: "local",
    stopWithinMs: 3000,
    rowPastRoom: "engine",
    confirmsStops: true,
    running: async (runId) => {
      const statements = await running(admin, runId);
      return statements === 0 ? null : statements;
    },
    failsAfterReading: { lacking: `${target.name} does not say what a statement read` },
    failures: [
      {
        name: "a port nothing listens on",
        config: settings(target, database, user, { port: 1 }),
        code: "datasource-unavailable",
        message: /127\.0\.0\.1:1\b|:1\b/,
      },
      {
        name: "a cloud metadata address",
        config: settings(target, database, user, { host: "169.254.169.254" }),
        code: "forbidden",
        message: /link-local/,
      },
      {
        name: "a host the operator does not allow",
        config: settings(target, database, user),
        context: contextFor(target.id, { allowedHosts: ["db.internal"], session: target.session }),
        code: "forbidden",
        message: /NOVI_ALLOWED_HOSTS/,
      },
      {
        name: "a wrong password",
        config: settings(target, database, user, { password: "not-the-password" }),
        code: "datasource-unavailable",
        message: /refused the user name or password/,
      },
      {
        name: "a database that does not exist",
        config: settings(target, `${database}_missing`, user),
        code: "datasource-unavailable",
        message: /no database named|may not use the database/,
      },
      {
        name: "a dialect setting the driver does not know",
        config: settings(target, database, user),
        context: contextFor(target.id, { session: { settings: { autocommit: 0 } } }),
        code: "unsupported",
        message: /cannot set autocommit/,
      },
    ],
    stop: drop,
  };
}
