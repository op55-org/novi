import type { DriverValue } from "@novi/connectors";
import { type BaseType, EXCEL_LIMITS } from "@novi/core";
import { describe, expect, it } from "vitest";
import { requireSheet, type SheetColumn, sheet, sheetName } from "../src/pipeline/spreadsheet.ts";
import { type Cell, dayOf, readWorkbook } from "./support/workbook.ts";

/**
 * An Excel file, read back as a spreadsheet reads it: what each value a
 * driver can hand over is in its cell, and what Excel refuses in a file.
 */

const ZONES = { timeZone: "Europe/Zagreb", sourceTimeZone: "UTC" };

/** A column as a statement without a decoding gives it. */
const column = (baseType: BaseType, displayName: string = baseType): SheetColumn => ({
  displayName,
  baseType,
  time: baseType === "date" ? "date" : baseType === "datetime" ? "auto" : null,
});

async function written(
  columns: SheetColumn[],
  rows: DriverValue[][],
  name = "Orders",
): Promise<ReturnType<typeof readWorkbook>> {
  requireSheet(columns);
  const file = sheet({ columns, name, ...ZONES });
  const bytes = [file.head()];
  // A part at a time, as a download writes them.
  for (const row of rows) {
    for await (const piece of file.pieces(file.row(row) ?? "", false)) bytes.push(piece);
  }
  for await (const piece of file.pieces("", true)) bytes.push(piece);
  return readWorkbook(Buffer.concat(bytes));
}

/** The cell a value of a column of `baseType` is written as. */
async function cellOf(baseType: BaseType, value: DriverValue): Promise<Cell | null> {
  const { rows } = await written([column(baseType)], [[value]]);
  return rows[0]?.[0] ?? null;
}

