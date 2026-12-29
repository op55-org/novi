import type { FormValue } from "@novi/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  type Connection,
  collect,
  type DriverValue,
  type RunOptions,
  type StopOutcome,
  trinoDriver,
} from "../src/index.ts";
import { STATEMENTS } from "./engines/trino.ts";
import { contextFor } from "./support/languages.ts";
import { valueAt } from "./support/values.ts";

/**
 * The Trino driver against a real server, only where one is named. It
 * reads what every catalog has and the server's own `sequence`, and writes
 * nothing:
 *
 * - `NOVI_TEST_TRINO_URL=https://user:password@host:port/catalog`; `http` with a
 *   user alone for a server without sign-in. The compiler's tests take the
 *   same address (`packages/sql/test/engines/trino.ts`), and do write.
 * - `NOVI_TEST_TRINO_CA`: the PEM file's text of the authority that signed the
 *   server's certificate, where no public one did.
 */

const ADDRESS = process.env.NOVI_TEST_TRINO_URL ?? "";

const settings = (address: string): FormValue => {
  const url = new URL(address);
  const password = decodeURIComponent(url.password);
  const secure = url.protocol === "https:";
  return {
    host: url.hostname,
    port: Number(url.port || (secure ? 443 : 80)),
    signIn: password === "" ? "none" : "password",
    user: decodeURIComponent(url.username) || "novi",
    ...(password === "" ? {} : { password }),
    catalog: decodeURIComponent(url.pathname.slice(1)) || "memory",
    tls: secure ? "verify" : "disable",
    caCertificate: process.env.NOVI_TEST_TRINO_CA ?? "",
    maxConnections: 2,
  };
};

describe.skipIf(ADDRESS === "")(
  "the Trino driver on a server (NOVI_TEST_TRINO_URL names one)",
  { timeout: 120_000 },
  () => {
    let connection: Connection;
    let runs = 0;
    beforeAll(async () => {
      connection = await trinoDriver().connect(settings(ADDRESS), contextFor("trino"));
    });
    afterAll(() => connection?.close());

    const options = (extra: Partial<RunOptions> = {}): RunOptions => ({
      runId: `0193a000-0000-7000-8000-${String(++runs).padStart(12, "0")}`,
      signal: new AbortController().signal,
      timeoutMs: 60_000,
      ...extra,
    });
    const first = async (text: string): Promise<DriverValue> => {
      const handle = await connection.run({ kind: "sql", text, params: [], kinds: [] }, options());
      for await (const [row] of handle.batches) return row?.[0] ?? null;
      return null;
    };

    it("signs in, and says which version runs", async () => {
      expect((await connection.test()).version).toMatch(/^Trino/);
    });

    it("lists a page of the catalog's tables, each with its columns", async () => {
      for await (const page of connection.introspect()) {
        expect(page.length).toBeGreaterThan(0);
        for (const table of page) expect(table.columns.length).toBeGreaterThan(0);
        break;
      }
    });

    it("takes every kind of value beside its statement", async () => {
      const handle = await connection.run(
        {
          kind: "sql",
          text: "SELECT CAST(? AS varchar), CAST(? AS bigint), CAST(? AS double), CAST(? AS decimal(38, 2)), CAST(? AS boolean), CAST(? AS date), CAST(? AS timestamp(3)), CAST(? AS timestamp(3) with time zone), CAST(? AS varchar)",
          params: [
            "it's; -- '",
            "9223372036854775807",
            1.5e-7,
            "123456789012345678901234567890.12",
            true,
            "2024-03-10",
            "2024-03-10 12:30:00.123",
            "2024-03-10 12:30:00.123 UTC",
            null,
          ],
          kinds: [
            "text",
            "exact",
            "number",
            "exact",
            "boolean",
            "date",
            "local",
            "instant",
            "text",
          ],
        },
        options(),
      );
      const read: DriverValue[][] = [];
      for await (const batch of handle.batches) read.push(...batch);
      expect(read).toEqual([
        [
          "it's; -- '",
          "9223372036854775807",
          1.5e-7,
          "123456789012345678901234567890.12",
          true,
          "2024-03-10",
          "2024-03-10 12:30:00.123",
          "2024-03-10 12:30:00.123Z",
          null,
        ],
      ]);
    });

    it.each<[string, DriverValue]>([
      ["DOUBLE 'NaN'", Number.NaN],
      ["-INFINITY()", Number.NEGATIVE_INFINITY],
      ["REAL '0.1'", Math.fround(0.1)],
      ["X'0102'", { byteLength: 2 }],
      ["TIMESTAMP '2024-03-10 12:30:00.123456789012'", "2024-03-10 12:30:00.123456789"],
      ["TIMESTAMP '2024-07-10 12:30:00 America/New_York'", "2024-07-10 16:30:00.000000+00"],
      ["TIMESTAMP '2024-07-10 12:30:00 +05:30'", "2024-07-10 12:30:00+05:30"],
      ["TIME '13:45:30.123'", "13:45:30.123"],
      ["JSON '{\"a\": 1}'", '{"a":1}'],
      [
        "CAST(ROW(1, ARRAY[ROW('x')]) AS ROW(a bigint, b ARRAY(ROW(c varchar))))",
        '{"a":1,"b":[{"c":"x"}]}',
      ],
      ["MAP(ARRAY['k'], ARRAY[9223372036854775807])", '{"k":9223372036854775807}'],
      ["UUID '12151fd2-7586-11e9-8f9e-2a86e4085a59'", "12151fd2-7586-11e9-8f9e-2a86e4085a59"],
    ])("reads %s", async (expression, expected) => {
      expect(await first(`SELECT ${expression} AS a`)).toEqual(expected);
    });

    it("reads a hundred thousand rows, whole", async () => {
      const handle = await connection.run(
        { kind: "sql", text: STATEMENTS.manyRows(100_000), params: [], kinds: [] },
        options(),
      );
      const result = await collect(handle, {
        maxRows: 200_000,
        maxBytes: 100_000_000,
        timeZone: "UTC",
        sourceTimeZone: "UTC",
      });
      expect([result.rowCount, result.truncated]).toEqual([100_000, false]);
      const values = new Set<unknown>();
      for (let row = 0; row < 100_000; row++)
        values.add(valueAt(result.columns[0]?.data ?? [], row));
      expect(values.size).toBe(100_000);
    });

    it("stops a statement and is told that it ended", async () => {
      const controller = new AbortController();
      const outcomes: Promise<StopOutcome>[] = [];
      const running = connection.run(
        { kind: "sql", text: STATEMENTS.slowQuery, params: [], kinds: [] },
        options({
          signal: controller.signal,
          lingering: (stopped) => outcomes.push(stopped),
        }),
      );
      running.catch(() => undefined);
      setTimeout(() => controller.abort(), 3000);
      await expect(running).rejects.toMatchObject({ code: "query-cancelled" });
      expect(await Promise.all(outcomes)).toEqual([{ confirmed: true }]);
    });

    it("says where in a statement Trino found it wrong", async () => {
      await expect(first("SELECT a FROM (VALUES 1) AS t(b)")).rejects.toMatchObject({
        code: "query-failed",
        details: { databaseCode: "COLUMN_NOT_FOUND", databasePosition: 8 },
      });
    });
  },
);
