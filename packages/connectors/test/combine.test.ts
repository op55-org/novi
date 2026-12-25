import type { ColumnDecoding } from "@novi/core";
import { isNoviError } from "@novi/core";
import { describe, expect, it } from "vitest";
import { ByteMeter } from "../src/batch-bytes.ts";
import {
  type CombiningDatabase,
  type DriverValue,
  duckdbCombiner,
  duckdbDriver,
  heldBytes,
  holdRows,
  type KeepOptions,
  type KeptColumn,
  keep,
  keptInstant,
  plainDecimal,
  type RunColumn,
  type RunEnd,
  type RunHandle,
  sqliteDriver,
  transportBytes,
  valueBytes,
} from "../src/index.ts";
import { csv, context as duckdbContext } from "./engines/duckdb.ts";
import { context as sqliteContext, path as sqlitePath } from "./engines/sqlite.ts";
import { RecordingRoom } from "./support/room.ts";
import { TEST_RUN } from "./support/run-id.ts";

/**
 * Keeping the inputs of a question over several data sources exactly, and
 * combining them in a database of their own: what is kept is what the
 * source said, to the microsecond; what is loaded holds it exactly or is
 * refused; and the combining database reaches nothing but its inputs.
 */

/** A run's handle over rows in hand, and whether its rows were let go before their end. */
function handleOf(
  columns: readonly [string, string][],
  batches: readonly DriverValue[][][],
  end: RunEnd = { complete: true },
): { handle: RunHandle; released: () => boolean } {
  let released = false;
  let index = 0;
  const iterator: AsyncIterator<DriverValue[][], RunEnd> = {
    async next() {
      const batch = batches[index++];
      return batch === undefined ? { done: true, value: end } : { done: false, value: batch };
    },
    async return() {
      released = true;
      return { done: true, value: { complete: false, cut: "stopped" } };
    },
  };
  const runColumns: RunColumn[] = columns.map(([name, databaseType]) => ({
    name,
    databaseType,
    baseType: "unknown",
  }));
  return {
    handle: {
      columns: runColumns,
      batches: { [Symbol.asyncIterator]: () => iterator },
      engineId: null,
      readAhead: () => ({ rows: 0, bytes: 0 }),
    },
    released: () => released,
  };
}

const UTC = { report: "UTC", source: "UTC" };

function options(decodings: ColumnDecoding[], extra: Partial<KeepOptions> = {}): KeepOptions {
  return { maxRows: 1000, maxBytes: 1_000_000, decodings, zones: UTC, ...extra };
}

/** One column's kept values, from one value a row. */
async function keptOf(
  decoding: ColumnDecoding,
  values: DriverValue[],
  zones = UTC,
): Promise<KeptColumn> {
  const { handle } = handleOf([["c0", "t"]], [values.map((value) => [value])]);
  const kept = await keep(handle, options([decoding], { zones }));
  const [column] = kept.columns;
  if (column === undefined) throw new Error("no column kept");
  return column;
}

