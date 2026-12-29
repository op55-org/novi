import { type ColumnDecoding, SQLITE_FUNCTIONS, zonedToEpoch } from "@novi/core";
import { describe, expect, it } from "vitest";
import {
  type CollectedColumn,
  type CollectOptions,
  collect,
  type DriverValue,
  type HeldData,
  type RunColumn,
  type RunEnd,
  type RunHandle,
} from "../src/index.ts";
import { RecordingRoom } from "./support/room.ts";
import { valueAt } from "./support/values.ts";
import { processorMs } from "./support/waiting.ts";

const NY = "America/New_York";
const utc = (text: string) => Date.parse(text);

/**
 * A handle over fixed batches that ends as `end` says (complete by
 * default; null ends without saying), and records whether it was released
 * and how far it was read.
 */
function fakeHandle(
  columns: RunColumn[],
  batches: DriverValue[][][],
  failAt?: number,
  end: RunEnd | null = { complete: true },
) {
  const state = { released: false, batchesRead: 0 };
  let index = 0;
  const iterator: AsyncIterableIterator<DriverValue[][], RunEnd | undefined> = {
    [Symbol.asyncIterator]() {
      return this;
    },
    async next() {
      if (failAt !== undefined && index === failAt) throw new Error("the engine failed");
      const batch = batches[index++];
      if (batch === undefined) return { done: true, value: end ?? undefined };
      state.batchesRead++;
      return { done: false, value: batch };
    },
    async return() {
      state.released = true;
      return { done: true, value: { complete: false, cut: "stopped" } };
    },
  };
  // An end that is not said is allowed here, to test that it does not read as complete.
  const handle: RunHandle = {
    columns,
    batches: iterator as AsyncIterableIterator<DriverValue[][], RunEnd>,
    engineId: null,
    readAhead: () => ({ rows: 0, bytes: 0 }),
  };
  return { handle, state };
}

const column = (baseType: RunColumn["baseType"], name = "c0"): RunColumn => ({
  name,
  databaseType: baseType,
  baseType,
});

const defaults: CollectOptions = {
  maxRows: 10_000,
  maxBytes: 10_000_000,
  timeZone: "UTC",
  sourceTimeZone: "UTC",
};

async function one(
  baseType: RunColumn["baseType"],
  values: DriverValue[],
  options: Partial<CollectOptions> = {},
): Promise<CollectedColumn> {
  const { handle } = fakeHandle([column(baseType)], [values.map((value) => [value])]);
  const result = await collect(handle, { ...defaults, ...options });
  const first = result.columns[0];
  if (first === undefined) throw new Error("no column");
  return first;
}

const values = (data: HeldData, count: number) =>
  Array.from({ length: count }, (_, row) => valueAt(data, row));

