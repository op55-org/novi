import type {
  ColumnInfo,
  Expr,
  NativeQuery,
  QueryColumn,
  RelationInfo,
  Stage,
  StructuredQuery,
} from "@novi/core";
import { call, col, isNoviError, lit, metadataFrom } from "@novi/core";
import { describe as describeQuery, resolve } from "@novi/query";
import { beforeAll, describe, expect, it } from "vitest";
import {
  compile,
  type Dialect,
  mariadb,
  mysql,
  param,
  raw,
  renderNative,
  sql,
  tryCompile,
} from "../src/index.ts";
import { MARIADB } from "./engines/mariadb.ts";
import { MYSQL } from "./engines/mysql.ts";
import { decode, type Engine, forEachDialect, forEachEngine } from "./engines.ts";
import {
  DATASOURCE,
  type EngineId,
  nativeTable,
  relations,
  schemaOf,
  tableQuery,
} from "./fixtures.ts";
import { expectBinding, utc } from "./harness.ts";
import { byId, compileFor, info, tableQuery as textQuery } from "./text-columns.ts";
import { summary, WRITTEN } from "./written-sql.ts";

/**
 * What only the MySQL family holds: names quoted with backticks, and times
 * that name no day, which its servers keep where their SQL mode lets them,
 * and which every question reads as missing.
 */

forEachDialect(
  ({ dialect }) => {
    it("quotes a name with backticks, doubling one inside it", () => {
      expect(dialect.quoteIdentifier("a`b")).toBe("`a``b`");
    });
  },
  { of: [MARIADB, MYSQL] },
);