describe("keeping an input", () => {
  it("keeps whole numbers past a double and past 64 bits as their digits", async () => {
    const column = await keptOf({ baseType: "integer" }, [
      9007199254740993n,
      "-170141183460469231731687303715884105728",
      "+42",
      7,
      null,
      "4.5",
      1.5,
    ]);
    expect(column.values).toEqual([
      "9007199254740993",
      "-170141183460469231731687303715884105728",
      "42",
      "7",
      null,
      null,
      null,
    ]);
    expect(column.lossy).toBe(true);
  });

  it("keeps decimals in plain notation, never through a double", async () => {
    const column = await keptOf({ baseType: "decimal" }, [
      "12345678901234567890.123456789",
      "1.5e-7",
      "-0.000",
      "1E+3",
      0.1,
      "NaN",
      "1.2.3",
    ]);
    expect(column.values).toEqual([
      "12345678901234567890.123456789",
      "0.00000015",
      "0",
      "1000",
      "0.1",
      null,
      null,
    ]);
    expect(column.lossy).toBe(true);
    expect(plainDecimal("-12.500e1")).toBe("-125");
    expect(plainDecimal("0012.0100")).toBe("12.01");
    expect(plainDecimal("e5")).toBeUndefined();
  });

  it("keeps a decimal of a database's longest at the cost of its length, zeroes inside or not", () => {
    // PostgreSQL keeps 16,383 digits after the point.
    const zeroes = `0.1${"0".repeat(16_381)}1`;
    expect(plainDecimal(zeroes)).toBe(zeroes);
    const least = (text: string) =>
      Math.min(
        ...Array.from({ length: 5 }, () => {
          const start = performance.now();
          plainDecimal(text);
          return performance.now() - start;
        }),
      );
    // Work that starts again at each zero is thousands of times that of other digits.
    expect(least(zeroes) / least(`0.${"1".repeat(16_383)}`)).toBeLessThan(50);
  });

  it("keeps doubles, and what is not finite as missing", async () => {
    const column = await keptOf({ baseType: "float" }, [0.1, "2.5", Number.NaN, "Infinity", "x"]);
    expect(column.values).toEqual([0.1, 2.5, null, null, null]);
    expect(column.lossy).toBe(true);
  });

  it("keeps true and false from what engines hand over", async () => {
    const column = await keptOf({ baseType: "boolean" }, [true, 0, 1n, "t", "No", "maybe"]);
    expect(column.values).toEqual([true, false, true, true, false, null]);
    expect(column.lossy).toBe(true);
  });

  it("keeps instants in UTC to the microsecond, flooring what is finer and saying so", async () => {
    const column = await keptOf({ baseType: "datetime", time: "instant" }, [
      "2024-03-10T02:30:00.1234567+05:30",
      "2024-03-10 02:30:00.999999999Z",
      "2024-03-10 02:30:00",
      1_710_037_800_123,
      "-infinity",
      "soon",
    ]);
    expect(column.values).toEqual([
      "2024-03-09 21:00:00.123456+00",
      "2024-03-10 02:30:00.999999+00",
      "2024-03-10 02:30:00.000000+00",
      "2024-03-10 02:30:00.123000+00",
      null,
      null,
    ]);
    expect(column.finer).toBe(true);
    expect(column.lossy).toBe(true);
  });

  it("says nothing was finer when nothing was", async () => {
    const column = await keptOf({ baseType: "datetime", time: "instant" }, [
      "2024-03-10T02:30:00.123456000Z",
    ]);
    expect(column.finer).toBe(false);
  });

  it("keeps readings on a clock as the column's zone reads them", async () => {
    const zones = { report: "Asia/Kolkata", source: "America/New_York" };
    const source = await keptOf(
      { baseType: "datetime", time: "source-local" },
      ["2024-03-10 01:30:00.5", "2024-03-10T12:00:00Z"],
      zones,
    );
    expect(source.values).toEqual(["2024-03-10 01:30:00.500000", "2024-03-10 08:00:00.000000"]);
    const report = await keptOf(
      { baseType: "datetime", time: "report-local" },
      ["2024-03-10T12:00:00Z"],
      zones,
    );
    expect(report.values).toEqual(["2024-03-10 17:30:00.000000"]);
  });

  it("keeps days, and times of day to the microsecond", async () => {
    const days = await keptOf({ baseType: "date" }, ["2024-02-29", "2024-02-29T00:00:00"]);
    expect(days.values).toEqual(["2024-02-29", "2024-02-29"]);
    const times = await keptOf({ baseType: "time" }, ["13:45:30.1234569", "07:00:00", "25 hours"]);
    expect(times.values).toEqual(["13:45:30.123456", "07:00:00.000000", null]);
    expect(times.finer).toBe(true);
    expect(times.lossy).toBe(true);
  });

  it.each([
    [{ baseType: "datetime" }, "2024-13-01 10:00:00", "date and time"],
    [{ baseType: "datetime" }, "2023-02-29T00:00:00Z", "date and time"],
    [{ baseType: "datetime", time: "source-local" }, "2024-04-31 10:00:00", "date and time"],
    [{ baseType: "datetime" }, "2024-01-01 25:00:00", "date and time"],
    [{ baseType: "datetime" }, "2024-01-01 24:00:00", "date and time"],
    [{ baseType: "datetime" }, "2024-01-01 10:60:00+02:00", "date and time"],
    [{ baseType: "datetime" }, "2024-01-01 23:59:60", "date and time"],
    [{ baseType: "date" }, "2024-00-10", "date"],
    [{ baseType: "date" }, "2024-02-30", "date"],
    [{ baseType: "time" }, "23:59:60", "time of day"],
    [{ baseType: "time" }, "24:00:00.000001", "time of day"],
  ] as const)(
    "refuses %o of %s, naming the column and never the value",
    async (decoding, value, kind) => {
      const { handle, released } = handleOf([["c0", "t"]], [[["2024-01-01"], [value]]]);
      const error = await keep(handle, options([decoding], { labels: ["Created at"] })).catch(
        (failure: unknown) => failure,
      );
      expect(isNoviError(error) && error.code).toBe("query-failed");
      expect(error instanceof Error && error.message).toBe(
        `Created at holds a value that is no ${kind}: a month, a day, or an hour past its last. Correct it at its data source, or filter it out, to combine it with other data.`,
      );
      expect(released()).toBe(true);
    },
  );

  it("keeps the last day of every month, and midnight at the end of a day as a time of day", async () => {
    const days = await keptOf({ baseType: "date" }, ["2024-02-29", "2023-02-28", "2024-12-31"]);
    expect(days.values).toEqual(["2024-02-29", "2023-02-28", "2024-12-31"]);
    const times = await keptOf({ baseType: "time" }, ["24:00:00", "23:59:59.999999"]);
    expect(times.values).toEqual(["24:00:00.000000", "23:59:59.999999"]);
  });

  it("counts each value at the larger of its bytes as sent and what it costs held", async () => {
    const count = async (decoding: ColumnDecoding, values: DriverValue[]) => {
      const { handle } = handleOf([["c0", "t"]], [values.map((value) => [value])]);
      return (await keep(handle, options([decoding]))).bytes;
    };
    // Digits held as text: a slot, a header, and 8 bytes of characters, past the 24 a number is sent as.
    expect(await count({ baseType: "integer" }, [1_234_567, 7n])).toBe(2 * 32);
    // Text of 20 characters: held in 48 bytes, sent in 23.
    expect(await count({ baseType: "string" }, ["x".repeat(20)])).toBe(48);
    // Text of 200: held in 224, sent in 203.
    expect(await count({ baseType: "string" }, ["x".repeat(200)])).toBe(224);
    // A double: sent as 24, held in no more.
    expect(await count({ baseType: "float" }, [0.25])).toBe(24);
    // Text that JSON escapes: sent in more than it holds.
    expect(await count({ baseType: "string" }, ["\u0001".repeat(10)])).toBe(63);
    expect(heldBytes(null)).toBe(8);
  });

  it("keeps text as it came, blanks and all, and binary as results show it", async () => {
    const text = await keptOf({ baseType: "string" }, ["  padded  ", "", "O'Brien; --"]);
    expect(text.values).toEqual(["  padded  ", "", "O'Brien; --"]);
    const binary = await keptOf({ baseType: "binary" }, [{ byteLength: 12 }]);
    expect(binary.values).toEqual(["<12 bytes>"]);
  });

  it("reads a kept reading on a zone's clock as the instant it stands for", () => {
    expect(keptInstant("2024-03-10 12:00:00.000001", "America/New_York")).toBe(
      "2024-03-10 16:00:00.000001+00",
    );
    expect(keptInstant("not a time", "UTC")).toBeNull();
  });

  describe("ends", () => {
    const decodings: ColumnDecoding[] = [{ baseType: "integer" }];
    const rows = (count: number, from = 0) =>
      Array.from({ length: count }, (_, i): DriverValue[] => [from + i]);

    it("with every row", async () => {
      const { handle, released } = handleOf([["c0", "INTEGER"]], [rows(2), rows(2, 2)]);
      const kept = await keep(handle, options(decodings, { maxRows: 4 }));
      expect({ ended: kept.ended, rows: kept.rowCount, released: released() }).toEqual({
        ended: "all",
        rows: 4,
        released: false,
      });
    });

    it("at the first row past the most an input may have, and lets the rows go", async () => {
      const { handle, released } = handleOf([["c0", "INTEGER"]], [rows(3), rows(3, 3)]);
      const kept = await keep(handle, options(decodings, { maxRows: 4 }));
      expect({ ended: kept.ended, rows: kept.rowCount, released: released() }).toEqual({
        ended: "rows",
        rows: 4,
        released: true,
      });
    });

    it("where the inputs together pass the cap", async () => {
      let taken = 0;
      const { handle, released } = handleOf([["c0", "INTEGER"]], [rows(3), rows(3, 3)]);
      const kept = await keep(
        handle,
        options(decodings, {
          take: (count) => {
            taken += count;
            return taken <= 4;
          },
        }),
      );
      expect({ ended: kept.ended, rows: kept.rowCount, released: released() }).toEqual({
        ended: "cap",
        rows: 3,
        released: true,
      });
    });

    it("past its bytes, or at a value larger than they allow", async () => {
      const big = handleOf([["c0", "VARCHAR"]], [[["x".repeat(100)], ["y".repeat(100)]]]);
      const kept = await keep(big.handle, options([{ baseType: "string" }], { maxBytes: 150 }));
      expect({ ended: kept.ended, rows: kept.rowCount, released: big.released() }).toEqual({
        ended: "bytes",
        rows: 1,
        released: true,
      });
      const oversize = handleOf([["c0", "VARCHAR"]], [[["a"], [{ oversize: 10_000 }]]]);
      const cut = await keep(oversize.handle, options([{ baseType: "string" }]));
      expect(cut.ended).toBe("bytes");
    });

    it("as the driver says it cut them", async () => {
      const cut = handleOf([["c0", "INTEGER"]], [rows(1)], { complete: false, cut: "bytes" });
      expect((await keep(cut.handle, options(decodings))).ended).toBe("bytes");
      const rowsCut = handleOf([["c0", "INTEGER"]], [rows(1)], { complete: false, cut: "rows" });
      expect((await keep(rowsCut.handle, options(decodings))).ended).toBe("rows");
    });

    it("refuses a statement whose columns are not the ones compiled, and lets it go", async () => {
      const { handle, released } = handleOf(
        [
          ["c0", "INTEGER"],
          ["c1", "INTEGER"],
        ],
        [[[1, 2]]],
      );
      await expect(keep(handle, options(decodings))).rejects.toThrow(/2 columns where 1/);
      expect(released()).toBe(true);
    });

    it("stops when its run is stopped", async () => {
      const controller = new AbortController();
      controller.abort();
      const { handle, released } = handleOf([["c0", "INTEGER"]], [rows(1), rows(1)]);
      await expect(
        keep(handle, options(decodings, { signal: controller.signal })),
      ).rejects.toMatchObject({ code: "query-cancelled" });
      expect(released()).toBe(true);
    });
  });
});

