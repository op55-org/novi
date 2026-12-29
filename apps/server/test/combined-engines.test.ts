import {
  call,
  col,
  datasourceRoutes,
  type Expr,
  type Join,
  lit,
  type ResultSet,
  runRoutes,
  type Stage,
  type StructuredQuery,
} from "@novi/core";
import mysql2 from "mysql2/promise";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { rowsOf } from "./support/combined-world.ts";
import { checkTransfer } from "./support/key-transfer.ts";
import { type FreshDatabase, freshDatabase, hasPostgres } from "./support/postgres.ts";
import { runError, runResult } from "./support/sample-world.ts";
import { createTestServer, type TestClient, type TestServer } from "./support/server.ts";

/**
 * A question over two data sources on database servers, answered two ways
 * and compared value for value: orders in PostgreSQL joined to products in
 * ClickHouse, and in MariaDB, combined; and the same question with a copy
 * of those products in the PostgreSQL source, pushed down whole as one
 * source's question is. Through the whole pipeline on the real drivers,
 * with the servers started for the run (`scripts/clickhouse-test-server.mjs`,
 * `scripts/mariadb-test-server.mjs`, `scripts/postgres-test-server.mjs`);
 * a pair whose server is not here is skipped and says why. MySQL runs only
 * where `NOVI_TEST_MYSQL_URL` names a server, and Redshift has none here:
 * neither is a pair of this file.
 *
 * | What | Values |
 * | --- | --- |
 * | Exact numbers at their limits | 64-bit whole numbers at both ends, decimals of 38 digits, the largest double and the smallest normal one |
 * | Missing values | A missing key on each side, a key with no match on each side, for each join kind |
 * | Times in two zones | Instants (PostgreSQL's, ClickHouse's); MariaDB's times without a zone read in New York, its source's zone, beside a source in UTC |
 * | Text | Blanks before and after, empty, and words that differ only by case, which MariaDB's collation calls equal |
 */

