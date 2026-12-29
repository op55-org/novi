import type { ChildProcess } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setImmediate } from "node:timers/promises";
import { DuckDBInstance } from "@duckdb/node-api";
import type { ColumnDecoding } from "@novi/core";
import { afterAll, describe, expect, it } from "vitest";
import { BATCH_BYTES, batchBytes, isOversize, rowBytes } from "../src/batch-bytes.ts";
import { csvCell, fileColumn, fileText } from "../src/file-text.ts";
import { serveStatements } from "../src/host/serve.ts";
import {
  type Connection,
  type DriverValue,
  duckdbDriver,
  postgresDriver,
  type RunEnd,
  type RunOptions,
  sqliteDriver,
} from "../src/index.ts";
import { settings } from "./engines/postgres.ts";
import { contextFor } from "./support/languages.ts";
import { startPglite } from "./support/pglite.ts";
import { RecordingRoom } from "./support/room.ts";
import { TEST_RUN } from "./support/run-id.ts";

/**
 * A file is the same bytes, and ends at the same row for the same reason,
 * whether its rows are written where they arrive (`RunOptions.file`) or by
 * the server from their values.
 */

const folder = realpathSync(mkdtempSync(join(tmpdir(), "novi-file-text-")));
/** Servers started here. */
const children: ChildProcess[] = [];
afterAll(() => {
  for (const child of children) child.kill("SIGTERM");
  rmSync(folder, { recursive: true, force: true });
});

interface TestEngine {
  id: string;
  open(): Promise<Connection>;
  /** The doubles only it can say. */
  doubles: string[];
  /** Its columns of `DECODING`'s times, and any after them. */
  times: string;
  /** Which of the `REPEATS` hold the longest text. */
  longest: string;
  /**
   * The least rows of a CSV that arrive written where no limit is near, for
   * an engine that writes some, and no lines of JSON; all rows of both
   * without it.
   */
  least?: number;
}

/** Numbers that are times, as engines without a type for them keep them. */
const NUMBERS = `CASE WHEN k % 5 > 0 THEN CAST(1700000000000 AS FLOAT8) + n * 1001 END AS at,
      CAST(86400000 AS FLOAT8) * n AS day`;

const ENGINES: TestEngine[] = [
  {
    id: "sqlite",
    doubles: ["9e999", "-9e999"],
    times: NUMBERS,
    longest: "n % 2 = 0",
    open: () => {
      const path = join(folder, "empty.db");
      new DatabaseSync(path).close();
      return sqliteDriver().connect({ path }, contextFor("sqlite", { fileRoots: [folder] }));
    },
  },
  {
    id: "duckdb",
    doubles: ["'NaN'", "'Infinity'", "'-Infinity'", "'-0'"],
    times: NUMBERS,
    longest: "n % 2 = 0",
    open: async () => {
      const path = join(folder, "empty.duckdb");
      (await DuckDBInstance.create(path)).closeSync();
      return duckdbDriver().connect({ path }, contextFor("duckdb", { fileRoots: [folder] }));
    },
  },
  {
    id: "postgres",
    doubles: ["'NaN'", "'Infinity'", "'-Infinity'", "'-0'"],
    times: `CASE WHEN k % 5 > 0 THEN TIMESTAMPTZ '2023-11-14 22:13:20+00' + n * INTERVAL '1001 ms' END AS at,
      CASE WHEN n = 7 THEN DATE '-infinity' ELSE DATE '0044-03-15' + n END AS day,
      CAST(CASE k % 20 WHEN 0 THEN 'NaN' WHEN 1 THEN '-0.50' WHEN 2 THEN '12345678901234567890.1200' END AS NUMERIC) AS amount`,
    // One this long begins a part of a read that is not written: here in the reads after the second.
    longest: "n > 60",
    // The first read's rows arrive before its columns are known, and are not written.
    least: 1800,
    open: async () => {
      const { port, child } = await startPglite("");
      children.push(child);
      return postgresDriver().connect(settings(port), contextFor("postgres"));
    },
  },
];

const TEXTS = [
  ...["", " ", "plain", "=1+1", "+a", "-", "@x", "-5", "+3.2e5", ".5", "0012", "NaN", "-0"],
  ...["\tx", "\rx", "a\rb", "a\nb", "\r\n", "a,b", 'a "b"', '"', "\\n", "\u0001", "\u007f"],
  ...["é,", "日本語", "😀", "\ufeffx", "\u2028", `=${"y".repeat(40)}`, "long, ".repeat(200)],
  // Most rows are plain, so that an engine that writes only while they are goes on.
  ...Array.from({ length: 80 }, (_, n) => `plain ${n}`),
  // Longer than a piece of a file, a pipe's read, or a turn's text, and none of its characters is one byte.
  '日"😀'.repeat(25_000),
];
const DOUBLES = [
  ...["0.0", "1.5", "-2.25", "0.1", "1e-5", "1e-7", "123456789012345680.0", "1e21", "5e-324"],
  ...["1.7976931348623157e308", "NULL"],
];
const WHOLE = ["0", "-1", "9007199254740991", "9007199254740993", "9223372036854775807", "NULL"];
/** Times each text is given, each time beside other numbers: past a batch's rows, and its bytes. */
const REPEATS = 80;