describe("holding an answer as it was sent", () => {
  it("a column at a time, each value as the driver gave it, counted as kept values are", async () => {
    const sent: DriverValue[][] = [
      [12n, "12.50", 0.25, true, "2024-01-02 03:04:05+00", { byteLength: 3 }],
      [null, "-0.10", null, false, null, null],
    ];
    const { handle, released } = handleOf(
      ["HUGEINT", "DECIMAL(18,2)", "DOUBLE", "BOOLEAN", "TIMESTAMPTZ", "BLOB"].map(
        (type, index): [string, string] => [`c${index}`, type],
      ),
      [sent],
    );
    const held = await holdRows(handle, { maxRows: 10, maxBytes: 1_000_000 });
    expect(held.columns.map((each) => each.values)).toEqual([
      ["12", null],
      ["12.50", "-0.10"],
      [0.25, null],
      [true, false],
      ["2024-01-02 03:04:05+00", null],
      ["<3 bytes>", null],
    ]);
    const counted = sent
      .flat()
      .reduce<number>(
        (sum, value, index) =>
          sum +
          Math.max(
            valueBytes(value),
            heldBytes(held.columns[index % 6]?.values[Math.floor(index / 6)] ?? null),
          ),
        0,
      );
    expect({
      ended: held.ended,
      rows: held.rowCount,
      bytes: held.bytes,
      released: released(),
    }).toEqual({ ended: "all", rows: 2, bytes: counted, released: false });
  });

  it("ends at its rows and its bytes, as kept values do, and lets the rows go", async () => {
    const rows = (count: number) => Array.from({ length: count }, (_, i): DriverValue[] => [i]);
    const many = handleOf([["c0", "INTEGER"]], [rows(3), rows(3)]);
    const cut = await holdRows(many.handle, { maxRows: 4, maxBytes: 1_000_000 });
    expect({ ended: cut.ended, rows: cut.rowCount, released: many.released() }).toEqual({
      ended: "rows",
      rows: 4,
      released: true,
    });
    const wide = handleOf([["c0", "VARCHAR"]], [[["x".repeat(100)], ["y".repeat(100)]]]);
    const full = await holdRows(wide.handle, { maxRows: 10, maxBytes: 150 });
    expect({ ended: full.ended, rows: full.rowCount, released: wide.released() }).toEqual({
      ended: "bytes",
      rows: 1,
      released: true,
    });
  });
});

