import type { FormValue, SessionNeeds } from "@novi/core";
import { runLabel, sqlserverDriver } from "../../src/index.ts";
import { localCertificate } from "../support/certificates.ts";
import type { ConformanceDescriptor, Engine, Lacking } from "../support/conformance.ts";
import { contextFor } from "../support/languages.ts";
import {
  randomName,
  randomPassword,
  readAddress,
  type SqlServerAddress,
  SqlServerAdmin,
} from "../support/sqlserver-admin.ts";
import { NO_CERTIFICATE, type StandInTable, startSqlServer } from "../support/sqlserver-standin.ts";
import type { TdsAnswer, TdsAsked, TdsError } from "../support/tds-standin.ts";
import type { TdsValue } from "../support/tds-types.ts";

/**
 * SQL Server's part in the drivers' tests: the conformance suite on the
 * server `NOVI_TEST_SQLSERVER_URL` names, in a schema of this process's own,
 * and on the stand-in, which speaks the protocol and knows the suite's
 * statements by their text. What the stand-in shows is that the driver
 * keeps its contract over TDS; what SQL Server does is for a server to show.
 */

/** The settings SQL Server's dialect declares (`@novi/sql`'s `sqlserver.session`). */
export const DIALECT_SESSION: SessionNeeds = {
  settings: {
    LANGUAGE: "us_english",
    DATEFORMAT: "ymd",
    ANSI_NULLS: "ON",
    ANSI_PADDING: "ON",
    ANSI_WARNINGS: "ON",
    ARITHABORT: "ON",
    CONCAT_NULL_YIELDS_NULL: "ON",
    QUOTED_IDENTIFIER: "ON",
    NUMERIC_ROUNDABORT: "OFF",
  },
};

export const sqlserverContext = (options: Parameters<typeof contextFor>[1] = {}) =>
  contextFor("sqlserver", { session: DIALECT_SESSION, ...options });

/** The numbers from 1 to `count` as `g`, from the fixture's `digits`: made as they are read, in no order's sort. */
export const numbers = (count: number): string => {
  const places = Math.max(1, String(count - 1).length);
  const tables = Array.from({ length: places }, (_, place) => `digits AS d${place}`).join(
    " CROSS JOIN ",
  );
  return `(SELECT TOP (${count}) ROW_NUMBER() OVER (ORDER BY (SELECT NULL)) AS g FROM ${tables}) AS n`;
};

const manyRows = (count: number) =>
  `SELECT n.g AS x, CONCAT('row ', n.g) AS label FROM ${numbers(count)}`;
const wideRows = (count: number, width: number) =>
  `SELECT n.g AS x, REPLICATE(CAST('x' AS varchar(max)), ${width}) AS label FROM ${numbers(count)}`;
const unevenRows = (count: number, most: number) =>
  `SELECT n.g AS x, REPLICATE(CAST('x' AS varchar(max)), n.g * 7919 % ${most}) AS label FROM ${numbers(count)}`;
const denseRows = (count: number) => `SELECT CAST(n.g % 2 AS bigint) AS x FROM ${numbers(count)}`;
/** Ten thousand million rows of a join, counted: no row before it ends. */
export const SLOW = `SELECT COUNT_BIG(*) AS n FROM ${Array.from({ length: 10 }, (_, place) => `digits AS d${place}`).join(" CROSS JOIN ")} WHERE ${Array.from({ length: 10 }, (_, place) => `d${place}.d`).join(" + ")} = 95`;

/** A table or a view of the fixture's: what makes it, what fills it, and what removes it. */
interface Fixture {
  create: string;
  fill?: string[];
  remove: string;
}

