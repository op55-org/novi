import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type DuckDBDataChunk, DuckDBInstance } from "@duckdb/node-api";
import { type FileChoices, fileProblem } from "@novi/core";
import { afterAll, describe, expect, it, vi } from "vitest";
import { previewFile, uploadedFiles } from "../src/index.ts";
import { factsOf, loadFile, sampleFile, sealed } from "../src/synced/delimited.ts";
import { CopyHarness } from "./support/copy-harness.ts";
import { closeNetwork } from "./support/no-network.ts";

// Its many copies are written and read within this process (`support/hosts-within.ts`).
vi.mock("node:child_process", async (original) =>
  (await import("./support/hosts-within.ts")).withHostsWithin(await original()),
);

/** The statements that read a whole file to count or to compare what is in it. */
const passes = vi.hoisted(() => ({ made: 0 }));
vi.mock("../src/drivers/duckdb/text.ts", async (original) => {
  const text = await original<typeof import("../src/drivers/duckdb/text.ts")>();
  const jsonRows: typeof text.jsonRows = (db, sql, ...rest) => {
    if (/count\(\*\)/.test(sql)) passes.made++;
    return text.jsonRows(db, sql, ...rest);
  };
  return { ...text, jsonRows };
});

afterAll(closeNetwork());
const folder = await mkdtemp(join(tmpdir(), "novi-csv-"));
afterAll(() => rm(folder, { recursive: true, force: true }));
/** Longer than any busy machine takes: no test here is of the time a preview may take. */
const AMPLE_MS = 600_000;
let n = 0;
const engineVersion = await (async () => {
  const db = await (await DuckDBInstance.create()).connect();
  return (await db.runAndReadAll("select version()")).getRowsJson()[0]?.[0];
})();
async function preview(text: string | Buffer, choices: FileChoices = {}, columnOrder?: string[]) {
  const file = join(folder, String(++n));
  await writeFile(file, text);
  const sample = await previewFile(
    { file, choices, maxBytes: 1024 * 1024, maxColumns: 2000, maxRows: 10 },
    new AbortController().signal,
    AMPLE_MS,
  );
  const harness = new CopyHarness({
    folder: await mkdtemp(join(folder, "copy-")),
    kind: uploadedFiles(),
    config: {},
    service: {
      fetch: async () => {
        throw Error("No network");
      },
      files: [{ name: 'test";--', columnOrder, inputs: [{ id: "one", reading: sample.reading }] }],
    },
  });
  harness.files = { one: file };
  return {
    ...sample,
    harness,
    async rows() {
      expect(await harness.pass()).toMatchObject({ finished: true, rows: sample.reading.rows });
      return harness.query('select * from "test"";--"');
    },
  };
}
describe("an immutable delimited input", () => {
  it("declares the table in its retained order and reads each kept value by file position", async () => {
    const sample = await preview(
      "city,unused,qty\nBath,UK,9",
      { header: true, columns: [{}, { omit: true }] },
      ["qty", "city"],
    );
    expect(sample.reading.columns.map((c) => c.name)).toEqual(["city", "unused", "qty"]);
    expect((await sample.rows())[0]?.map(String)).toEqual(["9", "Bath"]);
  });
  it.each([["city"], ["city", "city"], ["city", "other"]])(
    "refuses an order that loses or repeats a column (%s, %s)",
    async (...order) => {
      const sample = await preview("city,qty\nBath,9", { header: true }, order);
      await expect(sample.rows()).rejects.toThrow(/column order/);
    },
  );
  it.each([",", "\t"])("quotes and nulls with %j", async (d) => {
    const row = `"x${d}""y\nz"${d}${d}""${d}  =1+1 `;
    const p = await preview(`\ufeffa${d}b${d}c${d}d\r\n${row}\r\n${row}`);
    expect(p.values[0]).toEqual([`x${d}"y\nz`, null, "", "  =1+1 "]);
    expect(await p.rows()).toEqual(p.values);
  });
  it("keeps every digit and dates and times have one reading", async () => {
    const p = await preview(
      "id,n,x,d,e,f,g,h,i,j\n00123,1234567890123456789,12345678901234567890.1234567890,2026-01-01,31/01/2026,01/31/2026,1/2/2026,2026-01-01 12:00,2026-01-01T12:00Z,yes",
    );
    expect(p.reading.columns.map((c) => c.type)).toEqual([
      "text",
      "integer",
      "text",
      "date",
      "day-first",
      "month-first",
      "text",
      "local",
      "instant",
      "boolean",
    ]);
    expect(p.problems[6]?.ambiguous).toBe(true);
    const rows = await p.rows();
    expect(rows[0]?.slice(0, 3).map(String)).toEqual(p.values[0]?.slice(0, 3));
  });
  it("shows a text's leading marks as they will be stored, whatever the number", async () => {
    const codes = ["GB", "\ufeffGB", "\ufeff\ufeffGB"];
    const p = await preview(`id,code\n${codes.map((code, i) => `${i},${code}`).join("\n")}`);
    expect(p.values.map(([, code]) => code)).toEqual(codes);
    expect((await p.rows()).map(([, code]) => code)).toEqual(codes);
  });
  it("reads past the first thousand before accepting a type", async () => {
    const data = `n\n${"11\n".repeat(1100)}bad`;
    expect((await preview(data)).reading.columns[0]?.type).toBe("text");
    const p = await preview(data, { columns: [{ type: "integer", emptyInvalid: true }] });
    expect(p.problems[0]).toMatchObject({ count: 1, examples: ["bad"] });
    expect((await p.rows()).at(-1)).toEqual([null]);
  });
  it("finds every column's type in one pass, and counts misfits only where there are some", async () => {
    const read = async (columns: FileChoices["columns"]) => {
      passes.made = 0;
      const { problems } = await preview("a,b,c\n1,x,1.5\n2,,2.25", { header: true, columns });
      return { passes: passes.made, misfits: problems.map((p) => p.count) };
    };
    expect(await read([])).toEqual({ passes: 1, misfits: [0, 0, 0] });
    expect(await read([{ type: "decimal" }, { type: "text" }, { type: "decimal" }])).toEqual({
      passes: 1,
      misfits: [0, 0, 0],
    });
    expect(await read([{ type: "decimal" }, { type: "date" }, { type: "integer" }])).toEqual({
      passes: 2,
      misfits: [0, 1, 2],
    });
  });
  it("reads a file whole once, and again only for another header, other bytes, or facts not its own", async () => {
    const file = join(folder, "kept");
    const facts = `${file}.facts`;
    await writeFile(file, "a,b,c\n1,x,1.5\n2,secret,2.25");
    const look = async (choices: FileChoices) => {
      const options = { file, choices, maxBytes: 1024 * 1024, maxColumns: 2000, maxRows: 10 };
      const { signal } = new AbortController();
      const whole = await previewFile(options, signal, AMPLE_MS);
      passes.made = 0;
      expect(await previewFile({ ...options, facts }, signal, AMPLE_MS)).toEqual(whole);
      return passes.made;
    };
    const renamed = { header: true, columns: [{ name: "n" }, { omit: true }] };
    const misfit = { header: true, columns: [{ name: "n" }, { type: "date" as const }] };
    expect(await look({})).toBe(1);
    const kept = await readFile(facts, "utf8");
    expect(kept).toMatch(/^[0-9a-f]{64}\n\{"version":1,"rows":2,"columns":\[\[[\d,[\]]+\]\]\}$/);
    expect(await look(renamed)).toBe(0);
    // Only the values that do not fit are counted.
    expect(await look(misfit)).toBe(1);
    expect(await look({})).toBe(0);
    expect(await look({ header: false })).toBe(1);
    expect(await look({ header: false, columns: [{ omit: true }] })).toBe(0);
    expect(await look(renamed)).toBe(1);
    await writeFile(facts, kept.replace('"rows":2', '"rows":3'));
    expect(await look(renamed)).toBe(1);
    // The same size and time of writing: only the time of change tells the two apart.
    await utimes(file, 1_700_000_000, 1_700_000_000);
    expect(await look(renamed)).toBe(1);
    await writeFile(file, "a,b,c\n1,x,1.5\nx,secret,2.25");
    await utimes(file, 1_700_000_000, 1_700_000_000);
    expect(await look(renamed)).toBe(1);
    // Facts found by other rules are for something else: the rules' own text says which.
    const of = await factsOf(file, ",", true, engineVersion);
    expect(of).toContain("function recordWidth(");
    expect(of).toContain("function findFacts(");
    // A draft goes on where nothing can be written beside its file.
    await rm(facts);
    await mkdir(facts);
    expect(await look(renamed)).toBe(1);
  });
  it.each([
    ["another version", { version: 2 }],
    ["more rows than the file has bytes", { rows: 28 }],
    ["part of a row", { rows: 1.5 }],
    ["a number that is not exact", { rows: 2 ** 53 }],
    ["a column too few", { columns: [[1, 0, 1]] }],
    ["a column too many", { columns: Array(3).fill([1, 0, 1]) }],
    ["no columns", { columns: null }],
    ["a kind there is not", { columns: Array(2).fill([512, 0, 1]) }],
    ["a scale below none", { columns: Array(2).fill([1, -1, 1]) }],
    ["a number in words", { columns: Array(2).fill([1, 0, "1"]) }],
    ["a number missing", { columns: Array(2).fill([1, 0]) }],
    ["something else besides", { note: "" }],
    ["nothing readable", null],
  ])("reads the file as if there were no facts when they hold %s", async (_, wrong) => {
    const file = join(folder, String(++n));
    const facts = `${file}.facts`;
    await writeFile(file, "a,b\n1,2\n3,4\n5,6");
    const options = { file, maxBytes: 1024 * 1024, maxColumns: 2000, maxRows: 10 };
    const look = async () => {
      passes.made = 0;
      const { reading } = await sampleFile({ ...options, facts, choices: { header: true } });
      return { passes: passes.made, rows: reading.rows, columns: reading.columns.length };
    };
    const forge = async (changes: object | null) => {
      const right = { version: 1, rows: 3, columns: Array(2).fill([1, 0, 1]) };
      const of = await factsOf(file, ",", true, engineVersion);
      await writeFile(facts, sealed(of, changes ? JSON.stringify({ ...right, ...changes }) : "{"));
    };
    await forge({});
    expect(await look()).toEqual({ passes: 0, rows: 3, columns: 2 });
    await forge(wrong);
    expect(await look()).toEqual({ passes: 1, rows: 3, columns: 2 });
  });
  it.each([
    ["-0.123456789012345", "decimal", 15],
    ["+1.12345678901234", "decimal", 14],
    ["+1.123456789012345", "text", 0],
    ["-12345678901234.5", "decimal", 1],
    ["123456789012345.6", "text", 0],
    ["+0", "integer", 0],
    ["-00.5", "text", 0],
    ["1234567890", "integer", 0],
    ["FALSE", "boolean", 0],
  ])("reads %s as %s", async (value, type, scale) => {
    expect((await preview(`n\n${value}`, { header: true })).reading.columns[0]).toMatchObject({
      type,
      scale,
    });
  });
  it("a header only, a single row and a file with no header", async () => {
    expect(await (await preview("x,y")).rows()).toEqual([]);
    expect(await (await preview("TRUE\nyes\n1", { header: false })).rows()).toEqual([
      [true],
      [true],
      [true],
    ]);
    expect(await (await preview("1,2", { header: false })).rows()).toHaveLength(1);
  });
  it("names are never instructions", async () => {
    const p = await preview(
      `"read_csv('/etc/passwd')","a;--""","a\nb",,A,A,${"a".repeat(10000)}\n=1+1,b,c,d,e,f,g`,
      { header: true },
    );
    expect(p.reading.columns.map((c) => c.name).slice(0, 6)).toEqual([
      "read_csv('/etc/passwd')",
      'a;--"',
      "a_b",
      "Column 4",
      "A",
      "A (2)",
    ]);
    expect(p.reading.columns.at(-1)?.name.length).toBeLessThanOrEqual(63);
    expect(await p.rows()).toEqual(p.values);
  });
  it.each([
    Buffer.from([97, 10, 98, 255, 99]),
    "x\n\0",
    "PK\x03\x04",
    Buffer.from("x\ny", "utf16le"),
  ])("refuses bad input %j", async (text) => {
    await expect(preview(text)).rejects.toThrow(/UTF-8|line 3/);
  });
  it("says where a short row starts and refuses a row longer than the reader allows", async () => {
    await expect(preview("a,b\n1,2\n3")).rejects.toThrow("line 3");
    await expect(preview("x".repeat(3 * 1024 ** 2))).rejects.toThrow(/2 MB|UTF-8/);
  });
  it("accepts text headers with the printable signatures of other formats", async () => {
    const p = await preview("PAR1,xx,DUCK\n1,2,3", { header: true });
    expect(p.reading.columns.map((c) => c.name)).toEqual(["PAR1", "xx", "DUCK"]);
    expect((await p.rows())[0]?.map(String)).toEqual(["1", "2", "3"]);
  });
  it("refuses real databases, parquet and an empty zip regardless of their names", async () => {
    const file = join(folder, "database");
    const parquet = join(folder, "parquet");
    const db = await DuckDBInstance.create(file);
    const connection = await db.connect();
    try {
      await connection.run("create table cities as select 1 as id");
      await connection.run("copy cities to $1 (format parquet)", [parquet]);
    } finally {
      connection.closeSync();
      db.closeSync();
    }
    for (const bytes of [
      await readFile(file),
      await readFile(parquet),
      Buffer.from("PK\x05\x06" + "\x00".repeat(18)),
    ])
      await expect(preview(bytes)).rejects.toThrow("UTF-8");
  });
  it("passes a single native vector at a time, keeping no row array of the file", async () => {
    const data = `x\n${"12345678\n".repeat(131072)}`;
    const file = join(folder, "many");
    await writeFile(file, data);
    const { reading } = await preview(data);
    let peak = 0;
    const chunks: DuckDBDataChunk[] = [];
    const read = await loadFile(file, reading, [{ name: "x", type: "integer" }], true, (chunk) => {
      peak = Math.max(peak, chunk.rowCount);
      // The library would hold each until V8 collects it: the whole file.
      expect(chunks.every((before) => before.rowCount === 0)).toBe(true);
      chunks.push(chunk);
    });
    expect(read).toBe(131072);
    expect(chunks.length).toBeGreaterThanOrEqual(64);
    expect(peak).toBeLessThanOrEqual(2048);
  });
  it("frees a vector that could not be written", async () => {
    const file = join(folder, "refused");
    await writeFile(file, "x\n1\n");
    const { reading } = await preview("x\n1\n");
    let given: DuckDBDataChunk | undefined;
    const load = loadFile(file, reading, [{ name: "x", type: "integer" }], true, (chunk) => {
      given = chunk;
      throw new Error("not written");
    });
    await expect(load).rejects.toThrow();
    expect(given?.rowCount).toBe(0);
  });
  it("refuses an explicit decimal that would lose digits in a question", async () => {
    const p = await preview("price\n12345678901234567890.1234567890", {
      columns: [{ type: "decimal" }],
    });
    expect(p.problems[0]?.count).toBe(1);
  });
  it("the width limit", async () => {
    const line = (n: number) => Array.from({ length: n }, (_, i) => "a" + i).join(",");
    await expect(preview(line(2001))).rejects.toThrow("2,000");
    const p = await preview(line(2000) + "\n" + line(2000));
    expect((await p.rows())[0]).toHaveLength(2000);
  });
});