describe("counting kept values in the run's room", () => {
  const rows = (from: number, count: number) =>
    Array.from({ length: count }, (_, i): DriverValue[] => [`v${from + i}`]);

  it("counts each batch's values as they are kept, as Kept.bytes counts them", async () => {
    const room = new RecordingRoom(1_000_000);
    const input = handleOf([["c0", "VARCHAR"]], [rows(0, 2), rows(2, 2)]);
    const kept = await keep(input.handle, options([{ baseType: "string" }], { room }));
    expect(kept.rowCount).toBe(4);
    expect(room.taken).toBe(kept.bytes);
    const answerRoom = new RecordingRoom(1_000_000);
    const answer = handleOf([["c0", "VARCHAR"]], [rows(0, 2), rows(2, 2)]);
    const held = await holdRows(answer.handle, {
      maxRows: 10,
      maxBytes: 1_000_000,
      room: answerRoom,
    });
    expect(answerRoom.taken).toBe(held.bytes);
    expect([room.asks, answerRoom.asks]).toEqual([[], []]);
  });

  it("ends reading where the room cannot take a batch, keeping none of it, and lets the rows go", async () => {
    const input = handleOf([["c0", "VARCHAR"]], [rows(0, 2), rows(2, 2), rows(4, 2)]);
    const whole = await keep(
      handleOf([["c0", "VARCHAR"]], [rows(0, 2)]).handle,
      options([{ baseType: "string" }]),
    );
    // Room for the first batch only, which it does not grow past.
    const room = new RecordingRoom(whole.bytes, { grant: "wait" });
    const kept = await keep(input.handle, options([{ baseType: "string" }], { room }));
    expect([kept.rowCount, kept.ended, room.refusedTakes]).toEqual([2, "bytes", 1]);
    expect(input.released()).toBe(true);
    const answer = handleOf([["c0", "VARCHAR"]], [rows(0, 2), rows(2, 2), rows(4, 2)]);
    const held = await holdRows(answer.handle, {
      maxRows: 10,
      maxBytes: 1_000_000,
      room: new RecordingRoom(whole.bytes, { grant: "wait" }),
    });
    expect([held.rowCount, held.ended]).toEqual([2, "bytes"]);
    expect(answer.released()).toBe(true);
  });
});

