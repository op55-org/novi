import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { valueAt } from "@novi/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  type Connection,
  clickhouseDriver,
  collect,
  isExhausted,
  type KeepOptions,
  keep,
  type ReadReport,
  type RunRead,
  runLabel,
  type StopOutcome,
  transportBytes,
} from "../src/index.ts";
import { admin, fixture, PASSWORD, port, server, settings } from "./engines/clickhouse.ts";
import { contextFor } from "./support/languages.ts";

/**
 * The ClickHouse driver against a real server, started for the run from
 * NOVI_TEST_CLICKHOUSE (`scripts/clickhouse-test-server.mjs`), whose own
 * zone is New York so that nothing may depend on it. Each part has a
 * database and users of its own. Without the binary, these tests are
 * skipped and say how to get it.
 */

if (server.url === null) {
  describe.skip(`ClickHouse: ${server.reason}`, () => {
    it("is skipped", () => undefined);
  });
} else {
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
        contextFor("clickhouse", {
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

    it("keeps as much of an input whose texts carry a marker as of one whose do not", async () => {
      // As the dialect writes a text it checks (`transferChecks` of `@novi/sql`).
      const marked =
        "if(isNull(code), code, if(isValidUTF8(code), concat({p1:String}, code), {p2:String}))";
      const transferChecks: KeepOptions["transferChecks"] = {
        utf8: {
          accepts: (value) => typeof value === "string" && value.startsWith("v"),
          marker: { bytes: 1, remove: (value) => value.slice(1) },
        },
      };
      for (const [stored, value, count, limit] of [
        ["repeat('界', 32)", "界".repeat(32), 1, 99],
        ["concat(repeat('界', 340), 'x')", `${"界".repeat(340)}x`, 1024, 1024 * 1024],
      ] as const) {
        for (const checked of [false, true]) {
          for (const maxBytes of [limit - 1, limit]) {
            const read: KeepOptions = {
              decodings: [{ baseType: "string", ...(checked ? { transferCheck: "utf8" } : {}) }],
              zones: { report: "UTC", source: "UTC" },
              transferChecks,
              maxRows: count,
              maxBytes,
            };
            const handle = await connection.run(
              {
                kind: "sql",
                text: `SELECT ${checked ? marked : "code"} AS c0 FROM (SELECT ${stored} AS code FROM numbers(${count}))`,
                params: checked ? ["v", ""] : [],
                kinds: checked ? ["text", "text"] : [],
              },
              {
                runId: runId(),
                signal: new AbortController().signal,
                timeoutMs: 20_000,
                maxRows: count + 1,
                maxBytes: transportBytes(read),
              },
            );
            const kept = await keep(handle, read);
            const key = JSON.stringify({ count, checked, maxBytes });
            expect
              .soft([kept.ended, kept.rowCount], key)
              .toEqual(maxBytes === limit ? ["all", count] : ["bytes", count - 1]);
            expect
              .soft(
                kept.columns[0]?.values.every((kept) => kept === value),
                key,
              )
              .toBe(true);
          }
        }
      }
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
          contextFor("clickhouse"),
        ),
      ).rejects.toMatchObject({ code: "invalid-request", message: /Novi sets readonly itself/ });
      await expect(
        driver.connect(
          settings(database, user, { settings: "not a setting" }),
          contextFor("clickhouse"),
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
          `SELECT read_rows FROM system.processes WHERE startsWith(query_id, '${label}') FORMAT TSV`,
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
         WHERE startsWith(query_id, '${label}') AND type != 'QueryStart' FORMAT TSV`,
      );
      // Cancelled (394) while it was reading, and nothing of it runs any more.
      expect(logged.trim()).toBe("ExceptionWhileProcessing\t394\t1");
      expect(
        (
          await admin(
            `SELECT count() FROM system.processes WHERE startsWith(query_id, '${label}') FORMAT TSV`,
          )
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
      expect(handle.engineId).toMatch(new RegExp(`^${runLabel(id)}-[0-9a-f]{8}$`));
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
        `SELECT read_rows FROM system.query_log WHERE query_id = '${handle.engineId}' AND type = 'QueryFinish' FORMAT TSV`,
      );
      expect(logged.trim()).toBe("100000");
    });

    it("sends a run's statement again apart from the first, which its stop does not end", async () => {
      const source = await clickhouseDriver().connect(
        settings(database, user, { maxConnections: 2 }),
        contextFor("clickhouse", { session: { settings: { session_timezone: "UTC" } } }),
      );
      const id = runId();
      const controller = new AbortController();
      const first = source.run(
        {
          kind: "sql",
          text: "SELECT sum(sipHash64(number)) FROM numbers(5000000000)",
          params: [],
          kinds: [],
        },
        { runId: id, signal: controller.signal, timeoutMs: 60_000 },
      );
      first.catch(() => undefined);
      const label = runLabel(id);
      const running = async () =>
        Number(
          (
            await admin(
              `SELECT count() FROM system.processes WHERE startsWith(query_id, '${label}') FORMAT TSV`,
            )
          ).trim(),
        );
      for (let waited = 0; (await running()) === 0 && waited < 5000; waited += 50) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      // Sent again while the first still runs, as a run that could not have its room is;
      // the first is stopped meanwhile.
      const again = run(source, "SELECT sleep(1) AS s, 7 AS n", id);
      again.catch(() => undefined);
      for (let waited = 0; (await running()) < 2 && waited < 5000; waited += 50) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      controller.abort();
      await expect(first).rejects.toMatchObject({ code: "query-cancelled" });
      const result = await collect(await again, limits);
      expect([result.rowCount, valueAt(result.columns[1]?.data ?? [], 0)]).toEqual([1, 7]);
      await source.close();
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
        contextFor("clickhouse"),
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

    it("declares a statement past the memory its user may use a statement past its resources", async () => {
      const small = `novi_small_${process.pid}`;
      await admin(`DROP USER IF EXISTS \`${small}\``);
      await admin(
        `CREATE USER \`${small}\` IDENTIFIED WITH plaintext_password BY '${PASSWORD}' SETTINGS readonly = 2, max_memory_usage = 20000000`,
      );
      const on = await clickhouseDriver().connect(
        settings(database, small),
        contextFor("clickhouse"),
      );
      try {
        // A window far down a sort of more rows than 20 MB holds.
        const failed = await value(
          "SELECT number FROM numbers(20000000) ORDER BY cityHash64(number) LIMIT 10 OFFSET 15000000",
          on,
        ).then(
          () => null,
          (error: unknown) => error,
        );
        expect(failed).toMatchObject({
          code: "query-failed",
          message: /more memory or disk than the ClickHouse server gives one query/,
          details: { databaseCode: "241" },
        });
        expect(isExhausted(failed)).toBe(true);
      } finally {
        await on.close();
        await admin(`DROP USER IF EXISTS \`${small}\``);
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
        contextFor("clickhouse"),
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
        mainTime: "created_at",
        foreignKeys: [],
      });
      expect(tables.find((table) => table.name === "customers")?.mainTime).toBeNull();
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

    it("reports the time a table is partitioned by, or else sorted by, as its main time", async () => {
      const schema = `${database}_times`;
      const make = (name: string, keys: string) =>
        admin(
          `CREATE TABLE \`${schema}\`.${name} (
             site Int32, day Date, day_utc DateTime('UTC'), at DateTime, kind String, sent UInt32,
             \`odd, day\` Date
           ) ENGINE = MergeTree ${keys}`,
        );
      await admin(`CREATE DATABASE \`${schema}\``);
      try {
        await make("parted", "PARTITION BY toYYYYMM(day) ORDER BY (site, at)");
        await make("sorted", "ORDER BY (site, at)");
        await make("by_hour", "ORDER BY (site, toStartOfHour(at), kind)");
        await make("by_kind", "PARTITION BY kind ORDER BY (site, at)");
        await make("by_number", "ORDER BY (sent, site)");
        await make("unsorted", "ORDER BY tuple()");
        // One name is the start of another, and the other comes first.
        await make("by_longer", "ORDER BY (day_utc, day)");
        await make("parted_by_two", "PARTITION BY (kind, toYYYYMM(day_utc), day) ORDER BY site");
        await make("by_odd_name", "ORDER BY (`odd, day`, day)");
        // Neither time alone says where a row is; the part after does.
        await make("by_span", "ORDER BY (dateDiff('day', day, at), day_utc)");
        await admin(`GRANT SELECT ON \`${schema}\`.* TO \`${user}\``);
        const tables = [];
        for await (const page of connection.introspect({ schemas: [schema] })) {
          tables.push(...page);
        }
        const parted = tables.find((table) => table.name === "parted_by_two");
        expect(parted?.partitionKey).toEqual(["kind", "day_utc", "day"]);
        expect(Object.fromEntries(tables.map((table) => [table.name, table.mainTime]))).toEqual({
          by_longer: "day_utc",
          parted_by_two: "day_utc",
          by_odd_name: "odd, day",
          by_span: "day_utc",
          parted: "day",
          sorted: "at",
          // The sort key's columns end before a function; the time in it still orders the rows.
          by_hour: "at",
          by_kind: "at",
          // Seconds kept as a number are a time only an administrator can name.
          by_number: null,
          unsorted: null,
        });
      } finally {
        await admin(`DROP DATABASE IF EXISTS \`${schema}\``);
      }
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
      contextFor("clickhouse"),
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

  it("counts a long error and drops its tail even after rows have begun", async () => {
    const tag = "jvkvaqcfitdzzhur";
    const message = `Code: 395. DB::Exception: ${"x".repeat(200_000)}`;
    for (const [headers, body] of [
      [{ "x-clickhouse-exception-code": "395" }, message],
      [{}, `${META}{"row":["a"]}\n${JSON.stringify({ exception: message })}\n`],
      [
        { "x-clickhouse-exception-tag": tag },
        `${META}\r\n__exception__\r\n${tag}\r\n${message}\n${message.length + 1} ${tag}\r\n__exception__\r\n`,
      ],
    ] as const) {
      const outcome = await read(headers, body);
      expect(outcome.error?.details?.databaseCode).toBe("395");
      const text = String(outcome.error?.details?.databaseMessage);
      expect(Buffer.byteLength(text)).toBeLessThanOrEqual(16 * 1024);
      expect(text).toContain("cut");
      expect(text).toContain(String(message.length));
    }
  });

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
      contextFor("clickhouse"),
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
