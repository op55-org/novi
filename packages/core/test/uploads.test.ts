import { describe, expect, it } from "vitest";
import { fileChoicesSchema, fileProblem, fileReadingSchema, uploadRoutes } from "../src/index.ts";

describe("file readings", () => {
  it("does not accept SQL fragments as reader options, unsupported versions or hidden characters in names", () => {
    for (const edit of [
      { name: "a\0" },
      { name: "a\nb" },
      { type: "varchar) from secrets --" },
      { format: "%s" },
      { name: "x".repeat(10000) },
    ])
      expect(fileChoicesSchema.safeParse({ columns: [edit] }).success).toBe(false);
    const reading = {
      version: 1,
      columns: [{ name: "a", type: "decimal", scale: 2, omit: false, emptyInvalid: false }],
      delimiter: ",",
      rows: 1,
      header: true,
    };
    expect(fileReadingSchema.safeParse(reading).success).toBe(true);
    for (const bad of [
      { version: 2 },
      { delimiter: "';--" },
      { columns: [{ ...reading.columns[0], scale: "1);--" }] },
    ])
      expect(fileReadingSchema.safeParse({ ...reading, ...bad }).success).toBe(false);
    expect(
      uploadRoutes.confirm.body?.safeParse({
        name: "bad\0",
        token: "00000000-0000-7000-8000-000000000000",
      }).success,
    ).toBe(false);
  });
  it("checks workbook suffixes and the operator's exact limit", () => {
    for (const suffix of ["XLSX", "ods", "xls"])
      expect(fileProblem(`Data.${suffix}`, 1, 2)).toContain("Save the sheet as CSV");
    expect(fileProblem("rows.csv", 2, 2)).toBeNull();
    expect(fileProblem("rows.csv", 3, 2)).toContain("2 bytes");
  });
});
