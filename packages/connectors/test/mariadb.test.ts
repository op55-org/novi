import { type FormValue, type SessionNeeds, valueAt } from "@novi/core";
import mysql from "mysql2/promise";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { GATE_SQL_MODE, PROBES } from "../src/drivers/mysql-family/driver.ts";
import {
  type Connection,
  collect,
  createConnectContext,
  type Driver,
  type IntrospectedTable,
  mariadbDriver,
  mysqlDriver,
  runLabel,
  type StopOutcome,
} from "../src/index.ts";
import { describeConformance, type Engine } from "./support/conformance.ts";

/**
 * The MariaDB driver against a real server, started for the run
 * (`scripts/mariadb-test-server.mjs`) with its own zone New York, so that
 * nothing may depend on it; and the MySQL driver against a MySQL server
 * where NOVI_TEST_MYSQL_URL names one. Each part has a database and a
 * reader of its own. Without a server, these tests are skipped and say how
 * to get one.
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

const PASSWORD = "secret-password";

/** A server of the family the tests reach, and how the product differs. */
interface Target {
  name: "MariaDB" | "MySQL";
  driver: () => Driver;
  /** The other product's driver, which must refuse this server. */
  other: () => Driver;
  admin: mysql.ConnectionOptions;
  host: string;
  port: number;
  /** The authority that signed the server's certificate, where it offers TLS that way. */
  ca: string | null;
  /** What the product's dialect asks of each session (`Dialect.session`). */
  session: SessionNeeds;
  /** One statement that returns `count` rows of `(number, text of width characters)`. */
  rows(count: number, width: number | null): string;
  /** The statement's own time limit in milliseconds. */
  limit: string;
}

