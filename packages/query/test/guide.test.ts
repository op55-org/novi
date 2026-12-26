import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { type ColumnInfo, metadataFrom, type RelationInfo, type StructuredQuery } from "@novi/core";
import { describe, expect, it } from "vitest";
import { type FormulaTarget, readFormula } from "../src/index.ts";
import { column, DATASOURCE } from "./fixtures.ts";

/**
 * Every formula of the guide's page on them (docs/guide/questions/formulas.md)
 * reads without a problem on the sample data's Orders, where the page
 * offers it: what a reader copies works.
 */

const PAGE = readFileSync(
  fileURLToPath(new URL("../../../docs/guide/questions/formulas.md", import.meta.url)),
  "utf8",
);

const table = (name: string, displayName: string, columns: ColumnInfo[]): RelationInfo => ({
  schema: null,
  name,
  displayName,
  columns,
});

const metadata = metadataFrom([
  table("orders", "Orders", [
    column("id", "integer", { primaryKey: true }),
    column("customer_id", "integer", {
      foreignKey: { schema: null, table: "customers", column: "id" },
    }),
    column("status", "string"),
    column("created_at", "datetime"),
    column("channel", "string"),
    column("discount", "decimal"),
    column("total", "decimal"),
  ]),
  table("customers", "Customers", [
    column("id", "integer", { primaryKey: true }),
    column("name", "string"),
    column("country", "string"),
    column("signup_date", "date"),
  ]),
]);

const orders: StructuredQuery = {
  type: "structured",
  version: 1,
  datasourceId: DATASOURCE,
  source: { type: "table", schema: null, table: "orders" },
  stages: [{}],
};

/** The formulas in the table that follows `words` on the page: its second column. */
function formulasAfter(words: string): string[] {
  const start = PAGE.indexOf(words);
  if (start === -1) throw new Error(`The page does not say "${words}".`);
  const rows = PAGE.slice(start).split("\n\n")[1]?.split("\n").slice(2) ?? [];
  return rows.map((row) => /`([^`]+)` \|$/.exec(row)?.[1] ?? row);
}

const COLUMN: FormulaTarget = { stage: 0, clause: "custom" };
const SUMMARY: FormulaTarget = { stage: 0, clause: "aggregations" };

describe("the guide's formulas", () => {
  it.each(formulasAfter("A column of your own:"))("gives a column by %s", (text) => {
    expect(readFormula(orders, COLUMN, text, { metadata }).problems).toEqual([]);
  });

  it.each(formulasAfter("A summary by formula:"))("gives a summary by %s", (text) => {
    expect(readFormula(orders, SUMMARY, text, { metadata }).problems).toEqual([]);
  });

  it("are all read", () => {
    expect(formulasAfter("A column of your own:")).toHaveLength(5);
    expect(formulasAfter("A summary by formula:")).toHaveLength(4);
  });
});