describe("integers", () => {
  it("sends integers as doubles, from numbers, bigints, and digits", async () => {
    const result = await one("integer", [1, 2n, "3", " -4 ", null, true]);
    expect(result.encoding).toBe("f64");
    expect(result.data).toEqual([1, 2, 3, -4, null, 1]);
    expect(result.lossy).toBeUndefined();
  });

  it("keeps 2^53 as a double", async () => {
    const result = await one("integer", [2n ** 53n, -(2n ** 53n), "9007199254740992"]);
    expect(result.encoding).toBe("f64");
    expect(result.data).toEqual([2 ** 53, -(2 ** 53), 2 ** 53]);
  });

  it("sends the whole column as digits when a value is past 2^53", async () => {
    const result = await one("integer", [1, null, 2n ** 53n + 1n, "-9223372036854775808", "0042"]);
    expect(result.encoding).toBe("string");
    expect(result.data).toEqual(["1", null, "9007199254740993", "-9223372036854775808", "42"]);
    expect(result.lossy).toBeUndefined();
  });

  it("marks a double past 2^53 as possibly lossy", async () => {
    const result = await one("integer", [2 ** 60]);
    expect(result.encoding).toBe("string");
    expect(result.data).toEqual([(2n ** 60n).toString()]);
    expect(result).toMatchObject({ lossy: true });
    expect(result.unread).toBeUndefined();
  });

  it("turns non-finite values into null and says so", async () => {
    const result = await one("integer", [Number.NaN, Number.POSITIVE_INFINITY, "NaN", 5]);
    expect(result.data).toEqual([null, null, null, 5]);
    expect(result.nonFinite).toBe(true);
  });

  it("turns a number written with an exponent that no double holds into null and says so", async () => {
    const result = await one("integer", [3, "1e999", "-1e999", "2.5", "1e3"]);
    expect(result.encoding).toBe("f64");
    expect(result.data).toEqual([3, null, null, 2.5, 1000]);
    expect(result.nonFinite).toBe(true);
    expect(result.lossy).toBeUndefined();
  });

  it.each([
    [
      ["1e-7", "1e18"],
      [1e-7, 1e18],
    ],
    [
      ["1e18", "1e-7"],
      [1e18, 1e-7],
    ],
    [
      ["1e23", "9.007199254740993e15"],
      [1e23, 2 ** 53],
    ],
    [
      ["1e308", "-1.5e-300"],
      [1e308, -1.5e-300],
    ],
  ])("reads numbers written with an exponent as the doubles they are: %j", async (texts, read) => {
    const result = await one("integer", [3n, ...texts]);
    expect(result).toEqual({ ...column("integer"), encoding: "f64", data: [3, ...read] });
  });

  it.each([
    ["1e-7", "0.0000001"],
    ["-2.5e-9", "-0.0000000025"],
    ["1e18", "1000000000000000000"],
    [1.5e-7, "0.00000015"],
    [2.5, "2.5"],
    [5e-324, `0.${"0".repeat(323)}5`],
  ] as [DriverValue, string][])(
    "writes %s without an exponent in a column of digits, before and after what makes it one",
    async (value, digits) => {
      const id = 2n ** 63n - 1n;
      const result = await one("integer", [3n, value, id, value]);
      expect(result.encoding).toBe("string");
      expect(result.data).toEqual(["3", digits, id.toString(), digits]);
      expect(result.lossy).toBeUndefined();
    },
  );

  const LARGEST = BigInt(Number.MAX_VALUE);
  it.each([
    ["400 nines as text", "9".repeat(400)],
    ["400 nines as text, below zero", `-${"9".repeat(400)}`],
    ["PostgreSQL's digits of 1e999", `1${"0".repeat(999)}`],
    ["PostgreSQL's digits of -1e999", `-1${"0".repeat(999)}`],
    ["a thousand digits and a fraction", `1${"0".repeat(999)}.25`],
    ["the first whole number that rounds past the largest double", String(LARGEST + 2n ** 970n)],
    ["the same number as a bigint", LARGEST + 2n ** 970n],
  ] as [string, DriverValue][])("turns %s into null and says so", async (_name, value) => {
    for (const values of [
      [3n, value],
      [value, 3n],
    ]) {
      const result = await one("integer", values);
      expect(result.encoding).toBe("f64");
      expect(result.data).toEqual(values.map((each) => (each === 3n ? 3 : null)));
      expect(result.nonFinite).toBe(true);
      expect(result.lossy).toBeUndefined();
    }
  });

  it("keeps the digits of every whole number up to the largest double", async () => {
    const digits = [LARGEST, -LARGEST, LARGEST - 1n, 10n ** 38n + 1n].map(String);
    for (const given of [digits, digits.map(BigInt)]) {
      const result = await one("integer", [3n, ...given]);
      expect(result).toEqual({
        ...column("integer"),
        encoding: "string",
        data: ["3", ...digits],
      });
    }
  });

  it("turns text that is not a number into null and marks the column as not all read", async () => {
    const result = await one("integer", ["abc", 7]);
    expect(result.data).toEqual([null, 7]);
    expect(result).toMatchObject({ lossy: true, unread: true });
  });
});

