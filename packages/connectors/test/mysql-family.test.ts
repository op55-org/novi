import { EventEmitter, once } from "node:events";
import { type AddressInfo, createServer } from "node:net";
import { describe, expect, it, vi } from "vitest";
import { BATCH_BYTES, ByteMeter, READ_SLACK } from "../src/batch-bytes.ts";
import { MARIADB_SERVER } from "../src/drivers/mariadb/driver.ts";
import { MYSQL_SERVER } from "../src/drivers/mysql/driver.ts";
import { partitionParts } from "../src/drivers/mysql-family/catalog.ts";
import {
  checkServer,
  GATE_SQL_MODE,
  PROBES,
  sessionStatement,
} from "../src/drivers/mysql-family/driver.ts";
import { PacketGate } from "../src/drivers/mysql-family/packet-gate.ts";
import { READ_AHEAD_ROWS, RowQueue, readRows } from "../src/drivers/mysql-family/rows.ts";
import { type Ask, stopThread } from "../src/drivers/mysql-family/stop.ts";
import {
  mysqlColumnType,
  mysqlDatabaseType,
  mysqlFieldType,
  mysqlValue,
  namesADay,
} from "../src/drivers/mysql-family/types.ts";
import { type DriverValue, mariadbDriver, mysqlDriver, type StopOutcome } from "../src/index.ts";
import { type RunRoom, unboundedRoom } from "../src/room.ts";
import { RunControl } from "../src/run-control.ts";
import { contextFor } from "./support/languages.ts";
import { splits } from "./support/random.ts";
import { RecordingRoom } from "./support/room.ts";
import { TEST_RUN } from "./support/run-id.ts";
import { until } from "./support/waiting.ts";

/**
 * The MySQL and MariaDB drivers without a server: what they share, checked
 * on its own. What needs a server is in `mariadb.test.ts`.
 */

const config = (port: number) => ({
  host: "127.0.0.1",
  port,
  database: "shop",
  user: "reader",
  password: "secret-password",
  tls: "disable",
});

/** What a server says first, of the capabilities `mysql2` needs without `CLIENT_SSL` (0x800). */
const GREETING = (() => {
  const capabilities = Buffer.alloc(4);
  capabilities.writeUInt32LE(0x200 | 0x8000 | 0x80000); // PROTOCOL_41, SECURE_CONNECTION, PLUGIN_AUTH
  const body = Buffer.concat([
    Buffer.from("\x0a8.4.0\0", "latin1"),
    Buffer.from([1, 0, 0, 0]), // the connection's number
    Buffer.from("12345678\0", "latin1"),
    capabilities.subarray(0, 2),
    Buffer.from([255, 2, 0]), // the character set and the status
    capabilities.subarray(2),
    Buffer.from([21]),
    Buffer.alloc(10),
    Buffer.from("123456789012\0caching_sha2_password\0", "latin1"),
  ]);
  return Buffer.concat([Buffer.from([body.length, 0, 0, 0]), body]);
})();

describe("the columns a table is partitioned by", () => {
  it.each([
    ["to_days(`at`)", [["at"]]],
    ["`region`,`at`", [["region"], ["at"]]],
    ["year(`odd``name`)", [["odd`name"]]],
    ["(`id` + `id` DIV 2)", [["id"]]],
    ["datediff(`at`,`ended`)", [["at", "ended"]]],
    // A function is not the column of its name, nor is a unit of time, beside a quoted name.
    ["year(`at`)", [["at"]]],
    ["extract(year from `at`)", [["at"]]],
    ["extract(year from `year`)", [["year"]]],
    ["to_days(`day`)", [["day"]]],
    // Nor is text.
    ["if(`region` = 'year, at',1,2)", [["region"]]],
    // An older server may write the expression as it was typed.
    ["TO_DAYS(At)", [["at"]]],
    ["unix_timestamp ( at )", [["at"]]],
    ["region, at", [["region"], ["at"]]],
    ["year(at)", [["at"]]],
    // The unit, or the column of that name: a word that could be either names none for certain.
    ["EXTRACT(YEAR FROM at)", [[]]],
    ["to_days(day)", [[]]],
    ["", [[]]],
  ])("are read from %j", (expression, parts) => {
    const names = ["id", "at", "ended", "region", "year", "day", "odd`name"];
    expect(partitionParts(expression, names)).toEqual(parts);
  });
});