forEachEngine(
  ({ engines, it }) => {
    it("describes repeated names without wrapping a limited query as a derived table", async () => {
      for (const engine of engines) {
        const { dialect } = engine;
        const fragment = sql`SELECT ${param(10, "integer")} AS x, ${param(20, "integer")} AS x
          FROM (SELECT 1 LIMIT 1) AS t /* LIMIT ? */ LIMIT ${param(1, "number")}`;
        const { text, params } = dialect.nativeColumns.describe(fragment, dialect, raw("d0"));
        expect(text).toMatch(/LIMIT 1\) AS t .*\nLIMIT 0$/);
        expect(params).toEqual([10, 20]);
        expect(await engine.names(text, params)).toEqual(["x", "x"]);
        expect(await engine.raw(text, params)).toEqual([]);
      }
    });

    describe("times the server holds that name no day", () => {
      /**
       * Where its SQL mode lets it, a MySQL or MariaDB server holds the zero
       * date, a zero month or day, and a day the month does not have. None is a
       * day, so each is missing wherever a question reads the column: shown,
       * counted, found by "is missing", filtered, and grouped, through a
       * table, a hand-written question, a saved question, and a field filter.
       */
      const TABLE = "no_days";
      const ROWS: [number, string | null, string | null, string | null][] = [
        [1, "2024-05-10", "2024-05-10 10:00:00", "2024-05-10 10:00:00"],
        [2, "0000-00-00", "0000-00-00 00:00:00", "0000-00-00 00:00:00"],
        [3, "2024-00-10", "2024-00-10 12:00:00", null],
        [4, "2024-05-00", "2024-05-00 01:00:00", null],
        [5, "2024-02-31", "2024-02-31 10:00:00", null],
        [6, "2023-02-29", "2023-02-29 00:00:00", null],
        [7, "0000-05-10", "0000-05-10 00:00:00", null],
        [8, null, null, null],
        [9, "2024-02-29", "2024-02-29 00:00:00", "2024-02-29 00:00:00"],
      ];
      /** The rows each column holds a day in. */
      const DAYS = [1, 9];
      const COLUMNS: [string, "date" | "datetime", string, "date" | "local" | "instant"][] = [
        ["day", "date", "date", "date"],
        ["wall", "datetime", "datetime(3)", "local"],
        ["at", "datetime", "timestamp(3)", "instant"],
      ];

      beforeAll(async () => {
        for (const engine of engines) {
          const table = nativeTable(engine, TABLE);
          const mode = String(engine.dialect.session?.settings?.sql_mode ?? "");
          await engine.raw("SET SESSION sql_mode = 'ALLOW_INVALID_DATES'", []);
          await engine.raw(
            `CREATE TABLE ${table} (id INT, ${COLUMNS.map(([name, , type]) => `${name} ${type} NULL`).join(", ")})`,
            [],
          );
          for (const row of ROWS) await engine.raw(`INSERT INTO ${table} VALUES (?, ?, ?, ?)`, row);
          await engine.raw("SET SESSION sql_mode = ?", [mode]);
        }
      });

      const relation = (engine: EngineId): RelationInfo => ({
        schema: schemaOf(engine),
        name: TABLE,
        displayName: TABLE,
        columns: [
          ["id", "integer", "int", null] as const,
          ...COLUMNS.map(([name, type, sql, storage]) => [name, type, sql, storage] as const),
        ].map(([name, baseType, databaseType, temporalStorage]) => ({
          name,
          displayName: name,
          baseType,
          databaseType,
          semanticType: null,
          temporalStorage,
          primaryKey: false,
          foreignKey: null,
          visibility: "visible",
          display: null,
          fingerprint: null,
        })),
      });

      type Through = "table" | "native question" | "saved question";

      /** One step over the table, read as `through`: its rows as the engine gives them, and decoded. */
      async function ask(engine: Engine, stage: Stage, through: Through) {
        const own = relation(engine.id);
        const native: NativeQuery = {
          type: "native",
          version: 1,
          language: "sql",
          datasourceId: DATASOURCE,
          text: `select * from ${nativeTable(engine, TABLE)}`,
          tags: [],
        };
        // A hand-written question's columns, as the driver names their types.
        const columns: QueryColumn[] = own.columns.map((column) => ({
          name: column.name,
          displayName: column.name,
          baseType: column.baseType,
          kind: "raw",
          role: "dimension",
          databaseType: (column.databaseType ?? "").replace(/\(\d\)$/, ""),
        }));
        const metadata = metadataFrom([own], { native: { name: "Native", columns } });
        const query = (source: StructuredQuery["source"], stages: Stage[]): StructuredQuery => ({
          type: "structured",
          version: 1,
          datasourceId: DATASOURCE,
          source,
          stages,
        });
        const table = { type: "table" as const, schema: schemaOf(engine.id), table: TABLE };
        const savedQuery = query(table, [{}]);
        const saved = resolve(savedQuery, metadata);
        const outer =
          through === "table"
            ? query(table, [stage])
            : query(
                { type: "question", questionId: through === "saved question" ? "saved" : "native" },
                [stage],
              );
        const savedColumns = describeQuery(savedQuery, metadata);
        const resolved = resolve(
          outer,
          metadataFrom([own], {
            native: { name: "Native", columns },
            saved: { name: "Saved", columns: savedColumns },
          }),
        );
        expect(resolved.diagnostics).toEqual([]);
        const compiled = compile(resolved, engine.dialect, {
          reportTimeZone: "UTC",
          weekStart: 1,
          questions: {
            native: { type: "native", query: native, values: {} },
            saved: { type: "structured", resolved: saved },
          },
        });
        const raw = await engine.raw(compiled.request.text, compiled.request.params);
        const decoded = raw.map((row) =>
          row.map((value, index) =>
            decode(value, compiled.decoding[index] ?? { baseType: "unknown" }, {
              reportTimeZone: "UTC",
              sourceTimeZone: "UTC",
            }),
          ),
        );
        return { raw, decoded };
      }

      const ids = (rows: unknown[][]) => rows.map((row) => Number(row[0]));
      const others = ROWS.map(([id]) => id).filter((id) => !DAYS.includes(id));

      for (const through of ["table", "native question", "saved question"] as const) {
        it(`are missing read through a ${through}`, async () => {
          for (const engine of engines) {
            for (const [name, type] of COLUMNS) {
              const x = col(name);
              const day = (text: string) => lit(text, type === "date" ? "date" : "datetime");
              const label = { engine: engine.name, column: name };
              const shown = await ask(
                engine,
                { fields: [col("id"), x], orderBy: [{ by: col("id"), direction: "asc" }] },
                through,
              );
              expect({
                ...label,
                present: shown.raw.filter((row) => row[1] !== null).map((row) => Number(row[0])),
              }).toEqual({ ...label, present: DAYS });
              const counted = await ask(
                engine,
                { aggregations: [{ name: "n", expr: call("count", [x]) }] },
                through,
              );
              expect({ ...label, counted: Number(counted.raw[0]?.[0]) }).toEqual({
                ...label,
                counted: DAYS.length,
              });
              const filtered = async (filter: Expr) =>
                ids(
                  (
                    await ask(
                      engine,
                      {
                        filters: [filter],
                        fields: [col("id")],
                        orderBy: [{ by: col("id"), direction: "asc" }],
                      },
                      through,
                    )
                  ).raw,
                );
              expect({ ...label, missing: await filtered(call("is-null", [x])) }).toEqual({
                ...label,
                missing: others,
              });
              expect({
                ...label,
                before: await filtered(call("<", [x, day("2025-01-01")])),
              }).toEqual({
                ...label,
                before: DAYS,
              });
              expect({
                ...label,
                february: await filtered(
                  call("between", [x, lit("2024-02-01", "date"), lit("2024-02-29", "date")]),
                ),
              }).toEqual({ ...label, february: [9] });
              // A range across months holds a day the month does not have (2024-02-31
              // sorts between 29 February and 1 March), and leaves it out; one
              // within a month holds none, and needs no check.
              const range = (from: string, to: string) =>
                filtered(call("time-range", [x, lit(from, "date"), lit(to, "date")]));
              expect({ ...label, across: await range("2024-02-28", "2024-03-02") }).toEqual({
                ...label,
                across: [9],
              });
              expect({ ...label, may: await range("2024-05-01", "2024-06-01") }).toEqual({
                ...label,
                may: [1],
              });
              const years = await ask(
                engine,
                {
                  breakouts: [{ name: "y", expr: call("time-bucket", [x], { unit: "year" }) }],
                  aggregations: [{ name: "n", expr: call("count", []) }],
                },
                through,
              );
              expect({ ...label, years: years.decoded }).toEqual({
                ...label,
                years: [
                  [utc("2024-01-01T00:00:00Z"), DAYS.length],
                  [null, ROWS.length - DAYS.length],
                ],
              });
              // Grouped by the column itself: by the stored column first, each
              // group checked after, and those that name no day merged into one.
              const grouped = await ask(
                engine,
                {
                  breakouts: [{ name: "v", expr: x }],
                  aggregations: [
                    { name: "n", expr: call("count", []) },
                    { name: "least", expr: call("min", [col("id")]) },
                  ],
                },
                through,
              );
              expect({
                ...label,
                grouped: grouped.raw.map((row) => [
                  row[0] === null,
                  Number(row[1]),
                  Number(row[2]),
                ]),
              }).toEqual({
                ...label,
                grouped: [
                  [false, 1, 9],
                  [false, 1, 1],
                  [true, ROWS.length - DAYS.length, Math.min(...others)],
                ],
              });
            }
          }
        });
      }

      it("are missing to a hand-written question's field filter", async () => {
        for (const engine of engines) {
          for (const [name] of COLUMNS) {
            const query: NativeQuery = {
              type: "native",
              version: 1,
              language: "sql",
              datasourceId: DATASOURCE,
              text: `select id from ${nativeTable(engine, TABLE)} t where {{when}} order by id`,
              tags: [
                {
                  name: "when",
                  kind: "field-filter",
                  type: "date-range",
                  field: { schema: schemaOf(engine.id), table: TABLE, column: name, alias: "t" },
                },
              ],
            };
            const info = relation(engine.id).columns.find((column) => column.name === name);
            const rendered = renderNative(
              query,
              { when: { type: "absolute", from: "2024-02-01", to: "2024-02-29" } },
              engine.dialect,
              { reportTimeZone: "UTC", weekStart: 1, now: Date.now(), field: () => info },
            );
            const rows = await engine.raw(rendered.text, rendered.params);
            expect({ engine: engine.name, column: name, ids: ids(rows) }).toEqual({
              engine: engine.name,
              column: name,
              ids: [9],
            });
          }
        }
      });
    });
  },
  { of: [MARIADB, MYSQL] },
);