/** The fixture, in T-SQL, in the schema `schema`. */
const fixture = (schema: string): Fixture[] => [
  {
    create: `CREATE TABLE ${schema}.customers (id int NOT NULL PRIMARY KEY, name nvarchar(100) NOT NULL)`,
    fill: [
      `EXECUTE sys.sp_addextendedproperty N'MS_Description', N'People who buy', N'SCHEMA', N'${schema}', N'TABLE', N'customers'`,
      `EXECUTE sys.sp_addextendedproperty N'MS_Description', N'Full name', N'SCHEMA', N'${schema}', N'TABLE', N'customers', N'COLUMN', N'name'`,
      `INSERT INTO ${schema}.customers VALUES (1, N'Ann Okafor'), (2, N'Bo Lindqvist'), (3, N'O''Brien; DROP TABLE customers')`,
    ],
    remove: `DROP TABLE IF EXISTS ${schema}.customers`,
  },
  {
    create: `CREATE TABLE ${schema}.orders (id int NOT NULL PRIMARY KEY,
     customer_id int NULL REFERENCES ${schema}.customers (id), total decimal(12, 2) NULL, created_at datetime2(3) NULL)`,
    fill: [
      `INSERT INTO ${schema}.orders VALUES (1, 1, 25.5, '2024-01-02T10:00:00'), (2, 1, 150, '2024-02-03T11:00:00'),
     (3, 2, 300.25, '2024-03-04T12:00:00')`,
    ],
    remove: `DROP TABLE IF EXISTS ${schema}.orders`,
  },
  {
    create: `CREATE VIEW ${schema}.big_orders AS SELECT id, customer_id, total, created_at FROM ${schema}.orders WHERE total > 100`,
    remove: `DROP VIEW IF EXISTS ${schema}.big_orders`,
  },
  {
    create: `CREATE TABLE ${schema}.branches (region int NOT NULL, number int NOT NULL, PRIMARY KEY (region, number))`,
    remove: `DROP TABLE IF EXISTS ${schema}.branches`,
  },
  {
    create: `CREATE TABLE ${schema}.visits (id int NOT NULL PRIMARY KEY, region int NULL, branch int NULL,
     FOREIGN KEY (region, branch) REFERENCES ${schema}.branches (region, number))`,
    remove: `DROP TABLE IF EXISTS ${schema}.visits`,
  },
  {
    create: `CREATE TABLE ${schema}.types_demo (id int NOT NULL PRIMARY KEY, small_int smallint NULL, big_int bigint NULL,
     ratio float NULL, amount decimal(12, 2) NULL, wide decimal(38, 6) NULL, flag bit NULL, day date NULL,
     local_ts datetime2(3) NULL, instant datetimeoffset(3) NULL, clock time(0) NULL, bytes varbinary(10) NULL,
     doc nvarchar(200) NULL, label nvarchar(50) NULL, price money NULL, seen datetime NULL)`,
    fill: [
      `INSERT INTO ${schema}.types_demo VALUES
     (1, 42, 9007199254740993, 1.25, 12345.67, 12345678901234567890.123, 1, '2024-03-10', '2024-03-10T12:30:00',
      '2024-03-10T12:30:00+00:00', '13:45:30', 0x0102, N'{"a": 1}', N'héllo', 922337203685477.5807, '2024-03-10T12:30:00.007'),
     (2, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL)`,
    ],
    remove: `DROP TABLE IF EXISTS ${schema}.types_demo`,
  },
  {
    create: `CREATE TABLE ${schema}.digits (d int NOT NULL PRIMARY KEY)`,
    fill: [`INSERT INTO ${schema}.digits VALUES (0), (1), (2), (3), (4), (5), (6), (7), (8), (9)`],
    remove: `DROP TABLE IF EXISTS ${schema}.digits`,
  },
];