describe("floats and decimals", () => {
  it("reads floats from numbers and text, including PostgreSQL's special values", async () => {
    const result = await one("float", [1.25, "2.5", "1e3", "Infinity", "-Infinity", "NaN", null]);
    expect(result.encoding).toBe("f64");
    expect(result.data).toEqual([1.25, 2.5, 1000, null, null, null, null]);
    expect(result.nonFinite).toBe(true);
  });

  it("keeps decimals a double holds without marking them", async () => {
    const result = await one("decimal", [
      "12345.67",
      "0.1",
      "-0.000001",
      "123456789012345",
      "1.10",
    ]);
    expect(result.data).toEqual([12345.67, 0.1, -0.000001, 123456789012345, 1.1]);
    expect(result.lossy).toBeUndefined();
  });

  it("marks decimals with more digits than a double holds", async () => {
    const result = await one("decimal", ["12345678901234567890.123"]);
    expect(result.data).toEqual([Number("12345678901234567890.123")]);
    expect(result.lossy).toBe(true);
  });

  it("does not mark 16 or 17 digits that survive the trip", async () => {
    const result = await one("decimal", ["0.1234567890123456", "9007199254740991"]);
    expect(result.lossy).toBeUndefined();
  });

  it("marks a 17-digit decimal that does not survive", async () => {
    expect((await one("decimal", ["0.12345678901234567"])).lossy).toBe(true);
    expect((await one("decimal", ["9007199254740993"])).lossy).toBe(true);
  });

  it("marks a bigint in a decimal column that a double cannot hold", async () => {
    expect((await one("decimal", [2n ** 53n + 1n])).lossy).toBe(true);
    expect((await one("decimal", [2n ** 60n])).lossy).toBeUndefined();
  });

  it("turns numbers past the largest double into null and says so", async () => {
    for (const type of ["float", "decimal"] as const) {
      const result = await one(type, ["1e999", "-1e999", 10n ** 400n, -(10n ** 400n), 1.5]);
      expect(result.data).toEqual([null, null, null, null, 1.5]);
      expect(result.nonFinite).toBe(true);
      expect(result.lossy).toBeUndefined();
    }
  });

  it.each([
    ["1e999", `1${"0".repeat(999)}`],
    ["-1e999", `-1${"0".repeat(999)}`],
    [
      "a number with a thousand digits on each side of its point",
      `${"9".repeat(1000)}.${"9".repeat(1000)}`,
    ],
  ])("turns %s, written in full, into null and says so", async (_name, text) => {
    for (const type of ["float", "decimal"] as const) {
      const result = await one(type, [text, "1.5"]);
      expect(result.data).toEqual([null, 1.5]);
      expect(result.nonFinite).toBe(true);
      expect(result.lossy).toBeUndefined();
    }
  });
});

describe("SQLite's own test of whether a number reads", () => {
  // Registered by name, so its type says nothing of what it takes.
  const read = SQLITE_FUNCTIONS.scalar.novi_read_number as (value: DriverValue) => unknown;
  const present = (value: DriverValue) => read(value) !== null;
  const largest = BigInt(Number.MAX_VALUE);
  // Text keeps a leading no-break space as text in a column of numbers.
  const kept = ["7", "-7.5", "1e3", String(largest), `\u00a0${largest - 1n}`, "9".repeat(300)];
  const past = [String(largest + 2n ** 970n), `-${"9".repeat(400)}`, `\u00a0${"9".repeat(309)}`];

  it("holds for what a result shows, and for no other", async () => {
    for (const value of [...kept, ...past, "1e400", "x", "", "0x10", 7n, 7.5, 1 / 0]) {
      for (const type of ["float", "decimal"] as const) {
        const shown = valueAt((await one(type, [value])).data, 0) !== null;
        expect(present(value), `${type} ${String(value).slice(0, 20)}`).toBe(shown);
      }
    }
  });

  it("takes a whole number with its digits up to the largest double", async () => {
    expect((await one("integer", kept.slice(3))).data).toEqual(
      kept.slice(3).map((text) => text.trim()),
    );
  });
});