describe("a value in an Excel file", () => {
  it.each<[BaseType, DriverValue, number]>([
    ["integer", 42, 42],
    ["integer", "-42", -42],
    ["integer", 12n, 12],
    ["decimal", "12.50", 12.5],
    ["decimal", ".5", 0.5],
    ["decimal", "0.100000000000000000", 0.1],
    ["decimal", "0.000000123456789012345", 1.23456789012345e-7],
    ["decimal", "1234567890.12345", 1234567890.12345],
    // The source holds a double: its digits are its own.
    ["float", 0.1 + 0.2, 0.30000000000000004],
    ["float", "0.30000000000000004", 0.30000000000000004],
    ["float", 1.5e300, 1.5e300],
    ["decimal", "0.00", 0],
    ["float", "0e-400", 0],
  ])("%s %s is the number %s", async (type, value, number) => {
    expect(await cellOf(type, value)).toEqual({ type: "number", value: number });
  });

  it("a whole number of 12 to 15 digits is shown in full, without an exponent", async () => {
    for (const value of [123456789012, "123456789012345", 123456789012345n]) {
      expect(await cellOf("integer", value)).toEqual({
        type: "number",
        value: Number(value),
        format: "0",
      });
    }
  });

  it.each<[BaseType, DriverValue]>([
    // Excel keeps 15 digits.
    ["integer", "9007199254740993"],
    ["integer", 1234567890123456n],
    ["integer", 1234567890123456],
    ["decimal", "0.1234567890123456"],
    ["decimal", "1234567890123.456789"],
    ["decimal", "1e400"],
    // Too near zero for a double, which would read them as it.
    ["decimal", "1e-400"],
    ["decimal", "-1.2e-400"],
    ["decimal", "0.5e-400"],
    ["float", "1e-400"],
    // A code, not a number.
    ["integer", "007"],
    ["string", "007"],
    ["string", "1-2"],
    ["string", "TRUE"],
    ["string", "=1+1"],
    ["string", "+x"],
    ["string", "1e5"],
    ["string", "  kept  "],
    ["string", "two\nlines"],
    ["string", `<a href="x">&amp;</a>`],
    ["string", "日本 👩‍👩‍👧"],
    // What XML refuses, and text that looks like its escape.
    ["string", "a\u0001b\r\nc\ud800d\uffff"],
    ["string", "_x0041_"],
    ["string", "_x005F_x0041_x0042_"],
    ["string", "_x0041\u0001"],
    // More than a time of day to the millisecond, or none.
    ["time", "10:15:00.123456"],
    ["time", "10:15:00+02"],
    ["time", "24:00:00"],
    ["time", "-12:30:00"],
    ["json", `{"a":1}`],
    ["float", "NaN"],
    ["date", "infinity"],
    ["boolean", "maybe"],
  ])("%s %s is that text", async (type, value) => {
    expect(await cellOf(type, value)).toEqual({ type: "text", value: String(value), format: "@" });
  });

  it("a text longer than 255 characters has no format of its own, and stays text", async () => {
    const value = `0.${"0".repeat(330)}1`;
    expect(await cellOf("decimal", value)).toEqual({ type: "text", value });
  });

  it("a double no number of Excel's reaches is text", async () => {
    expect(await cellOf("float", Number.MAX_VALUE)).toMatchObject({ type: "text" });
    expect(await cellOf("float", 5e-324)).toMatchObject({ type: "text", value: "5e-324" });
    expect(await cellOf("float", Number.NaN)).toMatchObject({ type: "text", value: "NaN" });
  });

  it("yes and no are booleans, however the source holds them", async () => {
    for (const [value, yes] of [
      [true, true],
      [0, false],
      ["t", true],
    ] as const) {
      expect(await cellOf("boolean", value)).toEqual({ type: "boolean", value: yes });
    }
  });

  it("nothing is no cell, and an empty text is a text", async () => {
    const { rows } = await written(
      [column("string", "a"), column("string", "b"), column("string", "c")],
      [[null, "", null]],
    );
    expect(rows).toEqual([[null, { type: "text", value: "", format: "@" }]]);
  });

  const DAY = "yyyy\\-mm\\-dd";
  const TIME = `${DAY}\\ hh:mm:ss`;

  it.each<[string, DriverValue, SheetColumn["time"], string, string]>([
    ["a day", "2024-02-29", "date", "2024-02-29T00:00:00.000", DAY],
    ["a day as its epoch", Date.UTC(2024, 1, 29), "date", "2024-02-29T00:00:00.000", DAY],
    ["the first day", "1900-03-01", "date", "1900-03-01T00:00:00.000", DAY],
    ["the last day", "9999-12-31", "date", "9999-12-31T00:00:00.000", DAY],
    ["an instant in summer", "2024-07-01T10:00:00Z", "instant", "2024-07-01T12:00:00.000", TIME],
    [
      "an instant in winter",
      Date.UTC(2024, 0, 1, 23, 30),
      "instant",
      "2024-01-02T00:30:00.000",
      TIME,
    ],
    [
      "an instant of an offset",
      "2024-01-01 10:00:00+05:30",
      "auto",
      "2024-01-01T05:30:00.000",
      TIME,
    ],
    // As on screen: the source's clock is another than the report's.
    [
      "a time without a zone",
      "2024-01-01 10:00:00",
      "source-local",
      "2024-01-01T11:00:00.000",
      TIME,
    ],
    ["a bucket", "2024-01-01 10:00:00", "report-local", "2024-01-01T10:00:00.000", TIME],
    [
      "a time finer than Excel's",
      "2024-01-01 10:00:00.123999",
      "report-local",
      "2024-01-01T10:00:00.123",
      `${TIME}.000`,
    ],
  ])("%s is a date that shows it", async (_, value, time, shown, format) => {
    const { rows } = await written([{ displayName: "at", baseType: "datetime", time }], [[value]]);
    const cell = rows[0]?.[0];
    expect(cell).toMatchObject({ type: "number", format });
    expect(dayOf(cell?.value)).toBe(shown);
  });

  it.each([
    ["00:00:00", 0, "hh:mm:ss"],
    ["10:15", 36_900_000, "hh:mm:ss"],
    ["10:15:30.000000", 36_930_000, "hh:mm:ss"],
    ["23:59:59.999", 86_399_999, "hh:mm:ss.000"],
    ["10:15:00.1", 36_900_100, "hh:mm:ss.000"],
  ])("a time of day %s is a fraction of a day", async (value, clock, format) => {
    const cell = await cellOf("time", value);
    expect(cell).toMatchObject({ type: "number", format });
    expect(Math.round(Number(cell?.value) * 86_400_000)).toBe(clock);
    expect(Number(cell?.value)).toBeLessThan(1);
  });

  it("a day or a time Excel's calendar has not is text, as a CSV has it", async () => {
    for (const value of ["1900-02-28", "0044-03-15", "10000-01-01"]) {
      expect(await cellOf("date", value)).toMatchObject({ type: "text", value });
    }
    expect(await cellOf("datetime", Date.UTC(1899, 0, 1))).toMatchObject({
      type: "text",
      value: "1899-01-01T00:00:00.000Z",
    });
  });

  it("a text as long as a cell holds is whole, and a longer one is not written", async () => {
    const most = "a".repeat(EXCEL_LIMITS.characters);
    expect((await cellOf("string", most))?.value).toBe(most);
    const file = sheet({ columns: [column("string")], name: "Long", ...ZONES });
    expect(file.row([`${most}a`])).toBeNull();
    file.close();
  });
});