const where = (dialect: Dialect, type: string, operator: "=" | "<") =>
  compileFor(
    dialect,
    [{ schema: "shop", name: "texts", displayName: "texts", columns: [info("v", "string", type)] }],
    textQuery("shop", "texts", {
      filters: [call(operator, [col("v"), lit("n")])],
      fields: [col("v")],
      orderBy: [{ by: col("v"), direction: "asc" }],
    }),
  ).text;

describe("MySQL's text", () => {
  it("reads MySQL's text by code point, and compares one value as stored where its character set is known", () => {
    const text = "(CONVERT(t0.`v` USING utf8mb4) COLLATE utf8mb4_0900_bin)";
    for (const type of ["enum('z','a','m')", "set('z','a','m')", "varchar(20)", "text"]) {
      const ordered = where(mysql, type, "<");
      expect(ordered).toContain(`(${text} < ?)`);
      expect(ordered).toContain(`ORDER BY (${text} IS NULL), ${text} ASC`);
      expect(where(mysql, type, "=")).toContain(`(${text} = ?)`);
    }
    expect(
      where(mysql, "enum('z','a','m') character set utf8mb4 collate utf8mb4_0900_ai_ci", "="),
    ).toContain(`(t0.\`v\` = ? AND ${text} = ?)`);
    expect(
      where(mysql, "varchar(20) character set latin1 collate latin1_swedish_ci", "="),
    ).toContain(`(t0.\`v\` = (CONVERT(? USING latin1) COLLATE latin1_swedish_ci) AND ${text} = ?)`);
    expect(where(mysql, "int", "<")).not.toContain("CONVERT");
  });
});

