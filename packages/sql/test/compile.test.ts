import type { Json, NativeQuery, QueryColumn, StructuredQuery } from "@novi/core";
import { call, col, isNoviError, lit, metadataFrom } from "@novi/core";
import { builtinFunctions, resolve } from "@novi/query";
import { describe, expect, it } from "vitest";
import { compile, tryCompile } from "../src/index.ts";
import { forEachDialect } from "./engines.ts";
import { DATASOURCE, relations, tableQuery } from "./fixtures.ts";

/**
 * What every dialect's compiler refuses, and how. The SQL each dialect
 * writes is asserted as text in its engine's own tests
 * (`<engine>.test.ts`).
 */

/** The options a function needs to be called at all (`percentile`'s share). */
const OPTIONS: Record<string, Record<string, Json>> = { percentile: { p: 0.5 } };

forEachDialect((descriptor) => {
  const { dialect } = descriptor;
  const metadata = metadataFrom(relations(descriptor.id));
  const settings = { reportTimeZone: "UTC", weekStart: 1 as const };

  describe("what the dialect cannot do", () => {
    it("is a diagnostic, not wrong SQL, for each function it lacks", (context) => {
      const lacks = Object.keys(descriptor.differences.lacks ?? {});
      if (lacks.length === 0) {
        context.skip("The dialect computes every built-in function");
        return;
      }
      const functions = builtinFunctions();
      for (const name of lacks) {
        const def = functions.get(name);
        if (def === undefined) throw new Error(`There is no function named ${name}.`);
        const args = def.params
          .filter((param) => param.optional !== true)
          .map((param) => (param.literal ? lit(1) : col("total")));
        const expr =
          OPTIONS[name] === undefined ? call(name, args) : call(name, args, OPTIONS[name]);
        const query = tableQuery(
          descriptor.id,
          "orders",
          def.kind === "aggregate"
            ? { aggregations: [{ name: "v", expr }] }
            : { custom: [{ name: "v", expr }], fields: [{ type: "custom", name: "v" } as never] },
        );
        const path =
          def.kind === "aggregate" ? "stages[0].aggregations[0].expr" : "stages[0].custom[0].expr";
        const result = tryCompile(resolve(query, metadata), dialect, settings);
        expect({ name, diagnostics: result.ok ? [] : result.diagnostics }).toEqual({
          name,
          diagnostics: [
            {
              path,
              code: "unsupported-function",
              message: `${dialect.displayName} cannot compute ${def.displayName}.`,
              severity: "error",
            },
          ],
        });
        try {
          compile(resolve(query, metadata), dialect, settings);
          expect.unreachable();
        } catch (error) {
          expect({ name, code: isNoviError(error) && error.code }).toEqual({
            name,
            code: "unsupported",
          });
        }
      }
    });

    it("refuses a relative date left unresolved", () => {
      const query = tableQuery(descriptor.id, "orders", {
        filters: [
          call("time-relative", [col("created_at")], {
            direction: "last",
            amount: 1,
            unit: "day",
            includeCurrent: false,
          }),
        ],
      });
      const result = tryCompile(resolve(query, metadata), dialect, settings);
      expect(result.ok === false && result.diagnostics.map((d) => d.code)).toEqual([
        "unsupported-function",
      ]);
    });

    it("refuses a question with errors, saying the first", () => {
      const query = tableQuery(descriptor.id, "orders", {
        filters: [call("=", [col("nope"), lit(1)])],
      });
      expect(() => compile(resolve(query, metadata), dialect, settings)).toThrow(
        "There is no column named nope here.",
      );
    });

    it("refuses a hand-written question's date and time of a type it does not classify, where it is read", () => {
      const native: NativeQuery = {
        type: "native",
        version: 1,
        language: "sql",
        datasourceId: DATASOURCE,
        text: "select 1 as n, null as t",
        tags: [],
      };
      const column = (name: string, baseType: QueryColumn["baseType"], databaseType: string) => ({
        name,
        displayName: name,
        baseType,
        kind: "raw" as const,
        role: "dimension" as const,
        databaseType,
      });
      const columns: QueryColumn[] = [
        column("n", "integer", "integer"),
        column("t", "datetime", "a time of no known kind"),
      ];
      const named = metadataFrom(relations(descriptor.id), { native: { name: "Native", columns } });
      const asking = (field: string): StructuredQuery => ({
        type: "structured",
        version: 1,
        datasourceId: DATASOURCE,
        source: { type: "question", questionId: "native" },
        stages: [{ fields: [col(field)] }],
      });
      const questions = { native: { type: "native" as const, query: native, values: {} } };
      expect(() =>
        compile(resolve(asking("t"), named), dialect, { ...settings, questions }),
      ).toThrow(/of the type a time of no known kind/);
      // A question that does not read it is not refused.
      expect(() =>
        compile(resolve(asking("n"), named), dialect, { ...settings, questions }),
      ).not.toThrow();
    });

    it("refuses a row limit that is not a whole number", () => {
      const query = tableQuery(descriptor.id, "orders", { limit: 7 });
      expect(() =>
        compile(resolve(query, metadata), dialect, { ...settings, maxRows: 1.5 }),
      ).toThrow();
    });
  });
});
