import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { type AddressInfo, createConnection, createServer, type Socket } from "node:net";
import { setTimeout as pause } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import type { FormValue } from "@novi/core";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import { isOversize } from "../src/batch-bytes.ts";
import {
  BATCH_BYTES,
  type Connection,
  collect,
  type DriverValue,
  isExhausted,
  POSTGRES_WIRE,
  postgresDriver,
  type RunOptions,
  readServerSettings,
  type StopOutcome,
  WirePool,
} from "../src/index.ts";
import {
  type Fixture,
  PASSWORD,
  pgliteFixture,
  provided,
  serverFixture,
  settings,
} from "./engines/postgres.ts";
import { contextFor } from "./support/languages.ts";
import { holdingRelay, watchOverlaps } from "./support/pg-statements.ts";
import { startPglite } from "./support/pglite.ts";
import { RecordingRoom } from "./support/room.ts";
import { TEST_RUN } from "./support/run-id.ts";
import { valueAt } from "./support/values.ts";
import { soon, until } from "./support/waiting.ts";

/**
 * The PostgreSQL driver against two engines, each with the fixture below:
 *
 * - PGlite, served over the wire protocol from a process of its own, so
 *   these tests run the real `pg` client path. It runs one statement at a
 *   time, has no TLS, and does not act on cancel requests, so a stopped
 *   statement is ended by destroying the connection.
 * - A real PostgreSQL server: the one started for the run
 *   (`scripts/postgres-test-server.mjs`), or the one
 *   `NOVI_TEST_POSTGRES_URL` names, in a database of this file's own, read
 *   by a role that may only read it, as `docs/running.md` asks an
 *   administrator to make. Without one, its tests are skipped and say how
 *   to get one.
 */