declare module "vitest" {
  export interface ProvidedContext {
    clickhouse: { url: string | null; reason: string | null };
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

const clickhouse = inject("clickhouse");
const mariadb = inject("mariadb");
const DATABASE = `novi_combined_${process.pid}`;

/** The orders: a key missing, and one no product has. */
const ORDERS = [
  [1, 1, "9999999999999999999999999999.9999999998", "9223372036854775806", "2024-01-15 13:00:00Z"],
  [2, 2, "-0.0000000001", "-9223372036854775808", "2024-06-30 22:30:00Z"],
  [3, 2, "0", "0", null],
  [4, null, "5.5", "1", "2024-03-10 06:59:59.999Z"],
  [5, 99, null, null, "2024-12-31 23:59:59.999Z"],
  [6, 3, "7", "2", "2024-01-01 00:00:00Z"],
  [7, 4, "8", "3", "2024-02-29 12:00:00Z"],
  [8, 5, "9", "4", "2024-07-04 04:00:00Z"],
  [9, 6, "10", "5", "2024-10-27 01:30:00Z"],
] as const;

/** Three wall-clock times: winter, summer, and the last instant before a clock change in New York. */
const TIMES = ["2024-01-15 08:00:00.000", "2024-07-01 00:30:00.000", "2024-03-10 01:59:59.999"];

/** The products: a missing key, one no order has, text with blanks and case. `time` indexes TIMES. */
const PRODUCTS: [
  number | null,
  string | null,
  string | null,
  string | null,
  number | null,
  number | null,
][] = [
  [1, "lamp", "9999999999999999999999999999.9999999999", "9223372036854775807", 0.1, 0],
  [
    2,
    "Lamp",
    "-9999999999999999999999999999.9999999999",
    "-9223372036854775808",
    1.7976931348623157e308,
    1,
  ],
  [3, "lamp ", "0.0000000001", "0", 2.2250738585072014e-308, 2],
  [4, " lamp", null, null, null, null],
  [5, "", "1", "1", -0.5, 0],
  [6, null, "2", "2", 0, 1],
  [7, "LAMP", "3", "3", 1, 2],
  [null, "nobody's", "4", "4", 2, 0],
];

/** A table whose name would end a statement and start another, keyed by `c0` as the combining step names columns. */
const HOSTILE = 'we"ird\\ ta;ble\n"; DROP TABLE orders; --';
/** Its columns beside `c0`: each name hostile to one dialect's quoting or another's. */
const HOSTILE_COLUMNS = [
  'say "hi"',
  "it's",
  "back\\slash\\",
  "semi;colon; DROP TABLE orders",
  "new\nline",
  "back`tick",
  "i1",
];
/** Its rows: a key two orders have, one no order has, and missing values. */
const HOSTILE_ROWS: [number, string | null][] = [
  [2, "of 2"],
  [6, "of 6"],
  [98, null],
];
const hostileValue = (column: string, text: string | null) =>
  text === null ? null : `${column} ${text}`;

/** The UTC wall clock of a wall-clock time in `zone`, to the millisecond. */
function utcWallOf(wall: string, zone: string): string {
  const naive = Date.parse(`${wall.replace(" ", "T")}Z`);
  const shown = (instant: number) => {
    const parts = Object.fromEntries(
      new Intl.DateTimeFormat("en-US", {
        timeZone: zone,
        hourCycle: "h23",
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
      })
        .formatToParts(instant)
        .map((part) => [part.type, part.value]),
    );
    return (
      Date.UTC(
        Number(parts.year),
        Number(parts.month) - 1,
        Number(parts.day),
        Number(parts.hour),
        Number(parts.minute),
        Number(parts.second),
      ) +
      (instant % 1000)
    );
  };
  let instant = naive;
  for (let round = 0; round < 3; round++) instant = naive - (shown(instant) - instant);
  return new Date(instant).toISOString().replace("T", " ").slice(0, 23);
}

/** A pair: the engine the products are in, and how they are made there. */
interface Pair {
  name: string;
  good: string[];
  bad: string;
  lacking: string | null;
  /** The products' source's zone. */
  timeZone: string;
  /** Makes the products table on its server; answers the data source's settings. */
  make(): Promise<Record<string, unknown>>;
  drop(): Promise<void>;
  /** How the PostgreSQL copy holds a product's time, as the pair's source reads it. */
  copyTime(wall: string): string;
  copyTimeType: string;
}

const clickhouseAdmin = async (text: string) => {
  const response = await fetch(`${clickhouse.url}/?session_timezone=UTC`, {
    method: "POST",
    body: text,
  });
  if (!response.ok) throw new Error(await response.text());
};

const quoted = (value: string | number | null) =>
  value === null
    ? "NULL"
    : typeof value === "number"
      ? String(value)
      : `'${value.replace(/'/g, "''")}'`;

const PAIRS: Pair[] = [
  {
    name: "ClickHouse",
    good: ["good"],
    bad: "k",
    lacking: clickhouse.url === null ? clickhouse.reason : null,
    timeZone: "Europe/Paris",
    async make() {
      await clickhouseAdmin(`DROP DATABASE IF EXISTS ${DATABASE}`);
      await clickhouseAdmin(`CREATE DATABASE ${DATABASE}`);
      await clickhouseAdmin(`CREATE TABLE ${DATABASE}.products (
          id Nullable(Int32), title Nullable(String), price Nullable(Decimal(38, 10)),
          big Nullable(Int64), ratio Nullable(Float64), made_at Nullable(DateTime64(3, 'UTC'))
        ) ENGINE = MergeTree ORDER BY tuple()`);
      await clickhouseAdmin(
        `INSERT INTO ${DATABASE}.products VALUES ${PRODUCTS.map(
          ([id, title, price, big, ratio, time]) =>
            `(${[id, title, price, big, ratio, time === null ? null : (TIMES[time] ?? null)]
              .map(quoted)
              .join(", ")})`,
        ).join(", ")}`,
      );
      // Backticks, in which ClickHouse reads backslash escapes as in its strings.
      const name = (identifier: string) =>
        `\`${identifier.replace(/[\\`]/g, (char) => `\\${char}`)}\``;
      const text = (value: string | null) =>
        value === null ? "NULL" : `'${value.replace(/[\\']/g, (char) => `\\${char}`)}'`;
      await clickhouseAdmin(`CREATE TABLE ${DATABASE}.${name(HOSTILE)} (
          c0 Int32, ${HOSTILE_COLUMNS.map((column) => `${name(column)} Nullable(String)`).join(", ")}
        ) ENGINE = MergeTree ORDER BY c0`);
      await clickhouseAdmin(
        `INSERT INTO ${DATABASE}.${name(HOSTILE)} VALUES ${HOSTILE_ROWS.map(
          ([key, of]) =>
            `(${key}, ${HOSTILE_COLUMNS.map((column) => text(hostileValue(column, of))).join(", ")})`,
        ).join(", ")}`,
      );
      for (const [table, bytes] of [
        ["refs", "FF"],
        ["dest", "FE"],
      ] as const) {
        await clickhouseAdmin(
          `CREATE TABLE \`${DATABASE}\`.\`${table}\` (id Int32,k String,good String,label String) ENGINE=MergeTree ORDER BY id`,
        );
        await clickhouseAdmin(
          `INSERT INTO \`${DATABASE}\`.\`${table}\` SELECT 1,unhex('${bytes}'),'GB�','first' UNION ALL SELECT 2,'fine','fine','second'`,
        );
      }
      const url = new URL(clickhouse.url ?? "");
      return {
        host: url.hostname,
        port: Number(url.port),
        database: DATABASE,
        user: "default",
        tls: "disable",
      };
    },
    async drop() {
      await clickhouseAdmin(`DROP DATABASE IF EXISTS ${DATABASE}`);
    },
    // An instant: the same instant in PostgreSQL.
    copyTime: (wall) => `${wall}Z`,
    copyTimeType: "timestamptz(3)",
  },
  {
    name: "MariaDB",
    good: ["k", "d", "bits", "flag", "latin"],
    bad: "bad",
    lacking: mariadb.server === null ? mariadb.reason : null,
    timeZone: "America/New_York",
    async make() {
      const server = mariadb.server;
      if (server === null) throw new Error("No MariaDB server.");
      const connection = await mysql2.createConnection({
        host: server.host,
        port: server.port,
        user: server.user,
        password: server.password,
        ...(server.ca ? { ssl: { ca: server.ca } } : {}),
      });
      try {
        await connection.query(`DROP DATABASE IF EXISTS ${DATABASE}`);
        // The server's own collation for this character set: blind to case and to trailing blanks.
        await connection.query(`CREATE DATABASE ${DATABASE} CHARACTER SET utf8mb4`);
        await connection.query(
          `CREATE TABLE \`${DATABASE}\`.refs (id INT PRIMARY KEY, k VARCHAR(20),latin VARCHAR(20) CHARACTER SET latin1,flag TINYINT(1), bits BIT(1),bad TINYINT(1),d DATE,label TEXT)`,
        );
        await connection.query(
          `INSERT INTO \`${DATABASE}\`.refs VALUES (1,'GB',_latin1 0xFF,1,1,2,'2025-01-02','first'),(2,'US',_latin1 0xFE,0,0,0,'2025-01-03','second')`,
        );
        await connection.query(`CREATE TABLE \`${DATABASE}\`.dest LIKE \`${DATABASE}\`.refs`);
        await connection.query(
          `INSERT INTO \`${DATABASE}\`.dest SELECT * FROM \`${DATABASE}\`.refs`,
        );
        await connection.query(`UPDATE \`${DATABASE}\`.dest SET bad=1 WHERE id=1`);
        await connection.query(`CREATE TABLE ${DATABASE}.products (
            id INT NULL, title VARCHAR(40) NULL, price DECIMAL(38, 10) NULL,
            big BIGINT NULL, ratio DOUBLE NULL, made_at DATETIME(3) NULL)`);
        await connection.query(
          `INSERT INTO ${DATABASE}.products VALUES ${PRODUCTS.map(() => "(?, ?, ?, ?, ?, ?)").join(", ")}`,
          PRODUCTS.flatMap(([id, title, price, big, ratio, time]) => [
            id,
            title,
            price,
            big,
            ratio,
            time === null ? null : (TIMES[time] ?? null),
          ]),
        );
        const name = (identifier: string) => `\`${identifier.replaceAll("`", "``")}\``;
        await connection.query(`CREATE TABLE ${DATABASE}.${name(HOSTILE)} (
            c0 INT NOT NULL, ${HOSTILE_COLUMNS.map((column) => `${name(column)} TEXT NULL`).join(", ")})`);
        for (const [key, of] of HOSTILE_ROWS) {
          await connection.query(
            `INSERT INTO ${DATABASE}.${name(HOSTILE)} VALUES (?, ${HOSTILE_COLUMNS.map(() => "?").join(", ")})`,
            [key, ...HOSTILE_COLUMNS.map((column) => hostileValue(column, of))],
          );
        }
      } finally {
        await connection.end();
      }
      return {
        host: server.host,
        port: server.port,
        database: DATABASE,
        user: server.user,
        password: server.password,
        tls: server.ca ? "require" : "disable",
      };
    },
    async drop() {
      const server = mariadb.server;
      if (server === null) return;
      const connection = await mysql2.createConnection({
        host: server.host,
        port: server.port,
        user: server.user,
        password: server.password,
        ...(server.ca ? { ssl: { ca: server.ca } } : {}),
      });
      await connection.query(`DROP DATABASE IF EXISTS ${DATABASE}`);
      await connection.end();
    },
    // A time without a zone, read in New York: the copy holds its wall clock in UTC, its source's zone.
    copyTime: (wall) => utcWallOf(wall, "America/New_York"),
    copyTimeType: "timestamp(3)",
  },
];

