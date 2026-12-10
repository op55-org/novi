import http from "node:http";
import type { AddressInfo } from "node:net";
import { valueAt } from "@novi/core";
import { describe, expect, inject, it } from "vitest";
import {
  exactNumbers,
  influxdbBaseType,
  influxdbTemporalStorage,
  isTag,
  planSchema,
  valueReader,
} from "../src/drivers/influxdb/types.ts";
import {
  type Connection,
  collect,
  createConnectContext,
  type IntrospectedTable,
  influxdbDriver,
  type RunOptions,
  type StopOutcome,
} from "../src/index.ts";
import { describeConformance, type Engine } from "./support/conformance.ts";

/**
 * The InfluxDB driver against a real InfluxDB 3 Core, started for the run
 * from NOVI_TEST_INFLUXDB (`scripts/influxdb-test-server.mjs`), whose own
 * zone is New York so that nothing may depend on it. Each part has a
 * database of its own. Without the binary, the server's tests are skipped
 * and say how to get it; the driver's logic that needs no server runs
 * always.
 */

declare module "vitest" {
  export interface ProvidedContext {
    influxdb: { url: string | null; token: string | null; reason: string | null };
  }
}

const server = inject("influxdb");

/** Sends a request to the server as its administrator, apart from the driver. */
async function admin(method: string, path: string, body?: unknown): Promise<string> {
  const response = await fetch(`${server.url}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${server.token}`,
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
    },
    body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
  });
  const output = await response.text();
  if (!response.ok) throw new Error(output);
  return output;
}

/** Writes line protocol to `database`, times in nanoseconds. */
const write = (database: string, lines: string[]) =>
  admin("POST", `/api/v3/write_lp?db=${database}&precision=nanosecond`, lines.join("\n"));

/** A table with tags and typed fields, made before any row is written. */
const table = (database: string, name: string, tags: string[], fields: [string, string][]) =>
  admin("POST", "/api/v3/configure/table", {
    db: database,
    table: name,
    tags,
    fields: fields.map(([field, type]) => ({ name: field, type })),
  });

/**
 * A database of its own for one part of the tests, with the fixture in
 * InfluxDB's shape: every table has a `time`; `orders` has a tag; there are
 * no views, keys, or decimals. `gone` is made and deleted, so it is listed
 * by the server under its deleted name (`gone-` and the time), and
 * `metrics-20261210T044821` is a table its writer named so.
 */
async function fixture(name: string): Promise<{ database: string; drop(): Promise<void> }> {
  const database = `novi_${name}_${process.pid}`;
  await admin("POST", "/api/v3/configure/database", { db: database });
  await table(
    database,
    "customers",
    [],
    [
      ["id", "int64"],
      ["name", "utf8"],
    ],
  );
  await table(
    database,
    "orders",
    ["region"],
    [
      ["id", "int64"],
      ["customer_id", "int64"],
      ["total", "float64"],
    ],
  );
  await write(database, [
    `customers id=1i,name="Ann Okafor" 1`,
    `customers id=2i,name="Bo Lindqvist" 2`,
    `customers id=3i,name="O'Brien; DROP TABLE customers" 3`,
    "orders,region=north id=1i,customer_id=1i,total=25.5 1704189600000000000",
    "orders,region=north id=2i,customer_id=1i,total=150 1706958000000000000",
    "orders,region=south id=3i,customer_id=2i,total=300.25 1709553600000000000",
    // A third table, so a listing has a middle to go on from.
    "readings,host=alpha usage=21.5 1709553600000000000",
    "gone v=1i 1",
    "metrics-20261210T044821 v=2i 2",
  ]);
  await admin("DELETE", `/api/v3/configure/table?db=${database}&table=gone`);
  return {
    database,
    async drop() {
      await admin("DELETE", `/api/v3/configure/database?db=${database}&hard_delete_at=now`).catch(
        () => undefined,
      );
    },
  };
}

const port = () => Number(new URL(server.url ?? "http://127.0.0.1:1").port);

const settings = (database: string, extra: Record<string, unknown> = {}) => ({
  host: "127.0.0.1",
  port: port(),
  database,
  token: server.token,
  tls: "disable",
  maxConnections: 1,
  ...extra,
});