/** Every text, beside numbers, a number that is a time, and one that is a day. */
function statement({ doubles, times, longest }: TestEngine): string {
  const all = [...DOUBLES, ...doubles];
  const values = TEXTS.map((text, k) => `(${k}, '${text.replaceAll("'", "''")}')`);
  const pick = (of: readonly string[], as: string) =>
    `CASE (n * 7 + k) % ${of.length} ${of
      .map((value, i) => (value === "NULL" ? "" : `WHEN ${i} THEN CAST(${value} AS ${as})`))
      .join(" ")} END`;
  return `WITH v(k, t) AS (VALUES ${values.join(", ")}),
    r(n) AS (VALUES ${Array.from({ length: REPEATS }, (_, n) => `(${n})`).join(", ")})
    SELECT t, ${pick(all, "FLOAT8")} AS f, ${pick(WHOLE, "BIGINT")} AS i, n % 2 = 0 AS b,
      ${times}
    FROM v, r WHERE k < ${TEXTS.length - 1} OR ${longest} ORDER BY n, k * 45 % ${TEXTS.length}`;
}
const DECODING: ColumnDecoding[] = [
  { baseType: "string" },
  { baseType: "float" },
  { baseType: "integer" },
  { baseType: "boolean" },
  { baseType: "datetime", time: "instant" },
  { baseType: "date", time: "date" },
];

interface Limits {
  maxRows?: number;
  maxBytes?: number;
  maxRowBytes?: number;
}

interface Written {
  text: string;
  rows: number;
  end: RunEnd | "cut";
  /** The row the file ends before, by what it says of itself. */
  cutBy: "rows" | "a value kept out" | null;
  /** Rows that arrived written. */
  arrived: number;
}

const options = (more: Partial<RunOptions>): RunOptions => ({
  runId: TEST_RUN,
  timeoutMs: 300_000,
  signal: new AbortController().signal,
  ...more,
});

/** Writes a run's rows as a file, as a download does: what arrives written first, then the rows after it. */
async function written(
  connection: Connection,
  text: string,
  { maxRows = 1_000_000, ...bytes }: Limits,
  keys: string[] | undefined,
  more: Partial<RunOptions> = {},
): Promise<Written> {
  const handle = await connection.run(
    { kind: "sql", text, params: [] },
    options({ maxRows: maxRows + 1, ...bytes, ...more }),
  );
  const columns = handle.columns.map((column, c) => fileColumn(column, DECODING[c]));
  const file: Written = { text: "", rows: 0, end: "cut", cutBy: null, arrived: 0 };
  const batches = handle.batches[Symbol.asyncIterator]();
  for (;;) {
    const next = await batches.next();
    if (next.done) return { ...file, end: next.value };
    let rest: DriverValue[][] = next.value;
    let part = next.value.fileText ?? { text: "", rows: 0 };
    file.arrived += part.rows;
    for (;;) {
      file.text += part.text;
      file.rows += part.rows;
      if (rest[0] === undefined) break;
      part = fileText(rest, columns, maxRows - file.rows, keys);
      if (part.rows === 0) {
        await batches.return?.();
        return { ...file, cutBy: rest[0].some(isOversize) ? "a value kept out" : "rows" };
      }
      rest = rest.slice(part.rows);
    }
  }
}

/** Where two texts part, or null. */
function parting(one: string, other: string): string[] | null {
  if (one === other) return null;
  let at = 0;
  while (one[at] === other[at]) at++;
  return [one, other].map((text) => `at ${at}: ${JSON.stringify(text.slice(at - 40, at + 40))}`);
}

/** The keys of a file of JSON lines; none for a CSV. */
const FORMATS = {
  CSV: undefined,
  "JSON lines": [...DECODING, null].map((_, c) => `"a \\"key\\" ${c}"`),
};