describe("long text in a number column", () => {
  it("is read in time in proportion to its length, and not as a number when too long", async () => {
    const digits = "9".repeat(30_000);
    const read = async () => ({
      floats: await one("float", [`${digits}x`, `1${"0".repeat(30_000)}1`, digits]),
      decimals: await one("decimal", [`0.${"0".repeat(300)}1${"0".repeat(60)}`]),
      integers: await one("integer", [`${digits}x`, digits]),
    });
    expect(await processorMs(read)).toBeLessThan(500);
    const { floats, decimals, integers } = await read();
    expect(floats.data).toEqual([null, null, null]);
    expect([floats.lossy, floats.nonFinite]).toEqual([true, true]);
    expect(integers.data).toEqual([null, null]);
    expect([integers.lossy, integers.nonFinite]).toEqual([true, true]);
    expect(decimals.data).toEqual([1e-301]);
    expect(decimals.lossy).toBeUndefined();
  });

  it.each([
    ["no number", `${"9".repeat(1000)}x`],
    ["a fraction a double could hold", `0.${"3".repeat(1000)}`],
    ["a small number after a thousand zeros", `${"0".repeat(1000)}7`],
  ])("says nothing of a number too large for %s", async (_name, text) => {
    for (const type of ["integer", "float", "decimal"] as const) {
      const result = await one(type, [text]);
      expect(result.data).toEqual([null]);
      expect([result.lossy, result.nonFinite]).toEqual([true, undefined]);
    }
  });
});

describe("booleans", () => {
  it("reads booleans, numbers, and the usual words", async () => {
    const result = await one("boolean", [true, false, 1, 0, 1n, "t", "f", "TRUE", "no", null]);
    expect(result.encoding).toBe("bool");
    expect(result.data).toEqual([true, false, true, false, true, true, false, true, false, null]);
  });

  it("marks words it does not know", async () => {
    const result = await one("boolean", ["maybe"]);
    expect(result.data).toEqual([null]);
    expect(result).toMatchObject({ lossy: true, unread: true });
  });
});

describe("dates", () => {
  it("makes a date its midnight in the report zone, across a daylight-saving change", async () => {
    const result = await one("date", ["2024-03-09", "2024-03-10", "2024-03-11", null], {
      timeZone: NY,
    });
    expect(result.encoding).toBe("epoch-ms");
    expect(result.data).toEqual([
      utc("2024-03-09T05:00:00Z"),
      utc("2024-03-10T05:00:00Z"),
      utc("2024-03-11T04:00:00Z"),
      null,
    ]);
  });

  it("takes the day as written from text with a time", async () => {
    const result = await one("date", ["2024-11-03 23:30:00", "2024-11-03T01:00:00+05:00"], {
      timeZone: NY,
    });
    expect(result.data).toEqual([utc("2024-11-03T04:00:00Z"), utc("2024-11-03T04:00:00Z")]);
  });

  it("reads years before the common era", async () => {
    const result = await one("date", ["0044-03-15 BC", "0044-03-15 (BC)"]);
    const expected = new Date(0);
    expected.setUTCFullYear(-43, 2, 15);
    expect(result.data).toEqual([expected.getTime(), expected.getTime()]);
  });

  it.each(["infinity", "-infinity", "5881580-07-10", "5877642-06-25 (BC)"])(
    "turns the date %s, which a result cannot hold, into null with nonFinite",
    async (value) => {
      const result = await one("date", [value, "2024-03-10"]);
      expect(result.data).toEqual([null, utc("2024-03-10T00:00:00Z")]);
      expect(result.nonFinite).toBe(true);
    },
  );

  it("marks text that is not a date", async () => {
    const result = await one("date", ["next tuesday", "2024-13-45x"]);
    expect(result.data).toEqual([null, null]);
    expect(result).toMatchObject({ lossy: true, unread: true });
  });
});

