import type { FormValue } from "@novi/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  athenaDriver,
  type Connection,
  type DriverValue,
  type IntrospectedTable,
  type RunOptions,
  type RunRead,
  type StopOutcome,
} from "../src/index.ts";
import { contextFor } from "./support/languages.ts";

/**
 * The Athena driver against Amazon Athena, only where an account is named.
 * Its queries read no table; each is billed as ten megabytes, the least
 * Athena bills. The one it stops computes without reading either.
 *
 * | Variable | Holds |
 * | --- | --- |
 * | `NOVI_TEST_ATHENA_REGION` | The region (`eu-west-1`); without it, the file is skipped. |
 * | `NOVI_TEST_ATHENA_ACCESS_KEY_ID`, `NOVI_TEST_ATHENA_SECRET_ACCESS_KEY` | A key with the permissions docs/running.md lists. |
 * | `NOVI_TEST_ATHENA_SESSION_TOKEN` | A session's token, for a key of one. |
 * | `NOVI_TEST_ATHENA_WORKGROUP` | The workgroup; `primary` where it is not set. |
 * | `NOVI_TEST_ATHENA_CATALOG` | The catalog to list; `AwsDataCatalog` where it is not set. |
 * | `NOVI_TEST_ATHENA_OUTPUT` | Where results are written, for a workgroup that does not say. |
 */

const given = (name: string): string | undefined => {
  const value = process.env[`NOVI_TEST_ATHENA_${name}`];
  return value === undefined || value === "" ? undefined : value;
};

const settings = (): FormValue => ({
  region: given("REGION") ?? "",
  accessKeyId: given("ACCESS_KEY_ID") ?? "",
  secretAccessKey: given("SECRET_ACCESS_KEY") ?? "",
  sessionToken: given("SESSION_TOKEN") ?? "",
  workgroup: given("WORKGROUP") ?? "primary",
  catalog: given("CATALOG") ?? "AwsDataCatalog",
  outputLocation: given("OUTPUT") ?? "",
});

/** Rows from no table: `sequence` gives an array of ten thousand at most. */
const from = (name: string, count: number) => `UNNEST(sequence(0, ${count - 1})) AS ${name}(n)`;
const MANY = `SELECT a.n * 1000 + b.n AS x, 'row' AS label FROM ${from("a", 12)} CROSS JOIN ${from("b", 1000)}`;
const SLOW = `SELECT sum(sqrt(CAST(a.n AS double) * b.n * c.n)) AS s FROM ${from("a", 10_000)} CROSS JOIN ${from("b", 10_000)} CROSS JOIN ${from("c", 10_000)}`;

describe.skipIf(given("REGION") === undefined)(
  "the Athena driver on an account (NOVI_TEST_ATHENA_REGION names one)",
  { timeout: 180_000 },
  () => {
    let connection: Connection;
    let runs = 0;
    beforeAll(async () => {
      connection = await athenaDriver().connect(settings(), contextFor("athena"));
    });
    afterAll(() => connection?.close());

    const options = (extra: Partial<RunOptions> = {}): RunOptions => ({
      runId: `0193a000-0000-7000-8000-${String(++runs).padStart(12, "0")}`,
      signal: new AbortController().signal,
      timeoutMs: 120_000,
      ...extra,
    });
    const rows = async (
      text: string,
      params: (string | number | boolean | null)[] = [],
      kinds: string[] = [],
      extra: Partial<RunOptions> = {},
    ): Promise<DriverValue[][]> => {
      const handle = await connection.run({ kind: "sql", text, params, kinds }, options(extra));
      const read: DriverValue[][] = [];
      for await (const batch of handle.batches) read.push(...batch);
      return read;
    };

    it("signs in, and names the workgroup's engine", async () => {
      expect((await connection.test()).version).toMatch(/engine version 3/);
    });

    it("offers workgroups, catalogs, and databases", async () => {
      for (const list of ["workgroups", "catalogs", "databases"]) {
        const offered = await athenaDriver().listChoices?.(settings(), contextFor("athena"), {
          list,
          search: "",
          limit: 200,
          signal: new AbortController().signal,
          heldSecret: () => undefined,
        });
        expect({ list, some: (offered?.choices.length ?? 0) > 0 }).toEqual({ list, some: true });
      }
    });

    it("lists a page of the catalog's tables, each with its columns", async () => {
      let page: IntrospectedTable[] = [];
      for await (const each of connection.introspect()) {
        page = each;
        break;
      }
      expect(page.length).toBeGreaterThan(0);
      for (const table of page) expect(table.columns.length).toBeGreaterThan(0);
    });

    it("takes every kind of value beside its statement", async () => {
      expect(
        await rows(
          "SELECT CAST(? AS varchar), CAST(? AS bigint), CAST(? AS double), CAST(? AS decimal(38, 2)), CAST(? AS boolean), CAST(? AS date), CAST(? AS timestamp(3)), CAST(? AS timestamp(3) with time zone), CAST(? AS varchar)",
          [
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
          ["text", "exact", "number", "exact", "boolean", "date", "local", "instant", "text"],
        ),
      ).toEqual([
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
      ["''", ""],
      ["CAST(NULL AS varchar)", null],
      ["' a\nb, \"c\" '", ' a\nb, "c" '],
      ["nan()", Number.NaN],
      ["-infinity()", Number.NEGATIVE_INFINITY],
      ["REAL '0.1'", Math.fround(0.1)],
      ["X'010203'", { byteLength: 3 }],
      ["TIMESTAMP '2024-07-10 12:30:00.000 America/New_York'", "2024-07-10 16:30:00.000000+00"],
      ["CAST(ARRAY[1, 2] AS json)", "[1,2]"],
      ["ARRAY[1, 2]", "[1, 2]"],
    ])("reads %s", async (expression, expected) => {
      expect(await rows(`SELECT ${expression} AS a`)).toEqual([[expected]]);
    });

    it("reads a statement whose result has no header", async () => {
      const plan = await rows("EXPLAIN SELECT 1 AS one");
      expect(String(plan[0]?.[0])).not.toBe("Query Plan");
    });

    it("reads twelve thousand rows, each once, and says what it scanned", async () => {
      const reported: RunRead[] = [];
      const read = await rows(MANY, [], [], { reportRead: (each) => reported.push(each) });
      expect(read).toHaveLength(12_000);
      expect(new Set(read.map(([x]) => x)).size).toBe(12_000);
      expect(reported.at(-1)).toMatchObject({ final: true, bytes: 0 });
    });

    it("stops a query and is told that it ended", async () => {
      const controller = new AbortController();
      const outcomes: Promise<StopOutcome>[] = [];
      const running = connection.run(
        { kind: "sql", text: SLOW, params: [], kinds: [] },
        options({ signal: controller.signal, lingering: (stopped) => outcomes.push(stopped) }),
      );
      running.catch(() => undefined);
      setTimeout(() => controller.abort(), 5000);
      await expect(running).rejects.toMatchObject({ code: "query-cancelled" });
      expect(await Promise.all(outcomes)).toEqual([{ confirmed: true }]);
    });

    it("says where in a statement Athena found it wrong", async () => {
      await expect(rows("SELECT a FROM (VALUES 1) AS t(b)")).rejects.toMatchObject({
        code: "query-failed",
        details: { databasePosition: 8 },
      });
    });
  },
);