/** A kept column made by hand. */
const column = (
  baseType: KeptColumn["baseType"],
  values: KeptColumn["values"],
  time?: KeptColumn["time"],
): KeptColumn => ({
  name: "c",
  databaseType: "t",
  baseType,
  ...(time !== undefined ? { time } : {}),
  values,
  finer: false,
  lossy: false,
});

/** The refusal of a step, loading or combining, past the memory it is given. */
const OUT_OF_MEMORY =
  "Combining these data sources needs more memory than Novi gives one question. Filter or summarize the largest of them in a question of its own first, then combine that.";

/** Opens a combining database, gives it to `body`, and always closes it. */
async function withDatabase<T>(
  body: (database: CombiningDatabase) => Promise<T>,
  memoryBytes = 64 * 1024 * 1024,
): Promise<T> {
  const database = await duckdbCombiner().open({ memoryBytes, threads: 1 });
  try {
    return await body(database);
  } finally {
    database.close();
  }
}

/** Runs a statement on a combining database and gives its rows. */
async function rowsOf(
  database: CombiningDatabase,
  text: string,
  params: (string | number | boolean | null)[] = [],
): Promise<DriverValue[][]> {
  const handle = await database.run(
    { kind: "sql", text, params, kinds: params.map(() => "text") },
    { runId: TEST_RUN, signal: new AbortController().signal, timeoutMs: 10_000 },
  );
  const rows: DriverValue[][] = [];
  for await (const batch of handle.batches) rows.push(...batch);
  return rows;
}

/** What a failure says, and its code. */
async function failure(promise: Promise<unknown>): Promise<{ code: string; message: string }> {
  try {
    await promise;
  } catch (error) {
    if (isNoviError(error)) return { code: error.code, message: error.message };
    return { code: "not a NoviError", message: String(error) };
  }
  return { code: "none", message: "it did not fail" };
}

