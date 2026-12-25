import { call, col, lit, metadataFrom } from "@novi/core";
import { lex, resolve } from "@novi/query";
import { beforeAll, describe, expect, it as plainIt } from "vitest";
import { compile, sqlite, tryCompile } from "../src/index.ts";
import { SQLITE } from "./engines/sqlite.ts";
import { forEachDialect, forEachEngine } from "./engines.ts";
import { nativeTable, relations, tableQuery } from "./fixtures.ts";
import { expectBinding } from "./harness.ts";
import { createJoined, joinedRelations, joinQuery } from "./stored-doubles.ts";
import { summary, WRITTEN } from "./written-sql.ts";

/**
 * What only SQLite is held to: what its dialect keeps as text, and how its
 * planner reads what the compiler writes. What its SQL means is held by
 * the suites every engine runs.
 */

describe("SQLite's stored times", () => {
  plainIt(
    "keep instants and readings as text, which may not sort as their times do: filters convert them",
    () => {
      expect(sqlite.time.ordered.has("instant")).toBe(false);
      expect(sqlite.time.ordered.has("local")).toBe(false);
    },
  );
});

plainIt("binds a `:name` wherever it stands, and reads no path into a value", () => {
  const { named, paths } = sqlite.syntax.placeholders;
  expect(named).toContain(":");
  expect(paths).toBeUndefined();
  for (const value of ["(x)", "'x'", '"x"', "[x]", "`x`"]) {
    const { tokens } = lex(`SELECT ${value}:name`, sqlite.syntax);
    expect(tokens.map(({ kind }) => kind)).toEqual(["text", "placeholder"]);
  }
});

forEachEngine(
  ({ engines, it }) => {
    describe("a join on two stored doubles", () => {
      beforeAll(async () => {
        for (const engine of engines) {
          await createJoined(engine);
          await engine.raw(`CREATE INDEX dim_x ON ${nativeTable(engine, "dim")} (x)`, []);
          await engine.raw(`CREATE INDEX facts_x ON ${nativeTable(engine, "facts")} (x)`, []);
        }
      });

      it("reads one side through the other's index, by equality", async () => {
        for (const engine of engines) {
          const { text, params } = compile(
            resolve(joinQuery(engine), metadataFrom(joinedRelations(engine)), {
              keyTypes: engine.dialect.keyTypes,
            }),
            engine.dialect,
            { reportTimeZone: "UTC", weekStart: 1 },
          ).request;
          const plan = (await engine.raw(`EXPLAIN QUERY PLAN ${text}`, params))
            .map((row) => String(row[3]))
            .join("\n");
          expect(plan).toMatch(/SEARCH t\d USING (COVERING )?INDEX \w+ \(x=\?\)/);
        }
      });
    });
  },
  { of: [SQLITE] },
);

describe("SQLite's exact numbers", () => {
  plainIt("are bound as written, or refused naming the limit", () => {
    expectBinding(sqlite, [
      ["9223372036854775807", "bound"],
      ["-9223372036854775808", "bound"],
      // A double exactly, so it is bound as one.
      ["9223372036854775808", "bound"],
      ["9223372036854775809", "whole numbers from"],
      ["99999999999999999999999999999999999999", "whole numbers from"],
      ["0.1", "bound"],
      ["2.50", "bound"],
      ["0.12345678901234567891", "significant digits"],
    ]);
  });

  plainIt("are refused with a diagnostic, not an error, when compiling", () => {
    const resolved = resolve(
      tableQuery("sqlite", "orders", {
        filters: [call("=", [col("id"), lit("9223372036854775809", "number")])],
        fields: [col("id")],
      }),
      metadataFrom(relations("sqlite")),
    );
    const result = tryCompile(resolved, sqlite, { reportTimeZone: "UTC", weekStart: 1 });
    expect(result).toEqual({
      ok: false,
      diagnostics: [expect.objectContaining({ code: "invalid-literal" })],
    });
  });
});

forEachDialect(
  () => {
    describe("SQLite's SQL, as text", () => {
      plainIt("writes a month in the report's zone by its own function", () => {
        const text = compile(
          resolve(summary("sqlite", null), metadataFrom(relations("sqlite"))),
          sqlite,
          WRITTEN,
        ).request.text;
        expect(text).toContain(
          "NOVI_TO_ZONE(CAST(ROUND(UNIXEPOCH(t0.\"created_at\", 'subsec') * 1000) AS INTEGER), ?1)",
        );
        expect(text).toContain("LIMIT 10");
      });

      plainIt("maps its errors to Novi's codes", () => {
        expect(sqlite.mapError({ errcode: 9 }).code).toBe("query-cancelled");
        expect(sqlite.mapError({ errcode: 14 }).code).toBe("datasource-unavailable");
      });
    });
  },
  { of: [SQLITE] },
);