describe("date-times without a decoding", () => {
  it("reads epoch milliseconds and text with an offset as instants", async () => {
    const result = await one("datetime", [
      utc("2024-03-10T12:30:00Z"),
      "2024-03-10 12:30:00.123+00",
      "2024-03-10T14:30:00+02:00",
      "2024-03-10 07:30:00-0500",
      "2024-03-10T12:30:00Z",
      "2024-03-10 12:30:00.123456789Z",
    ]);
    expect(result.data).toEqual([
      utc("2024-03-10T12:30:00Z"),
      utc("2024-03-10T12:30:00.123Z"),
      utc("2024-03-10T12:30:00Z"),
      utc("2024-03-10T12:30:00Z"),
      utc("2024-03-10T12:30:00Z"),
      utc("2024-03-10T12:30:00.123Z"),
    ]);
  });

  it("reads text without an offset on the source zone's clock", async () => {
    const result = await one(
      "datetime",
      ["2024-03-10 01:30:00", "2024-03-10 03:30:00", "2024-11-03 01:30:00"],
      {
        sourceTimeZone: NY,
        timeZone: "UTC",
      },
    );
    expect(result.data).toEqual([
      utc("2024-03-10T06:30:00Z"),
      utc("2024-03-10T07:30:00Z"),
      // Shown twice when clocks go back: the first.
      utc("2024-11-03T05:30:00Z"),
    ]);
  });

  it("moves a reading the clock skips forward by the same span", async () => {
    const result = await one("datetime", ["2024-03-10 02:30:00"], { sourceTimeZone: NY });
    expect(result.data).toEqual([utc("2024-03-10T07:30:00Z")]);
  });

  it.each(["infinity", 9.3e15, Number.NaN, "294247-01-10 04:00:54.775806"])(
    "turns the instant %s, which a result cannot hold, into null with nonFinite",
    async (value) => {
      const result = await one("datetime", [value]);
      expect(result.data).toEqual([null]);
      expect(result.nonFinite).toBe(true);
    },
  );

  it("reads an era after the day or after the time and offset", async () => {
    const result = await one("datetime", [
      "0001-12-31 (BC) 09:01:00+00",
      "0001-12-31 09:01:00+00 BC",
      "0001-12-31 (BC) 09:01:00",
      "0001-12-31 09:01:00 BC",
    ]);
    expect(result.data).toEqual(Array(4).fill(-62135650740000));
  });
});

describe("decodings", () => {
  async function decoded(
    decoding: ColumnDecoding,
    input: DriverValue[],
    options: Partial<CollectOptions> = {},
  ) {
    const { handle } = fakeHandle([column("unknown")], [input.map((value) => [value])]);
    const result = await collect(handle, { ...defaults, ...options, decodings: [decoding] });
    return result.columns[0];
  }

  it("reads report-local buckets on the report zone's clock", async () => {
    const result = await decoded(
      { baseType: "datetime", time: "report-local" },
      ["2024-03-10 00:00:00", "2024-03-11"],
      {
        timeZone: NY,
        sourceTimeZone: "Asia/Tokyo",
      },
    );
    expect(result?.baseType).toBe("datetime");
    expect(result?.encoding).toBe("epoch-ms");
    expect(result?.data).toEqual([utc("2024-03-10T05:00:00Z"), utc("2024-03-11T04:00:00Z")]);
  });

  it("reads source-local values on the source zone's clock", async () => {
    const result = await decoded(
      { baseType: "datetime", time: "source-local" },
      ["2024-03-10 12:00:00"],
      {
        timeZone: NY,
        sourceTimeZone: "Asia/Tokyo",
      },
    );
    expect(result?.data).toEqual([utc("2024-03-10T03:00:00Z")]);
  });

  it("reads instants, and instant text without an offset as UTC", async () => {
    const result = await decoded({ baseType: "datetime", time: "instant" }, [
      1_710_073_800_000,
      "2024-03-10 12:30:00",
      "2024-03-10 13:30:00+01:00",
    ]);
    expect(result?.data).toEqual([1_710_073_800_000, 1_710_073_800_000, 1_710_073_800_000]);
  });

  it("reads numbers in local decodings as a wall clock", async () => {
    const wall = utc("2024-03-10T12:00:00Z");
    const result = await decoded({ baseType: "datetime", time: "report-local" }, [wall], {
      timeZone: NY,
    });
    expect(result?.data).toEqual([zonedToEpoch({ year: 2024, month: 3, day: 10, hour: 12 }, NY)]);
  });

  it("reads dates as the report zone's midnight", async () => {
    const result = await decoded(
      { baseType: "date", time: "date" },
      ["2024-07-04", utc("2024-07-04T00:00:00Z")],
      {
        timeZone: "Asia/Kolkata",
      },
    );
    expect(result?.data).toEqual([utc("2024-07-03T18:30:00Z"), utc("2024-07-03T18:30:00Z")]);
  });

  it("uses the compiler's base type over the driver's", async () => {
    const result = await decoded({ baseType: "integer" }, ["5", "6"]);
    expect(result?.baseType).toBe("integer");
    expect(result?.data).toEqual([5, 6]);
  });

  it("refuses a decoding list of the wrong length, and releases the handle", async () => {
    const { handle, state } = fakeHandle([column("integer")], [[[1]]]);
    await expect(collect(handle, { ...defaults, decodings: [] })).rejects.toMatchObject({
      code: "internal",
    });
    expect(state.released).toBe(true);
  });
});