describe("one grammar from preview to copy", () => {
  it.each([
    ["integer", "9223372036854775807", ["9223372036854775808", "1.0", " 1"]],
    ["decimal", "12.50", ["1e5", "12.", "1234567890123456.1"]],
    ["boolean", "YES", ["true ", "Y", "2"]],
    ["date", "2024-02-29", ["0000-02-29", "2026-02-29", "2026-4-03"]],
    ["day-first", "31/1/2026", ["31/01/26", "1/1/0000", "29/2/2025", " 01/02/2024"]],
    ["month-first", "1/31/2026", ["01/31/26", "1/1/0000", "2/29/2025", "01/02/2024 "]],
    [
      "local",
      "2024-02-29 23:59:59.999999999",
      [
        "2026-12-31 24:00",
        "2026-02-29T00:00",
        "0000-01-01 01:00",
        "2026-02-04 00:60",
        "2026-03-01 12:12:60",
      ],
    ],
    [
      "instant",
      "2024-02-29T12:00+14:59",
      [
        "2026-01-01T00:00+15:00",
        "2026-01-01 24:00Z",
        "2026-01-01T12:00-1360",
        "0000-12-31 00:00Z",
        "2025-02-29 01:00+14",
      ],
    ],
  ] as const)(
    "checks %s beyond the sample, even for an explicit choice",
    async (type, valid, invalid) => {
      const input = (values: readonly string[]) =>
        ["value", ...Array(13).fill(valid), ...values].join("\n");
      const good = await preview(input([valid]), { header: true });
      expect(good.reading.columns[0]?.type).toBe(type);
      const mixed = await preview(input(invalid), { header: true });
      expect(mixed.reading.columns[0]?.type).toBe("text");
      expect((await mixed.rows()).slice(13).flat()).toEqual(invalid);
      const chosen = await preview(input(invalid), {
        header: true,
        columns: [{ type, emptyInvalid: true }],
      });
      expect(chosen.problems[0]?.count).toBe(invalid.length);
      const rows = await chosen.rows();
      expect(rows[12]?.[0]).not.toBeNull();
      expect(rows.slice(13).flat()).toEqual(invalid.map(() => null));
    },
    30000,
  );
  it.each([
    ['a,b\n1,2\n"first\nsecond ""open', /quote.*line 3/i],
    ['a,b\r1,2\r"unfinished', /quote.*line 3/i],
    ['a,b\n1,2\n"unfinished\n', /quote.*line 3/i],
    ['a;b\r\n"first\nsecond";2\r\n3;"unfinished\nmore', /quote.*line 4/i],
    ["a,b\n1,2\n3,4,5", /line 3.*too many/i],
    ['a|b\n"one\ntwo"|2\n3', /line 4.*too few/i],
    ["a,b\n1,2\n3", /line 3.*too few/i],
    ["a,b\n" + "1,2\n".repeat(3000) + '3,"open', /quote.*line 3002/i],
  ] as const)("points at the physical line of error %#", async (file, message) => {
    await expect(preview(file)).rejects.toThrow(message);
  });
  it("only blames the row size when the reader's 2 MB bound is exceeded", async () => {
    await expect(preview("a,b\n1," + "x".repeat(2 * 1024 ** 2))).rejects.toThrow("2 MB");
  });
});