forEachEngine(
  ({ engines, it }) => {
    describe("MySQL's and MariaDB's text under a binary collation without padding", () => {
      it("joins on the stored columns, and text under other collations by its characters", async () => {
        for (const on of engines) {
          const exact =
            on.id === "mariadb"
              ? "varchar(10) character set utf8mb4 collate utf8mb4_nopad_bin"
              : "varchar(10) character set utf8mb4 collate utf8mb4_0900_bin";
          const loose = "varchar(10) character set utf8mb4 collate utf8mb4_unicode_ci";
          const codes = ["a", "A", "a ", "b"];
          for (const [name, type] of [
            ["left_codes", exact],
            ["right_codes", exact],
            ["loose_codes", loose],
          ] as const) {
            await on.create(
              name,
              [
                ["id", "int"],
                ["code", type],
              ],
              codes.map((code, index) => [index + 1, code]),
            );
          }
          const schema = schemaOf(on.id);
          const table = (name: string, type: string): RelationInfo => ({
            schema,
            name,
            displayName: name,
            columns: [info("id", "integer", "int"), info("code", "string", type)],
          });
          const joined = async (right: string) => {
            const request = compileFor(
              on.dialect,
              [
                table("left_codes", exact),
                table("right_codes", exact),
                table("loose_codes", loose),
              ],
              textQuery(schema, "left_codes", {
                joins: [
                  {
                    alias: "r",
                    source: { type: "table", schema, table: right },
                    strategy: "inner",
                    on: call("=", [col("code"), col("code", { join: "r" })]),
                  },
                ],
                fields: [col("id"), col("id", { join: "r" })],
                orderBy: [byId, { by: col("id", { join: "r" }), direction: "asc" }],
              }),
            );
            const rows = await on.raw(request.text, request.params, request.kinds);
            return { text: request.text, pairs: rows.map((row) => row.map(Number)) };
          };
          // Equal exactly when the characters are: no case, no trailing spaces.
          const pairs = codes.map((_, index) => [index + 1, index + 1]);
          const stored = await joined("right_codes");
          if (on.id === "mariadb") expect(stored.text).toMatch(/ON \(t0\.`code` = t\d+\.`code`\)/);
          else
            expect(stored.text).toContain("AND CAST(CONVERT(t0.`code` USING utf8mb4) AS BINARY)");
          expect({ engine: on.id, pairs: stored.pairs }).toEqual({ engine: on.id, pairs });
          // A collation that ignores case and trailing spaces is not compared as stored.
          const read = await joined("loose_codes");
          expect(read.text).not.toMatch(/ON \(t0\.`code` = t\d+\.`code`\)/);
          expect({ engine: on.id, pairs: read.pairs }).toEqual({ engine: on.id, pairs });
        }
      });
    });
  },
  { of: [MARIADB, MYSQL] },
);