describe("combining in DuckDB", { timeout: 30_000 }, () => {
  it("names its engine and version", async () => {
    expect(await duckdbCombiner().version()).toMatch(/^DuckDB v\d+\.\d+\.\d+/);
  });

  it("loads each kind of value as a type that holds it exactly", async () => {
    await withDatabase(async (database) => {
      const loaded = await database.load(
        "i1",
        [
          { column: column("integer", ["9223372036854775807", null]), label: "Small" },
          {
            column: column("integer", ["170141183460469231731687303715884105727", "-1"]),
            label: "Large",
          },
          { column: column("decimal", ["12.5", "-0.001"]), label: "Amount" },
          {
            column: column("decimal", ["12345678901234567890.123456789012345678", null]),
            label: "Wide",
          },
          { column: column("float", [0.1, null]), label: "Ratio" },
          { column: column("boolean", [true, false]), label: "Flag" },
          { column: column("date", ["0001-01-01", "9999-12-31"], "date"), label: "Day" },
          {
            column: column("datetime", ["2024-03-10 02:30:00.123456+00", null], "instant"),
            label: "At",
          },
          {
            column: column("datetime", ["2024-03-10 02:30:00.000001", null], "source-local"),
            label: "Local",
          },
          { column: column("time", ["23:59:59.999999", null]), label: "Clock" },
          { column: column("string", ["  padded  ", "a'; DROP TABLE i1; --"]), label: "Text" },
        ],
        2,
        { position: true },
      );
      expect(loaded).toEqual([
        { databaseType: "BIGINT" },
        { databaseType: "HUGEINT" },
        { databaseType: "DECIMAL(18, 3)" },
        { databaseType: "DECIMAL(38, 18)" },
        { databaseType: "DOUBLE" },
        { databaseType: "BOOLEAN" },
        { databaseType: "DATE", time: "date" },
        { databaseType: "TIMESTAMPTZ", time: "instant" },
        { databaseType: "TIMESTAMP", time: "source-local" },
        { databaseType: "TIME" },
        { databaseType: "VARCHAR" },
        { databaseType: "BIGINT" },
      ]);
      const rows = await rowsOf(database, "SELECT * FROM i1 ORDER BY c11");
      expect(
        rows.map((row) => row.map((value) => (value === null ? null : String(value)))),
      ).toEqual([
        [
          "9223372036854775807",
          "170141183460469231731687303715884105727",
          "12.500",
          "12345678901234567890.123456789012345678",
          "0.1",
          "true",
          "0001-01-01",
          expect.stringMatching(/^2024-03-10[T ]02:30:00\.123456/),
          "2024-03-10 02:30:00.000001",
          "23:59:59.999999",
          "  padded  ",
          "1",
        ],
        [
          null,
          "-1",
          "-0.001",
          null,
          null,
          "false",
          "9999-12-31",
          null,
          null,
          null,
          "a'; DROP TABLE i1; --",
          "2",
        ],
      ]);
      // Arithmetic on what was loaded is exact.
      const [sum] = await rowsOf(
        database,
        "SELECT CAST(sum(c1) AS VARCHAR), CAST(sum(c2) AS VARCHAR) FROM i1",
      );
      expect(sum).toEqual(["170141183460469231731687303715884105726", "12.499"]);
    });
  });

  it("refuses a value no type holds exactly, naming its column", async () => {
    await withDatabase(async (database) => {
      const label = 'Total "from" Orders; --';
      const wide = await failure(
        database.load(
          "i1",
          [{ column: column("integer", ["170141183460469231731687303715884105728"]), label }],
          1,
          { position: false },
        ),
      );
      expect(wide.code).toBe("unsupported");
      expect(wide.message).toContain(`${label} has a whole number past 128 bits`);
      const digits = await failure(
        database.load(
          "i2",
          [{ column: column("decimal", [`1.${"1".repeat(38)}`]), label: "Rate" }],
          1,
          { position: false },
        ),
      );
      expect(digits.code).toBe("unsupported");
      expect(digits.message).toContain("Rate has a number of more than 38 digits");
      const unreadable = await failure(
        database.load("i3", [{ column: column("date", ["2024-02-31"], "date"), label: "Day" }], 1, {
          position: false,
        }),
      );
      // The engine's words and JavaScript's hold the value: the refusal names the column alone.
      const loaded =
        "has a value that could not be loaded where data sources are combined. Leave it out of the question, or filter out the rows that hold it.";
      expect(unreadable.code).toBe("query-failed");
      expect(unreadable.message).toBe(`Day ${loaded}`);
      const notWhole = await failure(
        database.load(
          "i4",
          [{ column: column("integer", ["12", "4.5e-secret"]), label: "Count" }],
          2,
          { position: false },
        ),
      );
      expect(notWhole.code).toBe("query-failed");
      expect(notWhole.message).toBe(`Count ${loaded}`);
    });
  });

  it("loads only into tables named as inputs are, with one value a row in each column", async () => {
    await withDatabase(async (database) => {
      for (const table of ["orders", "i0", 'i1"; DROP TABLE x; --', "main.i1"]) {
        const refused = await failure(
          database.load(table, [{ column: column("integer", ["1"]), label: "A" }], 1, {
            position: false,
          }),
        );
        expect({ table, code: refused.code }).toEqual({ table, code: "internal" });
      }
      const uneven = await failure(
        database.load("i1", [{ column: column("integer", ["1", "2"]), label: "A" }], 1, {
          position: false,
        }),
      );
      expect(uneven.code).toBe("internal");
    });
  });

  it("reaches no file, network, extension, or setting", async () => {
    await withDatabase(async (database) => {
      await database.load("i1", [{ column: column("integer", ["1"]), label: "A" }], 1, {
        position: false,
      });
      const refusals = [
        "SELECT * FROM read_csv('/etc/hosts')",
        "SELECT * FROM 'https://example.com/data.csv'",
        "COPY i1 TO '/tmp/novi-combined.csv'",
        "ATTACH '/tmp/novi-combined.db'",
        "INSTALL httpfs",
        "SET memory_limit = '10GB'",
        "SET enable_external_access = true",
        "SELECT 1; SELECT 2",
        "CREATE TABLE i9 AS SELECT 1",
        "DROP TABLE i1",
      ];
      for (const text of refusals) {
        const refused = await failure(rowsOf(database, text));
        expect({ text, refused: refused.code !== "none" }).toEqual({ text, refused: true });
      }
      const settings = await rowsOf(
        database,
        "SELECT current_setting('enable_external_access'), current_setting('lock_configuration'), current_setting('temp_directory'), current_setting('home_directory')",
      );
      expect(settings).toEqual([[false, true, "", "/nonexistent"]]);
      // What was loaded is still there, as loaded.
      expect(await rowsOf(database, "SELECT c0 FROM i1")).toEqual([[1n]]);
    });
  });

  it("fails a step that needs more memory than it is given, in words about combining", async () => {
    await withDatabase(
      async (database) => {
        const refused = await failure(
          rowsOf(
            database,
            "SELECT count(DISTINCT range::VARCHAR || 'padding-padding') FROM range(3000000)",
          ),
        );
        expect(refused).toEqual({ code: "query-too-large", message: OUT_OF_MEMORY });
      },
      16 * 1024 * 1024,
    );
  });

  it("fails loading an input past the memory it is given, in the same words", async () => {
    await withDatabase(
      async (database) => {
        const wide = Array.from({ length: 4_000 }, (_, at) => `${"x".repeat(10_000)}${at}`);
        const refused = await failure(
          database.load("i1", [{ column: column("string", wide), label: "Body of Wide" }], 4_000, {
            position: false,
          }),
        );
        expect(refused).toEqual({ code: "query-too-large", message: OUT_OF_MEMORY });
      },
      16 * 1024 * 1024,
    );
  });

  it("binds a statement's values", async () => {
    await withDatabase(async (database) => {
      await database.load(
        "i1",
        [{ column: column("string", ["O'Brien", "Ann"]), label: "Name" }],
        2,
        { position: false },
      );
      expect(await rowsOf(database, "SELECT c0 FROM i1 WHERE c0 = $1", ["O'Brien"])).toEqual([
        ["O'Brien"],
      ]);
    });
  });

  /** Starts a statement that runs until it is stopped, and reads it to its end. */
  function endless(database: CombiningDatabase, signal: AbortSignal): Promise<unknown> {
    return database
      .run(
        {
          kind: "sql",
          text: "SELECT sum(hash(i)) FROM range(1000000000000) t(i)",
          params: [],
          kinds: [],
        },
        { runId: TEST_RUN, signal, timeoutMs: 60_000 },
      )
      .then(async (handle) => {
        for await (const _ of handle.batches) {
          // Its one row, were it to end.
        }
      });
  }

  it("stops a statement when its run is stopped", async () => {
    await withDatabase(async (database) => {
      const controller = new AbortController();
      const running = endless(database, controller.signal);
      await new Promise((resolve) => setTimeout(resolve, 200));
      const started = Date.now();
      controller.abort();
      expect((await failure(running)).code).toBe("query-cancelled");
      expect(Date.now() - started).toBeLessThan(5_000);
    });
  });

  it("stops a statement when closed while it runs, and refuses one after", async () => {
    const database = await duckdbCombiner().open({ memoryBytes: 64 * 1024 * 1024, threads: 1 });
    const running = endless(database, new AbortController().signal);
    await new Promise((resolve) => setTimeout(resolve, 200));
    const started = Date.now();
    database.close();
    database.close();
    expect((await failure(running)).code).toBe("query-cancelled");
    expect(Date.now() - started).toBeLessThan(5_000);
    expect((await failure(rowsOf(database, "SELECT 1"))).code).toBe("internal");
  });
});