describe("a file that holds no record", () => {
  it.each([["\r"], ["\n"], ["\r\n\r\n"], ["\n\n\r\n\r"]])(
    "is refused as an empty file is, with or without a heading asked for %#",
    async (text) => {
      const words = fileProblem("rows.csv", 0, 1);
      expect(words).toBe("This file is empty. Choose a file with rows to read.");
      for (const header of [undefined, true, false]) {
        const refusal = preview(text, header === undefined ? {} : { header });
        await expect(refusal).rejects.toMatchObject({ code: "invalid-request", message: words });
      }
    },
  );

  it("reads a file whose only record is blanks as one row", async () => {
    const sample = await preview(" \n", { header: false });
    expect(sample.reading.rows).toBe(1);
  });
});

describe("record boundaries shared with the copy", () => {
  it.each([
    ["id,city\n1,North\n\n2,South,22", true, /line 4.*too many/],
    ["id,city\n1,North\n\n2", true, /line 4.*too few/],
    ['id,city\n1,North\n\n2,"South', true, /quote.*line 4/],
    ["\nid,city\n1,North\n2,South,22", true, /line 4.*too many/],
    ["1,North,special\n2,South\n3,West\n4,East", false, /line 1.*too many/],
    ["1\n2,South\n3,West", false, /line 1.*too few/],
    ["1,North\n2,South,West", false, /^((?!line).)*$/],
    ['id,city\n1,North\n2,South,""', true, /line 3.*too many/],
    ["id,city\r1,North\r2,South,22", true, /line 3.*too many/],
    ["id,city\r\n1,North\r2,South,22\n", true, /^((?!line).)*$/],
    ["id,city\n1,North\n2,South\n\n3", true, /line 5.*too few/],
    ["id,city\n\n\n1,North\n2,South,22", true, /line 5.*too many/],
    ['id,city\r\n\r\n1,"A\r\n""B"""\r\n2,South,,', true, /line 5.*too many/],
    ["id\n1,2\n3,4", true, /line 2.*too many fields\. Give each row 1 field and/],
    ["id,city\n1", true, /line 2.*too few fields\. Give each row 2 fields and/],
  ] as const)("identifies only the malformed record %#", async (text, header, message) => {
    await expect(preview(text, { header })).rejects.toThrow(message);
  });
  it.each([
    [
      "id,city\n1,North\n2,South,",
      [
        [1, "North"],
        [2, "South"],
      ],
    ],
    [
      "\nid,city\n1,North\n\n2,South",
      [
        [1, "North"],
        [2, "South"],
      ],
    ],
    [
      "id,city\n1,North,\n2,South,",
      [
        [1, "North"],
        [2, "South"],
      ],
    ],
    [
      'id,city\n1,North\n2,"South" "West"',
      [
        [1, "North"],
        [2, "South West"],
      ],
    ],
    ["id\n1\n\n2", [[1], [2]]],
  ] as const)(
    "uses the same width and skips blank lines in the copy %#",
    async (text, expected) => {
      const result = await preview(text, { header: true });
      expect((await result.rows()).map((row) => row.map(String))).toEqual(
        expected.map((row) => row.map(String)),
      );
    },
  );
});