describe("text", () => {
  it("uses a dictionary when values repeat", async () => {
    const input = ["Kitchen", "Home", "Kitchen", null, "Kitchen", "Home", "Home", "Kitchen"];
    const result = await one("string", input);
    expect(result.encoding).toBe("dict");
    expect(result.data).toEqual({
      codes: [0, 1, 0, -1, 0, 1, 1, 0],
      dictionary: ["Kitchen", "Home"],
    });
    expect(values(result.data, input.length)).toEqual(input);
  });

  it("uses plain strings when values are mostly distinct", async () => {
    const input = ["a", "b", "c", "a"];
    const result = await one("string", input);
    expect(result.encoding).toBe("string");
    expect(result.data).toEqual(input);
  });

  it("stops building a dictionary once it cannot pay off within the row limit", async () => {
    const input = Array.from({ length: 50 }, (_, i) => `name ${i}`);
    const result = await one("string", input, { maxRows: 100 });
    expect(result.encoding).toBe("string");
    expect(result.data).toEqual(input);
  });

  it("writes other values as text: numbers, booleans, and bytes as a placeholder", async () => {
    const result = await one("unknown", [12, 3n, true, new Uint8Array([1, 2, 3])]);
    expect(values(result.data, 4)).toEqual(["12", "3", "true", "<3 bytes>"]);
    expect((await one("binary", [new Uint8Array(12)])).data).toEqual(["<12 bytes>"]);
    expect((await one("binary", [{ byteLength: 7 }])).data).toEqual(["<7 bytes>"]);
  });

  it("keeps times of day and JSON as text", async () => {
    expect((await one("time", ["13:45:30"])).data).toEqual(["13:45:30"]);
    expect((await one("json", ['{"a":1}'])).data).toEqual(['{"a":1}']);
  });

  it("uses plain strings for an empty result", async () => {
    const result = await one("string", []);
    expect(result.encoding).toBe("string");
    expect(result.data).toEqual([]);
  });
});

