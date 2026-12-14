import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DuckDBInstance } from "@duckdb/node-api";
import type { FileChoices } from "@novi/core";
import { afterAll, describe, expect, it } from "vitest";
import { previewFile, uploadedFiles } from "../src/index.ts";
import { loadFile } from "../src/synced/delimited.ts";
import { CopyHarness } from "./support/copy-harness.ts";
import { closeNetwork } from "./support/no-network.ts";

afterAll(closeNetwork());
const folder = await mkdtemp(join(tmpdir(), "novi-csv-"));
afterAll(() => rm(folder, { recursive: true, force: true }));
let n = 0;
async function preview(text: string | Buffer, choices: FileChoices = {}) {
  const file = join(folder, String(++n));
  await writeFile(file, text);
  const sample = await previewFile(
    { file, choices, maxBytes: 1024 * 1024, maxColumns: 2000, maxRows: 10 },
    new AbortController().signal,
    30000,
  );
  const harness = new CopyHarness({
    folder: await mkdtemp(join(folder, "copy-")),
    kind: uploadedFiles(),
    config: {},
    service: {
      fetch: async () => {
        throw Error("No network");
      },
      files: [{ name: 'test";--', inputs: [{ id: "one", reading: sample.reading }] }],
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
  it.each([",", ";", "\t", "|"])("quotes and nulls with %j", async (d) => {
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
  it("reads past the first thousand before accepting a type", async () => {
    const data = `n\n${"11\n".repeat(1100)}bad`;
    expect((await preview(data)).reading.columns[0]?.type).toBe("text");
    const p = await preview(data, { columns: [{ type: "integer", emptyInvalid: true }] });
    expect(p.problems[0]).toMatchObject({ count: 1, examples: ["bad"] });
    expect((await p.rows()).at(-1)).toEqual([null]);
  });
  it("a header only, a single row and a file with no header", async () => {
    expect(await (await preview("x,y")).rows()).toEqual([]);
    expect(await (await preview("TRUE\nyes\n1", { header: false })).rows()).toEqual([
      [true],
      [true],
      [true],
    ]);
    expect(await (await preview("1,2", { header: false })).rows()).toHaveLength(1);
  }, 30000);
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
  }, 30000);
  it("passes a single native vector at a time, keeping no row array of the file", async () => {
    const data = `x\n${"12345678\n".repeat(131072)}`;
    const file = join(folder, "many");
    await writeFile(file, data);
    const { reading } = await preview(data);
    let peak = 0,
      chunks = 0;
    const read = await loadFile(file, reading, [{ name: "x", type: "integer" }], (chunk) => {
      peak = Math.max(peak, chunk.rowCount);
      chunks++;
    });
    expect(read).toBe(131072);
    expect(chunks).toBeGreaterThanOrEqual(64);
    expect(peak).toBeLessThanOrEqual(2048);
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
  }, 60000);
});