it("a cell and a heading hold 253 line feeds, and no more", async () => {
  const most = `a${"\n".repeat(EXCEL_LIMITS.lineFeeds)}b`;
  const more = `a${"\n".repeat(EXCEL_LIMITS.lineFeeds + 1)}b`;
  const read = await written([column("string", most)], [[most]]);
  expect(read.header).toEqual([most]);
  expect(read.rows[0]?.[0]?.value).toBe(most);
  const file = sheet({ columns: [column("string")], name: "Lines", ...ZONES });
  expect(file.row([more])).toBeNull();
  file.close();
  expect(() => requireSheet([column("string", more)])).toThrow("Download the answer as CSV.");
});

describe("an Excel file", () => {
  it("has a header that stays in view, its names as in a CSV", async () => {
    const read = await written(
      [column("integer", "x"), column("integer", "x"), column("integer", "=x_2")],
      [[1, 2, 3]],
    );
    expect(read).toMatchObject({ header: ["x", "x_2", "=x_2"], frozen: 1 });
  });

  it("without rows is whole", async () => {
    expect(await written([column("string", "Name")], [])).toMatchObject({
      header: ["Name"],
      rows: [],
    });
  });

  it("has columns as wide as the header and the first rows, within bounds", async () => {
    const { widths } = await written(
      [
        column("string", "id"),
        column("string", "A longer name"),
        column("string", "c"),
        column("string", "d"),
      ],
      [["1", "x", "twelve chars", "a".repeat(500)]],
    );
    expect(widths).toEqual([9, 15, 14, 60]);
  });

  it("writes each row once where they come in many parts, past the sample", async () => {
    const rows = Array.from({ length: 2_000 }, (_, index) => [index, `row ${index}`.repeat(10)]);
    const read = await written([column("integer", "n"), column("string", "t")], rows);
    expect(read.rows.map((row) => row.map((cell) => cell?.value))).toEqual(rows);
  });

  it("is refused for more columns than a sheet has, or a name longer than a cell", async () => {
    const many = Array.from({ length: EXCEL_LIMITS.columns }, (_, index) =>
      column("integer", `c${index}`),
    );
    const { header } = await written(many, [many.map(() => 1)]);
    expect(header).toHaveLength(EXCEL_LIMITS.columns);
    expect(() => requireSheet([...many, column("integer", "more")])).toThrow(
      "An Excel file holds at most 16,384 columns, and this answer has 16,385. Download it as CSV.",
    );
    expect(() =>
      requireSheet([column("integer", "n".repeat(EXCEL_LIMITS.characters + 1))]),
    ).toThrow("Download the answer as CSV.");
  });

  it.each([
    ["Orders by status", "Orders by status"],
    ["Q1/Q2: [what?] *now*", "Q1 Q2 what now"],
    ["A name that is longer than a sheet's may be", "A name that is longer than a sh"],
    [`${"a".repeat(30)}👍`, "a".repeat(30)],
    ["'quoted'", "quoted"],
    ["History", "History 1"],
    ["???", "Rows"],
    [`R&D "x" <y>`, `R&D "x" <y>`],
  ])("names its sheet after %s", async (name, expected) => {
    expect(sheetName(name)).toBe(expected);
    expect((await written([column("integer")], [], name)).sheet).toBe(expected);
  });
});