let postgres: FreshDatabase | null = null;
let server: TestServer;
let admin: TestClient;
/** The PostgreSQL source's id, and each pair's products' source's id. */
const ids: Record<string, string> = {};

beforeAll(async () => {
  if (!hasPostgres) return;
  postgres = await freshDatabase();
  const client = new pg.Client({ connectionString: postgres.url });
  await client.connect();
  try {
    await client.query(`create table orders (
      id int primary key, product_id int, total numeric(38, 10), big bigint, created_at timestamptz(3))`);
    for (const row of ORDERS) {
      await client.query("insert into orders values ($1, $2, $3, $4, $5)", [...row]);
    }
    const name = (identifier: string) => `"${identifier.replaceAll('"', '""')}"`;
    for (const pair of PAIRS) {
      // The hostile table's copy, under its own name, in a schema of the pair's.
      const schema = `copy_${pair.name.toLowerCase()}`;
      await client.query(`create schema ${schema}`);
      await client.query(`create table ${schema}.${name(HOSTILE)} (
        c0 int not null, ${HOSTILE_COLUMNS.map((column) => `${name(column)} text`).join(", ")})`);
      for (const [key, of] of HOSTILE_ROWS) {
        await client.query(
          `insert into ${schema}.${name(HOSTILE)} values ($1, ${HOSTILE_COLUMNS.map((_, at) => `$${at + 2}`).join(", ")})`,
          [key, ...HOSTILE_COLUMNS.map((column) => hostileValue(column, of))],
        );
      }
      const table = `products_${pair.name.toLowerCase()}`;
      await client.query(`create table ${table} (
        id int, title text, price numeric(38, 10), big bigint, ratio double precision,
        made_at ${pair.copyTimeType})`);
      for (const [id, title, price, big, ratio, time] of PRODUCTS) {
        const wall = time === null ? null : (TIMES[time] ?? null);
        await client.query(`insert into ${table} values ($1, $2, $3, $4, $5, $6)`, [
          id,
          title,
          price,
          big,
          ratio,
          wall === null ? null : pair.copyTime(wall),
        ]);
      }
    }
  } finally {
    await client.end();
  }
  const { builtinEngines } = await import("../src/engines.ts");
  server = await createTestServer({ engines: builtinEngines() });
  admin = await server.setupAdmin();
  const url = new URL(postgres.url);
  ids.postgres = (
    await admin.ok(datasourceRoutes.create, {
      body: {
        name: "Shop",
        engine: "postgres",
        settings: {
          host: url.hostname,
          port: Number(url.port),
          database: url.pathname.slice(1),
          user: decodeURIComponent(url.username),
          password: decodeURIComponent(url.password),
          tls: "disable",
        },
        timeZone: null,
        access: "none",
        cacheTtlSeconds: null,
      },
    })
  ).id;
  for (const pair of PAIRS) {
    if (pair.lacking !== null) continue;
    const settings = await pair.make();
    ids[`${pair.name}Copy`] = (
      await admin.ok(datasourceRoutes.create, {
        body: {
          name: `Second ${pair.name}`,
          engine: pair.name.toLowerCase(),
          settings,
          timeZone: pair.timeZone,
          access: "none",
          cacheTtlSeconds: null,
        },
      })
    ).id;
    ids[pair.name] = (
      await admin.ok(datasourceRoutes.create, {
        body: {
          name: `Catalog in ${pair.name}`,
          engine: pair.name.toLowerCase(),
          settings,
          timeZone: pair.timeZone,
          access: "none",
          cacheTtlSeconds: null,
        },
      })
    ).id;
  }
  await server.services.jobs.runDue();
});