/** The type each kind of parameter is cast to, as the dialect binds it. */
const CASTS: Record<string, string> = {
  text: "VARCHAR",
  integer: "BIGINT",
  number: "DOUBLE",
  boolean: "BOOLEAN",
};

/**
 * `types_demo` as InfluxDB's SQL makes it: its tables hold no dates,
 * decimals, binary values, or JSON, but its statements do. Each value is
 * missing in the second row, in its own type.
 */
const TYPES_DEMO = `SELECT id,
  CASE WHEN id = 1 THEN CAST(42 AS INT) END AS small_int,
  CASE WHEN id = 1 THEN CAST(9007199254740993 AS BIGINT) END AS big_int,
  CASE WHEN id = 1 THEN CAST(1.25 AS DOUBLE) END AS ratio,
  CASE WHEN id = 1 THEN CAST('12345.67' AS DECIMAL(12, 2)) END AS amount,
  CASE WHEN id = 1 THEN CAST('12345678901234567890.123' AS DECIMAL(38, 6)) END AS wide,
  CASE WHEN id = 1 THEN true END AS flag,
  CASE WHEN id = 1 THEN DATE '2024-03-10' END AS day,
  CASE WHEN id = 1 THEN CAST('2024-03-10 12:30:00' AS TIMESTAMP) END AS local_ts,
  CASE WHEN id = 1 THEN arrow_cast(CAST('2024-03-10 12:30:00' AS TIMESTAMP), 'Timestamp(ns, "UTC")') END AS instant,
  CASE WHEN id = 1 THEN CAST('13:45:30' AS TIME) END AS clock,
  CASE WHEN id = 1 THEN CAST('ab' AS BYTEA) END AS bytes,
  CASE WHEN id = 1 THEN named_struct('a', 1) END AS doc,
  CASE WHEN id = 1 THEN 'héllo' END AS label
FROM (VALUES (1), (2)) AS t(id)
ORDER BY id`;

/** What a listing of the fixture must say in InfluxDB's terms. */
function listing(tables: readonly IntrospectedTable[]): void {
  const byName = new Map(tables.map((each) => [each.name, each]));
  // What the server's catalog says is deleted is left out, whatever the names.
  expect([...byName.keys()].sort()).toEqual([
    "customers",
    "metrics-20261210T044821",
    "orders",
    "readings",
  ]);
  const customers = byName.get("customers");
  expect(customers).toMatchObject({ schema: null, kind: "table", description: null });
  expect(customers?.columns.map((column) => [column.name, column.baseType])).toEqual([
    ["id", "integer"],
    ["name", "string"],
    ["time", "datetime"],
  ]);
  // A field may be missing in any row; the time never is.
  expect(customers?.columns.map((column) => column.nullable)).toEqual([true, true, false]);
  expect(customers?.columns[2]).toMatchObject({
    databaseType: "Timestamp(ns)",
    temporalStorage: "instant",
    primaryKey: false,
    declaredPrimaryKey: false,
  });
  expect(customers).toMatchObject({ partitionKey: ["time"], sortKey: ["time"] });
  const orders = byName.get("orders");
  const region = orders?.columns.find((column) => column.name === "region");
  // A tag: text, which its files are sorted by before time.
  expect(region).toMatchObject({ baseType: "string", databaseType: "Dictionary(Int32, Utf8)" });
  expect(orders).toMatchObject({ partitionKey: ["time"], sortKey: ["region", "time"] });
  expect(orders?.columns.find((column) => column.name === "total")?.baseType).toBe("float");
  // Rows still in the write buffer are not counted, and the server is never asked to count them.
  expect(orders?.rowEstimate === null || typeof orders?.rowEstimate === "number").toBe(true);
}