describe("limits", () => {
  const rows = (from: number, count: number) =>
    Array.from({ length: count }, (_, i) => [from + i, `row ${from + i}`] as DriverValue[]);
  const columns = [column("integer", "id"), column("string", "name")];

  it("stops at maxRows, marks the result truncated, and releases the handle", async () => {
    const { handle, state } = fakeHandle(columns, [rows(0, 3), rows(3, 3), rows(6, 3)]);
    const result = await collect(handle, { ...defaults, maxRows: 4 });
    expect(result.rowCount).toBe(4);
    expect(result.truncated).toBe(true);
    expect(result.columns[0]?.data).toEqual([0, 1, 2, 3]);
    expect(state.released).toBe(true);
    expect(state.batchesRead).toBe(2);
  });

  it("is not truncated when the rows end exactly at the limit", async () => {
    const { handle, state } = fakeHandle(columns, [rows(0, 2), rows(2, 2)]);
    const result = await collect(handle, { ...defaults, maxRows: 4 });
    expect(result.rowCount).toBe(4);
    expect(result.truncated).toBe(false);
    expect(state.released).toBe(false);
  });

  it("marks the result truncated when the driver says its rows were cut", async () => {
    for (const cut of ["rows", "bytes"] as const) {
      const { handle } = fakeHandle(columns, [rows(0, 3)], undefined, { complete: false, cut });
      const result = await collect(handle, defaults);
      expect({ cut, rows: result.rowCount, truncated: result.truncated }).toEqual({
        cut,
        rows: 3,
        truncated: true,
      });
    }
  });

  it("does not take rows that end without saying how for complete", async () => {
    const { handle } = fakeHandle(columns, [rows(0, 3)], undefined, null);
    const result = await collect(handle, defaults);
    expect([result.rowCount, result.truncated]).toEqual([3, true]);
  });

  it("stops before the bytes would pass maxBytes", async () => {
    const { handle, state } = fakeHandle(columns, [rows(0, 100)]);
    // Each row is about 12 bytes for the number and 8 or 9 for the text.
    const result = await collect(handle, { ...defaults, maxBytes: 100 });
    expect(result.truncated).toBe(true);
    expect(result.rowCount).toBeGreaterThan(2);
    expect(result.rowCount).toBeLessThan(6);
    expect(state.released).toBe(true);
  });

  it("counts text as it is written in JSON, escapes and all", async () => {
    // A thousand characters that are each written as \u0001: six thousand bytes.
    const escaped = "\u0001".repeat(1000);
    const result = await collect(fakeHandle([column("string")], [[[escaped]]]).handle, {
      ...defaults,
      maxBytes: 1100,
    });
    expect([result.rowCount, result.truncated]).toEqual([0, true]);
    const plain = await collect(fakeHandle([column("string")], [[["a".repeat(1000)]]]).handle, {
      ...defaults,
      maxBytes: 1100,
    });
    expect([plain.rowCount, plain.truncated]).toEqual([1, false]);
  });

  describe("of a column that becomes digits", () => {
    const LARGE = "9223372036854775807";
    const read = (given: DriverValue[], maxBytes = 10_000, room?: RecordingRoom) => {
      const { handle } = fakeHandle([column("integer")], [given.map((value) => [value])]);
      return collect(handle, { ...defaults, maxBytes, room });
    };

    it("takes a large double while the column is doubles", async () => {
      const result = await read([3n, "1e308"], 40);
      expect(result.columns[0]?.data).toEqual([3, 1e308]);
      expect(result.truncated).toBe(false);
    });

    it.each([
      [
        [3n, "1e308", LARGE],
        [3, 1e308],
      ],
      [
        [3n, 1e-300, LARGE],
        [3, 1e-300],
      ],
      [
        [3n, LARGE, "1e308"],
        ["3", LARGE],
      ],
      [[LARGE, 1e-300, 3n], [LARGE]],
    ] as [DriverValue[], (string | number)[]][])(
      "ends the rows before a double's digits would pass maxBytes: %#",
      async (given, kept) => {
        const result = await read(given, 60);
        expect(result.columns[0]?.data).toEqual(kept);
        expect([result.rowCount, result.truncated]).toEqual([kept.length, true]);
        expect(JSON.stringify(result.columns[0]?.data).length).toBeLessThanOrEqual(60);
      },
    );

    it.each([
      [[3n, "1e308", "1e-300", LARGE]],
      [[LARGE, "1e308", 3n, "1e-300"]],
      [["1e308", LARGE, "1e-300", 3n]],
    ] as [DriverValue[]][])(
      "counts every value as it goes out, and in the run's room: %#",
      async (given) => {
        const room = new RecordingRoom(10_000);
        const result = await read(given, 10_000, room);
        // Each value's text and a comma; the brackets are one more.
        const sent = JSON.stringify(result.columns[0]?.data).length - 1;
        expect([result.rowCount, result.bytes, room.taken]).toEqual([4, sent, sent]);
        expect((await read(given, sent)).truncated).toBe(false);
        expect((await read(given, sent - 1)).rowCount).toBe(3);
      },
    );
  });

  it("stops at a value the driver did not hand over because it was too large", async () => {
    const { handle, state } = fakeHandle(columns, [
      [
        [1, "one"],
        [2, { oversize: 9000 }],
        [3, "three"],
      ],
    ]);
    const result = await collect(handle, defaults);
    expect([result.rowCount, result.truncated]).toEqual([1, true]);
    expect(state.released).toBe(true);
  });

  it("releases the handle when reading fails, and passes the error on", async () => {
    const { handle, state } = fakeHandle(columns, [rows(0, 2), rows(2, 2)], 1);
    await expect(collect(handle, defaults)).rejects.toThrow("the engine failed");
    expect(state.released).toBe(true);
  });

  it("treats a short row as missing values", async () => {
    const { handle } = fakeHandle(columns, [[[1]]]);
    const result = await collect(handle, defaults);
    const name = result.columns[1];
    expect(name === undefined ? undefined : values(name.data, 1)).toEqual([null]);
  });

  it("passes the names and types through", async () => {
    const { handle } = fakeHandle(
      [{ name: "total", databaseType: "numeric(12,2)", baseType: "decimal" }],
      [[["1.5"]]],
    );
    const [result] = (await collect(handle, defaults)).columns;
    expect(result).toMatchObject({
      name: "total",
      databaseType: "numeric(12,2)",
      baseType: "decimal",
      encoding: "f64",
    });
  });
});