/** The bounds of each type of time, as it is written and as a result gives it. */
const TIME_BOUNDS: readonly [string, number | string][] = [
  ["SELECT CAST('0001-01-01' AS date) AS x", Date.parse("0001-01-01")],
  ["SELECT CAST('9999-12-31' AS date) AS x", Date.parse("9999-12-31")],
  ["SELECT CAST('0001-01-01 00:00:00' AS datetime2(7)) AS x", Date.parse("0001-01-01T00:00:00Z")],
  // Past the millisecond a value is cut, never rounded into the next year.
  [
    "SELECT CAST('9999-12-31 23:59:59.9999999' AS datetime2(7)) AS x",
    Date.parse("9999-12-31T23:59:59.999Z"),
  ],
  ["SELECT CAST('1753-01-01 00:00:00' AS datetime) AS x", Date.parse("1753-01-01T00:00:00Z")],
  [
    "SELECT CAST('9999-12-31 23:59:59.997' AS datetime) AS x",
    Date.parse("9999-12-31T23:59:59.997Z"),
  ],
  ["SELECT CAST('2079-06-06 23:59:00' AS smalldatetime) AS x", Date.parse("2079-06-06T23:59:00Z")],
  [
    "SELECT CAST('0001-01-01 00:00:00 +00:00' AS datetimeoffset(7)) AS x",
    Date.parse("0001-01-01T00:00:00Z"),
  ],
  [
    "SELECT CAST('2024-03-10 12:30:00.1239999 +05:30' AS datetimeoffset(7)) AS x",
    Date.parse("2024-03-10T07:00:00.123Z"),
  ],
  ["SELECT CAST('00:00:00' AS time(7)) AS x", "00:00:00"],
  ["SELECT CAST('23:59:59.9999999' AS time(7)) AS x", "23:59:59.999"],
];

type Parts = Pick<Engine, "config" | "context" | "schema" | "running" | "stop"> & {
  missing: FormValue;
};

/** What the suite needs of either: the same statements, each its own server's. */
const engine = ({ config, context, schema, running, stop, missing }: Parts): Engine => ({
  driver: sqlserverDriver(),
  config,
  context,
  param: (n) => `@p${n}`,
  slowQuery: SLOW,
  manyRows,
  wideRows,
  unevenRows,
  denseRows,
  engineLimit: { lacking: "SQL Server has no time limit of its own for a statement" },
  schema,
  comments: true,
  wideDecimals: true,
  createdAt: "local",
  timeBounds: TIME_BOUNDS,
  stopWithinMs: 3000,
  rowPastRoom: "hand",
  confirmsStops: true,
  running,
  failsAfterReading: { lacking: "SQL Server does not say what a statement read with its answer" },
  failures: [
    {
      name: "a port nothing listens on",
      config: { ...config, port: 1 },
      code: "datasource-unavailable",
      message: /:1\b/,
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
      context: sqlserverContext({ allowedHosts: ["db.internal"] }),
      code: "forbidden",
      message: /NOVI_ALLOWED_HOSTS/,
    },
    {
      name: "a wrong password",
      config: { ...config, password: "not-the-password" },
      code: "datasource-unavailable",
      message: /refused the user name or password/,
    },
    {
      name: "a database that does not exist",
      config: missing,
      code: "datasource-unavailable",
      message: /could not open the database/,
    },
    {
      name: "a named instance",
      config: { ...config, host: "db.example.com\\SALES" },
      code: "invalid-request",
      message: /give the port it listens on/,
    },
    {
      name: "a dialect setting the driver does not know",
      config,
      context: contextFor("sqlserver", { session: { settings: { ROWCOUNT: 5 } } }),
      code: "unsupported",
      message: /cannot set ROWCOUNT/,
    },
  ],
  stop,
});

export const PASSWORD = "secret-password";

// ---------------------------------------------------------------------------
// On a server
// ---------------------------------------------------------------------------

/**
 * The fixture on the server at `address`, whose user may create a schema
 * and a user in the database: a schema and a reader of this run's own,
 * whose password nobody knows, both removed after, whatever becomes of the
 * run. `waitMs` is `SqlServerAdmin.close`'s.
 */
export async function startServer(address: string, waitMs?: number): Promise<Engine> {
  const admin = new SqlServerAdmin(readAddress(address));
  try {
    return await onServer(readAddress(address), admin);
  } catch (error) {
    await admin.close(waitMs).catch((left: unknown) => {
      throw new AggregateError(
        [error, left],
        "The fixture was not made, and not all of it was removed.",
      );
    });
    throw error;
  }
}