/** What the driver does on PostgreSQL that the conformance suite does not ask of every engine. */
function describeSpecifics(name: string, open: () => Promise<Fixture>, server: boolean): void {
  describe(`${name} specifics`, () => {
    let fixture: Fixture;
    let connection: Connection;
    const limits = { maxRows: 100, maxBytes: 1_000_000, timeZone: "UTC", sourceTimeZone: "UTC" };
    const value = async (text: string, from = connection) => {
      const handle = await from.run(
        { kind: "sql", text, params: [] },
        { runId: TEST_RUN, signal: new AbortController().signal, timeoutMs: 10_000 },
      );
      const result = await collect(handle, limits);
      return valueAt(result.columns[0]?.data ?? [], 0);
    };

    beforeAll(async () => {
      fixture = await open();
      connection = await postgresDriver().connect(fixture.settings(), contextFor("postgres"));
    });
    afterAll(async () => {
      await connection?.close();
      await fixture?.stop();
    });

    it("gives back whole the connection of a run refused room for a row, its portal closed", async () => {
      const single = await postgresDriver().connect(
        { ...fixture.settings(), maxConnections: 1 },
        contextFor("postgres"),
      );
      const options = (more = {}) => ({
        runId: TEST_RUN,
        signal: new AbortController().signal,
        timeoutMs: 10_000,
        ...more,
      });
      const backend = async () => {
        const handle = await single.run(
          { kind: "sql", text: "SELECT pg_backend_pid() AS pid", params: [] },
          options(),
        );
        return valueAt((await collect(handle, limits)).columns[0]?.data ?? [], 0);
      };
      try {
        const before = await backend();
        const room = new RecordingRoom(BATCH_BYTES + 256 * 1024, { grant: "refuse" });
        await expect(
          single.run(
            {
              kind: "sql",
              // Its first row waits for room it is refused; the read's other rows
              // pass as missing, and the portal is left with rows still to read.
              text: "SELECT CASE WHEN i = 1 THEN repeat('x', 6 * 1024 * 1024) ELSE 'y' END AS v FROM generate_series(1, 200) AS i",
              params: [],
            },
            options({ room, maxBytes: 64 * 1024 * 1024 }),
          ),
        ).rejects.toThrow("no room");
        expect(room.asks).toHaveLength(1);
        // The same backend answers next: the connection was not destroyed for a portal left open.
        expect(await backend()).toBe(before);
      } finally {
        await single.close();
      }
    });

    it("searches accessible schema names literally, including a percent sign", async () => {
      const list = postgresDriver().listChoices;
      if (!list) throw new Error("No schema list");
      const ask = (search: string) =>
        list(fixture.settings(), contextFor("postgres"), {
          list: "schemas",
          search,
          limit: 1,
          signal: AbortSignal.timeout(10_000),
          heldSecret: () => {},
        });
      expect(await ask("PubL")).toEqual({ choices: ["public"], more: 0 });
      expect(await ask("%")).toEqual({ choices: [], more: 0 });
      expect(await ask("pg_catalog")).toEqual({ choices: [], more: 0 });
    });

    // The relay can recognize individual statements on PGlite's unencrypted connection.
    if (!server) {
      it("ends a schema read while the checked address is still unknown", async () => {
        const list = postgresDriver().listChoices;
        if (!list) throw new Error("No schema list");
        const controller = new AbortController();
        let release = () => {};
        const held = new Promise<void>((resolve) => {
          release = resolve;
        });
        const context = contextFor("postgres", {
          lookup: async () => {
            queueMicrotask(() => controller.abort());
            await held;
            return [{ address: "127.0.0.1", family: 4 }];
          },
        });
        try {
          // While the address is still being looked up.
          const answer = list(fixture.settings({ host: "db.example" }), context, {
            list: "schemas",
            search: "",
            limit: 1,
            signal: controller.signal,
            heldSecret: () => {},
          }).then(
            () => "answered",
            () => "ended",
          );
          expect(await soon(answer, "the end of the read")).toBe("ended");
        } finally {
          release();
        }
      });

      it.each([
        ["signing in", "user", 0],
        ["starting a transaction", "BEGIN READ ONLY", 0],
        ["asking for names", "pg_catalog.pg_namespace", 0],
        ["reading the reply", "pg_catalog.pg_namespace", 8],
        ["ending the transaction", "ROLLBACK", 0],
      ] as const)("disconnects a schema read while %s", async (_, trigger, prefix) => {
        const list = postgresDriver().listChoices;
        if (!list) throw new Error("No schema list");
        const relay = await holdingRelay(Number(fixture.settings().port), trigger, prefix);
        try {
          relay.arm();
          const controller = new AbortController();
          const answer = list(fixture.settings({ port: relay.port }), contextFor("postgres"), {
            list: "schemas",
            search: "",
            limit: 1,
            signal: controller.signal,
            heldSecret: () => {},
          });
          const ended = answer.then(
            () => "answered",
            () => "ended",
          );
          await relay.holding;
          controller.abort();
          // While the server's answer is still held.
          expect(await soon(ended, "the end of the read")).toBe("ended");
          await soon(relay.disconnected, "the end of its connection");
        } finally {
          await relay.close();
        }
      });
    }

    /** Short rows, whose size the next read is asked for by, then `long` rows of `text`. */
    const growing = (long: number, text: string) => ({
      kind: "sql" as const,
      text: `SELECT i, CASE WHEN i > 64 THEN ${text} END AS v FROM generate_series(1, ${64 + long}) i`,
      params: [],
    });
    const running = (more: Partial<RunOptions> = {}): RunOptions => ({
      runId: TEST_RUN,
      signal: new AbortController().signal,
      timeoutMs: 60_000,
      ...more,
    });

    it.each([
      // A read of them is far more than one row may hold.
      ["rows longer than those before them", 300, "repeat('x', 40000)", { maxRowBytes: 1024 ** 2 }],
      // More than the read that comes in parts was asked for.
      ["a read after one in parts", 2100, "repeat('x', 5000)", {}],
      ["a read in parts that is the last, and full", 2000, "repeat('x', 5000)", {}],
      // Sent as text of twice their bytes, and counted as the few that say their size.
      ["binary", 300, "decode(repeat('ab', 20000), 'hex')", { maxBytes: 2 * 1024 ** 2 }],
    ])("cuts no result within its limits: %s", async (_, long, text, limit) => {
      const room = new RecordingRoom(BATCH_BYTES);
      const handle = await connection.run(growing(long, text), running({ ...limit, room }));
      const batches = handle.batches[Symbol.asyncIterator]();
      const seen = { keptOut: 0, uncounted: 0 };
      const order: unknown[] = [];
      for (;;) {
        const next = await batches.next();
        if (next.done) {
          expect({ ...seen, end: next.value }).toEqual({
            keptOut: 0,
            uncounted: 0,
            end: { complete: true },
          });
          expect(order).toEqual(Array.from({ length: 64 + long }, (_, n) => n + 1));
          break;
        }
        order.push(...next.value.map((row) => row[0]));
        seen.keptOut += next.value.filter((row) => row.some(isOversize)).length;
        // What it says it holds is what its room counts, between two parts too.
        seen.uncounted += Math.abs(handle.readAhead().bytes - room.taken);
      }
    });

    it("ends before the row too large by itself, wherever it stands in a read", async () => {
      const text = "repeat('x', CASE i WHEN 300 THEN 2000000 ELSE 40000 END)";
      const handle = await connection.run(growing(300, text), running({ maxRowBytes: 1024 ** 2 }));
      const rows: DriverValue[][] = [];
      for await (const batch of handle.batches) rows.push(...batch);
      expect(rows.length).toBe(300);
      expect(rows.findIndex((row) => row.some(isOversize))).toBe(299);
      expect(rows[299]).toEqual([{ oversize: 2_000_003 }, null]);
    });

    it.each([
      ["an answer", {}],
      ["a file", { maxRowBytes: 1024 ** 2, file: { decoding: null, maxRows: 1000 } }],
    ])("fails %s for an error in a later part of a read", async (_, more) => {
      const text = "repeat('x', 40000 / CASE i WHEN 600 THEN 0 ELSE 1 END)";
      const handle = await connection.run(growing(600, text), running(more));
      let rows = 0;
      const read = async () => {
        for await (const batch of handle.batches) rows += batch.length;
      };
      await expect(read()).rejects.toMatchObject({
        code: "query-failed",
        details: { databaseCode: "22012" },
      });
      // Those of the part before it were right, and are given.
      expect(rows).toBeGreaterThan(200);
      expect(rows).toBeLessThan(600);
    });

    it("gives its connection back between two parts of a read, however the run ends there", async () => {
      const single = await postgresDriver().connect(
        { ...fixture.settings(), maxConnections: 1 },
        contextFor("postgres"),
      );
      onTestFinished(() => single.close());
      const backend = () => value("SELECT pg_backend_pid()", single);
      const pid = await backend();
      /** A run that has handed over the short rows and a batch of the first part. */
      const inParts = async (more?: Partial<RunOptions>) => {
        // A server works on for an hour after the part, unless it is told to stop. PGlite cannot be.
        const text = `repeat('x', 40000)${server ? " || CASE i WHEN 600 THEN pg_sleep(3600)::text ELSE '' END" : ""}`;
        const room = new RecordingRoom(BATCH_BYTES);
        const handle = await single.run(growing(600, text), running({ ...more, room }));
        const batches = handle.batches[Symbol.asyncIterator]();
        await batches.next();
        expect((await batches.next()).done).toBe(false);
        return { batches, room };
      };
      const stops: Promise<StopOutcome>[] = [];
      const lingering = (stop: Promise<StopOutcome>) => stops.push(stop);
      const early = await inParts({ lingering });
      expect(early.room.taken).toBeGreaterThan(0);
      await early.batches.return?.();
      expect(early.room.taken).toBe(0);
      expect(await Promise.all(stops.splice(0))).toMatchObject([{ confirmed: true }]);
      expect(await backend()).toBe(pid);

      const room = new RecordingRoom(9 * 1024 ** 2, { grant: "refuse" });
      const refused = await single.run(
        growing(300, "repeat('x', CASE i WHEN 300 THEN 10000000 ELSE 40000 END)"),
        running({ room }),
      );
      await expect(
        (async () => {
          for await (const _ of refused.batches);
        })(),
      ).rejects.toThrow("no room");
      expect(await backend()).toBe(pid);
      if (!server) return;

      const controller = new AbortController();
      const stopped = await inParts({ signal: controller.signal, lingering });
      controller.abort();
      expect(stopped.room.taken).toBe(0);
      await expect(stopped.batches.next()).rejects.toMatchObject({ code: "query-cancelled" });
      expect(await Promise.all(stops)).toMatchObject([{ confirmed: true }]);
      expect(await backend()).toBe(pid);

      const lost = await inParts();
      expect(await value(`SELECT pg_terminate_backend(${pid})`)).toBe(true);
      await expect(
        (async () => {
          while (!(await lost.batches.next()).done);
        })(),
      ).rejects.toMatchObject({ code: "datasource-unavailable" });
      expect(await value("SELECT 1", single)).toBe(1);
    });

    // The driver's own count: on one engine.
    if (!server)
      it("drops a read of a CSV's rows its room has no place for once they are measured", async () => {
        const rows: number[] = [];
        for (const file of [{ decoding: null, maxRows: 9000 }, undefined]) {
          const room = new RecordingRoom(BATCH_BYTES, { grant: "refuse" });
          const handle = await connection.run(
            {
              kind: "sql",
              // Counted for 1,500 bytes as they pass, and every other for six times that once measured.
              text: "SELECT repeat(CASE WHEN i > 64 AND i % 2 = 0 THEN chr(1) ELSE 'x' END, 1500) FROM generate_series(1, 9000) i",
              params: [],
            },
            {
              runId: TEST_RUN,
              signal: new AbortController().signal,
              timeoutMs: 30_000,
              file,
              room,
            },
          );
          let whole = 0;
          for await (const batch of handle.batches)
            whole +=
              (batch.fileText?.rows ?? 0) + batch.filter((row) => !row.some(isOversize)).length;
          rows.push(whole, room.taken);
        }
        expect(rows).toEqual([64, 0, 64, 0]);
      });

    it("writes no more of a CSV once most of its rows cannot be copied", async () => {
      const text =
        "SELECT CASE WHEN i > 500 THEN 'a, b' ELSE 'c' END FROM generate_series(1, 9000) i";
      const file = { decoding: null, maxRows: 9000 };
      const handle = await connection.run({ kind: "sql", text, params: [] }, running({ file }));
      let [written, handed] = [0, 0];
      for await (const batch of handle.batches) {
        written += batch.fileText?.rows ?? 0;
        handed += batch.length;
      }
      // The 436 copied after the first read's 64, and as many read and one: then none again.
      expect([written, handed]).toEqual([873, 9000 - 873]);
    });

    it("replaces a connection whose row parser threw and keeps the next run usable", async () => {
      let broken = true;
      const pool = new WirePool(
        readServerSettings(fixture.settings(), { port: 5432 }),
        contextFor("postgres"),
        {
          ...POSTGRES_WIRE,
          parser: (oid) => (value) => {
            if (broken) throw new RangeError("bad value");
            return POSTGRES_WIRE.parser(oid)(value);
          },
        },
      );
      const read = async () =>
        collect(
          await pool.run(
            { kind: "sql", text: "SELECT 42", params: [] },
            { runId: TEST_RUN, signal: new AbortController().signal, timeoutMs: 5000 },
          ),
          limits,
        );
      try {
        await expect(read()).rejects.toMatchObject({ code: "datasource-unavailable" });
        broken = false;
        expect((await read()).rowCount).toBe(1);
      } finally {
        await pool.close();
      }
    });

    it("names the setting to raise when every connection stays in use", async () => {
      const pool = new WirePool(
        readServerSettings({ ...fixture.settings(), maxConnections: 1 }, { port: 5432 }),
        contextFor("postgres"),
        POSTGRES_WIRE,
      );
      let take = () => {};
      const taken = new Promise<void>((resolve) => {
        take = resolve;
      });
      let free = () => {};
      const freed = new Promise<void>((resolve) => {
        free = resolve;
      });
      const first = pool.session(60_000, () => {
        take();
        return freed;
      });
      try {
        await taken;
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        const refused = expect(pool.session(60_000, async () => {})).rejects.toMatchObject({
          code: "datasource-unavailable",
          message: expect.stringContaining("raise “Connections at most”"),
        });
        // Longer than the pool lets anything but a run wait.
        await vi.advanceTimersByTimeAsync(60_000);
        await refused;
      } finally {
        vi.useRealTimers();
        free();
        await first;
        await pool.close();
      }
    });

    it("reuses the connection after a long error and keeps its SQLSTATE", async () => {
      const pid = await value("SELECT pg_backend_pid()");
      await expect(value("SELECT repeat('x',100000)::int")).rejects.toMatchObject({
        code: "query-failed",
        details: {
          databaseCode: "22P02",
          databaseMessage: expect.stringMatching(/cut.*1000[0-9]+ bytes/),
        },
      });
      expect(await value("SELECT pg_backend_pid()")).toBe(pid);
    });

    it("resets the session between runs", async () => {
      expect(await value("SELECT set_config('TimeZone', 'Asia/Tokyo', false)")).toBe("Asia/Tokyo");
      expect(await value("SELECT current_setting('TimeZone')")).toBe("UTC");
      expect(await value("SELECT pg_advisory_lock(42)::text")).toBe("");
      expect(await value("SELECT count(*) FROM pg_locks WHERE locktype = 'advisory'")).toBe(0);
    });

    it("runs every statement in a read-only transaction", async () => {
      expect(await value("SELECT current_setting('transaction_read_only')")).toBe("on");
      await expect(
        connection.run(
          {
            kind: "sql",
            text: "WITH gone AS (DELETE FROM orders RETURNING *) SELECT count(*) FROM gone",
            params: [],
          },
          { runId: TEST_RUN, signal: new AbortController().signal, timeoutMs: 5000 },
        ),
      ).rejects.toMatchObject({ code: "invalid-query" });
      await expect(
        connection.run(
          { kind: "sql", text: "SELECT nextval('x')", params: [] },
          { runId: TEST_RUN, signal: new AbortController().signal, timeoutMs: 5000 },
        ),
      ).rejects.toMatchObject({ code: "query-failed" });
      expect(await value("SELECT count(*) FROM orders")).toBe(3);
    });

    it("reads values in UTC with ISO dates, whatever the server's settings", async () => {
      expect(await value("SELECT current_setting('DateStyle')")).toBe("ISO, YMD");
      expect(await value("SELECT '2024-03-10 12:30:00+05'::timestamptz")).toBe(
        Date.parse("2024-03-10T07:30:00Z"),
      );
    });

    it("keeps the database's own message out of the error message, and in its details", async () => {
      const error = await connection
        .run(
          { kind: "sql", text: "SELECT missing_column FROM orders", params: [] },
          { runId: TEST_RUN, signal: new AbortController().signal, timeoutMs: 5000 },
        )
        .catch(
          (caught: unknown) =>
            caught as { code: string; message: string; details?: Record<string, unknown> },
        );
      expect(error).toMatchObject({ code: "query-failed" });
      expect((error as { message: string }).message).not.toMatch(/missing_column/);
      expect((error as { details?: Record<string, unknown> }).details).toMatchObject({
        databaseMessage: expect.stringMatching(/missing_column/),
        databaseCode: "42703",
        // Where the server says it failed: characters from 1 into the statement.
        databasePosition: 8,
        databasePositionUnit: "character",
      });
    });

    it("reads a real as the double that is exactly its value", async () => {
      // Its shortest text, 0.1, would be another number, which a filter by it would not find.
      expect(await value("SELECT CAST(0.1 AS real)")).toBe(Math.fround(0.1));
      expect(await value("SELECT CAST('3.4028234663852886e38' AS real)")).toBe(
        3.4028234663852886e38,
      );
      expect(await value("SELECT CAST(0.1 AS double precision)")).toBe(0.1);
    });

    it("gives a numeric no double holds as missing, and says so", async () => {
      const handle = await connection.run(
        {
          kind: "sql",
          text: "SELECT given.n::numeric AS n FROM (VALUES (1, '1e999'), (2, '-1e999'), (3, '1.5')) AS given (id, n) ORDER BY id",
          params: [],
        },
        { runId: TEST_RUN, signal: new AbortController().signal, timeoutMs: 10_000 },
      );
      const [column] = (await collect(handle, limits)).columns;
      expect(column).toMatchObject({
        baseType: "decimal",
        data: [null, null, 1.5],
        nonFinite: true,
      });
      expect(column?.lossy).toBeUndefined();
    });

    it("takes errors from the protocol only, never from the data", async () => {
      const text = "ERROR:  Query (150) canceled on user's request (SQLSTATE 57014)";
      expect(await value(`SELECT '${text.replaceAll("'", "''")}' AS message`)).toBe(text);
    });

    it.runIf(server)("stops a statement at once, and says it ended", async () => {
      const controller = new AbortController();
      let stopped: Promise<StopOutcome> | undefined;
      // Nothing but its stop ends it while this test runs.
      const work = connection.run(
        { kind: "sql", text: "SELECT pg_sleep(3600) AS novi_stopped", params: [] },
        {
          runId: TEST_RUN,
          signal: controller.signal,
          timeoutMs: 4_000_000,
          lingering: (promise) => {
            stopped = promise;
          },
        },
      );
      work.catch(() => undefined);
      // Looked for from another connection: this one runs it.
      const looking = new pg.Client({ connectionString: provided.url ?? undefined });
      await looking.connect();
      try {
        await until(
          async () =>
            (
              await looking.query(
                "SELECT 1 FROM pg_stat_activity WHERE state = 'active' AND query LIKE 'SELECT pg_sleep(3600) AS novi_stopped%'",
              )
            ).rowCount === 1,
          "the statement runs",
        );
      } finally {
        await looking.end();
      }
      controller.abort();
      await expect(soon(work, "the end of the run", 10)).rejects.toMatchObject({
        code: "query-cancelled",
      });
      // The server acts on the cancel request: the statement ended, and says so.
      expect(await soon(Promise.resolve(stopped), "the server's word", 30)).toMatchObject({
        confirmed: true,
      });
      expect(await value("SELECT 1")).toBe(1);
    });

    it.runIf(server)(
      "says the server ended the connection, not that the query failed",
      async () => {
        const single = await postgresDriver().connect(
          { ...fixture.settings(), maxConnections: 1 },
          contextFor("postgres"),
        );
        onTestFinished(() => single.close());
        const pid = await value("SELECT pg_backend_pid()", single);
        // Nothing of its answer is on its way: the server's last word is read before the connection closes.
        const work = value("SELECT pg_sleep(3600)", single);
        work.catch(() => undefined);
        await until(
          async () =>
            (await value(
              `SELECT count(*)::int FROM pg_stat_activity WHERE pid = ${pid} AND wait_event = 'PgSleep'`,
            )) === 1,
          "the statement runs",
        );
        expect(await value(`SELECT pg_terminate_backend(${pid})`)).toBe(true);
        await expect(work).rejects.toMatchObject({
          code: "datasource-unavailable",
          message: expect.stringContaining("ended the connection"),
        });
        expect(await value("SELECT 1", single)).toBe(1);
      },
    );

    it.runIf(server)("ends a statement whose client died, not at its own end", async () => {
      // How many statements of the dead client are running, as the server lists them.
      const running = async () =>
        Number(
          await value(
            "SELECT count(*)::int FROM pg_stat_activity WHERE state = 'active' AND query LIKE 'SELECT pg_sleep(3600) AS novi_dead%'",
          ),
        );
      const child = spawn(
        process.execPath,
        [fileURLToPath(new URL("./support/dead-client.ts", import.meta.url))],
        { stdio: ["pipe", "pipe", "inherit"] },
      );
      try {
        child.stdin.end(
          JSON.stringify({
            engine: "postgres",
            settings: fixture.settings(),
            text: "SELECT pg_sleep(3600) AS novi_dead_client",
          }),
        );
        await new Promise<void>((resolve, reject) => {
          child.stdout.on("data", (chunk: Buffer) => {
            if (chunk.toString().includes("RUNNING")) resolve();
          });
          child.on("exit", () => reject(new Error("The client ended before its statement ran.")));
        });
        await until(async () => (await running()) === 1, "the client's statement runs");
        child.kill("SIGKILL");
        // An hour's statement, ended once the server sees its client is gone: it looks every few
        // seconds, so within as many looks of this test's as ten seconds have room for.
        await until(async () => (await running()) === 0, "the server ends it", 500);
      } finally {
        child.kill("SIGKILL");
      }
    });

    it.runIf(server && provided.ca !== null)(
      "encrypts, and verifies the server against an authority",
      async () => {
        // localhost is the server's loopback address, as its certificate says.
        const loopback = contextFor("postgres", {
          lookup: async () => [{ address: "127.0.0.1", family: 4 }],
        });
        const encrypted = async (extra: FormValue) => {
          const source = await postgresDriver().connect(fixture.settings(extra), loopback);
          try {
            const handle = await source.run(
              {
                kind: "sql",
                text: "SELECT ssl::text FROM pg_stat_ssl WHERE pid = pg_backend_pid()",
                params: [],
              },
              { runId: TEST_RUN, signal: new AbortController().signal, timeoutMs: 10_000 },
            );
            const result = await collect(handle, limits);
            return valueAt(result.columns[0]?.data ?? [], 0);
          } finally {
            await source.close();
          }
        };
        expect(await encrypted({ tls: "require" })).toBe("true");
        // The certificate names the server localhost, and 127.0.0.1.
        const verified = { tls: "verify", host: "localhost", caCertificate: provided.ca ?? "" };
        expect(await encrypted(verified)).toBe("true");
        expect(await encrypted({ ...verified, host: "127.0.0.1" })).toBe("true");
        // Another authority's certificate does not vouch for this server.
        await expect(encrypted({ ...verified, caCertificate: "" })).rejects.toMatchObject({
          code: "datasource-unavailable",
          message: expect.stringMatching(/certificate/i),
        });
      },
    );

    it.runIf(server).each(["says nothing", "fails"])(
      "uses no connection again that a cancel may still reach: the cancel's own %s",
      async (how) => {
        const upstream = Number(fixture.settings().port);
        const cancels: Socket[] = [];
        const relay = createServer((client) => {
          client.on("error", () => client.destroy());
          client.once("data", (first: Buffer) => {
            // A cancel request, by its code: kept from the server.
            if (first.length === 16 && first.readInt32BE(4) === 80_877_102) {
              cancels.push(client);
              return;
            }
            const on = createConnection({ host: "127.0.0.1", port: upstream });
            on.on("error", () => client.destroy()).on("close", () => client.destroy());
            client.on("close", () => on.destroy());
            on.write(first);
            client.pipe(on).pipe(client);
          });
        });
        await new Promise<void>((resolve) => relay.listen(0, "127.0.0.1", resolve));
        const { port } = relay.address() as AddressInfo;
        const single = new WirePool(
          readServerSettings({ ...fixture.settings({ port }), maxConnections: 1 }, { port: 5432 }),
          contextFor("postgres"),
          { ...POSTGRES_WIRE, cancelGraceMs: 60_000 },
        );
        const options = (more: Partial<RunOptions> = {}): RunOptions => ({
          runId: TEST_RUN,
          signal: new AbortController().signal,
          timeoutMs: 60_000,
          ...more,
        });
        const backend = async () => {
          const sql = { kind: "sql", text: "SELECT pg_backend_pid()", params: [] };
          const result = await collect(await single.run(sql, options()), limits);
          return valueAt(result.columns[0]?.data ?? [], 0);
        };
        const before = await backend();
        // Holds the statement until the cancel is on its way; it then ends by itself.
        const holder = new pg.Client(fixture.settings() as pg.ClientConfig);
        await holder.connect();
        await holder.query("SELECT pg_advisory_lock(4242)");
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        try {
          const controller = new AbortController();
          const stops: Promise<StopOutcome>[] = [];
          const sql = { kind: "sql", text: "SELECT pg_advisory_lock(4242)", params: [] };
          const lingering = (stop: Promise<StopOutcome>) => stops.push(stop);
          const work = single.run(sql, options({ signal: controller.signal, lingering }));
          work.catch(() => undefined);
          const waiting = `SELECT 1 FROM pg_locks WHERE pid = ${before} AND locktype = 'advisory' AND NOT granted`;
          await until(
            async () => (await holder.query(waiting)).rows.length === 1,
            "the statement to run",
          );
          controller.abort();
          await until(() => cancels.length === 1, "the cancel");
          await holder.end();
          if (how === "fails") cancels[0]?.resetAndDestroy();
          else await vi.advanceTimersByTimeAsync(5000);
          expect(await soon(Promise.all(stops), "the end of the stop")).toEqual([
            { confirmed: true },
          ]);
          // Not the time it would have been given either, which would keep its client.
          expect(vi.getTimerCount()).toBe(0);
          expect(await backend()).not.toBe(before);
        } finally {
          vi.useRealTimers();
          await single.close();
          await holder.end();
          for (const socket of cancels) socket.destroy();
          await new Promise((resolve) => relay.close(resolve));
        }
      },
    );

    it.runIf(!server).each([
      // The run's own limit of 3 s and a margin of 2 s is what the server is given.
      ["given a second and a half to end it", 3000, 1500, 1500, 5000],
      ["waited for until its own limit has passed", 3000, null, 10_000, 10_000],
      // The longest limit the server takes, and the longest wait of a timer.
      ["waited for with no limit of the run's", Infinity, null, 2_147_483_647, 2_147_483_647],
    ])(
      "keeps a stopped run's place until its statement has ended, the server %s",
      async (_, timeoutMs, cancelGraceMs, cutAt, endsAt) => {
        // The statement's answer is held, and time passes only as the test says.
        const relay = await holdingRelay(Number(fixture.settings().port), "novi_held");
        const source = new WirePool(
          readServerSettings(fixture.settings({ port: relay.port }), { port: 5432 }),
          contextFor("postgres"),
          { ...POSTGRES_WIRE, cancelGraceMs },
        );
        vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
        try {
          relay.arm();
          const controller = new AbortController();
          let stopped: Promise<StopOutcome> | undefined;
          const work = source.run(
            { kind: "sql", text: "SELECT 1 AS novi_held", params: [] },
            {
              runId: TEST_RUN,
              signal: controller.signal,
              timeoutMs,
              lingering: (promise) => {
                stopped = promise;
              },
            },
          );
          work.catch(() => undefined);
          await soon(relay.holding, "the statement to be at the server");
          controller.abort();
          // The run ends for its caller at once, no time having passed; its place is still kept.
          await expect(soon(work, "the end of the run")).rejects.toMatchObject({
            code: "query-cancelled",
          });
          expect(stopped).toBeDefined();
          let settled = false;
          void stopped?.then(() => {
            settled = true;
          });
          let cut = false;
          void relay.disconnected.then(() => {
            cut = true;
          });
          await vi.advanceTimersByTimeAsync(cutAt - 1);
          await pause(50);
          expect(cut).toBe(false);
          await vi.advanceTimersByTimeAsync(1);
          await soon(relay.disconnected, "the end of its connection");
          // Nothing then says the statement ended, so the run keeps its place until the server's
          // own limit would have ended it.
          if (endsAt > cutAt) {
            await vi.advanceTimersByTimeAsync(endsAt - cutAt - 1);
            await pause(50);
            expect(settled).toBe(false);
            await vi.advanceTimersByTimeAsync(1);
          }
          // Reported as what it is: not confirmed, and waited out.
          expect(await soon(Promise.resolve(stopped), "the end of the wait")).toMatchObject({
            confirmed: false,
            reason: /time limit/,
          });
        } finally {
          vi.useRealTimers();
          await source.close();
          await relay.close();
        }
        expect(await value("SELECT 1")).toBe(1);
      },
    );

    it("gives up a connection that says nothing more after a reader ended early", async () => {
      // Held in the read's second part, for good; time passes only as the test says.
      const relay = await holdingRelay(
        Number(fixture.settings().port),
        "novi_silent",
        10 * 1024 ** 2,
      );
      const source = await postgresDriver().connect(
        fixture.settings({ port: relay.port }),
        contextFor("postgres"),
      );
      vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
      try {
        relay.arm();
        let stopped: Promise<StopOutcome> | undefined;
        const lingering = (promise: Promise<StopOutcome>) => {
          stopped = promise;
        };
        const statement = growing(600, "repeat('x', 40000) /* novi_silent */");
        const handle = await source.run(statement, running({ timeoutMs: 3000, lingering }));
        const batches = handle.batches[Symbol.asyncIterator]();
        await batches.next();
        await batches.next();
        // Silent before the reader ends, so a cancel cannot come first.
        await soon(relay.holding, "the server's silence");
        // The reader is answered at once.
        await soon(Promise.resolve(batches.return?.()), "the end of the rows");
        await vi.advanceTimersByTimeAsync(1_500);
        await soon(relay.disconnected, "the end of its connection");
        await vi.advanceTimersByTimeAsync(3_500);
        expect(await soon(Promise.resolve(stopped), "the end of the wait")).toMatchObject({
          confirmed: false,
          reason: /time limit/,
        });
      } finally {
        vi.useRealTimers();
        await source.close();
        await relay.close();
      }
      expect(await value("SELECT 1")).toBe(1);
    });

    it("filters introspection by schema", async () => {
      const pages = [];
      for await (const page of connection.introspect({ schemas: ["nothing_here"] }))
        pages.push(page);
      expect(pages).toEqual([]);
      const tables = [];
      for await (const page of connection.introspect({ schemas: ["public"] })) tables.push(...page);
      expect(tables.map((table) => table.name).sort()).toEqual([
        "big_orders",
        "branches",
        "customers",
        "orders",
        "types_demo",
        "visits",
      ]);
    });

    it("reads the catalog one statement at a time on its connection", async () => {
      const overlaps = watchOverlaps();
      try {
        const tables = [];
        for await (const page of connection.introspect({ schemas: ["public"] })) {
          tables.push(...page);
        }
        expect(tables.length).toBeGreaterThan(0);
      } finally {
        overlaps.stop();
      }
      expect(overlaps.texts).toEqual([]);
    });

    // PGlite has no TLS, so the relay can see which statement is the preamble.
    it.runIf(!server)(
      "sends a run stopped in its preamble nothing more until the preamble is answered",
      async () => {
        const relay = await holdingRelay(Number(fixture.settings().port), "BEGIN READ ONLY");
        const relayed = await postgresDriver().connect(
          fixture.settings({ port: relay.port }),
          contextFor("postgres"),
        );
        const overlaps = watchOverlaps();
        try {
          relay.arm();
          const controller = new AbortController();
          let stopped: Promise<StopOutcome> | undefined;
          const work = relayed.run(
            { kind: "sql", text: "SELECT 1", params: [] },
            {
              runId: TEST_RUN,
              signal: controller.signal,
              timeoutMs: 10_000,
              lingering: (promise) => {
                stopped = promise;
              },
            },
          );
          await relay.holding;
          controller.abort();
          await expect(work).rejects.toMatchObject({ code: "query-cancelled" });
          // The run has ended for its caller; its connection still owes the preamble's answer.
          expect(overlaps.texts).toEqual([]);
          relay.release();
          expect(await stopped).toEqual({ confirmed: true });
          expect(overlaps.texts).toEqual([]);
          const handle = await relayed.run(
            { kind: "sql", text: "SELECT 1 AS one", params: [] },
            { runId: TEST_RUN, signal: new AbortController().signal, timeoutMs: 10_000 },
          );
          const result = await collect(handle, limits);
          expect(valueAt(result.columns[0]?.data ?? [], 0)).toBe(1);
        } finally {
          overlaps.stop();
          await relayed.close();
          await relay.close();
        }
      },
    );
  });
}

