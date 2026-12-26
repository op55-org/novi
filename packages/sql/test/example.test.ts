import { readdirSync, readFileSync } from "node:fs";
import { call, col, lit, metadataFrom, type Stage } from "@novi/core";
import { resolve } from "@novi/query";
import { describe, expect, it } from "vitest";
import { compile, postgres } from "../src/index.ts";
import { example } from "./example/dialect.ts";
import { relations, tableQuery } from "./fixtures.ts";

/**
 * The example engine's dialect (`example/`) is written as one from outside
 * this package would be: it imports the package's entry point and
 * `@novi/core`, nothing else of Novi's. Its statements are PostgreSQL's,
 * which the shared suites run: no shared code may write one otherwise for
 * an id it does not know.
 */
describe("the example engine", () => {
  it("is built from the package's entry point alone", () => {
    const folder = new URL("./example/", import.meta.url);
    const files = readdirSync(folder).filter((name) => name.endsWith(".ts"));
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      const text = readFileSync(new URL(file, folder), "utf8");
      const imported = [...text.matchAll(/\bfrom\s+"([^"]+)"|\bimport\s+"([^"]+)"/g)].map(
        (match) => match[1] ?? match[2],
      );
      expect(imported.length).toBeGreaterThan(0);
      for (const path of imported) {
        expect({ file, path }).toEqual({
          file,
          path: expect.stringMatching(
            /^(?:@novi\/core|\.\.\/\.\.\/src\/index\.ts|\.\/[\w-]+\.ts)$/,
          ),
        });
      }
    }
  });

  it("has every part of a question written as the dialect it is made from has it", () => {
    const bucket = call("time-bucket", [col("created_at")], { unit: "month" });
    const stages: Stage[][] = [
      [
        {
          filters: [
            call("contains", [col("status"), lit("A%")]),
            call("in", [col("quantity"), lit(1), lit(2)]),
            call("time-range", [col("created_at"), lit("2026-02-01", "date"), lit(null)]),
          ],
          breakouts: [
            { name: "month", expr: bucket },
            { name: "category", expr: col("category", { via: ["product_id"] }) },
            { name: "bin", expr: call("bin", [col("total")], { width: 25 }) },
          ],
          aggregations: [
            { name: "sum", expr: call("sum", [col("total")]) },
            { name: "median", expr: call("median", [col("total")]) },
            { name: "deviation", expr: call("stddev", [col("quantity")]) },
          ],
          limit: 5,
        },
        { filters: [call(">", [col("sum"), lit(1.5)])] },
      ],
      [
        {
          custom: [
            {
              name: "later",
              expr: call("time-add", [col("created_at"), lit(1)], { unit: "month" }),
            },
            { name: "each", expr: call("/", [col("total"), col("quantity")]) },
            { name: "text", expr: call("concat", [call("to-text", [col("total")]), lit("!")]) },
          ],
        },
      ],
    ];
    for (const each of stages) {
      const resolved = resolve(
        tableQuery("postgres", "orders", ...each),
        metadataFrom(relations("postgres")),
      );
      expect(resolved.diagnostics).toEqual([]);
      const written = (dialect: typeof example) =>
        compile(resolved, dialect, { reportTimeZone: "America/New_York", weekStart: 1 }).request;
      expect(written(example)).toEqual(written(postgres));
    }
  });
});