async function onServer(address: SqlServerAddress, admin: SqlServerAdmin): Promise<Engine> {
  const schema = randomName("novi_conformance");
  const reader = randomName("novi_reader");
  const password = randomPassword();
  const [[edition] = []] = await admin.rows("SELECT CAST(SERVERPROPERTY('EngineEdition') AS int)");
  // Azure SQL Database keeps a user's password in the database; a server keeps a login's.
  const contained = edition === 5;
  if (!contained) {
    await admin.make(
      `CREATE LOGIN ${reader} WITH PASSWORD = '${password}'`,
      `IF SUSER_ID(N'${reader}') IS NOT NULL DROP LOGIN ${reader}`,
    );
  }
  await admin.make(
    contained
      ? `CREATE USER ${reader} WITH PASSWORD = '${password}', DEFAULT_SCHEMA = ${schema}`
      : `CREATE USER ${reader} FOR LOGIN ${reader} WITH DEFAULT_SCHEMA = ${schema}`,
    `DROP USER IF EXISTS ${reader}`,
  );
  await admin.make(`CREATE SCHEMA ${schema}`, `DROP SCHEMA IF EXISTS ${schema}`);
  for (const { create, remove, fill = [] } of fixture(schema)) {
    await admin.make(create, remove);
    for (const statement of fill) await admin.rows(statement);
  }
  // What docs/running.md asks an administrator to run.
  await admin.rows(`GRANT SELECT ON SCHEMA::${schema} TO ${reader}`);
  const config = { ...address, user: reader, password, maxConnections: 1 };
  return engine({
    config,
    missing: { ...config, database: randomName("novi_missing") },
    context: sqlserverContext(),
    schema,
    running: async (runId) => {
      const [[count, rows] = []] = await admin.rows(
        // What undoes a run, once it has stopped, still carries its label for a moment.
        `SELECT COUNT(*), CAST(MAX(r.row_count) AS int) FROM sys.dm_exec_requests AS r
CROSS APPLY sys.dm_exec_sql_text(r.sql_handle) AS t
WHERE CONVERT(varchar(128), r.context_info) LIKE @p1 + '%' AND r.session_id <> @@SPID
  AND t.text <> 'IF @@TRANCOUNT > 0 ROLLBACK TRANSACTION'`,
        [runLabel(runId)],
      );
      return Number(count) === 0 ? null : Math.max(1, Number(rows));
    },
    stop: () => admin.close(),
  });
}

// ---------------------------------------------------------------------------
// On the stand-in
// ---------------------------------------------------------------------------

const NAME = "nvarchar(100) collate SQL_Latin1_General_CP1_CI_AS";

/** The fixture's tables as the stand-in's catalog has them. */
const TABLES: readonly StandInTable[] = [
  {
    schema: "sales",
    name: "customers",
    description: "People who buy",
    rows: 3,
    columns: [
      { name: "id", base: "int" },
      {
        name: "name",
        base: "nvarchar",
        length: 200,
        collation: "SQL_Latin1_General_CP1_CI_AS",
        description: "Full name",
      },
    ],
    key: { columns: ["id"], clustered: true },
  },
  {
    schema: "sales",
    name: "orders",
    rows: 3,
    columns: [
      { name: "id", base: "int" },
      { name: "customer_id", base: "int", nullable: true },
      { name: "total", base: "decimal", length: 9, precision: 12, scale: 2, nullable: true },
      { name: "created_at", base: "datetime2", length: 7, precision: 23, scale: 3, nullable: true },
    ],
    key: { columns: ["id"], clustered: true },
    references: [
      { columns: ["customer_id"], to: { schema: "sales", table: "customers", columns: ["id"] } },
    ],
  },
  {
    schema: "sales",
    name: "big_orders",
    kind: "view",
    columns: [
      { name: "id", base: "int" },
      { name: "customer_id", base: "int", nullable: true },
      { name: "total", base: "decimal", length: 9, precision: 12, scale: 2, nullable: true },
      { name: "created_at", base: "datetime2", length: 7, precision: 23, scale: 3, nullable: true },
    ],
  },
  {
    schema: "sales",
    name: "branches",
    rows: 0,
    columns: [
      { name: "region", base: "int" },
      { name: "number", base: "int" },
    ],
    key: { columns: ["region", "number"], clustered: true },
  },
  {
    schema: "sales",
    name: "visits",
    rows: 0,
    columns: [
      { name: "id", base: "int" },
      { name: "region", base: "int", nullable: true },
      { name: "branch", base: "int", nullable: true },
    ],
    key: { columns: ["id"], clustered: true },
    references: [
      {
        columns: ["region", "branch"],
        to: { schema: "sales", table: "branches", columns: ["region", "number"] },
      },
    ],
  },
  { schema: "sales", name: "digits", rows: 10, columns: [{ name: "d", base: "int" }] },
];