/**
 * Partitioned tables, whose main time and rows are in their partitions'
 * statistics: a month's partitions, one of them partitioned again, and one
 * never counted.
 */
const PARTITIONED = `
CREATE SCHEMA parts;
CREATE TABLE parts.events (id integer, at timestamptz, kind text) PARTITION BY RANGE (at);
CREATE TABLE parts.events_1 PARTITION OF parts.events
  FOR VALUES FROM ('2026-01-01') TO ('2026-02-01');
CREATE TABLE parts.events_2 PARTITION OF parts.events
  FOR VALUES FROM ('2026-02-01') TO ('2026-03-01') PARTITION BY LIST (kind);
CREATE TABLE parts.events_2_view PARTITION OF parts.events_2 FOR VALUES IN ('view');
CREATE TABLE parts.events_3 PARTITION OF parts.events
  FOR VALUES FROM ('2026-03-01') TO ('2026-04-01');
INSERT INTO parts.events SELECT g, '2026-01-10', 'view' FROM generate_series(1, 300) AS g;
INSERT INTO parts.events SELECT g, '2026-02-10', 'view' FROM generate_series(1, 200) AS g;
ANALYZE parts.events_1;
ANALYZE parts.events_2_view;
CREATE TABLE parts.uncounted (id integer, day date) PARTITION BY RANGE (day);
CREATE TABLE parts.uncounted_1 PARTITION OF parts.uncounted
  FOR VALUES FROM ('2026-01-01') TO ('2026-02-01');
CREATE TABLE parts.by_place (id integer, place text) PARTITION BY LIST (place);
CREATE TABLE parts.by_month (id integer, at timestamp)
  PARTITION BY RANGE (date_trunc('month', at));
CREATE TABLE parts.plain (id integer, at timestamptz);
`;

