import type { ColumnInfo, Expr, Stage } from "@novi/core";
import { call, col, custom, isNoviError, lit, metadataFrom } from "@novi/core";
import { lex, resolve } from "@novi/query";
import { beforeAll, describe, expect, it } from "vitest";
import { compile, raw, redshift, render, tryCompile } from "../src/index.ts";
import { REDSHIFT } from "./engines/redshift.ts";
import { type Engine, forEachEngine } from "./engines.ts";
import { DATASOURCE, relations, schemaOf, tableQuery } from "./fixtures.ts";
import { expectBinding } from "./harness.ts";

/**
 * What must hold in Redshift statements themselves, beyond what the suites
 * every engine runs check on PostgreSQL with stand-ins: Redshift's types
 * for bound values, ranges on stored times, no syntax Redshift refuses on
 * compute nodes, and the syntax PostgreSQL cannot parse (`APPROXIMATE`,
 * `COLLATE(…)`), which only a run on a cluster verifies.
 */

const NY = "America/New_York";

const compiled = (table: string, stage: Stage, zone = NY) =>
  compile(
    resolve(tableQuery("redshift", table, stage), metadataFrom(relations("redshift"))),
    redshift,
    { reportTimeZone: zone, sourceTimeZone: zone, weekStart: 1 },
  ).request;

const whereOf = (table: string, filter: Expr) => {
  const request = compiled(table, { filters: [filter], fields: [col("id")] });
  const where = request.text.split("\n").find((line) => line.startsWith("WHERE ")) ?? "";
  return { where, params: request.params };
};

const range = (column: string, type: string) =>
  `WHERE ((t0."${column}" >= CAST($1 AS ${type})) AND (t0."${column}" < CAST($2 AS ${type})))`;

