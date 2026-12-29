import type { ColumnDecoding } from "@novi/core";
import { expect, it } from "vitest";
import { BATCH_BYTES, ByteMeter, rowBytes } from "../src/batch-bytes.ts";
import { CsvRows } from "../src/drivers/postgres/csv-rows.ts";
import { postgresCsv, postgresTypeParser } from "../src/drivers/postgres/types.ts";
import { csvRow, type FileColumn } from "../src/file-text.ts";
import type { DriverValue } from "../src/types.ts";

/**
 * A CSV's rows from the bytes a PostgreSQL server sends, with what the
 * server of the tests does not send: an older one's digits, text that is
 * not UTF-8, a session's own styles, what no PostgreSQL would.
 */

const COLUMN: FileColumn = {
  baseType: "string" as ColumnDecoding["baseType"] & string,
  time: null,
};
const [BOOL, INT8, INT4, TEXT, FLOAT8, TIMESTAMPTZ, NUMERIC] = [16, 20, 23, 25, 701, 1184, 1700];

const latin1 = (text: string) => Buffer.from(text, "latin1");

/** What is copied: no value is read of any of it. */
const COPIED: [number, string | null][] = [
  ...["0", "-2147483648", "42"].map((text) => [INT4, text] as [number, string]),
  [INT8, "-9223372036854775808"],
  ...["0.5", "-2.25", "100000000000000", "0.000001", "123456.78"].map(
    (text) => [FLOAT8, text] as [number, string],
  ),
  ...["-0.50", "12345678901234567890.123400"].map((text) => [NUMERIC, text] as [number, string]),
  [BOOL, "t"],
  [BOOL, "f"],
  [TIMESTAMPTZ, "2024-03-10 12:30:00.5+00"],
  // A session's own DateStyle.
  [TIMESTAMPTZ, "Sun 10 Mar 12:30:00 2024 UTC"],
  ...["", " ", "a b", "\u007f", "é", "日本語", "😀", "\ufeffx", "\u2028"].map(
    (text) => [TEXT, text] as [number, string],
  ),
  [TEXT, null],
];

/** What must be read first, from this server, an older one, or one that only speaks as they do. */
const READ: [number, Buffer | string][] = [
  // More digits than JavaScript writes: a server's before 12, or with `extra_float_digits` changed.
  ...["0.10000000000000001", "0.30000000000000004", "9999999999999999", "-0", "-0.0", "1.0"].map(
    (text) => [FLOAT8, text] as [number, string],
  ),
  ...["1e+15", "1e-05", "0.0000001", "007", ".5", "5.", "", "-", "1.2.3", "NaN", "-Infinity"].map(
    (text) => [FLOAT8, text] as [number, string],
  ),
  // The largest double in 15 digits is more than the largest double.
  [FLOAT8, "-1.79769313486232e+308"],
  ...["NaN", "-Infinity", "-1+2", "-", "+1", "1,123", "1-2"].map(
    (text) => [NUMERIC, text] as [number, string],
  ),
  [BOOL, "true"],
  [TIMESTAMPTZ, "-infinity"],
  ...["-", "=1", "+1", "-1", "@", "\tx", "a\rb", "a\nb", ",", '"', "\\", "\u0001"].map(
    (text) => [TEXT, text] as [number, string],
  ),
  // From a database in SQL_ASCII, or a session in another encoding: read as replacement characters.
  ...["caf\xe9", "\xe6\x97", "\xed\xa0\x80"].map(
    (text) => [TEXT, latin1(text)] as [number, Buffer],
  ),
];

/** The values of a row as they are sent: each one's length, -1 for a missing one, and its bytes. */
function sent(values: (Buffer | string | null)[]): Buffer {
  return Buffer.concat(
    values.flatMap((value) => {
      const length = Buffer.alloc(4);
      length.writeInt32BE(value === null ? -1 : Buffer.byteLength(value));
      return value === null ? [length] : [length, Buffer.from(value)];
    }),
  );
}

it("writes and counts what a server sends as the values read from it would be", () => {
  for (const [oid, value] of [...COPIED, ...READ]) {
    const kind = postgresCsv(oid);
    if (kind === undefined) throw new Error(`Nothing is said of type ${oid}`);
    const parse = postgresTypeParser(oid);
    const reads: string[] = [];
    const noted = (text: string) => {
      reads.push(text);
      return parse(text);
    };
    // Beside itself, so that what it holds meets the comma, and the row before and after it.
    const columns = Array(2).fill({ file: COLUMN, kind, parse: noted });
    const rows = new CsvRows(columns, new ByteMeter(undefined), 3);
    const row = sent([value, value]);
    // Not at the start of what arrived.
    const arrived = Buffer.concat([Buffer.from("D......"), row, Buffer.from("s")]);
    for (let n = 0; n < 3; n++) {
      expect(rows.takes(row.length)).toBe(true);
      rows.add(arrived, 7, row.length);
    }
    expect(rows.takes(row.length)).toBe(false);
    const read = value === null ? null : (parse(Buffer.from(value).toString()) as DriverValue);
    const said = `${oid} ${JSON.stringify(value)}`;
    expect(rows.end(), said).toEqual({
      text: csvRow([read, read], [COLUMN, COLUMN]).repeat(3),
      rows: 3,
      bytes: 3 * rowBytes([read, read]),
    });
    if (COPIED.some((each) => each[0] === oid && each[1] === value))
      expect(reads, said).toEqual([]);
  }
});

it("writes no more of a read than a batch holds", () => {
  const column = { file: COLUMN, kind: "text" as const, parse: postgresTypeParser(TEXT) };
  const rows = new CsvRows([column], new ByteMeter(undefined), 10_000);
  // Half of what every other row counts for, and of its text, is not in what is sent.
  const [plain, quotes] = ["x", '"'].map((text) => sent([text.repeat(5000)])) as [Buffer, Buffer];
  for (let n = 0; rows.takes(plain.length); n++) rows.add(n % 2 ? quotes : plain, 0, plain.length);
  const { text, bytes } = rows.end();
  expect(bytes).toBeGreaterThanOrEqual(BATCH_BYTES);
  expect(bytes).toBeLessThan(BATCH_BYTES + 10_010);
  expect(text.length).toBeLessThan(BATCH_BYTES + 10_010);
});

it("has room for a row that is written far longer than it is sent", () => {
  const wide = Array<number>(900).fill(FLOAT8);
  const columns = [TEXT, ...wide].map((oid) => ({
    file: COLUMN,
    kind: oid === TEXT ? ("text" as const) : ("number" as const),
    parse: postgresTypeParser(oid),
  }));
  const rows = new CsvRows(columns, new ByteMeter(undefined), 9);
  // As much as is held before it is made text, then the longest row.
  const before = ["x".repeat(4000), ...wide.map(() => null)];
  const longest = ["x".repeat(900), ...wide.map(() => "1e20")];
  const written = [...Array(6).fill(before), longest].map((values) => {
    const row = sent(values);
    expect(rows.takes(row.length)).toBe(true);
    rows.add(row, 0, row.length);
    return `${values.map((value: string | null) => value?.replace("1e20", `1${"0".repeat(20)}`) ?? "").join(",")}\r\n`;
  });
  expect(rows.end().text === written.join("")).toBe(true);
});
