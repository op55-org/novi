import { EventEmitter } from "node:events";
import { createServer } from "node:net";
import { describe, expect, it } from "vitest";
import { BATCH_BYTES, ByteMeter, READ_SLACK } from "../src/batch-bytes.ts";
import {
  type Ask,
  checkServer,
  MYSQL_SQL_MODE,
  RowQueue,
  readRows,
  sessionSettings,
  stopThread,
} from "../src/drivers/mysql/driver.ts";
import { mysqlColumnType, mysqlFieldType, mysqlValue } from "../src/drivers/mysql/types.ts";
import { createConnectContext, mysqlDriver } from "../src/index.ts";
import { RunControl } from "../src/run-control.ts";
import { TEST_RUN } from "./support/run-id.ts";

/**
 * The MySQL driver without a server: this machine has none, so what needs a
 * server (signing in, reading rows, KILL QUERY, the reset on release) is
 * not exercised here.
 */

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

const config = (port: number) => ({
  host: "127.0.0.1",
  port,
  database: "shop",
  user: "reader",
  password: "secret-password",
  tls: "disable",
});

describe("the MySQL driver", () => {
  it("says it is experimental in its name", () => {
    const driver = mysqlDriver();
    expect(driver.displayName).toMatch(/experimental/);
    expect(driver.capabilities.readOnly).toBe("transaction");
  });

  it("refuses statements that do not only read, before connecting", async () => {
    const source = await mysqlDriver().connect(config(await closedPort()), createConnectContext());
    try {
      for (const text of [
        "SELECT 1; SELECT 2",
        "INSERT INTO t VALUES (1)",
        "SELECT * FROM t INTO OUTFILE '/tmp/out'",
        "SELECT /*! 1; DROP TABLE t */ 2",
        "SELECT /*M! 1; DROP TABLE t */ 2",
        "SET @a = 1",
        "LOAD DATA LOCAL INFILE '/etc/passwd' INTO TABLE t",
      ]) {
        await expect(
          source.run(
            { kind: "sql", text, params: [] },
            { runId: TEST_RUN, signal: new AbortController().signal, timeoutMs: 1000 },
          ),
        ).rejects.toMatchObject({ code: "invalid-query" });
      }
    } finally {
      await source.close();
    }
  });

  it("explains a port nothing listens on", async () => {
    const port = await closedPort();
    const source = await mysqlDriver().connect(config(port), createConnectContext());
    try {
      const error = await source
        .test()
        .catch((caught: unknown) => caught as { code: string; message: string });
      expect(error).toMatchObject({ code: "datasource-unavailable" });
      expect((error as { message: string }).message).toContain(`127.0.0.1:${port}`);
      expect((error as { message: string }).message).not.toContain("secret-password");
    } finally {
      await source.close();
    }
  });

  it("refuses cloud metadata addresses", async () => {
    const source = await mysqlDriver().connect(
      { ...config(3306), host: "169.254.169.254" },
      createConnectContext(),
    );
    try {
      await expect(source.test()).rejects.toMatchObject({ code: "forbidden" });
    } finally {
      await source.close();
    }
  });

  it("stops waiting for a connection when the run is cancelled", async () => {
    const source = await mysqlDriver().connect(
      { ...config(3306), host: "169.254.169.254" },
      createConnectContext(),
    );
    const controller = new AbortController();
    controller.abort();
    try {
      await expect(
        source.run(
          { kind: "sql", text: "SELECT 1", params: [] },
          { runId: TEST_RUN, signal: controller.signal, timeoutMs: 1000 },
        ),
      ).rejects.toMatchObject({ code: "query-cancelled" });
    } finally {
      await source.close();
    }
  });
});