describe("the MySQL family's exact numbers", () => {
  it("are bound as written, or refused naming the digits after the point the server keeps", () => {
    expectBinding(mysql, [
      [`0.${"1".repeat(30)}`, "bound"],
      [`0.${"1".repeat(31)}`, "30 digits after the point"],
    ]);
    expectBinding(mariadb, [
      [`0.${"1".repeat(38)}`, "bound"],
      [`0.${"1".repeat(39)}`, "38 digits after the point"],
    ]);
  });
});

describe("decimals MySQL and MariaDB refuse by their declared digits", () => {
  /** `stage` over a table of decimal columns of `types` on `dialect`: the refusal's message, or null where it is computed. */
  const refusal = (
    dialect: Dialect,
    types: Record<string, string>,
    stage: Stage,
  ): string | null => {
    const columns = Object.entries(types).map(
      ([name, type]): ColumnInfo => ({
        name,
        displayName: name,
        baseType: "decimal",
        databaseType: type,
        semanticType: null,
        temporalStorage: null,
        primaryKey: false,
        foreignKey: null,
        visibility: "visible",
        display: null,
        fingerprint: null,
      }),
    );
    const query: StructuredQuery = {
      type: "structured",
      version: 1,
      datasourceId: DATASOURCE,
      source: { type: "table", schema: "s", table: "t" },
      stages: [stage],
    };
    const resolved = resolve(
      query,
      metadataFrom([{ schema: "s", name: "t", displayName: "t", columns }]),
    );
    try {
      compile(resolved, dialect, { reportTimeZone: "UTC", weekStart: 1 });
      return null;
    } catch (error) {
      if (isNoviError(error)) return error.message;
      throw error;
    }
  };

  it.each([
    { dialect: mariadb, name: "MariaDB" },
    { dialect: mysql, name: "MySQL" },
  ])(
    "refuse a total on $name where a running total could need more than nine words, saying why",
    ({ dialect, name }) => {
      const total = (type: string) =>
        refusal(
          dialect,
          { d: type },
          { aggregations: [{ name: "v", expr: call("sum", [col("d")]) }] },
        );
      // Fifteen more whole digits, for up to 10^15 rows, and a word for a carry.
      expect(total("decimal(10,2)")).toBeNull();
      expect(total("decimal(38,10)")).toBeNull();
      expect(total("decimal(50,20)")).not.toBeNull();
      expect(total("decimal(65,30)")).toBe(
        `${name} cannot total “d” exactly: together they are declared with more digits than it computes exactly. Ask an administrator for a column type with fewer digits, or use “As a number” on one of them to compute approximately.`,
      );
    },
  );

  it.each([
    { dialect: mariadb, name: "MariaDB" },
    { dialect: mysql, name: "MySQL" },
  ])(
    "refuse on $name few products of money, quantities, and rates, naming the columns",
    ({ dialect, name }) => {
      const types = { money: "decimal(19,4)", quantity: "decimal(10,2)", rate: "decimal(9,6)" };
      const names = Object.keys(types);
      const refused: Record<number, number> = {};
      let message: string | null = null;
      for (let factors = 2; factors <= 5; factors++) {
        refused[factors] = 0;
        const visit = (chosen: string[]) => {
          if (chosen.length < factors) {
            for (const each of names) visit([...chosen, each]);
            return;
          }
          const product = call(
            "*",
            chosen.map((each) => col(each)),
          );
          const why = refusal(dialect, types, {
            custom: [{ name: "v", expr: product }],
            fields: [{ type: "custom", name: "v" }],
          });
          if (why !== null) {
            refused[factors] = (refused[factors] ?? 0) + 1;
            message ??= why;
          }
        };
        visit([]);
      }
      // Of 9, 27, 81, and 243 products; MariaDB computed each refused one exactly.
      expect(refused).toEqual({ 2: 0, 3: 0, 4: 9, 5: 121 });
      expect(message).toMatch(
        new RegExp(
          `^${name} cannot multiply “(money|quantity|rate)”(, “\\w+”)*,? (and “\\w+” )?exactly: together they are declared with more digits than it computes exactly\\. Multiply fewer of them in one step, or ask an administrator for column types with fewer digits, or use “As a number” on one of them to compute approximately\\.$`,
        ),
      );
    },
  );
});