describe("InfluxDB's types", () => {
  it("are read by their Arrow names", () => {
    const cases: [string, string, string | null][] = [
      ["Int64", "integer", null],
      ["UInt64", "integer", null],
      ["Float64", "float", null],
      ["Float32", "float", null],
      ["Decimal128(12, 2)", "decimal", null],
      ["Decimal256(50, 2)", "decimal", null],
      ["Utf8", "string", null],
      ["Utf8View", "string", null],
      ["LargeUtf8", "string", null],
      ["Dictionary(Int32, Utf8)", "string", null],
      ["Boolean", "boolean", null],
      ["Timestamp(ns)", "datetime", "instant"],
      ['Timestamp(ns, "UTC")', "datetime", "instant"],
      ["Timestamp(ms)", "datetime", "instant"],
      ["Date32", "date", "date"],
      ["Date64", "date", "date"],
      ["Time64(ns)", "time", null],
      ["Binary", "binary", null],
      ["List(Int64)", "json", null],
      ['Struct("a": Int64)', "json", null],
      ["Interval(MonthDayNano)", "string", null],
      ["Duration(s)", "string", null],
      ["Null", "unknown", null],
    ];
    for (const [type, base, storage] of cases) {
      expect({
        type,
        base: influxdbBaseType(type),
        storage: influxdbTemporalStorage(type),
      }).toEqual({ type, base, storage });
    }
    expect(isTag("Dictionary(Int32, Utf8)")).toBe(true);
    expect(isTag("Dictionary(Int32, Int64)")).toBe(false);
    expect(isTag("Utf8")).toBe(false);
  });

  it("are read from JSON lines exactly", () => {
    const row = exactNumbers(
      '{"i":18446744073709551615,"d":1.50,"f":0.1,"t":"2026-03-01T04:59:59.999999999","z":"2026-03-01T05:00:00Z","b":"6162","j":{"a":12345678901234567890},"s":"x"}',
    ) as Record<string, unknown>;
    expect(valueReader("UInt64")(row.i)).toBe("18446744073709551615");
    expect(valueReader("Decimal128(10, 2)")(row.d)).toBe("1.50");
    expect(valueReader("Float64")(row.f)).toBe(0.1);
    // As the 32-bit float it is, not the double nearest its text.
    expect(valueReader("Float32")(row.f)).toBe(Math.fround(0.1));
    // A timestamp without a zone is an instant on UTC.
    expect(valueReader("Timestamp(ns)")(row.t)).toBe("2026-03-01T04:59:59.999999999Z");
    expect(valueReader('Timestamp(ns, "UTC")')(row.z)).toBe("2026-03-01T05:00:00Z");
    // As an InfluxQL plan writes the same types.
    expect(valueReader("Timestamp(Nanosecond, None)")(row.t)).toBe(
      "2026-03-01T04:59:59.999999999Z",
    );
    expect(valueReader('Timestamp(Nanosecond, Some("UTC"))')(row.z)).toBe("2026-03-01T05:00:00Z");
    expect(valueReader("Binary")(row.b)).toEqual({ byteLength: 2 });
    expect(valueReader('Struct("a": Int64)')(row.j)).toBe('{"a":12345678901234567890}');
    expect(valueReader("Dictionary(Int32, Utf8)")(row.s)).toBe("x");
    // A value the line leaves out is missing.
    expect(valueReader("Int64")(row.missing)).toBeNull();
    expect(valueReader("Float64")(undefined)).toBeNull();
  });
});

describe("an InfluxQL plan's schema", () => {
  const plan = (schema: string) =>
    `SortPreservingMergeExec: [time@1 ASC NULLS LAST], schema=[${schema}]\n  SortExec: expr=[time@1 ASC NULLS LAST], schema=[other:Int64]`;

  it("is read as the first operator's columns and their Arrow types", () => {
    expect(
      planSchema(
        plan(
          'iox::measurement:Dictionary(Int32, Utf8), time:Timestamp(Nanosecond, Some("Europe/London")), mean:Float64;N',
        ),
      ),
    ).toEqual([
      { name: "iox::measurement", type: "Dictionary(Int32, Utf8)" },
      { name: "time", type: 'Timestamp(Nanosecond, Some("Europe/London"))' },
      { name: "mean", type: "Float64" },
    ]);
    expect(planSchema("EmptyExec, schema=[]")).toEqual([]);
  });

  it("reads a name holding a colon or a comma where only one reading fits", () => {
    expect(planSchema(plan("a, b:Int64:Float64;N"))).toEqual([
      { name: "a, b:Int64", type: "Float64" },
    ]);
    expect(planSchema(plan("schema=[x:Utf8"))).toEqual([{ name: "schema=[x", type: "Utf8" }]);
  });

  it("ends each name at the first type that a comma follows, and is not read without one", () => {
    // One column named `x:Int64, y` is read as two: the driver refuses its rows.
    expect(planSchema(plan("x:Int64, y:Float64;N"))).toEqual([
      { name: "x", type: "Int64" },
      { name: "y", type: "Float64" },
    ]);
    expect(planSchema("ProjectionExec: expr=[a]")).toBeUndefined();
    expect(planSchema(plan("time:timestamp"))).toBeUndefined();
  });
});