describe("the MySQL session", () => {
  it("fixes the SQL mode the statement gate's lexer assumes, on every run", () => {
    for (const mode of ["NO_BACKSLASH_ESCAPES", "ANSI_QUOTES", "PIPES_AS_CONCAT", "ANSI"]) {
      expect(MYSQL_SQL_MODE.split(",")).not.toContain(mode);
    }
    expect(sessionSettings(false, 1500)).toBe(
      `SET time_zone = '+00:00', sql_mode = '${MYSQL_SQL_MODE}', max_execution_time = 1500`,
    );
    expect(sessionSettings(true, 1500)).toBe(
      `SET time_zone = '+00:00', sql_mode = '${MYSQL_SQL_MODE}', max_statement_time = 1.500`,
    );
  });

  it("refuses servers older than the dialect needs, or without named time zones", () => {
    const zone = "2025-12-31 19:00:00";
    expect(checkServer("8.0.17", zone)).toBe("MySQL 8.0.17");
    expect(checkServer("8.4.3-log", zone)).toBe("MySQL 8.4.3-log");
    expect(checkServer("10.11.6-MariaDB", zone)).toBe("MariaDB 10.11.6-MariaDB");
    for (const old of ["8.0.16", "5.7.44", "8.0.4-rc"]) {
      expect(() => checkServer(old, zone)).toThrow(
        expect.objectContaining({
          code: "unsupported",
          message: expect.stringContaining("8.0.17"),
        }),
      );
    }
    for (const version of ["8.0.36", "10.11.6-MariaDB"]) {
      expect(() => checkServer(version, null)).toThrow(
        expect.objectContaining({
          code: "unsupported",
          message: expect.stringContaining("mysql_tzinfo_to_sql"),
        }),
      );
    }
  });
});

describe("MySQL types", () => {
  it.each([
    [{ columnType: 0x01, columnLength: 1 }, "boolean"],
    [{ columnType: 0x01, columnLength: 4 }, "integer"],
    [{ columnType: 0x08 }, "integer"],
    [{ columnType: 0xf6 }, "decimal"],
    [{ columnType: 0x05 }, "float"],
    [{ columnType: 0x07 }, "datetime"],
    [{ columnType: 0x0c }, "datetime"],
    [{ columnType: 0x0a }, "date"],
    [{ columnType: 0x0b }, "time"],
    [{ columnType: 0xf5 }, "json"],
    [{ columnType: 0xfd, characterSet: 45 }, "string"],
    [{ columnType: 0xfd, characterSet: 63 }, "binary"],
    [{ columnType: 0xfc, characterSet: 63 }, "binary"],
    [{ columnType: 0xf7 }, "string"],
    [{ columnType: 0xff }, "unknown"],
  ])("reads result field %j as %s", (field, baseType) => {
    expect(mysqlFieldType(field).baseType).toBe(baseType);
  });

  it("knows a TIMESTAMP is an instant and a DATETIME is not", () => {
    expect(mysqlFieldType({ columnType: 0x07 }).instant).toBe(true);
    expect(mysqlFieldType({ columnType: 0x0c }).instant).toBe(false);
  });

  it.each([
    ["tinyint", "tinyint(1)", "boolean", null],
    ["int", "int unsigned", "integer", null],
    ["bigint", "bigint", "integer", null],
    ["decimal", "decimal(10,2)", "decimal", null],
    ["double", "double", "float", null],
    ["date", "date", "date", "date"],
    ["datetime", "datetime(3)", "datetime", "local"],
    ["timestamp", "timestamp", "datetime", "instant"],
    ["varchar", "varchar(255)", "string", null],
    ["enum", "enum('a','b')", "string", null],
    ["json", "json", "json", null],
    ["blob", "blob", "binary", null],
    ["geometry", "geometry", "unknown", null],
  ])("reads column %s (%s) as %s", (dataType, columnType, baseType, storage) => {
    expect(mysqlColumnType(dataType, columnType)).toEqual({ baseType, temporalStorage: storage });
  });

  it("hands over values as collect takes them", () => {
    expect(mysqlValue("2024-03-10 12:30:00", true)).toBe("2024-03-10 12:30:00Z");
    expect(mysqlValue("2024-03-10 12:30:00", false)).toBe("2024-03-10 12:30:00");
    expect(mysqlValue("0000-00-00 00:00:00", false)).toBeNull();
    expect(mysqlValue("9007199254740993", false)).toBe("9007199254740993");
    // Binary goes on as its length, never its content.
    expect(mysqlValue(Buffer.from([1, 2]), false)).toEqual({ byteLength: 2 });
    expect(mysqlValue(undefined, false)).toBeNull();
  });
});

