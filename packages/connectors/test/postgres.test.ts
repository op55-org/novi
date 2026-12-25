import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { setTimeout as pause } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { type FormValue, valueAt } from "@novi/core";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  BATCH_BYTES,
  type Connection,
  collect,
  isExhausted,
  POSTGRES_WIRE,
  postgresDriver,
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
import { RecordingRoom } from "./support/room.ts";
import { TEST_RUN } from "./support/run-id.ts";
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
    const value = async (text: string) => {
      const handle = await connection.run(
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
        child.stdin.end(JSON.stringify(fixture.settings()));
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

    it.runIf(!server)("keeps a stopped run's place until its statement has ended", async () => {
      // The statement's answer is held, and time passes only as the test says.
      const relay = await holdingRelay(Number(fixture.settings().port), "novi_held");
      const source = await postgresDriver().connect(
        fixture.settings({ port: relay.port }),
        contextFor("postgres"),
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
            timeoutMs: 3000,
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
        // The connection is cut once the server has had a second and a half to end the statement.
        let cut = false;
        void relay.disconnected.then(() => {
          cut = true;
        });
        await vi.advanceTimersByTimeAsync(1_499);
        await pause(50);
        expect(cut).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
        await soon(relay.disconnected, "the end of its connection");
        // Nothing then says the statement ended, so the run keeps its place until PostgreSQL's
        // own limit would have ended it: the run's 3 s, and a margin of 2 s.
        await vi.advanceTimersByTimeAsync(3_499);
        await pause(50);
        expect(settled).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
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
        "customers",
        "orders",
        "types_demo",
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

describeSpecifics("PostgreSQL", pgliteFixture, false);
if (provided.url !== null) {
  const url = provided.url;
  describeSpecifics("PostgreSQL server", () => serverFixture(url), true);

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
