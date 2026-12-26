import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DuckDBInstance } from "@duckdb/node-api";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Connection, duckdbDriver, type IntrospectedTable } from "../src/index.ts";
import { contextFor } from "./support/languages.ts";
import { TEST_RUN } from "./support/run-id.ts";

// DuckDB's library decodes text with a decoder that drops a leading
// U+FEFF. Every path that reads text goes round it (`drivers/duckdb/text.ts`);
// these hold each of them, and fail where the library changes what it relies on.

const folder = mkdtempSync(join(tmpdir(), "novi-duckdb-text-"));
mkdirSync(join(folder, "data"));
const path = join(folder, "data", "names.duckdb");
const MARK = "﻿";

let connection: Connection;
beforeAll(async () => {
  const instance = await DuckDBInstance.create(path);
  const made = await instance.connect();
  await made.run(`
    CREATE TABLE codes ("code" VARCHAR PRIMARY KEY, "${MARK}code" VARCHAR);
    CREATE TABLE "${MARK}codes" (
      "${MARK}id" INTEGER PRIMARY KEY, code VARCHAR REFERENCES codes ("code"));
    COMMENT ON TABLE "${MARK}codes" IS '${MARK}Marked';
    INSERT INTO codes VALUES ('plain', 'marked');
    INSERT INTO "${MARK}codes" VALUES (1, 'plain');`);
  made.closeSync();
  instance.closeSync();
  connection = await duckdbDriver().connect(
    { path },
    contextFor("duckdb", { fileRoots: [join(folder, "data")] }),
  );
});
afterAll(async () => {
  await connection?.close();
  rmSync(folder, { recursive: true, force: true });
});

const read = async (text: string) => {
  const handle = await connection.run(
    { kind: "sql", text, params: [], kinds: [] },
    { runId: TEST_RUN, signal: new AbortController().signal, timeoutMs: 10_000 },
  );
  const rows: unknown[][] = [];
  for await (const batch of handle.batches) rows.push(...batch);
  return rows;
};

describe("a text's leading marks", () => {
  // Inline in DuckDB's own layout, and past the 12 bytes kept there.
  const CODES = ["GB", `${MARK}GB`, `${MARK}${MARK}GB`, `${MARK}${"long ".repeat(6)}`];
  it.each<[string, (value: string) => string, (value: string) => unknown]>([
    ["a list", (v) => `[${v}, NULL]`, (v) => [v, null]],
    ["a list of lists", (v) => `[[${v}]]`, (v) => [[v]]],
    ["an array", (v) => `[${v}, 'x']::VARCHAR[2]`, (v) => [v, "x"]],
    ["a struct", (v) => `{'code': ${v}, 'n': 1}`, (v) => ({ code: v, n: 1 })],
    ["a tuple", (v) => `row(${v}, 1)`, (v) => [v, 1]],
    ["a map", (v) => `MAP {${v}: ${v}}`, (v) => [{ key: v, value: v }]],
    ["a union", (v) => `union_value(code := ${v})`, (v) => ({ tag: "code", value: v })],
    ["a variant", (v) => `${v}::VARIANT`, (v) => v],
    [
      "a variant of a struct and a list",
      (v) => `{'code': ${v}, 'all': [${v}]}::VARIANT`,
      (v) => ({ code: v, all: [v] }),
    ],
    ["a list of variants", (v) => `[${v}::VARIANT]`, (v) => [v]],
  ])("are kept within %s", async (_, sql, expected) => {
    const rows = await read(
      `SELECT code, ${sql("code")} FROM (VALUES ${CODES.map((code) => `('${code}')`).join(", ")}) AS codes(code)`,
    );
    expect(rows.map(([code]) => code)).toEqual(CODES);
    expect(rows.map(([, value]) => JSON.parse(String(value)))).toEqual(CODES.map(expected));
  });

  it("are kept in the names and notes of a listing, so a table is asked for by its own", async () => {
    const tables: IntrospectedTable[] = [];
    for await (const page of connection.introspect()) tables.push(...page);
    const found = new Map(tables.map((table) => [table.name, table]));
    expect([...found.keys()].sort()).toEqual(["codes", `${MARK}codes`]);
    expect(found.get("codes")?.columns.map((column) => column.name)).toEqual([
      "code",
      `${MARK}code`,
    ]);
    const marked = found.get(`${MARK}codes`);
    expect(marked?.description).toBe(`${MARK}Marked`);
    expect(marked?.columns[0]).toMatchObject({ name: `${MARK}id`, primaryKey: true });
    expect(marked?.foreignKeys).toMatchObject([
      { column: "code", references: { table: "codes", column: "code" } },
    ]);
    expect(await read(`SELECT "${MARK}code" FROM codes`)).toEqual([["marked"]]);
  });
});