function mariadbTarget(): Target | string {
  const provided = inject("mariadb");
  const server = provided.server;
  if (server === null) return provided.reason ?? "No MariaDB server.";
  return {
    name: "MariaDB",
    driver: mariadbDriver,
    other: mysqlDriver,
    admin: { host: server.host, port: server.port, user: server.user, password: server.password },
    host: server.host,
    port: server.port,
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

function mysqlTarget(): Target | string {
  const url = process.env.NOVI_TEST_MYSQL_URL;
  if (url === undefined || url === "") {
    return "MySQL tests skipped: set NOVI_TEST_MYSQL_URL to an administrator's address (mysql://user:password@host:port) on MySQL 8.0.28 or later; docs/running.md says how.";
  }
  const parsed = new URL(url);
  const digits = (letter: string) => `(SELECT d FROM digits) AS ${letter}`;
  return {
    name: "MySQL",
    driver: mysqlDriver,
    other: mariadbDriver,
    admin: { uri: url },
    host: parsed.hostname,
    port: Number(parsed.port || 3306),
    ca: null,
    session: {
      settings: {
        time_zone: "+00:00",
        sql_mode: GATE_SQL_MODE,
        collation_connection: "utf8mb4_0900_bin",
      },
    },
    // Up to a hundred million numbers from a table of digits.
    rows: (count, width) =>
      `SELECT n AS x, ${width === null ? "CONCAT('row ', n)" : `REPEAT('x', ${width})`} AS label FROM (SELECT 1 + a.d + 10 * b.d + 100 * c.d + 1000 * d.d + 10000 * e.d + 100000 * f.d + 1000000 * g.d + 10000000 * h.d AS n FROM ${["a", "b", "c", "d", "e", "f", "g", "h"].map(digits).join(", ")}) AS t WHERE n <= ${count}`,
    limit: "SELECT @@max_execution_time AS ms",
  };
}

/** Runs statements as the server's administrator, apart from the driver. */
async function administer(target: Target): Promise<mysql.Connection> {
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
async function fixture(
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
const CONFORMANCE = () => [
  `CREATE TABLE customers (id INT PRIMARY KEY, name VARCHAR(100) NOT NULL COMMENT 'Full name')
     COMMENT 'People who buy'`,
  `CREATE TABLE orders (id INT PRIMARY KEY, customer_id INT, total DECIMAL(12, 2),
     created_at DATETIME, FOREIGN KEY (customer_id) REFERENCES customers (id))`,
  "CREATE VIEW big_orders AS SELECT * FROM orders WHERE total > 100",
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

const settings = (target: Target, database: string, user: string, extra: FormValue = {}) => ({
  host: target.host,
  port: target.port,
  database,
  user,
  password: PASSWORD,
  tls: "disable",
  maxConnections: 1,
  ...extra,
});

const signal = () => new AbortController().signal;
let runs = 0;
const runId = () => `0193b000-0000-7000-8000-${String(++runs).padStart(12, "0")}`;
const limits = { maxRows: 100_000, maxBytes: 100_000_000, timeZone: "UTC", sourceTimeZone: "UTC" };

/** A statement's rows, collected, with its columns by name. */
async function rowsOf(connection: Connection, text: string, params: (string | number)[] = []) {
  const handle = await connection.run(
    { kind: "sql", text, params, kinds: params.map(() => "text") },
    { runId: runId(), signal: signal(), timeoutMs: 30_000 },
  );
  const result = await collect(handle, limits);
  const column = (name: string) => {
    const found = result.columns.find((each) => each.name === name);
    if (found === undefined) throw new Error(`No column ${name}`);
    return {
      ...found,
      values: Array.from({ length: result.rowCount }, (_, row) => valueAt(found.data, row)),
    };
  };
  return { handle, result, column };
}

/** The process list's statements of the run `id`, apart from the asking one. */
async function running(admin: mysql.Connection, id: string): Promise<number> {
  const [rows] = await admin.query(
    "SELECT COUNT(*) AS n FROM information_schema.PROCESSLIST WHERE INFO LIKE ? AND ID <> CONNECTION_ID()",
    [`/* ${runLabel(id)} */%`],
  );
  return Number((rows as { n: unknown }[])[0]?.n ?? 0);
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

for (const target of [mariadbTarget(), mysqlTarget()]) {
  if (typeof target === "string") {
    describe.skip(target, () => {
      it("is skipped", () => undefined);
    });
    continue;
  }
  const context = () => createConnectContext({ session: target.session });

  describeConformance(target.name, async (): Promise<Engine> => {
    const { database, user, drop } = await fixture(target, "conformance", CONFORMANCE);
    return {
      driver: target.driver(),
      config: settings(target, database, user),
      context: context(),
      param: () => "?",
      // Ten thousand million rows of a join, counted: no row before it ends.
      slowQuery:
        "SELECT COUNT(*) FROM digits a, digits b, digits c, digits d, digits e, digits f, digits g, digits h, digits i, digits j WHERE a.d + b.d + c.d + d.d + e.d + f.d + g.d + h.d + i.d + j.d = 95",
      engineLimit: target.limit,
      manyRows: (count) => target.rows(count, null),
      wideRows: (count, width) => target.rows(count, width),
      // Eight bytes a value on the wire, a few to Novi.
      denseRows: (count) =>
        `SELECT CAST(x % 2 AS UNSIGNED) AS x FROM (${target.rows(count, 0)}) AS t`,
      schema: database,
      comments: true,
      wideDecimals: true,
      createdAt: "local",
      stopWithinMs: 3000,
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
          context: createConnectContext({ allowedHosts: ["db.internal"], session: target.session }),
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
          context: createConnectContext({ session: { settings: { autocommit: 0 } } }),
          code: "unsupported",
          message: /cannot set autocommit/,
        },
      ],
      stop: drop,
    };
  });

  describe(`${target.name}: the server's own behaviour`, { timeout: 60_000 }, () => {
    let base: Awaited<ReturnType<typeof fixture>>;
    let connection: Connection;

    beforeAll(async () => {
      base = await fixture(target, "server", (q) => [
        ...CONFORMANCE(),
        // Dates the server keeps only where its SQL mode lets it, beside text that looks like them.
        "SET SESSION sql_mode = ''",
        `CREATE TABLE odd_dates (id INT PRIMARY KEY, day DATE, local_ts DATETIME,
           instant TIMESTAMP NULL, label VARCHAR(40))`,
        `INSERT INTO odd_dates VALUES
           (1, '0000-00-00', '0000-00-00 00:00:00', '0000-00-00 00:00:00', '0000-00-00'),
           (2, '2024-00-10', '2024-05-00 10:00:00', NULL, '2024-00-10 is text'),
           (3, '2024-05-10', '2024-05-10 10:00:00', '2024-05-10 10:00:00', 'plain')`,
        // Days the month does not have, which ALLOW_INVALID_DATES stores as written.
        "SET SESSION sql_mode = 'ALLOW_INVALID_DATES'",
        `INSERT INTO odd_dates VALUES
           (4, '2024-02-31', '2023-02-29 10:00:00', NULL, '2024-02-31')`,
        "SET SESSION sql_mode = DEFAULT",
        `CREATE TABLE oddities (id INT PRIMARY KEY, bit1 BIT(1), bit12 BIT(12), tiny TINYINT(1),
           doc JSON, place POINT, mood ENUM('z', 'a', 'm'), moods SET('z', 'a', 'm'),
           twice INT AS (id * 2) VIRTUAL, kept INT AS (id * 3) STORED,
           big BIGINT UNSIGNED, small TINYINT UNSIGNED)`,
        `INSERT INTO oddities (id, bit1, bit12, tiny, doc, place, mood, moods, big, small) VALUES
           (1, b'1', b'111111111111', 2, '{"b": [1, 2]}', ST_GeomFromText('POINT(1 2)'), 'a', 'z,a', 18446744073709551615, 255),
           (2, b'0', b'000000000101', -1, NULL, NULL, 'z', '', 0, 0),
           (3, NULL, NULL, 1, NULL, NULL, NULL, NULL, NULL, NULL)`,
        `CREATE TABLE parted (id INT NOT NULL, at DATE NOT NULL, PRIMARY KEY (id, at))
           PARTITION BY RANGE (YEAR(at)) (PARTITION p2023 VALUES LESS THAN (2024),
           PARTITION later VALUES LESS THAN MAXVALUE)`,
        "INSERT INTO parted VALUES (1, '2023-05-01'), (2, '2024-05-01'), (3, '2025-05-01')",
        `CREATE TABLE ${q("Mixed Case")} (${q("Ünïcode")} INT)`,
      ]);
      if (target.name === "MariaDB") {
        // An invisible column: MySQL has them from 8.0.23 on, with the same words.
        await base.admin.query("ALTER TABLE oddities ADD COLUMN hidden INT INVISIBLE DEFAULT 7");
      }
      connection = await target
        .driver()
        .connect(settings(target, base.database, base.user, { maxConnections: 3 }), context());
    }, 60_000);

    afterAll(async () => {
      await connection?.close();
      await base?.drop();
    });

    it("refuses the other product's driver, at the connection test and when running", async () => {
      const other = await target
        .other()
        .connect(settings(target, base.database, base.user), context());
      try {
        const choose = expect.objectContaining({
          code: "unsupported",
          message: expect.stringContaining(`Choose ${target.name}`),
        });
        await expect(other.test()).rejects.toEqual(choose);
        await expect(
          other.run(
            { kind: "sql", text: "SELECT 1", params: [], kinds: [] },
            { runId: runId(), signal: signal(), timeoutMs: 10_000 },
          ),
        ).rejects.toEqual(choose);
      } finally {
        await other.close();
      }
    });

    it("names its product and version", async () => {
      expect((await connection.test()).version).toMatch(new RegExp(`^${target.name} \\d+\\.\\d+`));
    });

    it("answers its own product's probe, and not the other's", async () => {
      const admin = await administer(target);
      try {
        const answer = async (product: "MySQL" | "MariaDB") => {
          try {
            const [rows] = await admin.query({ sql: PROBES[product].sql, rowsAsArray: true });
            return PROBES[product].answer((rows as unknown[][])[0] ?? []);
          } catch (error) {
            return `refused: ${(error as { errno?: number }).errno}`;
          }
        };
        const own = target.name;
        const other = own === "MariaDB" ? "MySQL" : "MariaDB";
        expect(await answer(own)).toBe("yes");
        expect(await answer(other)).toMatch(/^refused: \d+$/);
      } finally {
        await admin.end();
      }
    });

    it("reads a date that names no day as missing, never as another day, by the column's type, and leaves text alone", async () => {
      const { column } = await rowsOf(
        connection,
        "SELECT day, local_ts, instant, label FROM odd_dates ORDER BY id",
      );
      expect(column("day").values).toEqual([null, null, Date.parse("2024-05-10T00:00:00Z"), null]);
      expect(column("local_ts").values).toEqual([
        null,
        null,
        Date.parse("2024-05-10T10:00:00Z"),
        null,
      ]);
      expect(column("instant").values).toEqual([
        null,
        null,
        Date.parse("2024-05-10T10:00:00Z"),
        null,
      ]);
      expect(column("label").values).toEqual([
        "0000-00-00",
        "2024-00-10 is text",
        "plain",
        "2024-02-31",
      ]);
    });

    it("names a TIMESTAMP's column as one, so a native question reads it as an instant", async () => {
      const { handle } = await rowsOf(connection, "SELECT instant, local_ts FROM types_demo");
      expect(handle.columns.map((column) => column.databaseType)).toEqual([
        "timestamp",
        "datetime",
      ]);
    });

    it("reads bits, flags, JSON, geometry, sets, generated and unsigned columns", async () => {
      const { column } = await rowsOf(
        connection,
        "SELECT bit1, bit12, tiny, doc, place, mood, moods, twice, kept, big, small FROM oddities ORDER BY id",
      );
      expect(column("bit1")).toMatchObject({ baseType: "boolean", values: [true, false, null] });
      expect(column("bit12")).toMatchObject({ baseType: "integer", values: [4095, 5, null] });
      // TINYINT(1) is a flag: any number but 0 is true, as the server reads it in a condition.
      expect(column("tiny")).toMatchObject({ baseType: "boolean", values: [true, true, true] });
      expect(column("doc").values[0]).toBeTypeOf("string");
      expect(JSON.parse(String(column("doc").values[0]))).toEqual({ b: [1, 2] });
      expect(column("place").baseType).toBe("binary");
      expect(column("mood").values).toEqual(["a", "z", null]);
      expect(column("moods").values).toEqual(["z,a", "", null]);
      expect(column("twice").values).toEqual([2, 4, 6]);
      expect(column("kept").values).toEqual([3, 6, 9]);
      expect(column("big").values).toEqual(["18446744073709551615", "0", null]);
      expect(column("small").values).toEqual([255, 0, null]);
    });

    it("lists odd columns with their types, and text with its character set", async () => {
      const tables: IntrospectedTable[] = [];
      for await (const page of connection.introspect()) tables.push(...page);
      const columns = (name: string) =>
        Object.fromEntries(
          (tables.find((table) => table.name === name)?.columns ?? []).map((column) => [
            column.name,
            [column.baseType, column.databaseType],
          ]),
        );
      const odd = columns("oddities");
      expect(odd.bit1?.[0]).toBe("boolean");
      expect(odd.bit12?.[0]).toBe("integer");
      expect(odd.place?.[0]).toBe("binary");
      expect(odd.mood).toEqual([
        "string",
        expect.stringMatching(/^enum\('z','a','m'\) character set utf8mb4 collate utf8mb4_/),
      ]);
      expect(odd.twice?.[0]).toBe("integer");
      expect(odd.big).toEqual(["integer", expect.stringMatching(/^bigint(\(20\))? unsigned$/)]);
      if (target.name === "MariaDB") expect(odd.hidden?.[0]).toBe("integer");
      expect(Object.keys(columns("parted"))).toEqual(["id", "at"]);
      expect(Object.keys(columns("Mixed Case"))).toEqual(["Ünïcode"]);
      expect(tables.map((table) => table.name)).toEqual(
        [...tables.map((table) => table.name)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
      );
    });

    it("reads a partitioned table", async () => {
      const { column } = await rowsOf(
        connection,
        "SELECT id FROM parted WHERE at >= ? ORDER BY id",
        ["2024-01-01"],
      );
      expect(column("id").values).toEqual([2, 3]);
    });

    it("says a number grew past what the server holds, after rows began", async () => {
      const handle = await connection.run(
        {
          kind: "sql",
          text: `SELECT x, IF(x = 30000, CAST(18446744073709551615 AS UNSIGNED) + x, 0) AS y FROM (${target.rows(60_000, 0)}) AS t`,
          params: [],
          kinds: [],
        },
        { runId: runId(), signal: signal(), timeoutMs: 30_000 },
      );
      let rows = 0;
      let error: { code?: string; message?: string } | undefined;
      try {
        for await (const batch of handle.batches) rows += batch.length;
      } catch (caught) {
        error = caught as { code?: string; message?: string };
      }
      expect(rows).toBeGreaterThan(0);
      expect(error).toMatchObject({
        code: "query-failed",
        message: expect.stringContaining("past the largest the database holds"),
      });
      expect((await rowsOf(connection, "SELECT 1 AS one")).column("one").values).toEqual([1]);
    });

    it("stops a statement it cancels in the server, which then no longer lists it", async () => {
      const controller = new AbortController();
      const id = runId();
      const outcomes: Promise<StopOutcome>[] = [];
      const started = connection.run(
        {
          kind: "sql",
          text: "SELECT COUNT(*) FROM digits a, digits b, digits c, digits d, digits e, digits f, digits g, digits h, digits i, digits j WHERE a.d + b.d + c.d + d.d + e.d + f.d + g.d + h.d + i.d + j.d = 95",
          params: [],
          kinds: [],
        },
        {
          runId: id,
          signal: controller.signal,
          timeoutMs: 60_000,
          lingering: (stopped) => outcomes.push(stopped),
        },
      );
      started.catch(() => undefined);
      for (let waited = 0; (await running(base.admin, id)) === 0 && waited < 5000; waited += 50) {
        await sleep(50);
      }
      expect(await running(base.admin, id)).toBe(1);
      controller.abort();
      await expect(started).rejects.toMatchObject({ code: "query-cancelled" });
      expect(await Promise.all(outcomes)).toEqual([{ confirmed: true }]);
      expect(await running(base.admin, id)).toBe(0);
    });

    it("holds little while a slow reader takes large rows", async () => {
      const handle = await connection.run(
        { kind: "sql", text: target.rows(2000, 64 * 1024), params: [], kinds: [] },
        { runId: runId(), signal: signal(), timeoutMs: 60_000 },
      );
      const before = process.memoryUsage().rss;
      let peak = 0;
      let rows = 0;
      for await (const batch of handle.batches) {
        rows += batch.length;
        await sleep(20);
        peak = Math.max(peak, process.memoryUsage().rss - before);
      }
      // 128 MB arrive; the driver holds a batch and the read-ahead at a time.
      expect(rows).toBe(2000);
      expect(peak).toBeLessThan(64 * 1024 * 1024);
    });

    it("reads the catalog a page at a time, and stops when cancelled", async () => {
      const own = await fixture(target, "pages", (q) =>
        Array.from(
          { length: 230 },
          (_, index) =>
            `CREATE TABLE ${q(`t${String(index).padStart(3, "0")}`)} (id INT PRIMARY KEY, v VARCHAR(10))`,
        ),
      );
      const source = await target
        .driver()
        .connect(settings(target, own.database, own.user), context());
      try {
        const sizes: number[] = [];
        const names: string[] = [];
        for await (const page of source.introspect()) {
          sizes.push(page.length);
          names.push(...page.map((table) => table.name));
        }
        expect(sizes).toEqual([100, 100, 30]);
        expect(names[0]).toBe("t000");
        expect(names[229]).toBe("t229");
        const controller = new AbortController();
        const pages = source.introspect({ signal: controller.signal })[Symbol.asyncIterator]();
        expect((await pages.next()).value).toHaveLength(100);
        controller.abort();
        await expect(pages.next()).rejects.toMatchObject({ code: "query-cancelled" });
      } finally {
        await source.close();
        await own.drop();
      }
    });

    it("lists a database's tables a page of names at a time", async () => {
      const own = await fixture(target, "names", (q) =>
        Array.from(
          { length: 25 },
          (_, index) => `CREATE TABLE ${q(`n${String(index).padStart(2, "0")}`)} (id INT)`,
        ),
      );
      const admin = await administer(target);
      try {
        // Every statement the listing sends, from the server's general log.
        await admin.query("SET GLOBAL log_output = 'TABLE'");
        await admin.query("TRUNCATE TABLE mysql.general_log");
        await admin.query("SET GLOBAL general_log = 1");
        const source = await target
          .driver()
          .connect(settings(target, own.database, own.user), context());
        const names: string[] = [];
        try {
          for await (const page of source.introspect()) names.push(...page.map((t) => t.name));
        } finally {
          await admin.query("SET GLOBAL general_log = 0");
          await source.close();
        }
        expect(names).toHaveLength(25);
        const [logged] = await admin.query(
          "SELECT CONVERT(argument USING utf8mb4) AS text FROM mysql.general_log WHERE CONVERT(argument USING utf8mb4) LIKE '%information_schema.TABLES%'",
        );
        const texts = (logged as { text: string }[]).map((row) => row.text);
        // Each statement that lists names asks for a page of them; none asks for all.
        const listing = texts.filter((text) => /^SELECT TABLE_NAME FROM/.test(text.trim()));
        expect(listing.length).toBeGreaterThan(0);
        for (const text of listing) expect(text).toMatch(/LIMIT \d+$/);
        expect(texts.some((text) => /TABLE_TYPE.*WHERE TABLE_SCHEMA = \S+$/s.test(text))).toBe(
          false,
        );
      } finally {
        await admin.query("SET GLOBAL log_output = DEFAULT");
        await admin.query("TRUNCATE TABLE mysql.general_log");
        await admin.end();
        await own.drop();
      }
    });

    it("ends a cancelled catalog read's wait for a connection, and gives a late one back", async () => {
      const source = await target
        .driver()
        .connect(settings(target, base.database, base.user, { maxConnections: 1 }), context());
      try {
        // A run holds the pool's one connection until its rows are read.
        const holding = await source.run(
          { kind: "sql", text: "SELECT 1 AS one", params: [], kinds: [] },
          { runId: runId(), signal: signal(), timeoutMs: 30_000 },
        );
        const controller = new AbortController();
        const started = Date.now();
        const listing = (async () => {
          for await (const _ of source.introspect({ signal: controller.signal })) {
            // Nothing is listed: the cancel comes first.
          }
        })();
        setTimeout(() => controller.abort(), 200);
        await expect(listing).rejects.toMatchObject({
          code: "query-cancelled",
          message: "Reading the tables was cancelled.",
        });
        expect(Date.now() - started).toBeLessThan(2000);
        for await (const _ of holding.batches) {
          // Read to the end, which gives the connection back.
        }
        // The connection that reached the cancelled read late went back to the pool.
        expect((await rowsOf(source, "SELECT 2 AS two")).column("two").values).toEqual([2]);
      } finally {
        await source.close();
      }
    });

    it("limits a prepared statement's time in the server itself", async () => {
      const admin = await administer(target);
      try {
        const [name, value] =
          target.name === "MariaDB" ? ["max_statement_time", 0.3] : ["max_execution_time", 300];
        await admin.query(`SET SESSION ${name} = ${value}`);
        const started = Date.now();
        const error = await admin
          .execute(
            `SELECT COUNT(*) FROM ${["a", "b", "c", "d", "e", "f", "g", "h", "i", "j"].map((letter) => `${base.database}.digits ${letter}`).join(", ")} WHERE a.d + b.d + c.d + d.d + e.d + f.d + g.d + h.d + i.d + j.d = ?`,
            [95],
          )
          .catch((caught: unknown) => caught as { errno?: number });
        expect((error as { errno?: number }).errno).toBe(target.name === "MariaDB" ? 1969 : 3024);
        expect(Date.now() - started).toBeLessThan(5000);
      } finally {
        await admin.end();
      }
    });

    it("connects again after the server closed an idle connection", async () => {
      const admin = await administer(target);
      await admin.query("SET GLOBAL wait_timeout = 1");
      let source: Connection | undefined;
      try {
        source = await target
          .driver()
          .connect(settings(target, base.database, base.user), context());
        expect((await rowsOf(source, "SELECT 1 AS one")).column("one").values).toEqual([1]);
      } finally {
        await admin.query("SET GLOBAL wait_timeout = DEFAULT");
        await admin.end();
      }
      await sleep(2500);
      try {
        expect((await rowsOf(source, "SELECT 2 AS two")).column("two").values).toEqual([2]);
      } finally {
        await source.close();
      }
    });

    it.runIf(target.ca !== null)(
      "encrypts, and verifies the server against an authority",
      async () => {
        // localhost is the server's loopback address, as its certificate says.
        const loopback = createConnectContext({
          session: target.session,
          lookup: async () => [{ address: "127.0.0.1", family: 4 }],
        });
        const encrypted = async (extra: FormValue) => {
          const source = await target
            .driver()
            .connect(settings(target, base.database, base.user, extra), loopback);
          try {
            await source.test();
            const { column } = await rowsOf(source, "SHOW SESSION STATUS LIKE 'Ssl_cipher'");
            return String(column("Value").values[0] ?? "");
          } finally {
            await source.close();
          }
        };
        expect(await encrypted({ tls: "require" })).not.toBe("");
        // The certificate names the server localhost, and 127.0.0.1.
        const verified = { tls: "verify", host: "localhost", caCertificate: target.ca ?? "" };
        expect(await encrypted(verified)).not.toBe("");
        // Another authority's certificate does not vouch for this server.
        await expect(encrypted({ ...verified, caCertificate: "" })).rejects.toMatchObject({
          code: "datasource-unavailable",
          message: expect.stringMatching(/certificate/i),
        });
        // An address cannot be checked against the certificate.
        await expect(encrypted({ ...verified, host: "127.0.0.1" })).rejects.toMatchObject({
          code: "invalid-request",
          message: expect.stringContaining("host name"),
        });
      },
    );
  });
}