describe("reading MySQL's rows in batches", () => {
  const convert = (row: unknown) => row as (string | number)[];

  /**
   * A statement's rows as `mysql2` emits them, over a connection that sends
   * the next row only while it is not paused, as a socket does.
   */
  function statement(count: number, width: number) {
    const command = new EventEmitter();
    const connection = { paused: false, pauses: 0, sent: 0 };
    const send = () => {
      while (!connection.paused && connection.sent < count) {
        connection.sent++;
        command.emit("result", [connection.sent, "x".repeat(width)]);
      }
      if (connection.sent >= count) command.emit("end");
    };
    const pausable = {
      pause() {
        connection.paused = true;
        connection.pauses++;
      },
      resume() {
        connection.paused = false;
        setImmediate(send);
      },
    };
    const queue = new RowQueue(command, pausable, convert);
    setImmediate(send);
    return { queue, connection };
  }
  const stream = (count: number, width: number) => statement(count, width).queue;

  it("reads ahead of the driver by bytes, pausing the connection past READ_SLACK", async () => {
    const { queue, connection } = statement(500, 10_000);
    await new Promise((resolve) => setTimeout(resolve, 20));
    // Ten-kilobyte rows: the connection stops after READ_SLACK of them, not 64.
    expect(connection.sent).toBe(Math.floor(READ_SLACK / 10_003) + 1);
    expect(queue.bytes).toBeLessThanOrEqual(READ_SLACK + 10_003);
    const meter = new ByteMeter(undefined);
    let read = 0;
    for (;;) {
      const batch = await readRows(queue, 2000, meter);
      read += batch.rows.length;
      expect(queue.bytes).toBeLessThanOrEqual(READ_SLACK + 10_003);
      if (batch.done) break;
    }
    expect(read).toBe(500);
    expect(connection.pauses).toBeGreaterThan(10);
  });

  it("ends a batch at about BATCH_BYTES, whatever its row count", async () => {
    const rows = stream(3000, 4000);
    const meter = new ByteMeter(undefined);
    const sizes: number[] = [];
    for (;;) {
      const batch = await readRows(rows, 2000, meter);
      if (batch.rows.length > 0) sizes.push(batch.rows.length);
      if (batch.done) break;
    }
    expect(sizes.reduce((a, b) => a + b, 0)).toBe(3000);
    expect(Math.max(...sizes)).toBeLessThanOrEqual(Math.ceil(BATCH_BYTES / 4000) + 1);
  });

  it("puts the size in place of a value larger than what the run may still read", async () => {
    const batch = await readRows(stream(5, 2000), 2000, new ByteMeter(3000));
    expect(batch.rows).toHaveLength(2);
    expect(batch.rows[1]?.[1]).toEqual({ oversize: 2003 });
    expect(batch.done).toBe(false);
  });
});

describe("the engine's own time limit", () => {
  it("is set a little above the run's time left, so Novi's limit stops the run first", () => {
    const options = { runId: TEST_RUN, signal: new AbortController().signal, timeoutMs: 10_000 };
    const limit = RunControl.engineLimit(options, Date.now());
    expect(limit).toBeGreaterThan(10_000);
    expect(limit).toBeLessThanOrEqual(12_000);
    expect(RunControl.engineLimit({ ...options, timeoutMs: 600_000 }, Date.now())).toBe(630_000);
    expect(sessionSettings(false, 12_000)).toBe(
      `SET time_zone = '+00:00', sql_mode = '${MYSQL_SQL_MODE}', max_execution_time = 12000`,
    );
    expect(sessionSettings(true, 12_000)).toBe(
      `SET time_zone = '+00:00', sql_mode = '${MYSQL_SQL_MODE}', max_statement_time = 12.000`,
    );
  });
});