afterAll(async () => {
  await server?.stop();
  for (const pair of PAIRS) if (pair.lacking === null) await pair.drop().catch(() => {});
  await postgres?.drop();
});

const sorted = (rows: unknown[][]) =>
  [...rows].sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));

for (const pair of PAIRS) {
  const lacking = !hasPostgres ? "no PostgreSQL server (set NOVI_TEST_POSTGRES_URL)" : pair.lacking;
  describe.skipIf(lacking !== null)(
    lacking === null
      ? `a question over PostgreSQL and ${pair.name}, answered as one source answers it`
      : `PostgreSQL with ${pair.name} (skipped: ${lacking})`,
    () => {
      it.each([
        ...pair.good.map((key) => ({ key, labels: ["first", "second"] })),
        { key: pair.bad, labels: null },
      ])(
        "checks key $key before a server can collapse different values on transfer",
        async ({ key, labels }) => {
          const from = ids[pair.name],
            to = ids[`${pair.name}Copy`];
          if (!from || !to) throw Error();
          const refs = { datasourceId: from, table: "refs", schema: DATABASE },
            dest = { datasourceId: to, table: "dest", schema: DATABASE };
          // The ways a question can come to such a join are one code for every engine
          // (`transfer-keys.test.ts`): here is what each kind of column is.
          await checkTransfer(admin, refs, dest, [key], labels, undefined, {
            only: "direct",
          });
        },
      );
      const products = (strategy: Join["strategy"], datasourceId?: string): Join => ({
        alias: "p",
        strategy,
        source: {
          type: "table",
          ...(datasourceId ? { datasourceId } : {}),
          schema: datasourceId ? DATABASE : "public",
          table: datasourceId ? "products" : `products_${pair.name.toLowerCase()}`,
        },
        on: call("=", [col("product_id"), col("id", { join: "p" })]),
      });
      /** The question both ways: combined, and with the PostgreSQL copy of the products. */
      const bothWays = (strategy: Join["strategy"], stage: Omit<Stage, "joins">) => {
        const query = (join: Join): StructuredQuery => ({
          type: "structured",
          version: 1,
          datasourceId: ids.postgres ?? "",
          source: { type: "table", schema: "public", table: "orders" },
          stages: [{ ...stage, joins: [join] }],
        });
        return {
          combined: query(products(strategy, ids[pair.name])),
          one: query(products(strategy)),
        };
      };
      const answers = async (strategy: Join["strategy"], stage: Omit<Stage, "joins">) => {
        const { combined, one } = bothWays(strategy, stage);
        const shown = await admin.ok(runRoutes.sql, { body: { query: combined } });
        expect(shown.inputs?.length).toBe(2);
        const results = {
          combined: await runResult(admin, runRoutes.adHoc, { body: { query: combined } }),
          one: await runResult(admin, runRoutes.adHoc, { body: { query: one } }),
        };
        // Each column encoded, and marked where a value is past a double's digits, as one source marks it.
        const described = (result: ResultSet) =>
          result.columns.map((column) => [column.encoding, column.lossy === true]);
        expect(described(results.combined)).toEqual(described(results.one));
        return {
          combined: rowsOf(results.combined),
          one: rowsOf(results.one),
          inputs: shown.inputs ?? [],
        };
      };
      const everything = [
        col("id"),
        col("total"),
        col("big"),
        col("created_at"),
        ...["id", "title", "price", "big", "ratio", "made_at"].map((name) =>
          col(name, { join: "p" }),
        ),
      ];

      it.each(["left", "inner", "right", "full"] as const)(
        "%s join: every value of both sides, the missing ones on each side included",
        async (strategy) => {
          const { combined, one } = await answers(strategy, { fields: everything });
          expect(one.length).toBeGreaterThan(0);
          expect(sorted(combined)).toEqual(sorted(one));
        },
      );

      it("rows sorted by number: in the same order", async () => {
        const { combined, one } = await answers("inner", {
          fields: everything,
          orderBy: [
            { by: col("big", { join: "p" }), direction: "desc" },
            { by: col("id"), direction: "asc" },
          ],
        });
        expect(combined).toEqual(one);
      });

      it("grouped by text with blanks and case: each a group of its own", async () => {
        const { combined, one } = await answers("left", {
          breakouts: [{ name: "title", expr: col("title", { join: "p" }) }],
          aggregations: [
            { name: "count", expr: call("count", []) },
            { name: "total", expr: call("sum", [col("total")]) },
            { name: "most", expr: call("max", [col("big", { join: "p" })]) },
          ],
        });
        expect(sorted(combined)).toEqual(sorted(one));
        expect(combined.length).toBeGreaterThanOrEqual(6);
      });

      const filters: [string, Expr][] = [
        [
          "equal to text that differs only by case or blanks elsewhere",
          call("=", [col("title", { join: "p" }), lit("lamp")]),
        ],
        ["not equal to such text", call("!=", [col("title", { join: "p" }), lit("Lamp")])],
        [
          "on a whole number at its limit",
          call(">=", [col("big", { join: "p" }), lit("9223372036854775807", "number")]),
        ],
        ["on a decimal", call("<", [col("price", { join: "p" }), lit(2)])],
        ["on the question's own source", call(">", [col("total"), lit(0)])],
      ];
      // Only values kept exactly pass these: as doubles, both sides of each would be one number.
      const exact: [string, Expr, number][] = [
        [
          "a decimal past its 37th digit",
          call(">", [
            col("price", { join: "p" }),
            lit("9999999999999999999999999999.9999999998", "number"),
          ]),
          1,
        ],
        [
          "the question's own decimal past its 37th digit",
          call("=", [col("total"), lit("9999999999999999999999999999.9999999998", "number")]),
          1,
        ],
        // Compared where the sources are combined: neither side's source can judge it.
        [
          "a decimal against the other source's, past their 37th digits",
          call(">", [col("price", { join: "p" }), col("total")]),
          1,
        ],
        [
          "a whole number against the other source's, one from its limit",
          call(">", [col("big", { join: "p" }), col("big")]),
          1,
        ],
        [
          "a whole number one from its limit",
          call("<", [col("big", { join: "p" }), lit("-9223372036854775807", "number")]),
          2,
        ],
      ];
      it.each(exact)("filtered on %s: the rows that are exactly so", async (_, filter, rows) => {
        const { combined, one } = await answers("inner", { fields: everything, filters: [filter] });
        expect(sorted(combined)).toEqual(sorted(one));
        expect(combined).toHaveLength(rows);
      });
      it("names hostile to each dialect's quoting, joined from the other source: the same answer under the same names", async () => {
        const hostile = (datasourceId?: string): Join => ({
          alias: "h",
          strategy: "left",
          source: {
            type: "table",
            ...(datasourceId ? { datasourceId } : {}),
            schema: datasourceId ? DATABASE : `copy_${pair.name.toLowerCase()}`,
            table: HOSTILE,
          },
          on: call("=", [col("product_id"), col("c0", { join: "h" })]),
        });
        const query = (join: Join): StructuredQuery => ({
          type: "structured",
          version: 1,
          datasourceId: ids.postgres ?? "",
          source: { type: "table", schema: "public", table: "orders" },
          stages: [
            {
              joins: [join],
              fields: [
                col("id"),
                col("c0", { join: "h" }),
                ...HOSTILE_COLUMNS.map((column) => col(column, { join: "h" })),
              ],
              orderBy: [{ by: col("id"), direction: "asc" }],
            },
          ],
        });
        const combined = await runResult(admin, runRoutes.adHoc, {
          body: { query: query(hostile(ids[pair.name])) },
        });
        const one = await runResult(admin, runRoutes.adHoc, { body: { query: query(hostile()) } });
        expect(rowsOf(combined)).toEqual(rowsOf(one));
        expect(rowsOf(combined).find((row) => row[0] === 2)).toEqual([
          2,
          2,
          ...HOSTILE_COLUMNS.map((column) => `${column} of 2`),
        ]);
        const named = (result: ResultSet) =>
          result.columns.map((column) => [column.name, column.displayName]);
        expect(named(combined)).toEqual(named(one));
        for (const column of HOSTILE_COLUMNS) {
          expect(combined.columns.map((each) => each.name)).toContain(`h__${column}`);
        }
      });

      it.each(filters)(
        "filtered %s: the same rows, whether or not the filter moves to its source",
        async (_, filter) => {
          const { combined, one } = await answers("inner", {
            fields: everything,
            filters: [filter],
          });
          expect(sorted(combined)).toEqual(sorted(one));
        },
      );
    },
  );
}

