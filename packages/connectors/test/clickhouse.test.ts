import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { valueAt } from "@novi/core";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import {
  type Connection,
  clickhouseDriver,
  collect,
  createConnectContext,
  type ReadReport,
  type RunRead,
  runLabel,
  type StopOutcome,
} from "../src/index.ts";
import { describeConformance, type Engine } from "./support/conformance.ts";

/**
 * The ClickHouse driver against a real server, started for the run from
 * NOVI_TEST_CLICKHOUSE (`scripts/clickhouse-test-server.mjs`), whose own
 * zone is New York so that nothing may depend on it. Each part has a
 * database and users of its own. Without the binary, these tests are
 * skipped and say how to get it.
 */

declare module "vitest" {
  export interface ProvidedContext {
    clickhouse: { url: string | null; reason: string | null };
  }
}

const server = inject("clickhouse");
const PASSWORD = "secret-password";

/** Runs a statement as the server's administrator, apart from the driver. */
async function admin(text: string): Promise<string> {
  const response = await fetch(`${server.url}/?session_timezone=UTC`, {
    method: "POST",
    body: text,
  });
  const output = await response.text();
  if (!response.ok) throw new Error(output);
  return output;
}

/** A database and a reader of its own for one part of the tests; dropped by `drop`. */
async function fixture(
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

const port = () => Number(new URL(server.url ?? "http://127.0.0.1:1").port);

const settings = (database: string, user: string, extra: Record<string, unknown> = {}) => ({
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
const TYPES: Record<string, string> = {
  text: "String",
  integer: "Int64",
  number: "Float64",
  boolean: "Bool",
};

if (server.url === null) {
  describe.skip(`ClickHouse: ${server.reason}`, () => {
    it("is skipped", () => undefined);
  });
} else {
  describeConformance("ClickHouse", async (): Promise<Engine> => {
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
      context: createConnectContext(),
      param: (n, kind) => `{p${n}:${TYPES[kind] ?? "String"}}`,
      // Reads numbers all along, for many seconds, and returns one row at the end.
      slowQuery: "SELECT sum(sipHash64(number)) FROM numbers(5000000000)",
      engineLimit: "SELECT getSetting('max_execution_time') * 1000 AS ms",
      manyRows: (count) =>
        `SELECT number + 1 AS x, concat('row ', toString(number + 1)) AS label FROM numbers(${count})`,
      // `repeat` makes at most a million copies: long text is made of kilobytes.
      wideRows: (count, width) =>
        `SELECT number + 1 AS x, concat(repeat(repeat('x', 1024), ${Math.floor(width / 1024)}), repeat('x', ${width % 1024})) AS label FROM numbers(${count})`,
      // 33 bytes to ClickHouse (a 256-bit number and its null flag), 4 to Novi ("0",).
      denseRows: (count) => `SELECT toNullable(toUInt256(number % 2)) AS x FROM numbers(${count})`,
      schema: database,
      comments: true,
      wideDecimals: true,
      createdAt: "instant",
      // ClickHouse has no binary type, and `Time` is not yet on by default.
      lacks: ["bytes", "clock"],
      stopWithinMs: 3000,
      // Fails in the block that holds 300,000, after reading those before it.
      failsAfterReading:
        "SELECT number AS x, throwIf(number = 300000, 'Stopped on purpose') AS failed FROM numbers(1000000)",
      running: async (runId) => {
        const output = await admin(
          `SELECT read_rows FROM system.processes WHERE query_id = '${runLabel(runId)}' FORMAT TSV`,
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
          context: createConnectContext({ allowedHosts: ["db.internal"] }),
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
  });

  describe("ClickHouse specifics", { timeout: 60_000 }, () => {
    let database: string;
    let user: string;
    let drop: () => Promise<void>;
    let connection: Connection;
    let runs = 0;
    const runId = () => `0193a000-0000-7000-8000-${String(++runs).padStart(12, "f")}`;
    const limits = { maxRows: 100, maxBytes: 1_000_000, timeZone: "UTC", sourceTimeZone: "UTC" };
    const run = (on: Connection, text: string, id = runId(), reportRead?: ReadReport) =>
      on.run(
        { kind: "sql", text, params: [], kinds: [] },
        { runId: id, signal: new AbortController().signal, timeoutMs: 20_000, reportRead },
      );
    const value = async (text: string, on = connection) => {
      const result = await collect(await run(on, text), limits);
      return valueAt(result.columns[0]?.data ?? [], 0);
    };

    beforeAll(async () => {
      ({ database, user, drop } = await fixture("specifics"));
      connection = await clickhouseDriver().connect(
        settings(database, user, { settings: "max_threads = 2\nmax_block_size = 1000" }),
        // Settings a dialect declares, as the server hands them over.
        createConnectContext({
          session: { settings: { join_use_nulls: 1, session_timezone: "UTC" } },
        }),
      );
    }, 60_000);
    afterAll(async () => {
      await connection?.close();
      await drop?.();
    });

    it("says where a statement it cannot read fails, in bytes from 1", async () => {
      // "é" takes two bytes: the place is counted in the statement's UTF-8.
      const error = await run(connection, "SELECT 'é' AS e FORM t").catch(
        (caught: unknown) => caught as { code?: string; details?: Record<string, unknown> },
      );
      expect(error).toMatchObject({
        code: "query-failed",
        details: { databasePosition: 18, databasePositionUnit: "byte" },
      });
    });

    it("runs every statement read-only, with the session's settings and the administrator's", async () => {
      expect(await value("SELECT getSetting('readonly')")).toBe(2);
      expect(await value("SELECT getSetting('join_use_nulls')")).toBe(true);
      expect(await value("SELECT getSetting('session_timezone')")).toBe("UTC");
      expect(await value("SELECT getSetting('max_threads')")).toBe(2);
      // A table function that reaches another host needs a grant the reader lacks.
      await expect(
        value(`SELECT * FROM url('http://127.0.0.1:${port()}/?query=SELECT+1', CSV, 'x Int32')`),
      ).rejects.toMatchObject({ code: "query-failed" });
    });

    it("refuses clauses that would change what comes back", async () => {
      for (const text of [
        "SELECT 1 FORMAT JSON",
        "SELECT 1 SETTINGS readonly = 0",
        "SELECT 1 INTO OUTFILE 'x.csv'",
      ]) {
        await expect(run(connection, text)).rejects.toMatchObject({ code: "invalid-query" });
      }
      expect(await value("SELECT format('{}-{}', 'a', 'b')")).toBe("a-b");
    });

    it("sends as many values, and as long a statement and values, as its HTTP form takes, and refuses more before sending", async () => {
      const values = (count: number, length = 1) =>
        Array.from({ length: count }, (_, index) => "x".repeat(length - 1) + String(index % 10));
      const send = async (text: string, params: string[]) => {
        const result = await connection.run(
          { kind: "sql", text, params, kinds: params.map(() => "text" as const) },
          { runId: runId(), signal: new AbortController().signal, timeoutMs: 20_000 },
        );
        return valueAt((await collect(result, limits)).columns[0]?.data ?? [], 0);
      };
      const sum = (count: number) =>
        `SELECT length(concat(${Array.from({ length: count }, (_, index) => `{p${index + 1}:String}`).join(", ")}))`;
      expect(await send(sum(1000), values(1000))).toBe(1000);
      await expect(send(sum(1001), values(1001))).rejects.toMatchObject({
        code: "invalid-query",
        message: /more than ClickHouse accepts in one query \(1000\)/,
      });
      // 128 KiB of text, and a value of 128 KiB, are taken; a byte more is refused.
      const padded = (bytes: number) => {
        const head = "SELECT length({p1:String}) -- ";
        return head + "x".repeat(bytes - head.length);
      };
      expect(await send(padded(131_072), values(1, 131_072))).toBe(131_072);
      await expect(send(padded(131_073), ["x"])).rejects.toMatchObject({
        code: "invalid-query",
        message: /longer than ClickHouse accepts \(128 KiB\)/,
      });
      await expect(send(padded(100), values(1, 131_073))).rejects.toMatchObject({
        code: "invalid-query",
        message: /A value in this query is longer than ClickHouse accepts/,
      });
    });

    it("refuses settings for every query that Novi sets itself", async () => {
      const driver = clickhouseDriver();
      await expect(
        driver.connect(
          settings(database, user, { settings: "readonly = 0" }),
          createConnectContext(),
        ),
      ).rejects.toMatchObject({ code: "invalid-request", message: /Novi sets readonly itself/ });
      await expect(
        driver.connect(
          settings(database, user, { settings: "not a setting" }),
          createConnectContext(),
        ),
      ).rejects.toMatchObject({ code: "invalid-request" });
    });

    it("ends a run that fails after its rows began to arrive, never as a complete result", async () => {
      const handle = await run(
        connection,
        "SELECT number, throwIf(number = 300000, 'boom') AS failing FROM numbers(1000000)",
      );
      let rows = 0;
      const error = await (async () => {
        try {
          for await (const batch of handle.batches) rows += batch.length;
        } catch (thrown) {
          return thrown as { code?: string; details?: { databaseMessage?: string } };
        }
        return undefined;
      })();
      expect(rows).toBeGreaterThan(0);
      expect(rows).toBeLessThan(1_000_000);
      expect(error).toMatchObject({ code: "query-failed" });
      expect(error?.details?.databaseMessage).toMatch(/boom/);
      expect(await value("SELECT 7")).toBe(7);
    });

    it("reads text that looks like the protocol's error marker as data", async () => {
      expect(await value("SELECT '__exception__' AS v")).toBe("__exception__");
      expect(await value("SELECT concat('x', char(13)) AS v")).toBe("x\r");
      const named = await collect(await run(connection, 'SELECT 1 AS "__exception__"'), limits);
      expect(named.columns[0]?.name).toBe("__exception__");
      expect(valueAt(named.columns[0]?.data ?? [], 0)).toBe(1);
      const exception = await collect(
        await run(connection, "SELECT 'Code: 395. DB::Exception: boom' AS exception"),
        limits,
      );
      expect(valueAt(exception.columns[0]?.data ?? [], 0)).toBe("Code: 395. DB::Exception: boom");
    });

    it("stops a cancelled statement in the server, as its query log shows", async () => {
      const id = runId();
      const controller = new AbortController();
      let stop: Promise<StopOutcome> | null = null;
      const started = connection.run(
        {
          kind: "sql",
          text: "SELECT sum(sipHash64(number)) FROM numbers(5000000000)",
          params: [],
          kinds: [],
        },
        {
          runId: id,
          signal: controller.signal,
          timeoutMs: 60_000,
          lingering: (ending) => {
            stop = ending;
          },
        },
      );
      started.catch(() => undefined);
      const label = runLabel(id);
      for (let waited = 0; waited < 5000; waited += 50) {
        const reading = await admin(
          `SELECT read_rows FROM system.processes WHERE query_id = '${label}' FORMAT TSV`,
        );
        if (Number(reading.trim()) > 0) break;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      controller.abort();
      await expect(started).rejects.toMatchObject({ code: "query-cancelled" });
      // The caller is answered at once; the statement has ended once its stop is confirmed.
      expect(await stop).toEqual({ confirmed: true });
      await admin("SYSTEM FLUSH LOGS");
      const logged = await admin(
        `SELECT type, exception_code, read_rows > 0 FROM system.query_log
         WHERE query_id = '${label}' AND type != 'QueryStart' FORMAT TSV`,
      );
      // Cancelled (394) while it was reading, and nothing of it runs any more.
      expect(logged.trim()).toBe("ExceptionWhileProcessing\t394\t1");
      expect(
        (
          await admin(`SELECT count() FROM system.processes WHERE query_id = '${label}' FORMAT TSV`)
        ).trim(),
      ).toBe("0");
    });

    it("reads a Float32 as the double that is exactly its value", async () => {
      expect(await value("SELECT toFloat32(0.1)")).toBe(Math.fround(0.1));
      expect(await value("SELECT toFloat64(0.1)")).toBe(0.1);
    });

    it("names the run in the server, and says what it read", async () => {
      const id = runId();
      const reads: RunRead[] = [];
      const handle = await run(connection, "SELECT count() FROM numbers(100000)", id, (read) =>
        reads.push(read),
      );
      expect(handle.engineId).toBe(runLabel(id));
      for await (const _ of handle.batches) {
        // Read everything.
      }
      expect(reads.at(-1)).toEqual({
        rows: 100_000,
        bytes: 800_000,
        billedBytes: null,
        final: true,
      });
      await admin("SYSTEM FLUSH LOGS");
      const logged = await admin(
        `SELECT read_rows FROM system.query_log WHERE query_id = '${runLabel(id)}' AND type = 'QueryFinish' FORMAT TSV`,
      );
      expect(logged.trim()).toBe("100000");
    });

    it("reuses its connections without adding to them for each statement", async () => {
      // A listener added to a pooled connection per statement shows, past ten,
      // as Node's warning about a possible leak.
      const warnings: string[] = [];
      const listen = (warning: Error) => warnings.push(warning.name);
      process.on("warning", listen);
      try {
        for (let i = 0; i < 25; i++) expect(await value(`SELECT ${i}`)).toBe(i);
        await new Promise((resolve) => setImmediate(resolve));
      } finally {
        process.off("warning", listen);
      }
      expect(warnings).not.toContain("MaxListenersExceededWarning");
    });

    it("keeps the user's own limit on what a statement reads when the run sets none", async () => {
      const capped = `novi_capped_${process.pid}`;
      await admin(`DROP USER IF EXISTS \`${capped}\``);
      await admin(
        `CREATE USER \`${capped}\` IDENTIFIED WITH plaintext_password BY '${PASSWORD}' SETTINGS readonly = 2, max_bytes_to_read = 80000`,
      );
      const on = await clickhouseDriver().connect(
        settings(database, capped),
        createConnectContext(),
      );
      try {
        expect(await value("SELECT count() FROM numbers(1000)", on)).toBe(1000);
        await expect(value("SELECT count() FROM numbers(1000000)", on)).rejects.toMatchObject({
          code: "query-failed",
          message: /reads more data than this data source allows/,
        });
        // A run's own limit replaces the user's.
        const handle = await on.run(
          { kind: "sql", text: "SELECT count() FROM numbers(1000000)", params: [], kinds: [] },
          {
            runId: runId(),
            signal: new AbortController().signal,
            timeoutMs: 20_000,
            maxReadBytes: 10_000_000,
          },
        );
        const result = await collect(handle, limits);
        expect(valueAt(result.columns[0]?.data ?? [], 0)).toBe(1_000_000);
      } finally {
        await on.close();
        await admin(`DROP USER IF EXISTS \`${capped}\``);
      }
    });

    it("reports what a stopped statement had read, not as final, where it may not read the query log", async () => {
      const unlogged = `novi_unlogged_${process.pid}`;
      await admin(`DROP USER IF EXISTS \`${unlogged}\``);
      await admin(
        `CREATE USER \`${unlogged}\` IDENTIFIED WITH plaintext_password BY '${PASSWORD}' SETTINGS readonly = 2`,
      );
      const on = await clickhouseDriver().connect(
        settings(database, unlogged),
        createConnectContext(),
      );
      try {
        const controller = new AbortController();
        const reads: RunRead[] = [];
        const handle = await on.run(
          {
            kind: "sql",
            text: "SELECT number AS x FROM numbers(50000000000)",
            params: [],
            kinds: [],
          },
          {
            runId: runId(),
            signal: controller.signal,
            timeoutMs: 20_000,
            reportRead: (read) => reads.push(read),
          },
        );
        await expect(
          (async () => {
            for await (const _ of handle.batches) controller.abort();
          })(),
        ).rejects.toMatchObject({ code: "query-cancelled" });
        // The query log is asked for a while; it refuses this user, so nothing final comes.
        await new Promise((resolve) => setTimeout(resolve, 1500));
        expect(reads.length).toBeGreaterThan(0);
        expect(reads.every((read) => !read.final)).toBe(true);
        expect(reads.at(-1)?.rows).toBeGreaterThan(0);
      } finally {
        await on.close();
        await admin(`DROP USER IF EXISTS \`${unlogged}\``);
      }
    });

    it("reads keys, comments, estimates, and types from the system tables", async () => {
      const tables = [];
      for await (const page of connection.introspect()) tables.push(...page);
      const orders = tables.find((table) => table.name === "orders");
      expect(orders).toMatchObject({
        schema: database,
        kind: "table",
        rowEstimate: 3,
        partitionKey: ["created_at"],
        sortKey: ["id"],
        foreignKeys: [],
      });
      const customer = orders?.columns.find((column) => column.name === "customer_id");
      expect(customer).toMatchObject({
        databaseType: "Nullable(Int32)",
        baseType: "integer",
        nullable: true,
        primaryKey: false,
        declaredPrimaryKey: false,
      });
      // Only the databases this user may read.
      expect(new Set(tables.map((table) => table.schema))).toEqual(new Set([database]));
    });
  });
}

/**
 * A stand-in for ClickHouse's HTTP interface that answers every statement
 * with `body` and `headers`, so the driver's reading of the protocol's
 * framing is tested without a server.
 */
async function standIn(
  headers: Record<string, string>,
  body: string,
): Promise<{ port: number; close(): Promise<void> }> {
  const listening: Server = createServer((request, response) => {
    request.resume();
    request.on("end", () => {
      response.writeHead(200, { "content-type": "application/json; charset=UTF-8", ...headers });
      response.end(body);
    });
  });
  await new Promise<void>((resolve) => listening.listen(0, "127.0.0.1", resolve));
  return {
    port: (listening.address() as AddressInfo).port,
    close: () => new Promise((resolve) => listening.close(() => resolve())),
  };
}

describe("ClickHouse's error framing", () => {
  const META = '{"meta":[{"name":"x","type":"String"}]}\n';
  const read = async (headers: Record<string, string>, body: string) => {
    const server = await standIn(headers, body);
    const connection = await clickhouseDriver().connect(
      { host: "127.0.0.1", port: server.port, user: "novi", tls: "disable" },
      createConnectContext(),
    );
    try {
      const handle = await connection.run(
        { kind: "sql", text: "SELECT x FROM t", params: [], kinds: [] },
        {
          runId: "0193a000-0000-7000-8000-00000000e001",
          signal: new AbortController().signal,
          timeoutMs: 10_000,
        },
      );
      const rows: unknown[] = [];
      for await (const batch of handle.batches) rows.push(...batch.map((row) => row[0]));
      return { rows, error: null };
    } catch (error) {
      return { rows: null, error: error as { code?: string; details?: Record<string, unknown> } };
    } finally {
      await connection.close();
    }
  };

  it("fails a run at the error block the response's tag frames", async () => {
    const tag = "jvkvaqcfitdzzhur";
    const message = "Code: 395. DB::Exception: boom";
    const outcome = await read(
      { "x-clickhouse-exception-tag": tag },
      `${META}{"row":["a"]}\n\r\n__exception__\r\n${tag}\r\n${message}\n${message.length + 1} ${tag}\r\n__exception__\r\n`,
    );
    expect(outcome.error).toMatchObject({
      code: "query-failed",
      details: { databaseCode: "395", databaseMessage: message },
    });
  });

  it("reads the marker and the tag as data where the framing does not put them", async () => {
    const tag = "jvkvaqcfitdzzhur";
    const outcome = await read(
      { "x-clickhouse-exception-tag": tag },
      `${META}{"row":["__exception__"]}\n{"row":["${tag}"]}\n{"row":["Code: 395. DB::Exception: boom"]}\n`,
    );
    expect(outcome).toEqual({
      rows: ["__exception__", tag, "Code: 395. DB::Exception: boom"],
      error: null,
    });
  });

  it("fails a run at the exception object of the format", async () => {
    const outcome = await read(
      {},
      `${META}{"row":["a"]}\n{"exception":"Code: 241. DB::Exception: Memory limit exceeded"}\n`,
    );
    expect(outcome.error).toMatchObject({ code: "query-failed", details: { databaseCode: "241" } });
  });
});

describe("ClickHouse's account of a stop it did not confirm", { timeout: 20_000 }, () => {
  it("still asks what the statement read, once its own time limit has passed", async () => {
    // A server that sends progress and holds the statement open, will not say the
    // statement stopped when asked to kill it, and keeps a log of what it read.
    const asked = { kill: 0, log: 0 };
    const held = new Set<ServerResponse>();
    const listening: Server = createServer((request, response) => {
      const parts: Buffer[] = [];
      request.on("data", (part: Buffer) => parts.push(part));
      request.on("end", () => {
        const text = Buffer.concat(parts).toString("utf8");
        response.writeHead(200, { "content-type": "application/json; charset=UTF-8" });
        if (text.includes("KILL QUERY")) {
          asked.kill++;
          response.end('{"meta":[{"name":"kill_status","type":"String"}]}\n{"row":["waiting"]}\n');
        } else if (text.includes("system.query_log")) {
          asked.log++;
          response.end(
            '{"meta":[{"name":"read_rows","type":"UInt64"},{"name":"read_bytes","type":"UInt64"}]}\n{"row":["301000","2408000"]}\n',
          );
        } else {
          held.add(response);
          response.write(
            '{"meta":[{"name":"x","type":"String"}]}\n{"progress":{"read_rows":"7","read_bytes":"70"}}\n{"row":["a"]}\n',
          );
        }
      });
    });
    await new Promise<void>((resolve) => listening.listen(0, "127.0.0.1", resolve));
    const connection = await clickhouseDriver().connect(
      {
        host: "127.0.0.1",
        port: (listening.address() as AddressInfo).port,
        user: "novi",
        tls: "disable",
      },
      createConnectContext(),
    );
    try {
      const reads: RunRead[] = [];
      let stop: Promise<StopOutcome> | null = null;
      const stopping = new AbortController();
      const handle = await connection.run(
        { kind: "sql", text: "SELECT x FROM t", params: [], kinds: [] },
        {
          runId: "0193a000-0000-7000-8000-00000000e002",
          signal: stopping.signal,
          timeoutMs: 500,
          reportRead: (read) => reads.push(read),
          lingering: (ending) => {
            stop = ending;
          },
        },
      );
      // The rows never end, so the person stops the run.
      setTimeout(() => stopping.abort(), 100);
      const reading = (async () => {
        for await (const _ of handle.batches);
      })();
      await expect(reading).rejects.toMatchObject({ code: "query-cancelled" });
      expect(stop).not.toBeNull();
      expect(await stop).toMatchObject({ confirmed: false });
      expect(asked.kill).toBe(1);
      // The statement's own time limit has passed: it has ended, and its record says what it read.
      await expect
        .poll(() => reads.at(-1), { timeout: 5000 })
        .toMatchObject({ rows: 301000, bytes: 2408000, final: true });
      expect(asked.log).toBeGreaterThan(0);
    } finally {
      await connection.close();
      for (const response of held) response.destroy();
      await new Promise((resolve) => listening.close(resolve));
    }
  });
});
