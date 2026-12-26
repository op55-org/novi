import http from "node:http";
import type { AddressInfo } from "node:net";
import { valueAt } from "@novi/core";
import { describe, expect, it } from "vitest";
import {
  influxdbBaseType,
  influxdbTemporalStorage,
  isTag,
  planSchema,
  valueReader,
} from "../src/drivers/influxdb/types.ts";
import { exactNumbers } from "../src/exact-json.ts";
import {
  type Connection,
  collect,
  influxdbDriver,
  type RunOptions,
  type StopOutcome,
} from "../src/index.ts";
import { admin, fixture, server, settings, write } from "./engines/influxdb.ts";
import { contextFor } from "./support/languages.ts";

/**
 * The InfluxDB driver against a real InfluxDB 3 Core, started for the run
 * from NOVI_TEST_INFLUXDB (`scripts/influxdb-test-server.mjs`), whose own
 * zone is New York so that nothing may depend on it. Each part has a
 * database of its own. Without the binary, the server's tests are skipped
 * and say how to get it; the driver's logic that needs no server runs
 * always.
 */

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
  it("counts the entire body of a long refusal without keeping it", async () => {
    const fake = http.createServer((request, response) => {
      request.resume();
      response.writeHead(400).end("bad ".repeat(100_000));
    });
    await new Promise<void>((resolve) => fake.listen(0, "127.0.0.1", resolve));
    const { port } = fake.address() as AddressInfo;
    const connection = await influxdbDriver().connect(
      { host: "127.0.0.1", port, database: "sensors", token: "apiv3_x", tls: "disable" },
      contextFor("influxdb"),
    );
    try {
      await expect(
        connection.run(
          { kind: "sql", text: "SELECT 1", params: [], kinds: [] },
          {
            runId: "0193a000-0000-7000-8000-00000000f11e",
            signal: new AbortController().signal,
            timeoutMs: 10_000,
          },
        ),
      ).rejects.toMatchObject({
        code: "query-failed",
        details: { databaseMessage: expect.stringMatching(/cut.*400000 bytes/) },
      });
    } finally {
      await connection.close();
      await new Promise((resolve) => fake.close(resolve));
    }
  });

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
      contextFor("influxdb"),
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
        contextFor("influxdb"),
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
      connection = await influxdbDriver().connect(settings(made), contextFor("influxdb"));
      const { version } = await connection.test();
      expect(version).toMatch(/^InfluxDB 3 Core 3\./);
    });

    it("describes SQL without fetching its rows", async () => {
      const result = await connection.run(
        { ...sql('SELECT 10 AS x, 20 AS "X"'), describeOnly: true },
        options(),
      );
      expect(result.columns.map((column) => column.name)).toEqual(["x", "X"]);
      expect(await result.batches[Symbol.asyncIterator]().next()).toEqual({
        done: true,
        value: { complete: true },
      });
    });

    it("reports both labels of a join with repeated names to a description", async () => {
      const text = "SELECT * FROM customers c JOIN orders o ON c.id = o.customer_id";
      const result = await connection.run({ ...sql(text), describeOnly: true }, options());
      expect(result.columns.filter((c) => c.name === "id")).toHaveLength(2);
      expect((await result.batches[Symbol.asyncIterator]().next()).done).toBe(true);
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
