import { describe, expect, it } from "vitest";
import {
  type CollectedColumn,
  collect,
  type DriverValue,
  plainData,
  type RunColumn,
  type RunHandle,
  valueBytes,
} from "../src/index.ts";

/**
 * Long columns of text are held packed (`HeldData`): what they give back is
 * every value as it was collected, and their count is what the byte limits
 * count.
 */

/** The same numbers on every run. */
let seed = 1;
const below = (n: number): number => {
  seed = (Math.imul(seed, 48_271) >>> 0) % 2_147_483_647;
  return seed % n;
};

const NASTY = [
  ...["", " ", "null", '"', "\\", ",", "[1,2]", "\n\t\u0000\u001f", "é", "имя", "\u2028", "😀"],
  // Halves of a pair, which are no text in UTF-8.
  ...["\ud800", "x\udc00", "\udc00\ud800"],
  // Around the length a text is held by itself from.
  ...["a".repeat(4095), "é".repeat(4096), "\ud800".repeat(5000), "😀".repeat(40_000)],
];

async function collected(
  baseType: RunColumn["baseType"],
  columns: readonly (readonly DriverValue[])[],
): Promise<CollectedColumn[]> {
  const rows = columns[0]?.length ?? 0;
  const handle: RunHandle = {
    engineId: null,
    readAhead: () => ({ rows: 0, bytes: 0 }),
    columns: columns.map((_, index) => ({ name: `c${index}`, databaseType: "", baseType })),
    batches: (async function* () {
      for (let from = 0; from < rows; from += 700) {
        yield Array.from({ length: Math.min(700, rows - from) }, (_, row) =>
          columns.map((values) => values[from + row] ?? null),
        );
      }
      return { complete: true };
    })(),
  };
  const options = { maxRows: rows, maxBytes: 2 ** 40, timeZone: "UTC", sourceTimeZone: "UTC" };
  return (await collect(handle, options)).columns;
}

describe("a long column of text", () => {
  it("gives back every value as it was, missing ones and halves of a pair among them", async () => {
    const values = Array.from({ length: 3000 }, (_, row) => {
      const pick = below(10);
      if (pick === 0) return null;
      return pick < 8 ? `${row} ${NASTY[below(12)]}` : (NASTY[below(NASTY.length)] ?? null);
    });
    const [column] = await collected("string", [values]);
    expect(column).toMatchObject({ encoding: "string", data: { rows: 3000 } });
    expect(plainData(column?.data ?? [])).toEqual(values);
    const bytes = values.reduce((sum, value) => sum + valueBytes(value), 0);
    expect(column).toMatchObject({ data: { bytes } });
  });

  it("packs what takes less packed: not texts one character would double, or JSON escapes", async () => {
    const packed = async (text: (row: number) => string) => {
      const [column] = await collected("string", [Array.from({ length: 1000 }, (_, r) => text(r))]);
      if (column === undefined || !("parts" in column.data)) throw new Error("Nothing is packed.");
      return new Set(column.data.parts.map(({ json }) => typeof json === "string"));
    };
    const note = (row: number) => `${row} `.padEnd(200, "a note ");
    expect(await packed(note)).toEqual(new Set([true]));
    expect(await packed((row) => note(row) + (row % 10 ? "" : "’"))).toEqual(new Set([false]));
    expect(await packed((row) => `имя ${row}`)).toEqual(new Set([true]));
    expect(await packed((row) => `${row}`.padEnd(24, "\u0001"))).toEqual(new Set([false]));
  });

  it("gives back whole numbers past 2^53 digit by digit, with those before them", async () => {
    const values = Array.from({ length: 1000 }, (_, row) =>
      row === 0
        ? -0
        : row % 7 === 0
          ? null
          : row < 500
            ? row
            : 9_007_199_254_740_993n + BigInt(row),
    );
    const [column] = await collected("integer", [values]);
    expect(column).toMatchObject({ encoding: "string", data: { rows: 1000 } });
    expect(plainData(column?.data ?? [])).toEqual(
      values.map((value) => (value === null ? null : BigInt(value).toString())),
    );
  });

  it("is a dictionary where its words are few, however many columns the answer has", async () => {
    // Alone each column makes its dictionary as its rows come; of 120, most once they have ended.
    const words = (count: number) => (_: unknown, row: number) =>
      row % 11 === 0 ? null : `${NASTY[row % 12]} ${(row * 7919) % count}`;
    const few = Array.from({ length: 4000 }, words(900));
    const many = Array.from({ length: 4000 }, words(1300));
    const alone = [...(await collected("string", [few])), ...(await collected("string", [many]))];
    const together = await collected(
      "string",
      Array.from({ length: 120 }, (_, column) => (column % 2 === 0 ? few : many)),
    );
    expect(alone.map(({ encoding }) => encoding)).toEqual(["dict", "string"]);
    for (const [index, { encoding, data }] of together.entries()) {
      expect(encoding).toBe(alone[index % 2]?.encoding);
      expect(plainData(data)).toEqual(plainData(alone[index % 2]?.data ?? []));
    }
  });
});