describe.each(ENGINES)("$id", (engine) => {
  it.each(Object.entries(FORMATS))(
    "%s: the same where its rows arrive as from their values, to each limit's edge",
    async (_, keys) => {
      const connection = await engine.open();
      try {
        const sql = statement(engine);
        const sizes: number[] = [];
        const plain = await connection.run({ kind: "sql", text: sql, params: [] }, options({}));
        for await (const batch of plain.batches) {
          // Nobody asked for text, so there is none.
          expect(batch.fileText).toBeUndefined();
          sizes.push(...batch.map((row: DriverValue[]) => rowBytes(row)));
        }
        const upTo = (rows: number) => sizes.slice(0, rows).reduce((sum, each) => sum + each, 0);
        const largest = Math.max(...sizes);
        expect(sizes.length).toBeGreaterThan(2001);
        expect(upTo(sizes.length)).toBeGreaterThan(BATCH_BYTES);
        const limits: [Limits, number][] = [
          [{ maxRows: sizes.length }, sizes.length],
          [{ maxRows: sizes.length - 1 }, sizes.length - 1],
          [{ maxRows: 1500 }, 1500],
          [{ maxRows: 1 }, 1],
          [{ maxBytes: upTo(700) }, 700],
          [{ maxBytes: upTo(700) - 1 }, 699],
          [{ maxRowBytes: largest }, sizes.length],
          [{ maxRowBytes: largest - 1 }, sizes.indexOf(largest)],
        ];
        for (const [limit, rows] of limits) {
          const values = await written(connection, sql, limit, keys);
          const file = { decoding: DECODING, maxRows: limit.maxRows ?? 1_000_000, keys };
          const room = new RecordingRoom(2 * BATCH_BYTES);
          const { text, arrived, ...rest } = await written(connection, sql, limit, keys, {
            file,
            room,
          });
          const said = JSON.stringify(limit);
          expect(parting(text, values.text), said).toBeNull();
          expect({ ...rest, text: "", arrived: 0 }, said).toEqual({ ...values, text: "" });
          if (engine.least === undefined) {
            expect({ rows: rest.rows, left: room.taken, arrived }, said).toEqual({
              rows,
              left: 0,
              arrived: rows,
            });
            continue;
          }
          expect(rest.rows, said).toBe(rows);
          // What it read ahead of a cut is given back with its room.
          if (rest.cutBy === null) {
            expect(room.taken, said).toBe(0);
            expect(arrived, said).toBeGreaterThanOrEqual(keys === undefined ? engine.least : 0);
          }
          if (keys !== undefined) expect(arrived, said).toBe(0);
        }
      } finally {
        await connection.close();
      }
    },
  );
});

it.each([
  ...["=", "+", "-", "@", "\t"].map((mark) => [`${mark}x`, `'${mark}x`]),
  ["\rx", `"'\rx"`],
  ["=a,b", `"'=a,b"`],
  ["-5", "-5"],
  ["+3.2e5", "+3.2e5"],
  ['a "b"', '"a ""b"""'],
  ["a\nb", '"a\nb"'],
  ["a\\b ", "a\\b "],
])("writes %j as a CSV's cell", (value, cell) => {
  expect(csvCell(value)).toBe(cell);
});

/** An engine's process whose one statement has `rows`, all in one batch. */
const hosting = (rows: DriverValue[][], columns: string[]) =>
  serveStatements(async () => ({
    columns: columns.map((name) => ({ name, databaseType: "", baseType: "unknown" as const })),
    engineId: null,
    readAhead: () => ({ rows: 0, bytes: 0 }),
    batches: (async function* () {
      yield rows.map((row) => [...row]);
      return { complete: true, cut: null } as RunEnd;
    })(),
  }));
const REQUEST = { kind: "sql", text: "", params: [] };

it("writes nothing more once a stop is confirmed", async () => {
  const rows = Array.from({ length: 100 }, () => ['a "b", '.repeat(20_000)]);
  const statements = hosting(rows, ["t"]);
  const file = { decoding: null, maxRows: rows.length };
  await statements.run(1, REQUEST, { runId: TEST_RUN, timeoutMs: 0, file });
  let writing = true;
  const asked = statements.next(1, batchBytes(rows), false).finally(() => {
    writing = false;
  });
  // The rows are read by now, and their text begun.
  await setImmediate();
  await setImmediate();
  await statements.stop(1, true);
  expect(writing).toBe(false);
  await asked;
});

it("hands a batch's rows over in parts no longer than a part and a row, and counts each by its rows", async () => {
  const keys = Array.from({ length: 100 }, (_, c) => JSON.stringify("k".repeat(1000) + c));
  const rows: DriverValue[][] = Array.from({ length: 100 }, (_, n) =>
    keys.map(() => "x".repeat(n % 10)),
  );
  const statements = hosting(rows, keys);
  const file = { decoding: null, maxRows: rows.length, keys };
  await statements.run(1, REQUEST, { runId: TEST_RUN, timeoutMs: 0, file });
  const lines = rows.map(
    (row) => `{${row.map((value, c) => `${keys[c]}:"${value}"`).join(",")}}\n`,
  );
  const longest = Math.max(...lines.map((line) => line.length));
  let [text, written] = ["", 0];
  for (;;) {
    const next = await statements.next(1, batchBytes(rows), false);
    if (!("rows" in next)) break;
    const part = next.rows.fileText ?? { text: "", rows: 0 };
    expect(part.text.length).toBeLessThan(512 * 1024 + longest);
    expect(next.bytes).toBe(batchBytes(rows.slice(written, written + part.rows)));
    text += part.text;
    written += part.rows;
  }
  expect(text === lines.join("")).toBe(true);
});

it("counts the rows its reader had to take past its room among the file's", async () => {
  const connection = await (ENGINES[0] as (typeof ENGINES)[number]).open();
  try {
    const sql = "SELECT 'hello' UNION ALL SELECT 'x'";
    const room = new RecordingRoom(5, { cap: 5 });
    const file = { decoding: null, maxRows: 1 };
    const { text, cutBy } = await written(connection, sql, { maxRows: 1 }, undefined, {
      file,
      room,
    });
    expect({ text, cutBy }).toEqual({ text: "hello\r\n", cutBy: "rows" });
  } finally {
    await connection.close();
  }
});