describe("the run's signal and time limit", () => {
  const many = (count: number) =>
    Array.from({ length: count }, (_, b) => [[b, `batch ${b}`]] as DriverValue[][]);
  const columns = [column("integer", "id"), column("string", "name")];

  it("stop reading between batches, and release the handle", async () => {
    const late = fakeHandle(columns, many(10));
    await expect(
      collect(late.handle, { ...defaults, deadline: Date.now() - 1 }),
    ).rejects.toMatchObject({ code: "query-timeout" });
    expect(late.state.released).toBe(true);

    const controller = new AbortController();
    const cancelled = fakeHandle(columns, many(10));
    const reading = collect(cancelled.handle, { ...defaults, signal: controller.signal });
    controller.abort();
    await expect(reading).rejects.toMatchObject({ code: "query-cancelled" });
    expect(cancelled.state.released).toBe(true);
  });

  it("let timers run while a fast source hands over many batches", async () => {
    let ticks = 0;
    const timer = setInterval(() => {
      ticks++;
    }, 0);
    try {
      const { handle } = fakeHandle(columns, many(2000));
      const result = await collect(handle, { ...defaults, maxRows: 100_000 });
      expect(result.rowCount).toBe(2000);
    } finally {
      clearInterval(timer);
    }
    expect(ticks).toBeGreaterThan(0);
  });
});

describe("counting rows in the run's room as they are taken in", () => {
  const columns = [column("integer", "id"), column("string", "name")];
  // Each row is 24 bytes of number and 6 of "row N" text in quotes: 32 for N below 10.
  const batch = (from: number, count: number): DriverValue[][] =>
    Array.from({ length: count }, (_, at) => [from + at, `row ${from + at}`]);

  it("counts each batch's rows as it takes them in, and asks for nothing itself", async () => {
    const { handle } = fakeHandle(columns, [batch(0, 2), batch(2, 3)]);
    const room = new RecordingRoom(1_000);
    const result = await collect(handle, { ...defaults, room });
    expect(result.rowCount).toBe(5);
    expect([room.taken, result.bytes]).toEqual([160, 160]);
    expect(room.asks).toEqual([]);
  });

  it("ends the rows where the room cannot take a batch, and releases the handle", async () => {
    const { handle, state } = fakeHandle(columns, [batch(0, 2), batch(2, 2), batch(4, 2)]);
    // Room for the first two batches, not the third, and no more given.
    const room = new RecordingRoom(130, { grant: "wait" });
    const result = await collect(handle, { ...defaults, room });
    expect([result.rowCount, result.truncated]).toEqual([4, true]);
    expect([room.taken, room.refusedTakes]).toEqual([128, 1]);
    expect(state.released).toBe(true);
  });

  it("holds no row of a batch once it is taken: only the columns stay beside the next", async () => {
    const batch: DriverValue[][] = [["a"], ["b"]];
    const { handle } = fakeHandle([column("string")], [batch]);
    expect(values((await collect(handle, defaults)).columns[0]?.data ?? [], 2)).toEqual(["a", "b"]);
    expect(batch).toEqual([[], []]);
  });

  it("counts only the rows taken before a limit ends them", async () => {
    const { handle } = fakeHandle(columns, [batch(0, 3), batch(3, 3)]);
    const room = new RecordingRoom(1_000);
    const result = await collect(handle, { ...defaults, maxRows: 4, room });
    expect([result.rowCount, result.truncated]).toEqual([4, true]);
    expect(room.taken).toBe(128);
  });
});