describe("InfluxDB's refusals", () => {
  it("says what to do when a question reaches more files than InfluxDB 3 Core reads at once", async () => {
    // A server that answers as Core does, and refuses every statement with Core's file limit.
    const fake = http.createServer((request, response) => {
      if (request.url === "/ping") {
        response.setHeader("Content-Type", "application/json");
        response.end(JSON.stringify({ product_name: "InfluxDB 3 Core", version: "3.12.3" }));
        return;
      }
      request.resume();
      request.on("end", () => {
        response.statusCode = 500;
        response.end(
          "External error: Query would scan 432 Parquet files, exceeding the file limit. InfluxDB 3 Core caps file access to prevent performance degradation and memory issues.",
        );
      });
    });
    await new Promise<void>((resolve) => fake.listen(0, "127.0.0.1", resolve));
    const { port } = fake.address() as AddressInfo;
    const connection = await influxdbDriver().connect(
      { host: "127.0.0.1", port, database: "sensors", token: "apiv3_x", tls: "disable" },
      createConnectContext(),
    );
    try {
      const error = await connection
        .run(
          { kind: "sql", text: "SELECT count(*) FROM cpu", params: [], kinds: [] },
          {
            runId: "0193a000-0000-7000-8000-00000000f11e",
            signal: new AbortController().signal,
            timeoutMs: 10_000,
          },
        )
        .then(
          () => null,
          (failure: unknown) => failure as { code?: string; message: string },
        );
      expect(error).toMatchObject({
        code: "query-failed",
        message: expect.stringMatching(
          /Filter it to a shorter time, or ask an administrator to raise InfluxDB's --query-file-limit/,
        ),
      });
    } finally {
      await connection.close();
      await new Promise((resolve) => fake.close(resolve));
    }
  });
});

describe("InfluxDB's connection form", () => {
  it("keeps the token secret and verifies TLS by default", () => {
    const controls = influxdbDriver().form.sections.flatMap((section) => section.controls);
    expect(controls.find((control) => control.key === "token")?.kind).toBe("secret");
    expect(controls.find((control) => control.key === "tls")).toMatchObject({ default: "verify" });
    expect(controls.find((control) => control.key === "port")).toMatchObject({ default: 8181 });
    expect(
      controls.filter((control) => control.advanced === true).map((control) => control.key),
    ).toEqual(["caCertificate", "maxConnections"]);
  });
});