/** What the driver lists of `PARTITIONED`, made on a database `open` gives. */
function describePartitions(
  name: string,
  open: () => Promise<{ config: FormValue; stop: () => Promise<void> }>,
): void {
  it(`reports a partitioned table's time and rows from its catalog, on ${name}`, async () => {
    const { config, stop } = await open();
    try {
      const connection = await postgresDriver().connect(config, contextFor("postgres"));
      try {
        const tables = [];
        for await (const page of connection.introspect({ schemas: ["parts"] })) {
          tables.push(...page);
        }
        expect(
          Object.fromEntries(
            tables.map((table) => [
              table.name,
              { by: table.partitionKey, time: table.mainTime, rows: table.rowEstimate },
            ]),
          ),
        ).toEqual({
          // Its partitions' rows together, one of them a level down; the one never counted is left out.
          events: { by: ["at"], time: "at", rows: 500 },
          uncounted: { by: ["day"], time: "day", rows: null },
          by_place: { by: ["place"], time: null, rows: null },
          // A key that is an expression names no column.
          by_month: { by: [], time: null, rows: null },
          plain: { by: [], time: null, rows: null },
        });
      } finally {
        await connection.close();
      }
    } finally {
      await stop();
    }
  });
}

describePartitions("PostgreSQL", async () => {
  const { port, child } = await startPglite(PARTITIONED);
  return {
    config: settings(port),
    stop: async () => {
      child.kill("SIGTERM");
    },
  };
});