describe("Redshift statements", () => {
  it("bind every value with a type Redshift holds it in", () => {
    const request = compiled("orders", {
      filters: [
        call("=", [col("status"), lit("paid'); DROP TABLE orders; --")]),
        call(">", [col("total"), lit(10.5)]),
        call(">", [col("total"), lit(1e300)]),
        call(">=", [col("created_at"), lit("2026-01-15T10:00:00Z", "datetime")]),
        call("in", [col("quantity"), lit(1), lit(2)]),
      ],
      fields: [col("id")],
    });
    expect(request.text).not.toContain("DROP TABLE");
    expect(request.text).toContain("CAST($1 AS VARCHAR(65535))");
    expect(request.text).toContain("CAST($2 AS DECIMAL(3, 1))");
    expect(request.text).toContain("CAST($3 AS DOUBLE PRECISION)");
    expect(request.text).toContain("CAST($4 AS TIMESTAMPTZ)");
    expect(request.text).toContain("< (CAST($5 AS TIMESTAMP) AT TIME ZONE 'UTC')");
    expect(request.text).toContain("CAST($6 AS BIGINT), CAST($7 AS BIGINT)");
    expect(request.params).toEqual([
      "paid'); DROP TABLE orders; --",
      "10.5",
      1e300,
      "2026-01-15 10:00:00.000+00",
      "275760-09-13 00:00:00.001",
      1,
      2,
    ]);
  });

  it("keep filters ranges of the stored column: a period, a day, and a clicked month bar", () => {
    const period = (at: Expr) =>
      call("time-range", [at, lit("2026-01-01", "date"), lit("2026-01-31", "date")]);
    const day = (at: Expr) => call("=", [at, lit("2026-01-15", "date")]);
    const bar = (at: Expr) =>
      call("=", [
        call("time-bucket", [at], { unit: "month" }),
        lit("2026-01-01T05:00:00Z", "datetime"),
      ]);
    const cases: { table: string; column: string; type: string; bounds: unknown[][] }[] = [
      {
        table: "orders",
        column: "created_at",
        type: "TIMESTAMPTZ",
        bounds: [
          ["2026-01-01 05:00:00.000+00", "2026-01-31 05:00:00.000+00"],
          ["2026-01-15 05:00:00.000+00", "2026-01-16 05:00:00.000+00"],
          ["2026-01-01 05:00:00.000+00", "2026-02-01 05:00:00.000+00"],
        ],
      },
      {
        table: "events",
        column: "at_local",
        type: "TIMESTAMP",
        bounds: [
          ["2026-01-01 00:00:00.000", "2026-01-31 00:00:00.000"],
          ["2026-01-15 00:00:00.000", "2026-01-16 00:00:00.000"],
          ["2026-01-01 00:00:00.000", "2026-02-01 00:00:00.000"],
        ],
      },
      {
        table: "events",
        column: "at_seconds",
        type: "BIGINT",
        bounds: [
          [1767243600, 1769835600],
          [1768453200, 1768539600],
          [1767243600, 1769922000],
        ],
      },
      {
        table: "events",
        column: "at_ms",
        type: "BIGINT",
        bounds: [
          [1767243600000, 1769835600000],
          [1768453200000, 1768539600000],
          [1767243600000, 1769922000000],
        ],
      },
      {
        table: "events",
        column: "day",
        type: "DATE",
        bounds: [["2026-01-01", "2026-01-31"], ["2026-01-15"], ["2026-01-01", "2026-02-01"]],
      },
    ];
    for (const { table, column, type, bounds } of cases) {
      [period, day, bar].forEach((filter, index) => {
        const expected = bounds[index] as unknown[];
        const where =
          expected.length === 1
            ? `WHERE (t0."${column}" = CAST($1 AS ${type}))`
            : range(column, type);
        expect({ column, index, ...whereOf(table, filter(col(column))) }).toEqual({
          column,
          index,
          where,
          params: expected,
        });
      });
    }
  });

  it("compare a TIMESTAMP holding UTC readings with readings, so it is compared as stored", () => {
    const metadata = relations("redshift").map((table) =>
      table.name !== "events"
        ? table
        : {
            ...table,
            columns: table.columns.map((column) =>
              column.name === "at_local"
                ? {
                    ...column,
                    databaseType: "timestamp without time zone",
                    temporalStorage: "instant" as const,
                  }
                : column,
            ),
          },
    );
    const request = compile(
      resolve(
        tableQuery("redshift", "events", {
          filters: [
            call("time-range", [
              col("at_local"),
              lit("2026-01-01", "date"),
              lit("2026-01-31", "date"),
            ]),
          ],
          fields: [col("id")],
        }),
        metadataFrom(metadata),
      ),
      redshift,
      { reportTimeZone: NY, sourceTimeZone: NY, weekStart: 1 },
    ).request;
    expect(request.text).toContain(range("at_local", "TIMESTAMP"));
    expect(request.params).toEqual(["2026-01-01 05:00:00.000", "2026-01-31 05:00:00.000"]);
  });

  it("read ISO text value by value, converting from UTC only", () => {
    const { where } = whereOf("events", call("=", [col("at_text"), lit("2026-01-15", "date")]));
    expect(where).toContain("CONVERT_TIMEZONE('UTC', CAST($");
    expect(where).not.toMatch(/CONVERT_TIMEZONE\(CAST/);
    expect(where).not.toContain("AT TIME ZONE");
  });

  it("read a zone's reading with the offsets a day before and a day after, from UTC only", () => {
    const at = raw('t0."at"');
    const zone = "CAST($1 AS VARCHAR(65535))";
    const shown = (instant: string) => `CONVERT_TIMEZONE('UTC', ${zone}, ${instant})`;
    /** The reading as an instant, by the offset its zone has `days` from it. */
    const read = (days: number) => {
      const near = `DATEADD('day', ${days}, t0."at")`;
      return `DATEADD('second', CAST(- DATEDIFF('second', ${near}, ${shown(near)}) AS INTEGER), t0."at")`;
    };
    expect(render(redshift.time.fromLocal(at, NY), redshift)).toMatchObject({
      text: `(CASE WHEN ${shown(read(-1))} <> t0."at" AND ${shown(read(1))} = t0."at" THEN ${read(1)} ELSE ${read(-1)} END)`,
      params: [NY],
    });
    expect(render(redshift.time.shownLocal?.(at, NY) ?? at, redshift)).toMatchObject({
      text: `(CASE WHEN ${shown(read(1))} = t0."at" THEN t0."at" ELSE ${shown(read(-1))} END)`,
      params: [NY],
    });
  });

  it("make conditions true or false for every row without IS TRUE", () => {
    const request = compiled("people", {
      custom: [{ name: "inactive", expr: call("not", [col("active")]) }],
      filters: [call("!=", [col("name"), lit("Bo")]), call("not", [col("active")])],
      fields: [col("id"), { type: "custom", name: "inactive" } as never],
    });
    expect(request.text).not.toMatch(/IS (NOT )?TRUE/);
    expect(request.text).toContain('(NOT COALESCE(t0."active", FALSE))');
  });

  it("use no function that runs only on the leader node or that Redshift lacks", () => {
    const text = (fn: string, args: Expr[], options?: Record<string, unknown>) =>
      call(fn, args, options as never);
    const request = compiled("events", {
      custom: [
        { name: "a", expr: text("substring", [col("label"), lit(2), lit(3)]) },
        { name: "b", expr: text("log", [col("amount")]) },
        { name: "c", expr: text("concat", [col("label"), col("count"), col("amount")]) },
        { name: "d", expr: text("round", [col("amount"), lit(1)]) },
        { name: "e", expr: text("to-number", [col("label")]) },
        { name: "g", expr: text("upper", [col("label")]) },
      ],
      breakouts: [
        { name: "week", expr: text("time-bucket", [col("at_local")], { unit: "week" }) },
        { name: "part", expr: text("time-part", [col("at_text")], { part: "day-of-week" }) },
        // Whole-number division.
        { name: "weeks", expr: text("time-part", [col("day")], { part: "week-of-year" }) },
      ],
      aggregations: [
        { name: "approx", expr: text("approx-distinct", [col("label")]) },
        { name: "avg", expr: text("avg", [col("count")]) },
        { name: "lengths", expr: text("max", [text("length", [{ type: "custom", name: "a" }])]) },
      ],
    });
    for (const banned of [
      /\bSUBSTR\(/i,
      /\bLOG\(/i,
      /\bNOW\(/i,
      /\bCURRENT_TIMESTAMP\b/i,
      /\bGENERATE_SERIES\b/i,
      /\bDIV\(/i,
      /IS (NOT )?DISTINCT FROM/i,
      /FILTER \(WHERE/i,
      /\bARRAY\b/i,
      /\bVALUES\b/i,
    ]) {
      expect({ banned: String(banned), found: banned.test(request.text) }).toEqual({
        banned: String(banned),
        found: false,
      });
    }
    // Redshift's own syntax, which PostgreSQL cannot parse and a cluster run verifies.
    expect(request.text).toContain('APPROXIMATE COUNT(DISTINCT t0."label")');
    // A median is asked apart from a distinct count, which Redshift refuses beside it.
    const median = compiled("events", {
      aggregations: [{ name: "median", expr: text("median", [col("amount")]) }],
    });
    expect(median.text).toContain("PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY ");
  });

  it("match text under one case-sensitive collation on both sides, whatever the column's", () => {
    // A needle that is itself a column gets the collation too, on the finished pattern.
    const withCase = whereOf(
      "products",
      call("contains", [col("title"), col("category")], { caseSensitive: true }),
    ).where;
    expect(withCase).toContain(`(COLLATE(t0."title", 'case_sensitive') LIKE COLLATE(('%' || `);
    expect(withCase).toMatch(/t0\."category".*'%'\), 'case_sensitive'\) ESCAPE/);
    // No length that could cut the subject or the pattern.
    expect(withCase).not.toContain("VARCHAR(65535)");
    // Folded here, then compared with case, so the database folds nothing more.
    const folded = whereOf("products", call("contains", [col("title"), col("category")])).where;
    expect(folded).toMatch(
      /^WHERE \(COLLATE\(TRANSLATE\(t0\."title", .* LIKE COLLATE\(TRANSLATE\(/,
    );
    expect(folded.match(/'case_sensitive'/g)).toHaveLength(2);
  });

  it("refuse a median beside a distinct count before it runs, naming both", () => {
    const attempt = (stage: Stage) =>
      tryCompile(
        resolve(tableQuery("redshift", "orders", stage), metadataFrom(relations("redshift"))),
        redshift,
        { reportTimeZone: NY, weekStart: 1 },
      );
    const together = attempt({
      breakouts: [{ name: "status", expr: col("status") }],
      aggregations: [
        { name: "middle", expr: call("median", [col("total")]) },
        { name: "buyers", expr: call("count-distinct", [col("user_id")]) },
      ],
    });
    expect(together.ok).toBe(false);
    if (!together.ok) {
      expect(together.diagnostics).toEqual([
        {
          path: "stages[0].aggregations",
          code: "unsupported-function",
          message: expect.stringMatching(
            /^Amazon Redshift cannot compute “Median of Total” and “Distinct values of User.*” together\. Ask for them in two questions\.$/,
          ),
          severity: "error",
        },
      ]);
    }
    // Inside one measure too; and each alone, or beside other measures, runs.
    const within = attempt({
      aggregations: [
        {
          name: "ratio",
          expr: call("/", [
            call("percentile", [col("total")], { p: 0.9 }),
            call("approx-distinct", [col("user_id")]),
          ]),
        },
      ],
    });
    expect(within.ok).toBe(false);
    for (const aggregations of [
      [{ name: "middle", expr: call("median", [col("total")]) }],
      [
        { name: "buyers", expr: call("count-distinct", [col("user_id")]) },
        { name: "sum", expr: call("sum", [col("total")]) },
      ],
    ]) {
      expect(attempt({ aggregations }).ok).toBe(true);
    }
  });

  it("bind exact numbers in a DECIMAL that holds them", () => {
    const bound = (digits: string) => redshift.bind(1, digits, "exact").text;
    expect(bound("12.50")).toBe("CAST($1 AS DECIMAL(4, 2))");
    // 19 digits are a 64-bit whole number in Redshift, which these exceed.
    expect(bound("9223372036854775807")).toBe("CAST($1 AS DECIMAL(19, 0))");
    expect(bound("9223372036854775808")).toBe("CAST($1 AS DECIMAL(20, 0))");
    expect(bound("-9999999999999999999")).toBe("CAST($1 AS DECIMAL(20, 0))");
    expect(bound("9.999999999999999999")).toBe("CAST($1 AS DECIMAL(20, 18))");
    expect(bound("0.9223372036854775807")).toBe("CAST($1 AS DECIMAL(19, 19))");
    expect(bound("99999999999999999999")).toBe("CAST($1 AS DECIMAL(20, 0))");
  });

  it("bind exact numbers as written: 38 digits, and 37 after the point", () => {
    expectBinding(redshift, [
      ["99999999999999999999999999999999999999", "bound"],
      [`0.${"1".repeat(37)}`, "bound"],
    ]);
  });

  it("write no backslash, which Redshift reads as an escape in every string", () => {
    const request = compiled("products", {
      custom: [
        { name: "u", expr: call("upper", [col("title")]) },
        { name: "l", expr: call("lower", [col("title")]) },
      ],
      filters: [call("contains", [col("title"), lit("100% _new_\\")])],
      fields: [
        col("id"),
        { type: "custom", name: "u" } as never,
        { type: "custom", name: "l" } as never,
      ],
    });
    expect(request.text).not.toContain("\\");
    expect(request.params).toContain("%100!% !_new!_\\%");
  });

  it("quote names as Redshift reads them", () => {
    expect(redshift.quoteIdentifier("plain")).toBe('"plain"');
    expect(redshift.quoteIdentifier('a"b')).toBe('"a""b"');
    expect(redshift.quoteIdentifier("Mixed Case")).toBe('"Mixed Case"');
  });

  it("declare the settings their meaning depends on", () => {
    expect(redshift.session?.settings).toEqual({
      timezone: "UTC",
      extra_float_digits: 2,
      enable_numeric_rounding: "on",
      enable_case_sensitive_identifier: "true",
    });
  });

  it("find Redshift's placeholders and skip backslash-escaped quotes in native text", () => {
    const { tokens } = lex(
      "select 'it\\'s {{x}}', $1 /* a /* nested {{y}} */ comment */ from t where z = {{z}}",
      redshift.syntax,
    );
    expect(tokens.filter((token) => token.kind === "tag")).toEqual([
      expect.objectContaining({ name: "z" }),
    ]);
    expect(tokens.filter((token) => token.kind === "placeholder")).toEqual([
      expect.objectContaining({ text: "$1" }),
    ]);
  });
});

describe("Redshift errors", () => {
  const mapped = (fields: Record<string, unknown>) => {
    const error = redshift.mapError?.(Object.assign(new Error(String(fields.message)), fields));
    if (!isNoviError(error)) throw new Error("Not mapped to a NoviError.");
    return { code: error.code, message: error.message };
  };

  it("say what stopped a run, from the fields the server sends", () => {
    expect(mapped({ code: "57014", message: "Query (150) canceled on user's request" }).code).toBe(
      "query-cancelled",
    );
    expect(
      mapped({ code: "57014", message: "canceling statement due to statement timeout" }).code,
    ).toBe("query-timeout");
    expect(mapped({ code: "42501", message: "permission denied for relation orders" }).code).toBe(
      "forbidden",
    );
    expect(mapped({ code: "08006", message: "Connection terminated unexpectedly" }).code).toBe(
      "datasource-unavailable",
    );
    expect(mapped({ code: "42703", message: 'column "nope" does not exist' }).code).toBe(
      "query-failed",
    );
  });

  it("explain Redshift's rule for medians and percentiles of different values", () => {
    const error = mapped({
      code: "0A000",
      message: "within group ORDER BY clauses for aggregate functions must be the same",
    });
    expect(error.code).toBe("query-failed");
    expect(error.message).toMatch(/medians and percentiles of only one value/);
  });
});

forEachEngine(
  ({ engines, it }) => {
    describe("Redshift's whole numbers, on the engine", () => {
      // Each of Redshift's number types at its smallest and largest.
      const LIMITS = {
        s: ["-32768", "32767"],
        i: ["-2147483648", "2147483647"],
        b: ["-9223372036854775808", "9223372036854775807"],
        d: ["-99999999999999999999999999999999999999", "99999999999999999999999999999999999999"],
      };
      const TYPES = { s: "smallint", i: "integer", b: "bigint", d: "numeric(38,0)" };
      let engine: Engine;
      beforeAll(async () => {
        const [opened] = engines;
        if (opened === undefined) return;
        engine = opened;
        await engine.create(
          "limits",
          [["id", "integer"], ...Object.entries(TYPES)],
          [0, 1].map((row) => [
            row + 1,
            ...Object.values(LIMITS).map((pair) => pair[row] as string),
          ]),
        );
      });

      const column = (name: string, baseType: ColumnInfo["baseType"]): ColumnInfo => ({
        name,
        displayName: name,
        baseType,
        databaseType: null,
        semanticType: null,
        temporalStorage: null,
        primaryKey: name === "id",
        foreignKey: null,
        visibility: "visible",
        display: null,
        fingerprint: null,
      });
      const metadata = metadataFrom([
        {
          schema: schemaOf("redshift"),
          name: "limits",
          displayName: "Limits",
          columns: [
            column("id", "integer"),
            column("s", "integer"),
            column("i", "integer"),
            column("b", "integer"),
            column("d", "decimal"),
          ],
        },
      ]);
      /** Each row's value of `expr`, as the engine's text: exact, past a double's precision. */
      const values = async (expr: Expr): Promise<string[]> => {
        const query = {
          type: "structured" as const,
          version: 1 as const,
          datasourceId: DATASOURCE,
          source: { type: "table" as const, schema: schemaOf("redshift"), table: "limits" },
          stages: [
            {
              custom: [{ name: "v", expr }],
              fields: [custom("v")],
              orderBy: [{ by: col("id"), direction: "asc" as const }],
            },
          ],
        };
        const compiled = compile(resolve(query, metadata), redshift, {
          reportTimeZone: "UTC",
          weekStart: 1,
        });
        const rows = await engine.raw(compiled.request.text, compiled.request.params);
        return rows.map((row) => String(row[0]));
      };

      it("adds, subtracts, multiplies, and negates SMALLINT and INTEGER columns without overflowing them", async () => {
        expect(await values(call("+", [col("s"), col("s")]))).toEqual(["-65536", "65534"]);
        expect(await values(call("+", [col("i"), col("i")]))).toEqual([
          "-4294967296",
          "4294967294",
        ]);
        expect(await values(call("-", [col("s"), lit(1)]))).toEqual(["-32769", "32766"]);
        expect(await values(call("*", [col("s"), col("s")]))).toEqual(["1073741824", "1073676289"]);
        expect(await values(call("*", [col("i"), col("i")]))).toEqual([
          "4611686018427387904",
          "4611686014132420609",
        ]);
        expect(await values(call("-", [col("s")]))).toEqual(["32768", "-32767"]);
        expect(await values(call("-", [col("i")]))).toEqual(["2147483648", "-2147483647"]);
        expect(await values(call("abs", [col("s")]))).toEqual(["32768", "32767"]);
        expect(await values(call("abs", [col("i")]))).toEqual(["2147483648", "2147483647"]);
      });

      it("rounds whole-number columns past their type's range", async () => {
        // With digits, round gives a double on every engine; without, a whole number.
        expect(await values(call("round", [col("s"), lit(-1)]))).toEqual(["-32770", "32770"]);
        expect(await values(call("round", [col("i"), lit(-1)]))).toEqual([
          "-2147483650",
          "2147483650",
        ]);
        expect(await values(call("round", [col("b")]))).toEqual([...LIMITS.b]);
      });

      it("fails, rather than wraps, where a result does not fit a BIGINT", async () => {
        // A DECIMAL(38) past 38 digits fails on Redshift too; PostgreSQL widens it, so only a cluster shows it.
        await expect(values(call("+", [col("b"), col("b")]))).rejects.toThrow(
          /out of range|overflow/i,
        );
        await expect(values(call("-", [col("b")]))).rejects.toThrow(/out of range|overflow/i);
      });
    });
  },
  { of: [REDSHIFT] },
);

forEachEngine(
  ({ engines, it }) => {
    describe("Redshift's text and reals, on the engine", () => {
      let engine: Engine;
      // Cut at 65,535 characters, "%" and the needle lose its last character and the "%" after it.
      const long = `${"x".repeat(65_534)}y`;
      beforeAll(async () => {
        const [opened] = engines;
        if (opened === undefined) return;
        engine = opened;
        await engine.create(
          "texts",
          [
            ["id", "integer"],
            ["a", "varchar(65535)"],
            ["b", "varchar(65535)"],
            ["c", "char(5)"],
            ["r", "real"],
          ],
          [[1, long, long, "ab", "10.00001049041748"]],
        );
      });

      const info = (
        name: string,
        baseType: ColumnInfo["baseType"],
        databaseType: string,
      ): ColumnInfo => ({
        name,
        displayName: name,
        baseType,
        databaseType,
        semanticType: null,
        temporalStorage: null,
        primaryKey: name === "id",
        foreignKey: null,
        visibility: "visible",
        display: null,
        fingerprint: null,
      });
      const metadata = metadataFrom([
        {
          schema: schemaOf("redshift"),
          name: "texts",
          displayName: "Texts",
          columns: [
            info("id", "integer", "integer"),
            info("a", "string", "character varying(65535)"),
            info("b", "string", "character varying(65535)"),
            info("c", "string", "character(5)"),
            info("r", "float", "real"),
          ],
        },
      ]);
      const run = async (stage: Stage) => {
        const compiled = compile(
          resolve(
            {
              type: "structured",
              version: 1,
              datasourceId: DATASOURCE,
              source: { type: "table", schema: schemaOf("redshift"), table: "texts" },
              stages: [stage],
            },
            metadata,
          ),
          redshift,
          { reportTimeZone: "UTC", weekStart: 1 },
        );
        return {
          text: compiled.request.text,
          rows: await engine.raw(compiled.request.text, compiled.request.params),
        };
      };

      it("match a needle as long as the text, which a cast of the pattern would cut", async () => {
        for (const caseSensitive of [true, false]) {
          const { rows } = await run({
            filters: [call("contains", [col("a"), col("b")], { caseSensitive })],
            fields: [col("id")],
          });
          expect({ caseSensitive, rows }).toEqual({ caseSensitive, rows: [[1]] });
        }
      }, 30_000);

      it("read a CHAR without its padding, so its ends match", async () => {
        const { rows } = await run({
          filters: [call("ends-with", [col("c"), lit("b")], { caseSensitive: true })],
          fields: [col("c")],
        });
        expect(rows).toEqual([["ab"]]);
      });

      it("send a REAL as the double that is exactly its value", async () => {
        // A REAL's eight digits, 10.000010, read back as 10.000009536743164.
        const { text, rows } = await run({ fields: [col("r")] });
        // Read as a double; an infinity or not-a-number is made missing as the
        // result is read, since nothing in the statement compares it.
        expect(text).toContain(`CAST(t0."r" AS DOUBLE PRECISION) AS c0`);
        expect(rows).toEqual([[10.00001049041748]]);
      });
    });
  },
  { of: [REDSHIFT] },
);