/** An input of texts that take the server's whole limit for one, on ClickHouse, whose dialect marks a text it checks. */
describe.skipIf(clickhouse.url === null)(
  clickhouse.url === null
    ? `the byte limit of an input on ClickHouse (skipped: ${clickhouse.reason})`
    : "the byte limit of an input on ClickHouse",
  () => {
    const LIMIT = 1024 * 1024;
    const database = `${DATABASE}_limit`;
    let small: TestServer;
    let client: TestClient;
    let from = "";
    let to = "";
    beforeAll(async () => {
      await clickhouseAdmin(`DROP DATABASE IF EXISTS ${database}`);
      await clickhouseAdmin(`CREATE DATABASE ${database}`);
      // 1,024 bytes a value as an input counts them, 1,024 times over; and one value more.
      const code = "concat(repeat('界', 340), 'x')";
      for (const [table, more] of [
        ["full", ""],
        ["past", "UNION ALL SELECT 'one more'"],
      ])
        await clickhouseAdmin(
          `CREATE TABLE ${database}.${table} ENGINE = MergeTree ORDER BY code AS SELECT ${code} AS code FROM numbers(1024) ${more}`,
        );
      await clickhouseAdmin(
        `CREATE TABLE ${database}.labels ENGINE = MergeTree ORDER BY code AS SELECT ${code} AS code, 'found' AS label`,
      );
      const { builtinEngines } = await import("../src/engines.ts");
      small = await createTestServer({
        engines: builtinEngines(),
        runLimits: { maxResultBytes: LIMIT },
      });
      client = await small.setupAdmin();
      const url = new URL(clickhouse.url ?? "");
      const create = async (name: string) =>
        (
          await client.ok(datasourceRoutes.create, {
            body: {
              name,
              engine: "clickhouse",
              settings: {
                host: url.hostname,
                port: Number(url.port),
                database,
                user: "default",
                tls: "disable",
              },
              timeZone: null,
              access: "none",
              cacheTtlSeconds: null,
            },
          })
        ).id;
      from = await create("Codes");
      to = await create("Labels");
      await small.services.jobs.runDue();
    });
    afterAll(async () => {
      await small?.stop();
      await clickhouseAdmin(`DROP DATABASE IF EXISTS ${database}`);
    });

    const query = (table: string): StructuredQuery => ({
      type: "structured",
      version: 1,
      datasourceId: from,
      source: { type: "table", schema: database, table },
      stages: [
        {
          joins: [
            {
              alias: "l",
              strategy: "inner",
              source: { type: "table", datasourceId: to, schema: database, table: "labels" },
              on: call("=", [col("code"), col("code", { join: "l" })]),
            },
          ],
          breakouts: [{ name: "label", expr: col("label", { join: "l" }) }],
          aggregations: [{ name: "n", expr: call("count", []) }],
        },
      ],
    });

    it("counts the person's text, not the mark Novi reads it by", async () => {
      expect(
        rowsOf(await runResult(client, runRoutes.adHoc, { body: { query: query("full") } })),
      ).toEqual([["found", 1024]]);
      const refused = await runError(client, runRoutes.adHoc, { body: { query: query("past") } });
      expect(refused.message).toMatch(/holds more than Novi reads of one input/);
    });
  },
);