describeSpecifics("PostgreSQL", pgliteFixture, false);
if (provided.url !== null) {
  const url = provided.url;
  describeSpecifics("PostgreSQL server", () => serverFixture(url), true);

  describePartitions("a PostgreSQL server", async () => {
    // Beside the fixture's own tables, in the database made for them.
    const fixture = await serverFixture(url);
    const reads = fixture.settings();
    const address = new URL(url);
    address.pathname = `/${String(reads.database)}`;
    const owner = new pg.Client({ connectionString: address.toString() });
    await owner.connect();
    try {
      await owner.query(PARTITIONED);
      await owner.query(`GRANT USAGE ON SCHEMA parts TO "${String(reads.user)}"`);
      await owner.query(`GRANT SELECT ON ALL TABLES IN SCHEMA parts TO "${String(reads.user)}"`);
    } finally {
      await owner.end();
    }
    return { config: reads, stop: () => fixture.stop() };
  });

  describe("PostgreSQL server, a statement past what it gives one", () => {
    it("is declared a statement past its resources, with the server's own words in its details", async () => {
      const admin = new pg.Client({ connectionString: url });
      await admin.connect();
      const user = `novi_small_${process.pid}_${randomBytes(4).toString("hex")}`;
      try {
        await admin.query(`CREATE ROLE "${user}" LOGIN PASSWORD '${PASSWORD}'`);
        // What a role's sorts may hold in memory and write to disk, as an administrator sets them.
        await admin.query(`ALTER ROLE "${user}" SET work_mem = '64kB'`);
        await admin.query(`ALTER ROLE "${user}" SET temp_file_limit = '64kB'`);
        const address = new URL(url);
        const connection = await postgresDriver().connect(
          {
            ...settings(Number(address.port || 5432)),
            host: address.hostname,
            database: address.pathname.slice(1) || "postgres",
            user,
          },
          contextFor("postgres"),
        );
        try {
          // A window far down a sort no index serves: the sort spills past the limit.
          const failed = await connection
            .run(
              {
                kind: "sql",
                text: "SELECT g FROM generate_series(1, 500000) AS g ORDER BY md5(g::text) LIMIT 10 OFFSET 400000",
                params: [],
              },
              { runId: TEST_RUN, signal: new AbortController().signal, timeoutMs: 30_000 },
            )
            .then((handle) =>
              collect(handle, {
                maxRows: 100,
                maxBytes: 1_000_000,
                timeZone: "UTC",
                sourceTimeZone: "UTC",
              }),
            )
            .then(
              () => null,
              (error: unknown) => error,
            );
          expect(failed).toMatchObject({
            code: "query-failed",
            details: {
              databaseCode: "53400",
              databaseMessage: expect.stringMatching(/temp_file_limit/),
            },
          });
          expect(isExhausted(failed)).toBe(true);
        } finally {
          await connection.close();
        }
      } finally {
        await admin.query(`DROP ROLE IF EXISTS "${user}"`);
        await admin.end();
      }
    });
  });
}