/** A database error as `mysql2` reports one. */
function sqlError(code: string, message: string): Error {
  return Object.assign(new Error(message), { code, sqlMessage: message });
}

/**
 * The connection that stops statements, answering `KILL QUERY` with `kill`
 * and each read of the process list with the next of `commands` (null: the
 * thread is gone); what it was asked is kept.
 */
function killer(
  kill: () => Promise<unknown[][]>,
  commands: (string | null)[],
): { ask: Ask; asked: string[] } {
  const asked: string[] = [];
  let read = 0;
  const ask: Ask = async (sql, values) => {
    asked.push(values.length === 0 ? sql : `${sql} [${values.join(", ")}]`);
    if (sql.startsWith("KILL")) return kill();
    const command = commands[Math.min(read++, commands.length - 1)];
    return command === null || command === undefined ? [] : [[command]];
  };
  return { ask, asked };
}

describe("stopping a statement", () => {
  it("confirms once the process list says the thread is idle or gone", async () => {
    for (const end of ["Sleep", null]) {
      const { ask, asked } = killer(async () => [], ["Query", "Query", end]);
      expect(await stopThread(ask, 42, { pollMs: 1 })).toEqual({ confirmed: true });
      expect(asked[0]).toBe("KILL QUERY 42");
      expect(asked.slice(1)).toEqual(
        Array(3).fill("SELECT COMMAND FROM information_schema.PROCESSLIST WHERE ID = ? [42]"),
      );
    }
  });

  it("confirms a thread the server no longer knows", async () => {
    const { ask, asked } = killer(async () => {
      throw sqlError("ER_NO_SUCH_THREAD", "Unknown thread id: 42");
    }, []);
    expect(await stopThread(ask, 42)).toEqual({ confirmed: true });
    expect(asked).toEqual(["KILL QUERY 42"]);
  });

  it("does not confirm a statement still running when its time to stop is up", async () => {
    const { ask } = killer(async () => [], ["Query"]);
    const outcome = await stopThread(ask, 42, { graceMs: 60, pollMs: 5 });
    expect(outcome).toEqual({
      confirmed: false,
      reason: expect.stringMatching(/did not say the statement stopped within 0.06 seconds/),
    });
  });

  it("does not confirm a stop the server refused, or that it never answered", async () => {
    const refused = killer(async () => {
      throw sqlError("ER_CON_COUNT_ERROR", "Too many connections");
    }, []);
    expect(await stopThread(refused.ask, 42, { describe: () => "Too many connections" })).toEqual({
      confirmed: false,
      reason:
        "The database refused the request to stop the statement: Too many connections. Novi waited out the statement's own time limit.",
    });
    const silent = killer(() => new Promise<unknown[][]>(() => undefined), []);
    const started = Date.now();
    const outcome = await stopThread(silent.ask, 42, { graceMs: 50 });
    expect(outcome.confirmed).toBe(false);
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it("does not confirm a stop whose process list could not be read", async () => {
    let read = false;
    const ask: Ask = async (sql) => {
      if (sql.startsWith("KILL")) return [];
      read = true;
      throw sqlError("ER_TABLEACCESS_DENIED_ERROR", "SELECT command denied");
    };
    const outcome = await stopThread(ask, 42);
    expect(read).toBe(true);
    expect(outcome).toEqual({
      confirmed: false,
      reason: expect.stringMatching(/^Novi could not read whether the statement stopped/),
    });
  });
});