const TYPES_DEMO: TdsAnswer = {
  columns: Object.entries({
    id: "int",
    small_int: "smallint",
    big_int: "bigint",
    ratio: "float",
    amount: "decimal(12,2)",
    wide: "decimal(38,6)",
    flag: "bit",
    day: "date",
    local_ts: "datetime2(3)",
    instant: "datetimeoffset(3)",
    clock: "time(0)",
    bytes: "varbinary(10)",
    doc: "nvarchar(200) collate SQL_Latin1_General_CP1_CI_AS",
    label: "nvarchar(50) collate SQL_Latin1_General_CP1_CI_AS",
    price: "money",
    seen: "datetime",
  }).map(([name, type]) => ({ name, type })),
  rows: [
    [
      1,
      42,
      9007199254740993n,
      1.25,
      "12345.67",
      "12345678901234567890.123",
      true,
      "2024-03-10",
      "2024-03-10 12:30:00",
      "2024-03-10 12:30:00 +00:00",
      "13:45:30",
      Buffer.from([1, 2]),
      '{"a": 1}',
      "héllo",
      "922337203685477.5807",
      "2024-03-10 12:30:00.0070000",
    ],
    [2, ...Array.from({ length: 15 }, () => null)],
  ],
};

const CUSTOMERS = ["Ann Okafor", "Bo Lindqvist", "O'Brien; DROP TABLE customers"];

function* counted(count: number, row: (n: number) => TdsValue[]): Generator<TdsValue[]> {
  for (let n = 1; n <= count; n++) yield row(n);
}