describe("inputs from drivers, kept and combined", { timeout: 30_000 }, () => {
  /** Runs `text` through a driver's connection, keeps it, loads it, and reads it back. */
  async function roundTrip(
    run: () => Promise<RunHandle>,
    decodings: ColumnDecoding[],
  ): Promise<{ values: unknown[]; finer: boolean[] }> {
    const kept = await keep(await run(), options(decodings));
    expect(kept.ended).toBe("all");
    return withDatabase(async (database) => {
      await database.load(
        "i1",
        kept.columns.map((each, index) => ({ column: each, label: `c${index}` })),
        kept.rowCount,
        { position: false },
      );
      const casts = kept.columns.map((_, index) => `CAST(c${index} AS VARCHAR)`).join(", ");
      const [row] = await rowsOf(database, `SELECT ${casts} FROM i1`);
      return { values: row ?? [], finer: kept.columns.map((each) => each.finer) };
    });
  }

  it("keeps DuckDB's exact numbers and times", async () => {
    const connection = await duckdbDriver().connect({ dataFiles: csv }, duckdbContext);
    try {
      const result = await roundTrip(
        () =>
          connection.run(
            {
              kind: "sql",
              text: `SELECT 170141183460469231731687303715884105727::HUGEINT AS c0,
                12345678901234567890.123456::DECIMAL(38, 6) AS c1,
                TIMESTAMPTZ '2024-03-10 02:30:00.123456+00' AS c2,
                '2024-03-10 02:30:00.123456789'::TIMESTAMP_NS AS c3,
                ' padded ' AS c4`,
              params: [],
              kinds: [],
            },
            { runId: TEST_RUN, signal: new AbortController().signal, timeoutMs: 10_000 },
          ),
        [
          { baseType: "integer" },
          { baseType: "decimal" },
          { baseType: "datetime", time: "instant" },
          { baseType: "datetime", time: "source-local" },
          { baseType: "string" },
        ],
      );
      expect(result.values).toEqual([
        "170141183460469231731687303715884105727",
        "12345678901234567890.123456",
        "2024-03-10 02:30:00.123456+00",
        "2024-03-10 02:30:00.123456",
        " padded ",
      ]);
      expect(result.finer).toEqual([false, false, false, true, false]);
    } finally {
      await connection.close();
    }
  });

  it("keeps SQLite's whole numbers past a double, and its times as text", async () => {
    const connection = await sqliteDriver().connect({ path: sqlitePath }, sqliteContext);
    try {
      const result = await roundTrip(
        () =>
          connection.run(
            {
              kind: "sql",
              text: "SELECT 9223372036854775807 AS c0, '2024-03-10T02:30:00.1234567+01:00' AS c1, 0.1 AS c2",
              params: [],
              kinds: [],
            },
            { runId: TEST_RUN, signal: new AbortController().signal, timeoutMs: 10_000 },
          ),
        [{ baseType: "integer" }, { baseType: "datetime", time: "instant" }, { baseType: "float" }],
      );
      expect(result.values).toEqual([
        "9223372036854775807",
        "2024-03-10 01:30:00.123456+00",
        "0.1",
      ]);
      expect(result.finer).toEqual([false, true, false]);
    } finally {
      await connection.close();
    }
  });
});