describe.each([
  { id: "mysql", name: "MySQL", driver: mysqlDriver },
  { id: "mariadb", name: "MariaDB", driver: mariadbDriver },
])("the $name driver", ({ id, name, driver: makeDriver }) => {
  it("declares itself tried against its server, by the product's own name", () => {
    const driver = makeDriver();
    expect(driver.experimental).toBe(false);
    expect(driver.displayName).toBe(name);
    expect(driver.capabilities.readOnly).toBe("transaction");
  });

  it("refuses statements that do not only read, before connecting", async () => {
    const source = await makeDriver().connect(config(1), contextFor(id));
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
    const source = await makeDriver().connect(config(1), contextFor(id));
    try {
      const error = await source
        .test()
        .catch((caught: unknown) => caught as { code: string; message: string });
      expect(error).toMatchObject({ code: "datasource-unavailable" });
      expect((error as { message: string }).message).toMatch(/127\.0\.0\.1:1\b/);
      expect((error as { message: string }).message).not.toContain("secret-password");
    } finally {
      await source.close();
    }
  });

  it("says who turns TLS on where the server offers none, and what connects without", async () => {
    const server = createServer((socket) => socket.on("error", () => {}).write(GREETING));
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const { port } = server.address() as AddressInfo;
    const source = await makeDriver().connect({ ...config(port), tls: "require" }, contextFor(id));
    try {
      await expect(source.test()).rejects.toMatchObject({
        code: "datasource-unavailable",
        message: expect.stringMatching(
          /administrator must turn TLS on at the server\. “Off .*may be sent without encryption/,
        ),
        details: { field: "tls" },
      });
    } finally {
      await source.close();
      server.close();
    }
  });

  it("refuses cloud metadata addresses", async () => {
    const source = await makeDriver().connect(
      { ...config(3306), host: "169.254.169.254" },
      contextFor(id),
    );
    try {
      await expect(source.test()).rejects.toMatchObject({ code: "forbidden" });
    } finally {
      await source.close();
    }
  });

  it("stops waiting for a connection when the run is cancelled", async () => {
    const source = await makeDriver().connect(
      { ...config(3306), host: "169.254.169.254" },
      contextFor(id),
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

/** The dialects' settings, as the server hands them to the driver. */
const DIALECT_SESSION = {
  settings: {
    time_zone: "+00:00",
    sql_mode: GATE_SQL_MODE,
    collation_connection: "utf8mb4_nopad_bin",
  },
};

describe("the session", () => {
  it("sends the dialect's settings, the character set, and the time limit, on every run", () => {
    const base =
      "SET character_set_client = 'utf8mb4', character_set_results = 'utf8mb4', " +
      `sql_mode = '${GATE_SQL_MODE}', time_zone = '+00:00', collation_connection = 'utf8mb4_nopad_bin'`;
    expect(sessionStatement(DIALECT_SESSION, MYSQL_SERVER.timeLimit(1500))).toBe(
      `${base}, max_execution_time = 1500`,
    );
    expect(sessionStatement(DIALECT_SESSION, MARIADB_SERVER.timeLimit(1500))).toBe(
      `${base}, max_statement_time = 1.5`,
    );
    // The SQL mode the statement gate's lexer assumes, where the dialect asks for none.
    expect(sessionStatement({}, null)).toBe(
      `SET character_set_client = 'utf8mb4', character_set_results = 'utf8mb4', sql_mode = '${GATE_SQL_MODE}'`,
    );
  });

  it("refuses what it cannot send, and modes that change how text is read", () => {
    const refused = (session: Parameters<typeof sessionStatement>[0]) =>
      expect(() => sessionStatement(session, null)).toThrow(
        expect.objectContaining({ code: "unsupported" }),
      );
    for (const mode of ["NO_BACKSLASH_ESCAPES", "ANSI_QUOTES", "ANSI", "ORACLE", "MSSQL"]) {
      refused({ settings: { sql_mode: `ONLY_FULL_GROUP_BY,${mode}` } });
    }
    refused({ settings: { autocommit: 1 } });
    refused({ settings: { time_zone: "'+00:00'; DROP TABLE t" } });
    refused({ functions: ["regexp_like"] });
  });

  /**
   * What servers answer to the connection test's probes (`PROBES`):
   * MariaDB's as MariaDB 10.6 answered here, MySQL's as 8.4.13 answered. A
   * probe the server refuses (a function or collation it lacks) is missing.
   */
  const MYSQL_ANSWER = ["77.1", 0, "2999-01-01 01:00:00"];
  /** Before 8.0.28, or on a 32-bit server, CONVERT_TZ leaves a time past 2038 as it is. */
  const OLD_MYSQL_ANSWER = ["69.1", 0, "2999-01-01 00:00:00"];
  const MARIADB_ANSWER = ['{"a":1}', 0];
  const found = (
    version: string,
    answers: { mysql?: readonly unknown[]; mariadb?: readonly unknown[] },
  ) => ({
    version,
    answers: {
      MySQL: answers.mysql === undefined ? ("no" as const) : PROBES.MySQL.answer(answers.mysql),
      MariaDB:
        answers.mariadb === undefined ? ("no" as const) : PROBES.MariaDB.answer(answers.mariadb),
    },
  });
  const mysqlServer = (version: string) => found(version, { mysql: MYSQL_ANSWER });
  const mariadbServer = (version: string) => found(version, { mariadb: MARIADB_ANSWER });
  const refusal = (words: string) =>
    expect.objectContaining({ code: "unsupported", message: expect.stringContaining(words) });

  it("tells the products apart by what each answers, and takes the version as a second opinion", () => {
    const zone = "2025-12-31 19:00:00";
    expect(checkServer(MYSQL_SERVER, mysqlServer("8.0.28"), zone)).toBe("MySQL 8.0.28");
    expect(checkServer(MYSQL_SERVER, mysqlServer("8.4.3-log"), zone)).toBe("MySQL 8.4.3-log");
    expect(checkServer(MARIADB_SERVER, mariadbServer("10.6.28-MariaDB"), zone)).toBe(
      "MariaDB 10.6.28-MariaDB",
    );
    expect(checkServer(MARIADB_SERVER, mariadbServer("11.8.2-MariaDB-log"), zone)).toBe(
      "MariaDB 11.8.2-MariaDB-log",
    );
    // A MariaDB whose version does not say so, or behind a proxy that reports none or MySQL's.
    for (const version of ["10.11.6", "", "8.0.36", "5.5.5-10.6.28"]) {
      expect(checkServer(MARIADB_SERVER, mariadbServer(version), zone)).toMatch(/^MariaDB\b/);
      expect(() => checkServer(MYSQL_SERVER, mariadbServer(version), zone)).toThrow(
        refusal("Choose MariaDB"),
      );
    }
    // MySQL behind a proxy that reports no version.
    expect(checkServer(MYSQL_SERVER, mysqlServer(""), zone)).toBe("MySQL");
    expect(() => checkServer(MARIADB_SERVER, mysqlServer("8.0.36"), zone)).toThrow(
      refusal("Choose MySQL"),
    );
    // A server that answers as neither, whatever its version says: a fork, MySQL 5.7, a proxy.
    for (const version of ["8.0.11-TiDB-v7.5.0", "5.7.44", "8.0.36", "", "10.11.6-MariaDB"]) {
      for (const server of [MYSQL_SERVER, MARIADB_SERVER]) {
        expect(() => checkServer(server, found(version, {}), zone)).toThrow(
          refusal(
            `Novi cannot tell this server for MySQL or MariaDB: it ${version === "" ? "reports no version" : `reports its version as "${version}"`}`,
          ),
        );
      }
    }
    // MySQL's answers from a server whose version names MariaDB: neither vouches for it.
    expect(() => checkServer(MYSQL_SERVER, mysqlServer("10.6.28-MariaDB"), zone)).toThrow(
      refusal("cannot tell"),
    );
    // Both answered: only a version that names MariaDB decides.
    const both = (version: string) =>
      found(version, { mysql: MYSQL_ANSWER, mariadb: MARIADB_ANSWER });
    expect(checkServer(MARIADB_SERVER, both("11.8.2-MariaDB"), zone)).toBe(
      "MariaDB 11.8.2-MariaDB",
    );
    expect(() => checkServer(MYSQL_SERVER, both("8.0.36"), zone)).toThrow(refusal("cannot tell"));
  });

  it("refuses older servers, and servers without named time zones", () => {
    const zone = "2025-12-31 19:00:00";
    // MySQL before 8.0.28, or on 32 bits, whatever its version says.
    for (const version of ["8.0.27", "8.0.36", ""]) {
      expect(() =>
        checkServer(MYSQL_SERVER, found(version, { mysql: OLD_MYSQL_ANSWER }), zone),
      ).toThrow(refusal("8.0.28 or later on a 64-bit server"));
    }
    for (const old of ["10.5.27-MariaDB", "5.5.5-10.4.1-MariaDB"]) {
      expect(() => checkServer(MARIADB_SERVER, mariadbServer(old), zone)).toThrow(
        refusal("10.6.0"),
      );
    }
    expect(() => checkServer(MYSQL_SERVER, mysqlServer("8.0.36"), null)).toThrow(
      refusal("mysql_tzinfo_to_sql"),
    );
    expect(() => checkServer(MARIADB_SERVER, mariadbServer("10.11.6-MariaDB"), null)).toThrow(
      refusal("mariadb-tzinfo-to-sql"),
    );
  });
});

describe("types", () => {
  it.each([
    [{ columnType: 0x01, columnLength: 1 }, "boolean"],
    [{ columnType: 0x01, columnLength: 4 }, "integer"],
    [{ columnType: 0x10, columnLength: 1 }, "boolean"],
    [{ columnType: 0x10, columnLength: 12 }, "integer"],
    [{ columnType: 0xff, characterSet: 63 }, "binary"],
    [{ columnType: 0xfe, characterSet: 45, flags: 0x100 }, "string"],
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
    [{ columnType: 0x06 }, "unknown"],
  ])("reads result field %j as %s", (field, baseType) => {
    expect(mysqlFieldType(field).baseType).toBe(baseType);
  });

  it("names a decimal column with its digits, from its length, sign, and places", () => {
    const named = (columnLength: number, decimals: number, flags = 0) =>
      mysqlFieldType({ columnType: 0xf6, columnLength, decimals, flags }).name;
    // DECIMAL(10, 2): ten digits, a sign, and a point.
    expect(named(12, 2)).toBe("decimal(10,2)");
    expect(named(11, 0)).toBe("decimal(10,0)");
    expect(named(11, 2, 0x20)).toBe("decimal(10,2) unsigned");
    expect(named(65, 0, 0x20)).toBe("decimal(65,0) unsigned");
    expect(named(67, 30)).toBe("decimal(65,30)");
    // Without its length the digits are not known.
    expect(mysqlFieldType({ columnType: 0xf6 }).name).toBe("decimal");
  });

  it("knows a TIMESTAMP is an instant and a DATETIME is not, by their names too", () => {
    expect(mysqlFieldType({ columnType: 0x07 })).toEqual({
      baseType: "datetime",
      reading: "instant",
      name: "timestamp",
    });
    expect(mysqlFieldType({ columnType: 0x0c })).toEqual({
      baseType: "datetime",
      reading: "local",
      name: "datetime",
    });
  });

  it("names a result's whole numbers with their width and sign", () => {
    expect(mysqlFieldType({ columnType: 0x08, flags: 0x20 }).name).toBe("bigint unsigned");
    expect(mysqlFieldType({ columnType: 0x03 }).name).toBe("int");
    expect(mysqlFieldType({ columnType: 0x01, columnLength: 4, flags: 0x20 }).name).toBe(
      "tinyint unsigned",
    );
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
    ["geometry", "geometry", "binary", null],
    ["point", "point", "binary", null],
    ["bit", "bit(1)", "boolean", null],
    ["bit", "bit(12)", "integer", null],
  ])("reads column %s (%s) as %s", (dataType, columnType, baseType, storage) => {
    expect(mysqlColumnType(dataType, columnType)).toEqual({ baseType, temporalStorage: storage });
  });

  it("names a text column's character set and collation", () => {
    expect(mysqlDatabaseType("varchar(20)", "latin1", "latin1_swedish_ci")).toBe(
      "varchar(20) character set latin1 collate latin1_swedish_ci",
    );
    expect(mysqlDatabaseType("int unsigned", null, null)).toBe("int unsigned");
  });

  it("hands over values as collect takes them, read by their column's type", () => {
    expect(mysqlValue("2024-03-10 12:30:00", "instant")).toBe("2024-03-10 12:30:00Z");
    expect(mysqlValue("2024-03-10 12:30:00", "local")).toBe("2024-03-10 12:30:00");
    expect(mysqlValue("9007199254740993", "as-is")).toBe("9007199254740993");
    // Binary goes on as its length, never its content.
    expect(mysqlValue(Buffer.from([1, 2]), "binary")).toEqual({ byteLength: 2 });
    expect(mysqlValue(undefined, "as-is")).toBeNull();
    expect(mysqlValue(Buffer.from([1]), "flag")).toBe(true);
    expect(mysqlValue(Buffer.from([0]), "flag")).toBe(false);
    expect(mysqlValue(Buffer.from([0x0f, 0xff]), "bits")).toBe(4095);
    expect(mysqlValue(Buffer.alloc(8, 0xff), "bits")).toBe("18446744073709551615");
  });

  it("reads a date that names no day as missing, never as another day, and leaves text that looks like one", () => {
    for (const reading of ["date", "local", "instant"] as const) {
      for (const empty of [
        "0000-00-00",
        "0000-00-00 00:00:00",
        "2024-00-10",
        "2024-05-00 10:00:00",
        // Days the month does not have, which ALLOW_INVALID_DATES stores.
        "2024-02-31",
        "2024-02-30 10:00:00",
        "2023-02-29",
        "2100-02-29 00:00:00",
        "2024-04-31",
        // Year 0, before the first year Novi reads.
        "0000-01-01",
      ]) {
        expect({ reading, empty, value: mysqlValue(empty, reading) }).toEqual({
          reading,
          empty,
          value: null,
        });
      }
    }
    for (const day of ["2024-02-29", "2000-02-29", "0001-01-01", "9999-12-31", "2024-12-31"]) {
      expect({ day, names: namesADay(day) }).toEqual({ day, names: true });
    }
    // Text is text, whatever it holds.
    for (const text of ["0000-00-00", "0000-00-00 is not a date", "2024-00-10"]) {
      expect(mysqlValue(text, "as-is")).toBe(text);
    }
  });
});

describe("reading MySQL's rows in batches", () => {
  const convert = (row: unknown) => row as (string | number)[];

  /**
   * A statement's rows as `mysql2` emits them, over a connection that sends
   * the next row only while it is not paused, as a socket does.
   */
  function statement(
    count: number,
    width: number,
    row = (n: number): unknown[] => [n, "x".repeat(width)],
    room: RunRoom = unboundedRoom(),
  ) {
    const command = new EventEmitter();
    const connection = { paused: false, pauses: 0, sent: 0 };
    const send = () => {
      while (!connection.paused && connection.sent < count) {
        connection.sent++;
        command.emit("result", row(connection.sent));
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
      settle() {},
      wantsRoom: false,
    };
    const queue = new RowQueue(pausable, room, convert);
    queue.listen(command);
    setImmediate(send);
    return { queue, connection };
  }
  const stream = (count: number, width: number) => statement(count, width).queue;

  it("reads ahead of the driver by bytes, pausing the connection past READ_SLACK", async () => {
    const { queue, connection } = statement(500, 10_000);
    await until(() => connection.paused, "the connection is paused");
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

  it("reads ahead at most READ_AHEAD_ROWS rows however small", async () => {
    // One digit a row, as a column of zeros and ones arrives: four bytes to Novi.
    const { queue, connection } = statement(200_000, 0, (n) => [String(n % 2)]);
    await until(() => connection.paused, "the connection is paused");
    expect(connection.sent).toBe(READ_AHEAD_ROWS + 1);
    const meter = new ByteMeter(undefined);
    let read = 0;
    for (;;) {
      const batch = await readRows(queue, 2000, meter);
      read += batch.rows.length;
      expect(queue.length).toBeLessThanOrEqual(READ_AHEAD_ROWS + 1);
      if (batch.done) break;
    }
    expect(read).toBe(200_000);
  });

  it("takes a row without moving the rows read ahead behind it", async () => {
    const { queue, connection } = statement(20_000, 0, () => ["x"]);
    await until(() => connection.paused, "the connection is paused");
    expect(queue.length).toBeGreaterThan(8_000);
    // The entries every array moves or copies while the rows are read.
    let moved = 0;
    const own = Array.prototype;
    const { shift, slice, splice } = own;
    own.shift = function () {
      moved += this.length;
      return shift.call(this);
    };
    own.slice = function (...given) {
      moved += this.length;
      return slice.apply(this, given);
    };
    own.splice = function (...given: Parameters<typeof splice>) {
      moved += this.length;
      return splice.apply(this, given);
    };
    try {
      const meter = new ByteMeter(undefined);
      while (!(await readRows(queue, 2000, meter)).done);
    } finally {
      Object.assign(own, { shift, slice, splice });
    }
    // Each row a few times at most, and not once for every row taken before it.
    expect(moved).toBeLessThan(5 * 20_000);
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

describe("counting MySQL's rows in the run's room", () => {
  /** A queue of `rows` rows of text `width` long, fed through a fake gate into `room`. */
  function counted(rows: number, width: number, room: RecordingRoom) {
    const command = new EventEmitter();
    const gate = { pause() {}, resume() {}, settles: 0, wantsRoom: false, settle() {} };
    gate.settle = () => {
      gate.settles++;
    };
    const queue = new RowQueue(gate, room, (row) => row as string[]);
    queue.listen(command);
    for (let n = 0; n < rows; n++) command.emit("result", ["x".repeat(width)]);
    command.emit("end");
    return { queue, gate };
  }

  it("counts each row in the room as it arrives, after giving back its packet", async () => {
    const room = new RecordingRoom(1_000_000);
    const { queue, gate } = counted(10, 97, room);
    expect([room.taken, queue.bytes, gate.settles]).toEqual([1000, 1000, 10]);
  });

  it("drops the row the room cannot take, keeping its size, and keeps nothing after it", async () => {
    const room = new RecordingRoom(250, { grant: "wait" });
    const { queue } = counted(10, 97, room);
    const read: DriverValue[][] = [];
    for (let row = await queue.next(); row !== null; row = await queue.next()) read.push(row);
    expect(read.length).toBe(3);
    expect(read[2]).toEqual([{ oversize: 100 }]);
    expect([room.taken, room.refusedTakes]).toEqual([200, 1]);
  });
});

describe("the MySQL packet gate", () => {
  /** A protocol packet of `payload`, numbered `sequence`. */
  function packet(payload: Buffer, sequence = 1): Buffer {
    const head = Buffer.alloc(4);
    head.writeUIntLE(payload.length, 0, 3);
    head[3] = sequence;
    return Buffer.concat([head, payload]);
  }

  function gated(limit = Number.MAX_SAFE_INTEGER) {
    const out: Buffer[] = [];
    const socket = { paused: false, pause() {}, resume() {} };
    socket.pause = () => {
      socket.paused = true;
    };
    socket.resume = () => {
      socket.paused = false;
    };
    const gate = new PacketGate(socket, (bytes) => out.push(Buffer.from(bytes)));
    const asked: number[] = [];
    const long: number[] = [];
    const watch = (room: RunRoom) =>
      gate.watch({
        room,
        limit: () => limit,
        blocked: (bytes) => asked.push(bytes),
        tooLong: (bytes) => long.push(bytes),
      });
    const passed = () => {
      const all = Buffer.concat(out);
      out.length = 0;
      return all;
    };
    return { gate, socket, asked, long, watch, passed };
  }

  function feed(gate: PacketGate, bytes: Buffer, next: () => number): void {
    for (let at = 0; at < bytes.length; ) {
      const size = Math.max(1, Math.floor(next() * (next() < 0.5 ? 5 : 300)));
      gate.feed(bytes.subarray(at, at + size));
      at += size;
    }
  }

  it("passes everything through unchanged while it is not watching", () => {
    const stream = Buffer.concat([packet(Buffer.from("fields")), packet(Buffer.alloc(5000, 1))]);
    for (let seed = 1; seed < 50; seed++) {
      const { gate, passed } = gated();
      feed(gate, stream, splits(seed));
      expect(passed().equals(stream)).toBe(true);
    }
  });

  it("holds a packet the room has no space for at the server, and passes it once there is", () => {
    for (let seed = 1; seed < 200; seed++) {
      const next = splits(seed);
      const sizes = Array.from({ length: 12 }, () => Math.floor(next() * 900));
      const input = Buffer.concat(sizes.map((size, n) => packet(Buffer.alloc(size, n), n)));
      const room = new RecordingRoom(300 + Math.floor(next() * 400));
      const { gate, socket, asked, watch, passed } = gated();
      watch(room);
      const out: Buffer[] = [];
      let at = 0;
      let waits = 0;
      while (at < input.length || gate.wantsRoom) {
        if (gate.wantsRoom) {
          expect(socket.paused).toBe(true);
          waits++;
          // The packets that passed were read; the room grows if it must.
          gate.settle();
          room.held = Math.max(room.held, asked.at(-1) ?? 0);
          gate.admit();
          continue;
        }
        const size = Math.max(1, Math.floor(next() * 300));
        gate.feed(input.subarray(at, at + size));
        at += size;
        out.push(passed());
        expect(room.overdrawn).toBe(0);
      }
      out.push(passed());
      expect({ seed, same: Buffer.concat(out).equals(input) }).toEqual({ seed, same: true });
      expect(asked.length).toBe(waits);
      if (Math.max(...sizes) > 700) expect(waits).toBeGreaterThan(0);
    }
  });

  it("stops for good at a packet longer than the run may read, passing nothing of it", () => {
    const { gate, socket, long, watch, passed } = gated(1000);
    watch(new RecordingRoom(1_000_000));
    const small = packet(Buffer.alloc(10));
    gate.feed(Buffer.concat([small, packet(Buffer.alloc(5000)), small]));
    expect(passed().equals(small)).toBe(true);
    expect([long, socket.paused, gate.wantsRoom]).toEqual([[5000], true, true]);
  });

  it("stops at a packet's start for the reader, and goes on where it stopped", () => {
    const { gate, socket, watch, passed } = gated();
    watch(new RecordingRoom(1_000_000));
    const one = packet(Buffer.alloc(10, 1));
    const two = packet(Buffer.alloc(10, 2), 2);
    gate.feed(one.subarray(0, 6));
    gate.pause();
    gate.feed(Buffer.concat([one.subarray(6), two]));
    // The packet begun passes whole; the next waits.
    expect(passed().equals(one)).toBe(true);
    expect(socket.paused).toBe(true);
    gate.resume();
    expect(passed().equals(two)).toBe(true);
    expect(socket.paused).toBe(false);
  });

  it("reads on and drops everything once it drains, giving back what it counted", () => {
    const small = packet(Buffer.alloc(100));
    // A packet counted, whose row is not.
    const counted = gated();
    const room = new RecordingRoom(1000);
    counted.watch(room);
    counted.gate.feed(small);
    expect(room.taken).toBe(100);
    counted.gate.drain();
    expect(room.taken).toBe(0);
    // A packet waiting for room at the server.
    const { gate, socket, asked, watch, passed } = gated();
    watch(new RecordingRoom(1000));
    gate.feed(Buffer.concat([small, packet(Buffer.alloc(5000), 2)]));
    expect(passed().equals(small)).toBe(true);
    expect([asked, socket.paused]).toEqual([[5000], true]);
    gate.drain();
    // The socket is read again, and neither what waited nor what follows passes on.
    expect([socket.paused, gate.wantsRoom]).toEqual([false, false]);
    gate.feed(packet(Buffer.alloc(3000), 3));
    gate.admit();
    gate.resume();
    expect([passed().length, socket.paused]).toEqual([0, false]);
  });

  it("counts a packet until its row is counted, and the parts of a long row together", () => {
    const room = new RecordingRoom(64 * 1024 * 1024);
    const { gate, watch } = gated();
    watch(room);
    gate.feed(packet(Buffer.alloc(100)));
    expect([room.taken, gate.passing]).toEqual([100, 100]);
    gate.settle();
    expect([room.taken, gate.passing]).toEqual([0, 0]);
    // A payload of 0xffffff bytes goes on in the next packet, counted with it.
    gate.feed(packet(Buffer.alloc(0xffffff)));
    gate.feed(packet(Buffer.alloc(10), 2));
    expect(gate.passing).toBe(0xffffff + 10);
    gate.unwatch();
    expect(room.taken).toBe(0);
  });
});

describe("the engine's own time limit", () => {
  it("is set a little above the run's time left, so Novi's limit stops the run first", () => {
    const options = { runId: TEST_RUN, signal: new AbortController().signal, timeoutMs: 10_000 };
    const limit = RunControl.engineLimit(options, Date.now());
    expect(limit).toBeGreaterThan(10_000);
    expect(limit).toBeLessThanOrEqual(12_000);
    expect(RunControl.engineLimit({ ...options, timeoutMs: 600_000 }, Date.now())).toBe(630_000);
    expect(MYSQL_SERVER.timeLimit(12_000)).toEqual(["max_execution_time", 12_000]);
    expect(MARIADB_SERVER.timeLimit(12_000)).toEqual(["max_statement_time", 12]);
    expect(MARIADB_SERVER.timeLimit(1234.5)).toEqual(["max_statement_time", 1.234]);
  });
});

/** A database error as `mysql2` reports one. */
function sqlError(code: string, message: string): Error {
  return Object.assign(new Error(message), { code, sqlMessage: message });
}

/**
 * The connection that stops statements, answering `KILL QUERY` with `kill`
 * and each read of the process list with the next of `threads`: the
 * thread's command and the statement it runs (a command alone runs one
 * unless it is `Sleep`; null: the thread is gone). What it was asked is kept.
 */
function killer(
  kill: () => Promise<unknown[][]>,
  threads: (string | [string, string | null] | null)[],
): { ask: Ask; asked: string[] } {
  const asked: string[] = [];
  let read = 0;
  const ask: Ask = async (sql, values) => {
    asked.push(values.length === 0 ? sql : `${sql} [${values.join(", ")}]`);
    if (sql.startsWith("KILL")) return kill();
    const thread = threads[Math.min(read++, threads.length - 1)];
    if (thread === null || thread === undefined) return [];
    if (typeof thread !== "string") return [thread];
    return [[thread, thread === "Sleep" ? null : "SELECT 1"]];
  };
  return { ask, asked };
}

describe("stopping a statement", () => {
  it("confirms once the process list says the thread is idle or gone", async () => {
    // MariaDB lists a thread whose statement ended before the kill as killed, running none.
    const ends: ([string, null] | string | null)[] = ["Sleep", null, ["Killed", null]];
    for (const end of ends) {
      const { ask, asked } = killer(async () => [], ["Query", "Killed", end]);
      expect(await stopThread(ask, 42, { pollMs: 1, graceMs: 500 })).toEqual({ confirmed: true });
      expect(asked[0]).toBe("KILL QUERY 42");
      expect(asked.slice(1)).toEqual(
        Array(3).fill("SELECT COMMAND, INFO FROM information_schema.PROCESSLIST WHERE ID = ? [42]"),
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

  it("stops what a lost connection left running, and nothing another runs on its thread's number", async () => {
    const lost = "/* novi-run-7 */";
    const own: [string, string] = ["Query", `${lost} SELECT 1`];
    const left = killer(async () => [], [own, own, null]);
    expect(await stopThread(left.ask, 42, { lost, pollMs: 1 })).toEqual({ confirmed: true });
    expect(left.asked.filter((sql) => sql === "KILL QUERY 42")).toHaveLength(1);
    const others: ([string, string] | null)[] = [null, ["Query", "/* novi-run-70 */ SELECT 1"]];
    for (const thread of others) {
      const { ask, asked } = killer(async () => [], [thread]);
      expect(await stopThread(ask, 42, { lost })).toEqual({ confirmed: true });
      expect(asked).not.toContain("KILL QUERY 42");
    }
    // What a stored function of the statement runs, for all the list says: stopped once it is seen to be its own.
    const inner: [string, string] = ["Query", "SELECT total INTO t FROM orders"];
    const calling = killer(async () => [], [inner, own, inner, null]);
    expect(await stopThread(calling.ask, 42, { lost, pollMs: 1 })).toEqual({ confirmed: true });
    expect(calling.asked.map((sql) => sql.startsWith("KILL"))).toEqual([
      false,
      false,
      true,
      false,
      false,
    ]);
    const unseen = killer(async () => [], [inner]);
    const outcome = await stopThread(unseen.ask, 42, { lost, graceMs: 60, pollMs: 5 });
    expect(outcome.confirmed).toBe(false);
    expect(unseen.asked).not.toContain("KILL QUERY 42");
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
    // Its grace ends the wait, five seconds unless it is given another: the answer never comes.
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    try {
      for (const [given, graceMs] of [
        [{ graceMs: 50 }, 50],
        [{}, 5_000],
      ] as const) {
        let outcome: StopOutcome | undefined;
        void stopThread(silent.ask, 42, given).then((ended) => {
          outcome = ended;
        });
        await vi.advanceTimersByTimeAsync(graceMs - 1);
        expect(outcome).toBeUndefined();
        await vi.advanceTimersByTimeAsync(1);
        expect(outcome?.confirmed).toBe(false);
      }
    } finally {
      vi.useRealTimers();
    }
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
