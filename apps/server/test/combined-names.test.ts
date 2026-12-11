import { call, col, type Join, runRoutes, type StructuredQuery } from "@novi/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildCombinedWorld, type CombinedWorld, rowsOf } from "./support/combined-world.ts";
import { runResult } from "./support/sample-world.ts";

/**
 * Tables and columns whose names are hostile to SQL text, read as the
 * joined inputs of another data source: names with quotes, an apostrophe,
 * backslashes, semicolons, a newline, and a backtick, and names the
 * combining step gives its own tables and columns (`i1`, `c0`, `c1`). The
 * answer is the same question's with every table in one source, value for
 * value, under the same names.
 */

const q = (name: string) => `"${name.replaceAll('"', '""')}"`;
const t = (text: string) => `'${text.replaceAll("'", "''")}'`;

/** A table named as the combining step names its first input. */
const LOADED = "i1";
/** A table whose name would end a statement and start another. */
const HOSTILE = 'we"ird\\ ta;ble\n"; DROP TABLE orders; --';
const COLUMNS = [
  'say "hi"',
  "it's",
  "back\\slash\\",
  "semi;colon; DROP TABLE orders",
  "new\nline",
  "back`tick",
  "i2",
];

const SQL = `
CREATE TABLE ${q(LOADED)} ("c0" INTEGER, "i1" TEXT, "c1" TEXT);
INSERT INTO ${q(LOADED)} VALUES (1, 'first', 'x'), (2, 'second', 'y'), (99, 'none', 'z');
CREATE TABLE ${q(HOSTILE)} ("c0" INTEGER, ${COLUMNS.map((name) => `${q(name)} TEXT`).join(", ")});
INSERT INTO ${q(HOSTILE)} VALUES
  (1, ${COLUMNS.map((name) => t(`${name} of 1`)).join(", ")}),
  (3, ${COLUMNS.map((name) => t(`${name} of 3`)).join(", ")}),
  (98, ${COLUMNS.map(() => "NULL").join(", ")});
`;

let world: CombinedWorld;
beforeAll(async () => {
  world = await buildCombinedWorld({ shopSql: SQL });
}, 120_000);
afterAll(() => world?.stop());

/** Orders of Shop joined to both tables in `source`. */
const question = (source: "shop" | "copy"): StructuredQuery => {
  const join = (alias: string, table: string): Join => {
    const { datasourceId, ...own } = world.joined(source, table);
    return {
      alias,
      strategy: "left",
      // The question's own source's table names no source.
      source: source === "shop" ? own : { ...own, datasourceId },
      on: call("=", [col("customer_id"), col("c0", { join: alias })]),
    };
  };
  return {
    ...world.table("shop", "orders"),
    stages: [
      {
        joins: [join("a", LOADED), join("b", HOSTILE)],
        fields: [
          col("id"),
          col("c0", { join: "a" }),
          col("i1", { join: "a" }),
          col("c1", { join: "a" }),
          ...COLUMNS.map((name) => col(name, { join: "b" })),
        ],
        orderBy: [{ by: col("id"), direction: "asc" }],
      },
    ],
  };
};

describe("names hostile to SQL, read from another data source", () => {
  it("answer as one source does, under their own names", async () => {
    const combined = await runResult(world.clients.builder, runRoutes.adHoc, {
      body: { query: question("copy") },
    });
    const one = await runResult(world.clients.builder, runRoutes.adHoc, {
      body: { query: question("shop") },
    });
    expect(rowsOf(combined)).toEqual(rowsOf(one));
    expect(rowsOf(combined)[0]).toEqual([
      1,
      1,
      "first",
      "x",
      ...COLUMNS.map((name) => `${name} of 1`),
    ]);
    const named = (columns: typeof combined.columns) =>
      columns.map((column) => [column.name, column.displayName]);
    expect(named(combined.columns)).toEqual(named(one.columns));
    // Each column named with its name as written, and shown as one source shows it.
    for (const name of COLUMNS) {
      expect(combined.columns.map((column) => column.name)).toContain(`b__${name}`);
    }
    expect(combined.columns.find((column) => column.name === "a__i1")?.displayName).toBe("I1 → I1");
  });

  it("are read as their own source's tables, and the combining step's own names are not", async () => {
    const shown = await world.clients.admin.ok(runRoutes.sql, {
      body: { query: question("copy") },
    });
    // Orders, then each joined table, read at the joined source.
    expect(shown.inputs?.map((input) => input.source)).toEqual(["Shop", "Shop copy", "Shop copy"]);
    const joined = (shown.inputs ?? [])
      .slice(1)
      .map((input) => input.text)
      .join("\n");
    // The joined tables and columns, quoted as SQLite quotes them.
    expect(joined).toContain(q(HOSTILE));
    expect(joined).toContain(q(LOADED));
    for (const name of COLUMNS) expect(joined).toContain(q(name));
  });
});