it("checks only key values on the read, with the same byte cap and a fresh verdict per column", async () => {
  let calls = 0;
  const transferChecks = {
    sample: {
      accepts(value: unknown) {
        calls++;
        return value !== "bad";
      },
    },
  };
  const read = (keys: boolean, maxBytes: number) => {
    const decoding: ColumnDecoding = {
      baseType: "string",
      ...(keys ? { transferCheck: "sample" } : {}),
    };
    const { handle } = handleOf(
      [
        ["c0", "t"],
        ["c1", "t"],
      ],
      [
        [
          ["ok", "bad"],
          [null, "ok"],
        ],
      ],
    );
    return keep(handle, options([decoding, decoding], { transferChecks, maxBytes }));
  };
  const plain = await read(false, 1000);
  expect(calls).toBe(0);
  expect(plain.columns.map((c) => c.transferCheck)).toEqual([undefined, undefined]);
  const checked = await read(true, 1000);
  expect(checked.columns.map((c) => c.transferCheck)).toEqual(["sample", undefined]);
  expect(calls).toBe(3);
  for (const keys of [true, false]) expect((await read(keys, 1)).ended).toBe("bytes");
});

it("charges a person's limit for their text alone, where a driver counts a marker beside it", async () => {
  const transferChecks = {
    tagged: {
      accepts: (v: unknown) => typeof v === "string" && v.startsWith("v"),
      marker: { bytes: 1, remove: (v: string) => v.slice(1) },
    },
  };
  // One value, and many that take a driver's whole limit between them.
  for (const [value, count, limit] of [
    ["界".repeat(32), 1, 99],
    [`${"界".repeat(340)}x`, 1024, 1024 * 1024],
  ] as const) {
    for (const checked of [false, true]) {
      for (const maxBytes of [limit - 1, limit]) {
        const read = options(
          [{ baseType: "string", ...(checked ? { transferCheck: "tagged" } : {}) }],
          { maxRows: count, maxBytes, transferChecks },
        );
        // A driver measures the rows as they arrive, marker and all.
        const bound = transportBytes(read);
        const meter = new ByteMeter(bound);
        meter.begin();
        const rows: DriverValue[][] = [];
        for (let row = 0; row < count; row++) {
          rows.push([checked ? `v${value}` : value]);
          if (!meter.add(rows[row] as DriverValue[])) break;
        }
        const kept = await keep(handleOf([["code", "text"]], [rows]).handle, read);
        const key = JSON.stringify({ count, checked, maxBytes });
        expect.soft(kept.ended, key).toBe(maxBytes === limit ? "all" : "bytes");
        expect.soft(kept.bytes, key).toBe(maxBytes === limit ? limit : limit - limit / count);
        expect
          .soft(
            kept.columns[0]?.values.every((v) => v === value),
            key,
          )
          .toBe(true);
        // What it may hold beside the person's bytes is what the rows asked for can be marked with.
        expect.soft(bound, key).toBe(maxBytes + (checked ? count + 1 : 0));
      }
    }
  }
});

it("says a column held no value only where no row had one, readable or not", async () => {
  const transferChecks = {
    day: {
      accepts: (value: unknown) =>
        typeof value === "string" &&
        value.endsWith(" 00:00:00") && { value: value.slice(0, 10), spelling: " 00:00:00" },
    },
  };
  const read = async (...values: (string | null)[]) => {
    const { handle } = handleOf([["day", "DATE"]], [values.map((value) => [value])]);
    const kept = await keep(
      handle,
      options([{ baseType: "date", transferCheck: "day" }], { transferChecks }),
    );
    const column = kept.columns[0];
    return {
      empty: column?.empty,
      spelling: column?.spelling,
      lossy: column?.lossy,
      transferCheck: column?.transferCheck,
    };
  };
  const checked = { lossy: false, transferCheck: "day" };
  const nothing = { ...checked, empty: true, spelling: undefined };
  expect(await read()).toEqual(nothing);
  expect(await read(null, null)).toEqual(nothing);
  expect(await read(null, "2024-01-01 00:00:00")).toEqual({
    ...checked,
    empty: undefined,
    spelling: " 00:00:00",
  });
  // A value the check would not take was there all the same.
  expect(await read(null, "2024-01-01")).toEqual({
    empty: undefined,
    spelling: undefined,
    lossy: true,
    transferCheck: undefined,
  });
});

it("withholds a transfer check if conversion drops a present time", async () => {
  const { handle } = handleOf([["c0", "t"]], [[[Date.UTC(10000, 0, 1)]]]);
  const kept = await keep(
    handle,
    options([{ baseType: "datetime", transferCheck: "count" }], {
      transferChecks: { count: { accepts: Number.isSafeInteger } },
    }),
  );
  expect(kept.columns[0]?.transferCheck).toBeUndefined();
});