/**
 * MySQL's SQL, asserted as text. No MySQL server runs here unless an address
 * names one (MariaDB, which shares most of its SQL, runs every suite), so for
 * what is MySQL's own these assertions are what checks it.
 */
forEachDialect(
  () => {
    describe("MySQL's SQL, as text", () => {
      const metadata = metadataFrom(
        relations("mysql").map((relation) => ({
          ...relation,
          schema: "shop",
          columns: relation.columns.map((column) =>
            column.foreignKey
              ? { ...column, foreignKey: { ...column.foreignKey, schema: "shop" } }
              : column,
          ),
        })),
      );
      /** Whether a stored date or time names a day, and the column read as missing where not. */
      const namesADay = (column: string) =>
        `(YEAR(${column}) >= 1 AND MONTH(${column}) >= 1 AND DAY(${column}) >= 1 AND DAY(${column}) <= DAY(LAST_DAY(${column})))`;
      const dated = (column: string) => `(CASE WHEN ${namesADay(column)} THEN ${column} END)`;
      it("writes a summary", () => {
        const compiled = compile(resolve(summary("mysql", "shop"), metadata), mysql, WRITTEN);
        // A named zone converts only within the server's range; outside it, missing.
        const convertible = (value: string) =>
          `(FROM_UNIXTIME(NULLIF(UNIX_TIMESTAMP(FROM_UNIXTIME(NULLIF(UNIX_TIMESTAMP(${value}), 0)) + INTERVAL '3:14:08' HOUR_SECOND), 0)) - INTERVAL '3:14:08' HOUR_SECOND)`;
        // A date that names no day is missing, read and filtered alike.
        const month = `CAST(DATE_FORMAT(CONVERT_TZ(${convertible(dated("t0.`created_at`"))}, '+00:00', ?), '%Y-%m-01') AS DATETIME(6))`;
        // Text by code point, whatever the column's collation.
        const category = "(CONVERT(t1.`category` USING utf8mb4) COLLATE utf8mb4_0900_bin)";
        expect(compiled.request.text).toBe(
          [
            `SELECT ${month} AS c0, ${category} AS c1, SUM(t0.\`total\`) AS c2`,
            "FROM `shop`.`orders` AS t0",
            "LEFT JOIN `shop`.`products` AS t1 ON t0.`product_id` = t1.`id`",
            // The stored column first, so its index serves the filter, then the text exactly.
            `WHERE (t0.\`status\` = ? AND (CONVERT(t0.\`status\` USING utf8mb4) COLLATE utf8mb4_0900_bin) = ?) AND (((t0.\`created_at\` >= CAST(? AS DATETIME(6))) AND ${namesADay("t0.`created_at`")}))`,
            "GROUP BY 1, 2",
            // Outputs by their expressions: inside one, an alias names an input's column first.
            // Missing values sort last descending already.
            `ORDER BY SUM(t0.\`total\`) DESC, (${month} IS NULL), ${month} ASC, (${category} IS NULL), ${category} ASC`,
            "LIMIT 10",
          ].join("\n"),
        );
        expect(compiled.request.params).toEqual([
          "America/New_York",
          "paid",
          "paid",
          "2026-01-01 05:00:00.000",
          "America/New_York",
          "America/New_York",
        ]);
      });

      it("sends instants reach the driver as ISO text, and booleans stored as numbers are not zero", () => {
        const query = {
          ...tableQuery("mysql", "orders", {
            filters: [call("=", [col("active", { via: ["user_id"] }), lit(true)])],
            fields: [col("created_at"), col("total")],
          }),
          source: { type: "table", schema: "shop", table: "orders" },
        } as StructuredQuery;
        const compiled = compile(resolve(query, metadata), mysql, { ...WRITTEN, maxRows: 5 });
        expect(compiled.request.text).toBe(
          [
            `SELECT DATE_FORMAT(${dated("t0.`created_at`")}, '%Y-%m-%dT%H:%i:%s.%fZ') AS c0, t0.\`total\` AS c1`,
            "FROM `shop`.`orders` AS t0",
            "LEFT JOIN `shop`.`people` AS t1 ON t0.`user_id` = t1.`id`",
            // True is any number but zero, as it is shown; a range of the stored column.
            "WHERE (t1.`active` <> 0)",
            // Rows cut by a limit come in the order of the table's key.
            "ORDER BY t0.`id` ASC",
            "LIMIT 5",
          ].join("\n"),
        );
        expect(compiled.request.params).toEqual([]);
        expect(compiled.decoding[0]).toEqual({ baseType: "datetime", time: "instant" });
      });

      it("writes text matching, division, weeks, and case-sensitive matches", () => {
        const query = {
          ...tableQuery("mysql", "events", {
            custom: [
              { name: "ratio", expr: call("/", [col("count"), col("amount")]) },
              { name: "week", expr: call("time-bucket", [col("day")], { unit: "week" }) },
            ],
            filters: [
              call("contains", [col("label"), lit("50%_off")]),
              call("starts-with", [col("label"), lit("A")], { caseSensitive: true }),
            ],
            fields: [
              { type: "custom", name: "ratio" },
              { type: "custom", name: "week" },
            ],
          }),
          source: { type: "table", schema: "shop", table: "events" },
        } as StructuredQuery;
        const compiled = compile(resolve(query, metadata), mysql, {
          ...WRITTEN,
          reportTimeZone: "UTC",
        });
        const [select, from, where, order, limit] = compiled.request.text.split("\n");
        const day = dated("t0.`day`");
        expect(select).toBe(
          `SELECT (CAST(t0.\`count\` AS DOUBLE) / NULLIF(t0.\`amount\`, 0)) AS c0, DATE(CAST(DATE_SUB(DATE(CAST(${day} AS DATETIME(6))), INTERVAL MOD(DAYOFWEEK(CAST(${day} AS DATETIME(6))) - 1 + 7 - CAST(? AS SIGNED), 7) DAY) AS DATETIME(6))) AS c1`,
        );
        expect(from).toBe("FROM `shop`.`events` AS t0");
        // Both sides are case-folded by fixed case tables and compared by code point.
        const label = "(CONVERT(t0.`label` USING utf8mb4) COLLATE utf8mb4_0900_bin)";
        expect(where).toMatch(/^WHERE \(\((REPLACE\()+LOWER\(REPLACE\(/u);
        expect(where).toContain(
          `LOWER(REPLACE((CONVERT(${label} USING utf8mb4) COLLATE utf8mb4_0900_bin), 'İ', '\ufdd0')), 'ſ', 's')`,
        );
        expect(where).toContain("'ẛ', 'ṡ') COLLATE utf8mb4_0900_bin) LIKE (");
        expect(where).toContain(
          "LOWER(REPLACE((CONVERT(? USING utf8mb4) COLLATE utf8mb4_0900_bin), 'İ', '\ufdd0'))",
        );
        expect(where).toContain(
          `ESCAPE '!') AND ((CONVERT(${label} USING utf8mb4) COLLATE utf8mb4_0900_bin) LIKE (CONVERT(? USING utf8mb4) COLLATE utf8mb4_0900_bin) ESCAPE '!')`,
        );
        expect(order).toBe("ORDER BY t0.`id` ASC");
        expect(limit).toBe("LIMIT 2000");
        expect(compiled.request.params).toEqual([1, "%50!%!_off%", "A%"]);
      });

      it("refuses full joins", () => {
        const join = {
          ...tableQuery("mysql", "orders", {
            joins: [
              {
                alias: "p",
                source: { type: "table", schema: "shop", table: "products" },
                strategy: "full",
                on: call("=", [col("product_id"), col("id", { join: "p" })]),
              },
            ],
          }),
          source: { type: "table", schema: "shop", table: "orders" },
        } as StructuredQuery;
        const joined = tryCompile(resolve(join, metadata), mysql, {
          reportTimeZone: "UTC",
          weekStart: 1,
        });
        expect(joined.ok === false && joined.diagnostics.map((d) => d.path)).toEqual([
          "stages[0].joins[0]",
        ]);
      });

      it("maps its errors to Novi's codes without exposing their text", () => {
        expect(mysql.mapError({ errno: 3024 }).code).toBe("query-timeout");
        expect(mysql.mapError({ errno: 1045 }).code).toBe("datasource-unavailable");
        expect(mysql.mapError("weird").code).toBe("query-failed");
      });
    });
  },
  { of: [MYSQL] },
);