if (server.url === null || server.token === null) {
  describe.skip(`InfluxDB: ${server.reason}`, () => {
    it("is skipped", () => undefined);
  });
} else {
  describeConformance("InfluxDB", async (): Promise<Engine> => {
    const { database, drop } = await fixture("conformance");
    return {
      driver: influxdbDriver(),
      config: settings(database),
      context: createConnectContext(),
      param: (n, kind) => `CAST($${n} AS ${CASTS[kind] ?? "VARCHAR"})`,
      // Adds numbers up for many seconds, and returns one row at the end.
      slowQuery: "SELECT sum(value) AS s FROM generate_series(1, 5000000000)",
      manyRows: (count) =>
        `SELECT value AS x, 'row ' || CAST(value AS VARCHAR) AS label FROM generate_series(1, ${count}) ORDER BY value`,
      wideRows: (count, width) =>
        `SELECT value AS x, repeat('x', ${width}) AS label FROM generate_series(1, ${count}) ORDER BY value`,
      // Eight bytes to InfluxDB (a 64-bit number), a few to Novi.
      denseRows: (count) =>
        `SELECT CAST(value % 2 AS BIGINT) AS x FROM generate_series(1, ${count})`,
      schema: null,
      comments: false,
      wideDecimals: true,
      createdAt: "instant",
      typesDemo: TYPES_DEMO,
      listing,
      stopWithinMs: 3000,
      // InfluxDB cannot say whether a statement stopped: its stops are held
      // to the run's own time limit, which the suite does not wait for.
      confirmsStops: false,
      failures: [
        {
          name: "a port nothing listens on",
          config: settings(database, { port: 1 }),
          code: "datasource-unavailable",
          message: /127\.0\.0\.1:1\b/,
        },
        {
          name: "a cloud metadata address",
          config: settings(database, { host: "169.254.169.254" }),
          code: "forbidden",
          message: /link-local/,
        },
        {
          name: "a host the operator does not allow",
          config: settings(database),
          context: createConnectContext({ allowedHosts: ["db.internal"] }),
          code: "forbidden",
          message: /NOVI_ALLOWED_HOSTS/,
        },
        {
          name: "a wrong token",
          config: settings(database, { token: "apiv3_not-the-token" }),
          code: "datasource-unavailable",
          message: /refused the token/,
        },
        {
          name: "encryption a server does not offer",
          config: settings(database, { tls: "require" }),
          code: "datasource-unavailable",
          message: /TLS|closed/,
        },
        {
          name: "a database that is not there",
          config: settings("nowhere"),
          code: "datasource-unavailable",
          message: /no database named "nowhere"/,
        },
        {
          name: "no host",
          config: settings(database, { host: "" }),
          code: "invalid-request",
          message: /host/,
        },
        {
          name: "no token",
          config: settings(database, { token: undefined }),
          code: "invalid-request",
          message: /token/,
        },
      ],
      stop: drop,
    };
  });

  describe("InfluxDB's tables, where the token may not read the server's catalog", () => {
    it("are every table the database lists: the server says nothing of which were deleted", async () => {
      const { database, drop } = await fixture("catalog");
      // In front of the server, refusing what a token for this database alone is refused: the
      // server's own catalog, `_internal`.
      const proxy = http.createServer((request, response) => {
        const chunks: Buffer[] = [];
        request.on("data", (chunk: Buffer) => chunks.push(chunk));
        request.on("end", async () => {
          const body = Buffer.concat(chunks);
          const asked = body.length > 0 ? (JSON.parse(body.toString()) as { db?: unknown }) : {};
          if (asked.db === "_internal") {
            response.statusCode = 403;
            response.end("token does not have permission to access database _internal");
            return;
          }
          const answer = await fetch(`${server.url}${request.url}`, {
            method: request.method,
            headers: {
              Authorization: String(request.headers.authorization),
              "Content-Type": String(request.headers["content-type"] ?? "application/json"),
            },
            body: request.method === "GET" ? undefined : body,
          });
          response.statusCode = answer.status;
          response.end(Buffer.from(await answer.arrayBuffer()));
        });
      });
      await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
      const connection = await influxdbDriver().connect(
        { ...settings(database), port: (proxy.address() as AddressInfo).port },
        createConnectContext(),
      );
      try {
        const names: string[] = [];
        for await (const page of connection.introspect()) names.push(...page.map((t) => t.name));
        expect(names.filter((name) => !name.startsWith("gone-"))).toEqual([
          "customers",
          "metrics-20261210T044821",
          "orders",
          "readings",
        ]);
        expect(names.filter((name) => /^gone-\d{8}T\d{6}$/.test(name))).toHaveLength(1);
      } finally {
        await connection.close();
        await new Promise((resolve) => proxy.close(resolve));
        await drop();
      }
    });
  });

  describe("InfluxDB runs", () => {
    let connection: Connection;
    let made: string;
    let drop: () => Promise<void>;
    let runs = 0;
    const options = (extra: Partial<RunOptions> = {}): RunOptions => ({
      runId: `0193a000-0000-7000-8000-${String(++runs).padStart(12, "0")}`,
      signal: new AbortController().signal,
      timeoutMs: 20_000,
      ...extra,
    });
    const sql = (text: string) => ({ kind: "sql", text, params: [], kinds: [] });
    const failure = async (work: Promise<unknown>) => {
      try {
        await work;
      } catch (error) {
        return error as { code?: string; message: string };
      }
      throw new Error("Expected the work to fail.");
    };
    const rows = async (text: string) => {
      const result = await collect(await connection.run(sql(text), options()), {
        maxRows: 1000,
        maxBytes: 10_000_000,
        timeZone: "UTC",
        sourceTimeZone: "UTC",
      });
      return result.columns.map((column) =>
        Array.from({ length: result.rowCount }, (_, row) => valueAt(column.data, row)),
      );
    };

    it("opens", async () => {
      const fixed = await fixture("runs");
      made = fixed.database;
      drop = fixed.drop;
      connection = await influxdbDriver().connect(settings(made), createConnectContext());
      const { version } = await connection.test();
      expect(version).toMatch(/^InfluxDB 3 Core 3\./);
    });

    it("reads a statement's strings and comments as DataFusion does", async () => {
      // A semicolon inside a string, a `$$` string, an `E''` string, or a comment is not a second statement.
      expect(await rows("SELECT 'a;b' AS a, $$c;d$$ AS b, E'e\\'f;' AS c /* ; */ -- ;")).toEqual([
        ["a;b"],
        ["c;d"],
        ["e'f;"],
      ]);
      for (const text of ["SELECT 1; SELECT 2", "SELECT 1 /* a */; DELETE FROM customers"]) {
        expect((await failure(connection.run(sql(text), options()))).code).toBe("invalid-query");
      }
    });

    it("refuses what it cannot describe or tell apart", async () => {
      for (const text of ["SHOW TABLES", "EXPLAIN SELECT 1", "COPY (SELECT 1) TO '/tmp/x.csv'"]) {
        expect({ text, code: (await failure(connection.run(sql(text), options()))).code }).toEqual({
          text,
          code: "invalid-query",
        });
      }
      // A join's columns of one name arrive under that name once in each row.
      const twice = await failure(
        connection.run(
          sql("SELECT * FROM customers c JOIN orders o ON c.id = o.customer_id"),
          options(),
        ),
      );
      expect(twice).toMatchObject({
        code: "invalid-query",
        message: expect.stringMatching(/"id"/),
      });
    });

    it("says a query failed when the server stops sending a result before its end", async () => {
      // The cast fails on a row far past the first batches, which have been sent by then.
      const handle = await connection.run(
        sql(
          "SELECT CAST(CASE WHEN value = 900000 THEN 'x' ELSE CAST(value AS VARCHAR) END AS BIGINT) AS n FROM generate_series(1, 1000000)",
        ),
        options(),
      );
      let read = 0;
      const error = await failure(
        (async () => {
          for await (const batch of handle.batches) read += batch.length;
        })(),
      );
      expect(error).toMatchObject({
        code: "query-failed",
        message: expect.stringMatching(/stopped sending this result before its end/),
      });
      expect(read).toBeLessThan(1_000_000);
    });

    it("holds a stop it cannot confirm to the run's own time limit, and says why", async () => {
      const stopped: Promise<StopOutcome>[] = [];
      const started = Date.now();
      const error = await failure(
        connection.run(
          sql("SELECT sum(value) AS s FROM generate_series(1, 5000000000)"),
          options({ timeoutMs: 300, lingering: (stop) => stopped.push(stop) }),
        ),
      );
      expect(error.code).toBe("query-timeout");
      expect(stopped).toHaveLength(1);
      const outcome = await stopped[0];
      // The run's limit and the margin above it (`RunControl.engineLimit`).
      expect(Date.now() - started).toBeGreaterThanOrEqual(2000);
      expect(outcome).toEqual({
        confirmed: false,
        reason: expect.stringMatching(/cannot say whether a statement stopped/),
      });
      expect((await rows("SELECT 7 AS seven"))[0]).toEqual([7]);
    }, 30_000);

    it("holds no place for a statement the server refused in its answer, which ended", async () => {
      const stopped: Promise<StopOutcome>[] = [];
      // Planned and sent, then refused by the server as it runs: InfluxQL naming another database.
      const error = await failure(
        connection.run(
          { kind: "influxql", text: "SHOW MEASUREMENTS ON elsewhere", params: [], kinds: [] },
          options({ lingering: (stop) => stopped.push(stop) }),
        ),
      );
      expect(error.code).toBe("query-failed");
      expect(stopped).toEqual([]);
    });

    describe("in InfluxQL", () => {
      const influxql = (text: string, params: unknown[] = [], kinds: string[] = []) => ({
        kind: "influxql",
        text,
        params,
        kinds,
      });
      const read = async (request: ReturnType<typeof influxql>) => {
        const result = await collect(await connection.run(request, options()), {
          maxRows: 1000,
          maxBytes: 10_000_000,
          timeZone: "UTC",
          sourceTimeZone: "UTC",
        });
        return {
          columns: result.columns.map((column) => [column.name, column.baseType]),
          values: result.columns.map((column) =>
            Array.from({ length: result.rowCount }, (_, row) => valueAt(column.data, row)),
          ),
        };
      };
      const NORTH = [Date.parse("2024-01-02T10:00:00Z"), Date.parse("2024-02-03T11:00:00Z")];

      it("reads each column by the type its plan gives, values bound by name", async () => {
        expect(
          await read(
            influxql(
              "SELECT total, region FROM orders WHERE region = $1 AND total > $2",
              ["north", 1],
              ["text", "integer"],
            ),
          ),
        ).toEqual({
          columns: [
            ["iox::measurement", "string"],
            ["time", "datetime"],
            ["total", "float"],
            ["region", "string"],
          ],
          values: [["orders", "orders"], NORTH, [25.5, 150], ["north", "north"]],
        });
        // A time as text, and a regular expression the lexer leaves alone.
        const since = await read(
          influxql(
            "SELECT total FROM orders WHERE time >= $1 AND region =~ /^no'?/",
            ["2024-02-03T11:00:00.000Z"],
            ["instant"],
          ),
        );
        expect(since.values[2]).toEqual([150]);
      });

      it("answers each SHOW statement InfluxDB 3 answers, with the columns of its answer", async () => {
        const text = (column: string) => [column, "string"];
        const shows: [string, string[][], unknown[][]][] = [
          [
            "SHOW MEASUREMENTS WITH MEASUREMENT =~ /^(customers|orders)$/",
            [text("iox::measurement"), text("name")],
            [
              ["measurements", "measurements"],
              ["customers", "orders"],
            ],
          ],
          [
            "SHOW FIELD KEYS FROM orders",
            [text("iox::measurement"), text("fieldKey"), text("fieldType")],
            [
              ["orders", "orders", "orders"],
              ["customer_id", "id", "total"],
              ["integer", "integer", "float"],
            ],
          ],
          [
            "SHOW TAG KEYS FROM orders",
            [text("iox::measurement"), text("tagKey")],
            [["orders"], ["region"]],
          ],
          // Its values are the last day's unless the statement says another time.
          [
            'SHOW TAG VALUES FROM readings WITH KEY = "host" WHERE time > 0',
            [text("iox::measurement"), text("key"), text("value")],
            [["readings"], ["host"], ["alpha"]],
          ],
          [
            "SHOW RETENTION POLICIES",
            [text("iox::database"), text("name"), text("duration")],
            [[made], ["autogen"], ["0s"]],
          ],
        ];
        for (const [statement, columns, values] of shows) {
          expect({ statement, ...(await read(influxql(statement))) }).toEqual({
            statement,
            columns,
            values,
          });
        }
      });

      it("refuses every other SHOW statement of InfluxQL in words true of it, before it is sent", async () => {
        // Every SHOW of InfluxQL's reference that InfluxDB 3 does not answer, with what follows
        // its class where its grammar needs it.
        const unanswered = [
          ["CONTINUOUS QUERIES", ""],
          ["DIAGNOSTICS", ""],
          ["FIELD KEY CARDINALITY", ""],
          ["FIELD KEY EXACT CARDINALITY", ""],
          ["GRANTS", " FOR admin"],
          ["MEASUREMENT CARDINALITY", ""],
          ["MEASUREMENT EXACT CARDINALITY", ""],
          ["QUERIES", ""],
          ["SERIES", ""],
          ["SERIES CARDINALITY", ""],
          ["SERIES EXACT CARDINALITY", ""],
          ["SHARD GROUPS", ""],
          ["SHARDS", ""],
          ["STATS", ""],
          ["SUBSCRIPTIONS", ""],
          ["TAG KEY CARDINALITY", ""],
          ["TAG KEY EXACT CARDINALITY", ""],
          ["TAG VALUES CARDINALITY", ' WITH KEY = "host"'],
          ["TAG VALUES EXACT CARDINALITY", ' WITH KEY = "host"'],
          ["USERS", ""],
        ];
        const answers =
          "SHOW MEASUREMENTS, SHOW FIELD KEYS, SHOW TAG KEYS, SHOW TAG VALUES, and SHOW RETENTION POLICIES";
        for (const [words, rest] of unanswered) {
          const statement = `SHOW ${words}${rest}`;
          // The server refuses it as it parses it, so what Novi says of it is true.
          await expect(
            admin("POST", "/api/v3/query_influxql", { db: made, q: statement, format: "jsonl" }),
          ).rejects.toThrow(/invalid SHOW/);
          const error = await failure(connection.run(influxql(statement), options()));
          expect({ statement, code: error.code, message: error.message }).toEqual({
            statement,
            code: "unsupported",
            message: `InfluxDB 3 answers ${answers}, and no other: SHOW ${words} is not one of them.`,
          });
        }
        // One that is no class at all.
        expect((await failure(connection.run(influxql("SHOW NOTHING"), options()))).message).toBe(
          `InfluxDB 3 answers ${answers}, and no other: This SHOW statement is not one of them.`,
        );
        // The server's other databases are not this data source's.
        expect(
          await admin("POST", "/api/v3/query_influxql", {
            db: made,
            q: "SHOW DATABASES",
            format: "jsonl",
          }),
        ).toContain(`"iox::database":"${made}"`);
        const databases = await failure(connection.run(influxql("SHOW DATABASES"), options()));
        expect({ code: databases.code, message: databases.message }).toEqual({
          code: "unsupported",
          message:
            "A data source reads one database, so Novi does not run SHOW DATABASES, which lists the server's others. Its own measurements are listed by SHOW MEASUREMENTS.",
        });
      });

      it("compares a whole number past 2^53 exactly", async () => {
        await write(made, [
          "orders,region=east id=9007199254740993i,customer_id=3i,total=1 1709553600000000001",
        ]);
        const byId = async (id: unknown, kind: string) =>
          (await read(influxql("SELECT total FROM orders WHERE id = $1", [id], [kind]))).values[2];
        expect(await byId("9007199254740993", "exact")).toEqual([1]);
        expect(await byId("9007199254740992", "exact")).toEqual([]);
      });

      it("compares an unsigned whole number past the signed limit exactly", async () => {
        await write(made, [
          "uints,host=one n=18446744073709551615u 1709553600000000001",
          "uints,host=two n=9223372036854775808u 1709553600000000002",
        ]);
        const byN = async (n: string) =>
          (await read(influxql("SELECT n FROM uints WHERE n = $1", [n], ["exact"]))).values[2];
        expect(await byN("18446744073709551615")).toEqual(["18446744073709551615"]);
        expect(await byN("9223372036854775808")).toEqual(["9223372036854775808"]);
        expect(await byN("18446744073709551614")).toEqual([]);
      });

      it("shows times in a zone it is asked for as the instants they are", async () => {
        const zoned = await read(
          influxql("SELECT total FROM orders WHERE region = 'north' tz('America/New_York')"),
        );
        expect(zoned.values[1]).toEqual(NORTH);
      });

      it("runs SHOW statements, which only read", async () => {
        const shown = await read(influxql("SHOW MEASUREMENTS"));
        expect(shown.columns).toEqual([
          ["iox::measurement", "string"],
          ["name", "string"],
        ]);
        expect(shown.values[1]).toEqual(expect.arrayContaining(["customers", "orders"]));
      });

      it("refuses what does not only read, more than one statement, and columns it cannot tell apart", async () => {
        const refusal = async (text: string) => {
          const error = await failure(connection.run(influxql(text), options()));
          return `${error.code}: ${error.message}`;
        };
        expect(await refusal("DELETE FROM orders")).toMatch(
          /^invalid-query: This DELETE statement would change/,
        );
        expect(await refusal("-- a\nDROP MEASUREMENT orders")).toMatch(
          /^invalid-query: This DROP statement/,
        );
        expect(await refusal("SELECT total FROM orders; SELECT id FROM orders")).toMatch(
          /^invalid-query: Run one statement at a time/,
        );
        expect(await refusal("/* SELECT total FROM orders")).toMatch(
          /^invalid-query: A comment in this query is not closed/,
        );
        // Its plan reads as two columns, `x` and `y`; its rows name one.
        const misread = await failure(read(influxql('SELECT total AS "x:Int64, y" FROM orders')));
        expect(`${misread.code}: ${misread.message}`).toMatch(
          /^invalid-query: Novi cannot tell this query's columns apart/,
        );
        expect(await refusal("   ")).toMatch(/^invalid-query: There is no statement to run/);
      });
    });

    it("closes", async () => {
      await connection.close();
      await drop();
    });
  });
}