/** What the suite's own statements answer. */
export function conformanceAnswers({ text, values }: TdsAsked): TdsAnswer | null {
  const rows = Number(/^SELECT .* FROM \(SELECT TOP \((\d+)\) ROW_NUMBER\(\)/.exec(text)?.[1]);
  const numbered = (type: string, value: (n: number) => TdsValue): TdsAnswer => ({
    columns: [
      { name: "x", type: "bigint" },
      { name: "label", type },
    ],
    rows: counted(rows, (n) => [n, value(n)]),
  });
  if (text === manyRows(rows)) return numbered("varchar(24)", (n) => `row ${n}`);
  if (text === denseRows(rows)) {
    return { columns: [{ name: "x", type: "bigint" }], rows: counted(rows, (n) => [n % 2]) };
  }
  const width = Number(/REPLICATE\(CAST\('x' AS varchar\(max\)\), (\d+)\)/.exec(text)?.[1]);
  if (text === wideRows(rows, width)) {
    return numbered("varchar(max)", () => ({ repeat: "x", count: width }));
  }
  const most = Number(/n\.g \* 7919 % (\d+)\)/.exec(text)?.[1]);
  if (text === unevenRows(rows, most)) {
    return numbered("varchar(max)", (n) => ({ repeat: "x", count: (n * 7919) % most }));
  }
  if (text === SLOW)
    return { columns: [{ name: "n", type: "bigint" }], rows: [[1]], works: 30_000 };
  const [, number, alias] = /^SELECT (\d+) AS (\w+)$/.exec(text) ?? [];
  if (alias !== undefined) {
    return { columns: [{ name: alias, type: "int" }], rows: [[Number(number)]] };
  }
  const [, literal, type] = /^SELECT CAST\('([^']*)' AS (\w+(?:\(\d+\))?)\) AS x$/.exec(text) ?? [];
  if (literal !== undefined && type !== undefined) {
    return { columns: [{ name: "x", type }], rows: [[literal]] };
  }
  switch (text) {
    case "SELECT * FROM types_demo ORDER BY id":
      return TYPES_DEMO;
    case "SELECT id FROM customers WHERE id = 1":
      return { columns: [{ name: "id", type: "int" }], rows: [[1]] };
    case "SELECT id FROM customers WHERE name = @p1":
      return {
        columns: [{ name: "id", type: "int" }],
        rows: CUSTOMERS.flatMap((name, index) => (name === values.get("p1") ? [[index + 1]] : [])),
      };
    case "SELECT @p1 AS code":
      return {
        columns: [{ name: "code", type: "nvarchar(4000)" }],
        rows: [[String(values.get("p1") ?? "")]],
      };
    case "SELECT created_at FROM orders":
      return {
        columns: [{ name: "created_at", type: "datetime2(3)" }],
        rows: [["2024-01-02 10:00:00"], ["2024-02-03 11:00:00"], ["2024-03-04 12:00:00"]],
      };
    case "SELECT count(*) AS n, min(name) AS first FROM customers":
      return {
        columns: [
          { name: "n", type: "int" },
          { name: "first", type: NAME },
        ],
        rows: [[3, CUSTOMERS[0] ?? null]],
      };
    case "SELECT name FROM customers WHERE id = @p1 OR name = @p2 ORDER BY id":
      return {
        columns: [{ name: "name", type: NAME }],
        rows: CUSTOMERS.filter(
          (name, index) => index + 1 === values.get("p1") || name === values.get("p2"),
        ).map((name) => [name]),
      };
    default:
      return null;
  }
}

/** A sign-in the stand-in takes: one user, one password, one database. */
export function refusals(login: { user: string; password: string; database: string }): TdsError[] {
  const failed = { number: 18456, message: `Login failed for user '${login.user}'.` };
  if (login.user !== "novi_reader" || login.password !== PASSWORD) return [failed];
  return login.database === "shop"
    ? []
    : [
        {
          number: 4060,
          message: `Cannot open database "${login.database}" requested by the login. The login failed.`,
          severity: 11,
        },
        failed,
      ];
}

/** The settings of a form that reach a stand-in on `port`. */
export const standInSettings = (port: number, extra: FormValue = {}) => ({
  host: "127.0.0.1",
  port,
  database: "shop",
  user: "novi_reader",
  password: PASSWORD,
  tls: "require",
  maxConnections: 1,
  ...extra,
});

async function startStandIn(): Promise<Engine | Lacking> {
  if (localCertificate() === null) return { lacking: NO_CERTIFICATE };
  const standIn = await startSqlServer({
    tables: TABLES,
    answers: conformanceAnswers,
    refuses: refusals,
  });
  const config = standInSettings(standIn.port);
  return engine({
    config,
    missing: { ...config, database: "nowhere" },
    context: sqlserverContext(),
    schema: "sales",
    running: async (runId) => {
      const session = standIn.sessions().find((each) => each.running === runLabel(runId));
      return session === undefined ? null : Math.max(1, session.sent);
    },
    stop: () => standIn.stop(),
  });
}

export const SQLSERVER: ConformanceDescriptor = {
  id: "sqlserver",
  instances: [
    {
      name: "SQL Server",
      start: async (): Promise<Engine | Lacking> => {
        const url = process.env.NOVI_TEST_SQLSERVER_URL;
        if (url === undefined || url === "") {
          return {
            lacking:
              "No SQL Server: set NOVI_TEST_SQLSERVER_URL (mssql://user:password@host:1433/database) to run it on one; docs/running.md says how",
          };
        }
        return startServer(url);
      },
    },
    { name: "SQL Server's stand-in", start: startStandIn },
  ],
};
