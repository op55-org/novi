import type { FormValue, NoviError } from "@novi/core";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { BATCH_BYTES } from "../src/batch-bytes.ts";
import { PROBES } from "../src/drivers/mysql-family/driver.ts";
import {
  type Connection,
  collect,
  type IntrospectedTable,
  READ_SLACK,
  type RunOptions,
  runLabel,
  type StopOutcome,
} from "../src/index.ts";
import {
  administer,
  CONFORMANCE,
  fixture,
  mariadbTarget,
  mysqlTarget,
  running,
  settings,
} from "./engines/mysql-family.ts";
import { contextFor } from "./support/languages.ts";
import { RecordingRoom } from "./support/room.ts";
import { runIds } from "./support/run-id.ts";
import { valueAt } from "./support/values.ts";
import { soon, until } from "./support/waiting.ts";

/**
 * The MariaDB driver against a real server, started for the run
 * (`scripts/mariadb-test-server.mjs`) with its own zone New York, so that
 * nothing may depend on it; and the MySQL driver against a MySQL server
 * where NOVI_TEST_MYSQL_URL names one. Each part has a database and a
 * reader of its own. Without a server, these tests are skipped and say how
 * to get one.
 */

const signal = () => new AbortController().signal;
const runId = runIds();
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

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

for (const target of [mariadbTarget(), mysqlTarget()]) {
  if (typeof target === "string") {
    describe.skip(target, () => {
      it("is skipped", () => undefined);
    });
    continue;
  }
  const context = () => contextFor(target.id, { session: target.session });

  describe(`${target.name}: the server's own behaviour`, () => {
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
           big BIGINT UNSIGNED, small TINYINT UNSIGNED, narrow TINYINT(1) UNSIGNED)`,
        `INSERT INTO oddities (id, bit1, bit12, tiny, doc, place, mood, moods, big, small, narrow) VALUES
           (1, b'1', b'111111111111', 2, '{"b": [1, 2]}', ST_GeomFromText('POINT(1 2)'), 'a', 'z,a', 18446744073709551615, 255, 255),
           (2, b'0', b'000000000101', -1, NULL, NULL, 'z', '', 0, 0, 0),
           (3, NULL, NULL, 1, NULL, NULL, NULL, NULL, NULL, NULL, NULL)`,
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
    });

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
        "SELECT bit1, bit12, tiny, doc, place, mood, moods, twice, kept, big, small, narrow FROM oddities ORDER BY id",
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
      // MySQL's catalog calls it a tinyint unsigned, as it does `small`; MariaDB's keeps its one digit.
      expect(column("narrow")).toMatchObject(
        target.name === "MySQL"
          ? { baseType: "integer", values: [255, 0, null] }
          : { baseType: "boolean", values: [true, false, null] },
      );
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
      expect(odd.narrow?.[0]).toBe(target.name === "MySQL" ? "integer" : "boolean");
      expect(odd.place?.[0]).toBe("binary");
      expect(odd.mood).toEqual([
        "string",
        expect.stringMatching(/^enum\('z','a','m'\) character set utf8mb4 collate utf8mb4_/),
      ]);
      expect(odd.twice?.[0]).toBe("integer");
      expect(odd.big).toEqual(["integer", expect.stringMatching(/^bigint(\(20\))? unsigned$/)]);
      if (target.name === "MariaDB") expect(odd.hidden?.[0]).toBe("integer");
      expect(Object.keys(columns("parted"))).toEqual(["id", "at"]);
      // Partitioned by YEAR(at): a filter on `at` leaves partitions unread.
      expect(tables.find((table) => table.name === "parted")).toMatchObject({
        partitionKey: ["at"],
        mainTime: "at",
      });
      expect(tables.find((table) => table.name === "odd_dates")).toMatchObject({
        partitionKey: [],
        mainTime: null,
      });
      expect(Object.keys(columns("Mixed Case"))).toEqual(["Ünïcode"]);
      expect(tables.map((table) => table.name)).toEqual(
        [...tables.map((table) => table.name)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
      );
    });

    it("takes the time a table is partitioned by, and not a column named like a unit of it", async () => {
      const by = (expression: string, first: string) =>
        `ENGINE = InnoDB PARTITION BY RANGE (${expression}) (
           PARTITION first VALUES LESS THAN (${first}), PARTITION later VALUES LESS THAN MAXVALUE)`;
      const own = await fixture(target, "partition_keys", (q) => [
        `CREATE TABLE by_extract (${q("year")} DATE, placed DATE)
           ${by("EXTRACT(YEAR FROM placed)", "2020")}`,
        `CREATE TABLE by_year (${q("year")} DATE, placed DATE) ${by("YEAR(placed)", "2020")}`,
        `CREATE TABLE by_days (${q("days")} DATE, placed DATE) ${by("TO_DAYS(placed)", "700000")}`,
        "CREATE TABLE by_key (placed DATE) ENGINE = InnoDB PARTITION BY KEY (placed) PARTITIONS 4",
        `CREATE TABLE by_columns (region INT, ended DATE, placed DATE) ENGINE = InnoDB
           PARTITION BY RANGE COLUMNS (region, placed) (
             PARTITION first VALUES LESS THAN (5, '2020-01-01'),
             PARTITION later VALUES LESS THAN (MAXVALUE, MAXVALUE))`,
        // Neither time alone says which partition holds a row.
        `CREATE TABLE by_both (ended DATE, placed DATE) ${by("DATEDIFF(ended, placed)", "30")}`,
      ]);
      const source = await target
        .driver()
        .connect(settings(target, own.database, own.user), context());
      try {
        const listed: Record<string, [string[], string | null]> = {};
        for await (const page of source.introspect()) {
          for (const table of page) listed[table.name] = [table.partitionKey, table.mainTime];
        }
        expect(listed).toEqual({
          by_extract: [["placed"], "placed"],
          by_year: [["placed"], "placed"],
          by_days: [["placed"], "placed"],
          by_key: [["placed"], "placed"],
          by_columns: [["region", "placed"], "placed"],
          by_both: [["ended", "placed"], null],
        });
      } finally {
        await source.close();
        await own.drop();
      }
    });

    it("estimates a table's rows from what its engine keeps, its partitions' together, reading none", async () => {
      const rows = 20_000;
      const own = await fixture(target, "estimates", (q) => [
        "CREATE TABLE digits (d INT PRIMARY KEY)",
        "INSERT INTO digits VALUES (0), (1), (2), (3), (4), (5), (6), (7), (8), (9)",
        "CREATE TABLE guessed (id INT PRIMARY KEY, label VARCHAR(40)) ENGINE = InnoDB",
        `INSERT INTO guessed ${target.rows(rows, null)}`,
        "CREATE TABLE exact (id INT, label VARCHAR(40)) ENGINE = MyISAM",
        `INSERT INTO exact ${target.rows(rows, null)}`,
        `CREATE TABLE parted (id INT NOT NULL, at DATE NOT NULL, PRIMARY KEY (id, at))
           ENGINE = InnoDB PARTITION BY RANGE (YEAR(at)) (
             PARTITION p2023 VALUES LESS THAN (2024), PARTITION p2024 VALUES LESS THAN (2025),
             PARTITION later VALUES LESS THAN MAXVALUE)`,
        `INSERT INTO parted
           SELECT x, DATE_ADD('2023-01-01', INTERVAL x % 1000 DAY) FROM (${target.rows(rows, 0)}) AS t`,
        "CREATE TABLE none_yet (id INT PRIMARY KEY) ENGINE = InnoDB",
        "CREATE TABLE in_memory (id INT) ENGINE = MEMORY",
        "INSERT INTO in_memory VALUES (1), (2)",
        `CREATE VIEW ${q("a_view")} AS SELECT * FROM guessed`,
        "ANALYZE TABLE guessed, parted, none_yet",
      ]);
      const source = await target
        .driver()
        .connect(settings(target, own.database, own.user), context());
      try {
        const listed = new Map<string, number | null>();
        for await (const page of source.introspect()) {
          for (const table of page) listed.set(table.name, table.rowEstimate);
        }
        expect(listed.get("exact")).toBe(rows);
        // InnoDB samples pages, and is held to no more than being of the right size.
        for (const name of ["guessed", "parted"]) {
          expect(listed.get(name)).toBeGreaterThan(rows / 2);
          expect(listed.get(name)).toBeLessThan(rows * 2);
        }
        // No rows when last sampled, an engine whose counts are not read, and a view: none is said.
        for (const name of ["none_yet", "in_memory", "a_view"]) {
          expect([name, listed.get(name)]).toEqual([name, null]);
        }

        // The server's own account of the read: a few rows of its catalog, none of the tables'.
        await own.admin.query("FLUSH STATUS");
        await own.admin.query(
          "SELECT TABLE_ROWS FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_NAME IN ('guessed', 'exact', 'parted')",
          [own.database],
        );
        const [status] = await own.admin.query("SHOW SESSION STATUS LIKE 'Handler\\_read%'");
        const read = (status as { Value: string }[]).reduce(
          (sum, row) => sum + Number(row.Value),
          0,
        );
        expect(read).toBeLessThan(1000);
      } finally {
        await source.close();
        await own.drop();
      }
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
      await until(async () => (await running(base.admin, id)) === 1, "the statement runs");
      controller.abort();
      await expect(started).rejects.toMatchObject({ code: "query-cancelled" });
      expect(await Promise.all(outcomes)).toEqual([{ confirmed: true }]);
      expect(await running(base.admin, id)).toBe(0);
    });

    it("stops statements whose rows wait at the server, and the server goes on", async () => {
      // Rows longer than the sockets hold, for runs whose room never grows: each
      // statement's server thread is left writing a row nobody reads, then stopped.
      const text = target.rows(8, 16 * 1024 * 1024);
      const source = await target
        .driver()
        .connect(settings(target, base.database, base.user, { maxConnections: 12 }), context());
      // Again on the connections of the first: each must have been given back.
      for (let round = 0; round < 2; round++) {
        const runs = Array.from({ length: 12 }, () => {
          const controller = new AbortController();
          const room = new RecordingRoom(1024 * 1024, { grant: "wait" });
          const outcomes: Promise<StopOutcome>[] = [];
          const id = runId();
          const started = source.run(
            { kind: "sql", text, params: [], kinds: [] },
            {
              runId: id,
              signal: controller.signal,
              // So long that only the stop ends it while this waits.
              timeoutMs: 60 * 60_000,
              room,
              lingering: (stopped) => outcomes.push(stopped),
            },
          );
          started.catch(() => undefined);
          return { id, controller, room, outcomes, started };
        });
        await until(() => runs.every((run) => run.room.asks.length > 0), "each run waits for room");
        // The server fills the socket and waits to write the rest of the row.
        await sleep(500);
        for (const run of runs) run.controller.abort();
        for (const run of runs) {
          await expect(run.started).rejects.toMatchObject({ code: "query-cancelled" });
          expect(run.outcomes).toHaveLength(1);
        }
        // Twelve at once can take a busy machine longer than a driver waits to be told (`stopThread`).
        for (const { id } of runs) {
          await until(async () => (await running(base.admin, id)) === 0, "the statement ends");
        }
      }
      await source.close();
      expect((await rowsOf(connection, "SELECT 1 AS one")).column("one").values).toEqual([1]);
    });

    it("reads ahead of a slow reader no more than its slack, by its own account", async () => {
      const width = 64 * 1024;
      const text = target.rows(2000, width);
      const handle = await connection.run(
        { kind: "sql", text, params: [], kinds: [] },
        { runId: runId(), signal: signal(), timeoutMs: 60_000 },
      );
      const readAhead = handle.readAhead;
      if (readAhead === undefined)
        throw new Error("The driver keeps no account of its read-ahead.");
      const most = { rows: 0, bytes: 0 };
      let rows = 0;
      for await (const batch of handle.batches) {
        rows += batch.length;
        // A slow reader: the server has every chance to send the rest.
        await sleep(20);
        const now = readAhead();
        most.rows = Math.max(most.rows, now.rows);
        most.bytes = Math.max(most.bytes, now.bytes);
      }
      // 128 MB arrive. Ahead of the reader: the slack, the row that passed it, and the rest of
      // the network read that row came in (rows are parsed a read at a time, 64 kB at most).
      expect(rows).toBe(2000);
      expect(most.bytes).toBeGreaterThan(0);
      expect(most.bytes).toBeLessThanOrEqual(READ_SLACK + width + 64 * 1024 + 1024);
    });

    it("reads the catalog a page at a time, and stops when cancelled", async () => {
      const own = await fixture(target, "pages", (q) =>
        Array.from(
          { length: 101 },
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
        expect(sizes).toEqual([100, 1]);
        expect(names[0]).toBe("t000");
        expect(names[100]).toBe("t100");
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
        // A run holds the pool's one connection until its rows are read, which no time of its own ends.
        const holding = await source.run(
          { kind: "sql", text: "SELECT 1 AS one", params: [], kinds: [] },
          { runId: runId(), signal: signal(), timeoutMs: 3_600_000 },
        );
        const controller = new AbortController();
        const listing = (async () => {
          for await (const _ of source.introspect({ signal: controller.signal })) {
            // Nothing is listed: the cancel comes first.
          }
        })();
        setTimeout(() => controller.abort(), 200);
        // While the connection it waits for is still held.
        await expect(soon(listing, "the end of the cancelled read", 20)).rejects.toMatchObject({
          code: "query-cancelled",
          message: "Reading the tables was cancelled.",
        });
        for await (const _ of holding.batches) {
          // Read to the end, which gives the connection back.
        }
        // The connection that reached the cancelled read late went back to the pool.
        expect((await rowsOf(source, "SELECT 2 AS two")).column("two").values).toEqual([2]);
      } finally {
        await source.close();
      }
    });

    describe("whose connection the server ends under a statement", () => {
      const sql = (text: string) => ({ kind: "sql" as const, text, params: [], kinds: [] });
      const digits = "(SELECT 0 AS d UNION ALL SELECT 1 UNION ALL SELECT 2 UNION ALL SELECT 3)";
      const ENDLESS = sql(
        `SELECT REPEAT('x', 1000) AS x FROM ${Array.from("abcdefghijkl", (n) => `${digits} AS ${n}`).join(", ")}`,
      );
      // A batch, and then nothing: no row waits, so the driver goes on reading its socket.
      const RESTING = sql(
        `SELECT REPEAT('x', ${BATCH_BYTES}) AS x, SLEEP(IF(d < 1, 0, 3600)) AS s FROM ${digits} AS a`,
      );
      const LOST = /closed unexpectedly|closed by the other side/;
      const SAID = /ended the connection/;
      let admin: Awaited<ReturnType<typeof administer>>;
      let source: Connection;
      let stops: Promise<StopOutcome>[];
      beforeEach(async () => {
        admin = await administer(target);
        source = await target
          .driver()
          .connect(settings(target, base.database, base.user), context());
        stops = [];
      });
      afterEach(async () => {
        await source.close();
        await admin.end();
      });
      const options = (more: Partial<RunOptions> = {}): RunOptions => ({
        runId: runId(),
        signal: signal(),
        // Longer than a test may take: no time limit of the run's ends it.
        timeoutMs: 3_600_000,
        lingering: (stop) => {
          stops.push(stop);
        },
        ...more,
      });
      /** Ends the connection of the run `id`, as an administrator does, or a server that stops. */
      const end = async (id: string) => {
        let threads: unknown[] = [];
        await until(async () => {
          const [rows] = await admin.query(
            "SELECT ID FROM information_schema.PROCESSLIST WHERE INFO LIKE ? AND ID <> CONNECTION_ID()",
            [`/* ${runLabel(id)} */%`],
          );
          threads = (rows as { ID: unknown }[]).map(({ ID }) => ID);
          return threads.length === 1;
        }, "the statement runs");
        await admin.query(`KILL ${Number(threads[0])}`);
      };
      /** `work` fails for the connection's end, and the run's place is free again unless the server said so itself. */
      const isLost = async (work: Promise<unknown>) => {
        const error = await work.then(
          () => null,
          (failed: NoviError) => failed,
        );
        expect(error?.code).toBe("datasource-unavailable");
        if (SAID.test(error?.message ?? "")) return;
        expect(error?.message).toMatch(LOST);
        expect(await Promise.all(stops)).toEqual([{ confirmed: true }]);
      };

      it("says so at once, before the first row, and uses another connection next", async () => {
        const run = options();
        const answer = source.run(sql("SELECT SLEEP(3600) AS s"), run);
        answer.catch(() => undefined);
        await end(run.runId);
        await isLost(answer);
        expect((await rowsOf(source, "SELECT 2 AS two")).column("two").values).toEqual([2]);
      });

      it("says so at once as rows arrive", async () => {
        const run = options();
        const handle = await source.run(ENDLESS, run);
        await end(run.runId);
        await isLost(
          (async () => {
            for await (const _ of handle.batches) {
              // The rows that had arrived may come first.
            }
          })(),
        );
      });

      it("says so at once while the reader waits for room", async () => {
        const room = new RecordingRoom(64_000_000, { grant: "wait" });
        const run = options({ room });
        const handle = await source.run(RESTING, run);
        const rows = handle.batches[Symbol.asyncIterator]();
        await rows.next();
        room.held = 0;
        const next = rows.next();
        next.catch(() => undefined);
        await end(run.runId);
        await isLost(next);
      });

      it("says so once there is room for a row it waited to read", async () => {
        const room = new RecordingRoom(1000, { grant: "wait" });
        const run = options({ room });
        const answer = source.run(RESTING, run);
        answer.catch(() => undefined);
        await until(async () => room.asks.length > 0, "the row waits");
        await end(run.runId);
        room.hold(64_000_000);
        // The row that had arrived may come first.
        await isLost(answer.then((handle) => collect(handle, limits)));
      });

      it("says so to a reader who comes later, and stops nothing again as the run is cancelled", async () => {
        const controller = new AbortController();
        const run = options({ signal: controller.signal });
        const handle = await source.run(RESTING, run);
        await end(run.runId);
        await until(async () => stops.length === 1, "the run heard it");
        controller.abort();
        await isLost(handle.batches[Symbol.asyncIterator]().next());
      });
    });

    it("connects again after the server closed an idle connection", async () => {
      const admin = await administer(target);
      const open = async () => {
        const [rows] = await admin.query(
          "SELECT ID FROM information_schema.PROCESSLIST WHERE USER = ?",
          [base.user],
        );
        return (rows as { ID: unknown }[]).map(({ ID }) => Number(ID));
      };
      const before = await open();
      const source = await target
        .driver()
        .connect(settings(target, base.database, base.user), context());
      try {
        expect((await rowsOf(source, "SELECT 1 AS one")).column("one").values).toEqual([1]);
        // By its id: the time an idle connection is given is the whole server's to set, and other
        // files' connections are idle on it.
        const own = (await open()).filter((id) => !before.includes(id));
        expect(own).toHaveLength(1);
        await admin.query(`KILL ${own[0]}`);
        await until(async () => !(await open()).includes(own[0] ?? 0), "the connection is closed");
        // The driver hears of it when the close arrives, a moment after the server lists it no more:
        // a run in between says the connection was lost, as the system tells it: ended, or reset.
        await until(async () => {
          try {
            expect((await rowsOf(source, "SELECT 2 AS two")).column("two").values).toEqual([2]);
            return true;
          } catch (error) {
            expect(error).toMatchObject({
              code: "datasource-unavailable",
              message: expect.stringMatching(
                / closed (unexpectedly\. Try again|by the other side)/,
              ),
            });
            return false;
          }
        }, "a run on another connection");
      } finally {
        await source.close();
        await admin.end();
      }
    });

    it.runIf(target.tls === "require")(
      "says to choose an encryption where a password would need a key asked for in the clear",
      async () => {
        // An account of its own: one that has signed in is let in without the key until the server forgets.
        const own = await fixture(target, "clear");
        try {
          const source = await target
            .driver()
            .connect(settings(target, own.database, own.user, { tls: "disable" }), context());
          await expect(source.test()).rejects.toMatchObject({
            code: "datasource-unavailable",
            message: expect.stringMatching(
              /encrypted connection.*“Encrypted, certificate not checked”.*administrator must turn TLS on/,
            ),
            details: { field: "tls" },
          });
          await source.close();
        } finally {
          await own.drop();
        }
      },
    );

    it.runIf(target.ca !== null)(
      "encrypts, and verifies the server against an authority",
      async () => {
        // localhost is the server's loopback address, as its certificate says.
        const loopback = contextFor(target.id, {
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
