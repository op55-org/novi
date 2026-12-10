import type {
  ColumnInfo,
  NativeQuery,
  QueryColumn,
  RelationInfo,
  Stage,
  StructuredQuery,
} from "@novi/core";
import { call, col, lit, metadataFrom } from "@novi/core";
import { resolve } from "@novi/query";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Dialect } from "../src/index.ts";
import { compile, mysql, postgres } from "../src/index.ts";
import { type Engine, openEngines } from "./engines.ts";
import { DATASOURCE, type EngineId, nativeTable, SCHEMAS } from "./fixtures.ts";

/**
 * Columns offered as text whose stored type is not text (an enum, a UUID,
 * an address, padded text) mean what text means in every operation:
 * sorting, smallest and largest, comparison, and text functions, with
 * every expected answer worked out here from the values' text. A filter
 * for one value still compares the stored column where the dialect can
 * write it so, and gives no rows, not an error, for text the type cannot
 * hold.
 */

type Column = {
  name: string;
  /** The engine's type. */
  type: string;
  /** A statement that makes the type, where the engine needs one. */
  before?: string;
  /** One value a row, rows 1 to 4, as text. */
  values: readonly (string | null)[];
  /** Text that is no value's text, though the type may read some of it as one. */
  foreign: readonly string[];
  /** Whether a filter for one value compares the stored column. */
  stored: boolean;
  /**
   * The type a driver reports for the column of a native question, and
   * whether a filter for one value compares it as stored, where they
   * differ from the table's.
   */
  native?: { type: string; stored: boolean };
};

const TABLE = "texts";
const UUIDS = [
  "ffffffff-0000-0000-0000-000000000000",
  "00000000-0000-0000-0000-0000000000ff",
  "0000ffff-0000-0000-0000-000000000000",
  null,
];
const LOUD_UUID = (UUIDS[0] as string).toUpperCase();
const IPV4 = ["10.0.0.10", "10.0.0.2", "9.0.0.1", null];
const MOODS = ["z", "a", "m", null];

/**
 * The MySQL family's text columns: an `ENUM` and a `SET`, and text in older
 * character sets under collations that ignore case, accents, and trailing
 * spaces, all compared by code point. A driver names a table column's type
 * with its character set and collation; a native question's result column
 * has no such name, so a filter compares its text.
 */
const MYSQL_FAMILY: Column[] = [
  {
    name: "mood",
    type: "enum('z','a','m') character set utf8mb4 collate utf8mb4_unicode_ci",
    values: MOODS,
    foreign: ["q", "Z", "z "],
    stored: true,
    native: { type: "text", stored: false },
  },
  {
    name: "moods",
    type: "set('z','a','m') character set utf8mb4 collate utf8mb4_unicode_ci",
    values: MOODS,
    foreign: ["q", "A", "a,z"],
    stored: true,
    native: { type: "text", stored: false },
  },
  {
    name: "old",
    type: "varchar(20) character set latin1 collate latin1_swedish_ci",
    values: ["Ab", "ab", "?", null],
    // An emoji is "?" in latin1, and the collation ignores case and trailing spaces.
    foreign: ["\u{1F600}", "AB", "ab "],
    stored: true,
    native: { type: "text", stored: false },
  },
  {
    name: "three",
    type: "varchar(20) character set utf8mb3 collate utf8mb3_general_ci",
    values: ["\u00c9a", "\u00e9a", "e", null],
    foreign: ["ea", "\u{1F600}"],
    stored: true,
    native: { type: "text", stored: false },
  },
];

const COLUMNS: Partial<Record<EngineId, Column[]>> = {
  clickhouse: [
    {
      name: "mood",
      type: "Enum8('z' = 1, 'a' = 2, 'm' = 3)",
      values: MOODS,
      foreign: ["q"],
      stored: true,
    },
    { name: "uid", type: "UUID", values: UUIDS, foreign: ["nope", LOUD_UUID], stored: true },
    { name: "ip4", type: "IPv4", values: IPV4, foreign: ["nope", "010.0.0.2"], stored: true },
    {
      name: "ip6",
      type: "IPv6",
      values: ["2001:db8::1", "::1", "fe80::1", null],
      foreign: ["nope"],
      stored: false,
    },
    {
      name: "code",
      type: "FixedString(4)",
      values: ["ab", "abc", "b", null],
      foreign: ["abcde"],
      stored: true,
    },
  ],
  duckdb: [
    { name: "mood", type: "ENUM('z', 'a', 'm')", values: MOODS, foreign: ["q"], stored: true },
    { name: "uid", type: "UUID", values: UUIDS, foreign: ["nope", LOUD_UUID], stored: true },
  ],
  mariadb: MYSQL_FAMILY,
  mysql: MYSQL_FAMILY,
  postgres: [
    {
      name: "mood",
      type: "mood",
      before: "CREATE TYPE mood AS ENUM ('z', 'a', 'm')",
      values: MOODS,
      foreign: ["q"],
      stored: false,
    },
    { name: "uid", type: "uuid", values: UUIDS, foreign: ["nope", LOUD_UUID], stored: true },
    { name: "ip", type: "inet", values: IPV4, foreign: ["nope", "10.0.0.2/32"], stored: false },
    {
      name: "code",
      type: "character(4)",
      values: ["ab", "abc", "b", null],
      foreign: ["ab ", "abcde"],
      stored: true,
    },
    {
      name: "doc",
      type: "xml",
      values: ["<b/>", "<a/>", "<c/>", null],
      foreign: ["<d/>"],
      stored: false,
    },
  ],
};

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
  primaryKey: false,
  foreignKey: null,
  visibility: "visible",
  display: null,
  fingerprint: null,
});

const integer = (engine: EngineId) =>
  engine === "clickhouse"
    ? "Int32"
    : engine === "mariadb" || engine === "mysql"
      ? "int"
      : "integer";

function relation(engine: EngineId): RelationInfo {
  return {
    schema: SCHEMAS[engine],
    name: TABLE,
    displayName: TABLE,
    columns: [
      info("id", "integer", integer(engine)),
      ...(COLUMNS[engine] ?? []).map((column) => info(column.name, "string", column.type)),
    ],
  };
}

function compileFor(
  dialect: Dialect,
  relations: RelationInfo[],
  query: StructuredQuery,
  native?: { columns: QueryColumn[]; query: NativeQuery },
) {
  const questions: Record<string, { name: string; columns: QueryColumn[] }> =
    native === undefined ? {} : { [NATIVE]: { name: "Texts", columns: native.columns } };
  const resolved = resolve(query, metadataFrom(relations, questions));
  expect(resolved.diagnostics).toEqual([]);
  return compile(resolved, dialect, {
    reportTimeZone: "UTC",
    weekStart: 1,
    ...(native === undefined
      ? {}
      : { questions: { [NATIVE]: { type: "native" as const, query: native.query, values: {} } } }),
  }).request;
}

/**
 * How a question reads the test table: as a table, or as a native question
 * (`SELECT *`) whose columns carry the types its driver reports.
 */
type Through = "table" | "native question";
const NATIVE = "texts";

/** The test table as a native question, its columns with the driver's type names. */
function nativeOf(engine: Engine): { columns: QueryColumn[]; query: NativeQuery } {
  const native = (name: string) =>
    (COLUMNS[engine.id] ?? []).find((column) => column.name === name)?.native;
  return {
    columns: relation(engine.id).columns.map((column) => ({
      name: column.name,
      displayName: column.displayName,
      baseType: column.baseType,
      kind: "raw",
      role: "dimension",
      databaseType:
        native(column.name)?.type ??
        (engine.id === "clickhouse" && column.name !== "id"
          ? `Nullable(${column.databaseType})`
          : (column.databaseType ?? undefined)),
    })),
    query: {
      type: "native",
      version: 1,
      language: "sql",
      datasourceId: DATASOURCE,
      text: `select * from ${nativeTable(engine, TABLE)}`,
      tags: [],
    },
  };
}

const tableQuery = (schema: string | null, table: string, stage: Stage): StructuredQuery => ({
  type: "structured",
  version: 1,
  datasourceId: DATASOURCE,
  source: { type: "table", schema, table },
  stages: [stage],
});

const compiled = (engine: Engine, stage: Stage, through: Through = "table") =>
  through === "table"
    ? compileFor(
        engine.dialect,
        [relation(engine.id)],
        tableQuery(SCHEMAS[engine.id], TABLE, stage),
      )
    : compileFor(
        engine.dialect,
        [relation(engine.id)],
        {
          type: "structured",
          version: 1,
          datasourceId: DATASOURCE,
          source: { type: "question", questionId: NATIVE },
          stages: [stage],
        },
        nativeOf(engine),
      );

const text = (value: unknown): string | null =>
  value === null || value === undefined ? null : String(value);

/** The statement's rows, as text. */
async function rows(
  engine: Engine,
  stage: Stage,
  through: Through = "table",
): Promise<(string | null)[][]> {
  const request = compiled(engine, stage, through);
  const result = await engine.raw(request.text, request.params, request.kinds);
  return result.map((row) => row.map(text));
}

/** The statement's last column, as text. */
const last = async (engine: Engine, stage: Stage, through: Through = "table") =>
  (await rows(engine, stage, through)).map((row) => row[row.length - 1] ?? null);

let engines: Engine[] = [];
beforeAll(async () => {
  engines = (await openEngines()).filter((engine) => COLUMNS[engine.id] !== undefined);
  for (const engine of engines) {
    const columns = COLUMNS[engine.id] ?? [];
    for (const column of columns) if (column.before) await engine.raw(column.before, []);
    await engine.create(
      TABLE,
      [
        ["id", integer(engine.id)],
        ...columns.map((column): [string, string] => [column.name, column.type]),
      ],
      [0, 1, 2, 3].map((row) => [row + 1, ...columns.map((column) => column.values[row] ?? null)]),
    );
  }
}, 60_000);
afterAll(async () => {
  for (const engine of engines) await engine.close();
});

const byId = { by: col("id"), direction: "asc" } as const;

/** Text in code-point order (ASCII here, so every collation agrees). */
const textOrder = (values: readonly (string | null)[]) =>
  values
    .filter((value): value is string => value !== null)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

const cases = Object.entries(COLUMNS).flatMap(([engine, columns]) =>
  (columns ?? []).flatMap((column) =>
    (["table", "native question"] as const).map((through) => ({
      engine: engine as EngineId,
      column,
      through,
    })),
  ),
);

describe.each(cases)(
  "$column.type on $engine, read as a $through",
  ({ engine: id, column, through }) => {
    const engine = () => engines.find((each) => each.id === id);
    const name = column.name;
    const sorted = textOrder(column.values);
    const present = (keep: (value: string) => boolean) =>
      column.values.filter((value): value is string => value !== null && keep(value));
    const filtered = (on: Engine, filter: ReturnType<typeof call>) =>
      last(on, { filters: [filter], fields: [col("id"), col(name)], orderBy: [byId] }, through);

    it("sorts as text, missing last", async () => {
      const on = engine();
      if (on === undefined) return;
      const order = (direction: "asc" | "desc") =>
        last(on, { fields: [col(name)], orderBy: [{ by: col(name), direction }] }, through);
      expect(await order("asc")).toEqual([...sorted, null]);
      expect(await order("desc")).toEqual([...[...sorted].reverse(), null]);
    });

    it("takes its smallest and largest as text", async () => {
      const on = engine();
      if (on === undefined) return;
      const extreme = (fn: string) =>
        last(on, { aggregations: [{ name: "v", expr: call(fn, [col(name)]) }] }, through);
      expect(await extreme("min")).toEqual([sorted[0]]);
      expect(await extreme("max")).toEqual([sorted[sorted.length - 1]]);
    });

    it("compares by order as text", async () => {
      const on = engine();
      if (on === undefined) return;
      const pivot = sorted[1] as string;
      expect(await filtered(on, call("<", [col(name), lit(pivot)]))).toEqual(
        present((value) => value < pivot),
      );
      expect(await filtered(on, call(">=", [col(name), lit(pivot)]))).toEqual(
        present((value) => value >= pivot),
      );
    });

    it("finds one value, and none for text the type cannot hold", async () => {
      const on = engine();
      if (on === undefined) return;
      const one = column.values[1] as string;
      expect(await filtered(on, call("=", [col(name), lit(one)]))).toEqual([one]);
      // A missing value is not the value.
      expect(await filtered(on, call("!=", [col(name), lit(one)]))).toEqual(
        column.values.filter((value) => value !== one),
      );
      for (const foreign of column.foreign) {
        expect(await filtered(on, call("=", [col(name), lit(foreign)]))).toEqual([]);
      }
      const list = [lit(one), ...column.foreign.map((value) => lit(value))];
      expect(await filtered(on, call("in", [col(name), ...list]))).toEqual([one]);
      // Two columns stored alike, compared as stored where the dialect can.
      expect(await filtered(on, call("=", [col(name), col(name)]))).toEqual(present(() => true));
    });

    it("finds one value beside custom columns built on each other", async () => {
      const on = engine();
      if (on === undefined) return;
      const one = column.values[1] as string;
      // The filter reads the deepest custom column, so it is applied after the
      // selects that compute them, which pass the column on.
      const found = await last(
        on,
        {
          custom: [
            { name: "upper", expr: call("upper", [col(name)]) },
            { name: "again", expr: call("lower", [{ type: "custom", name: "upper" }]) },
          ],
          filters: [
            call("and", [
              call("=", [col(name), lit(one)]),
              call("not-null", [{ type: "custom", name: "again" }]),
            ]),
          ],
          fields: [col("id"), col(name)],
          orderBy: [byId],
        },
        through,
      );
      expect(found).toEqual([one]);
    });

    it("compares the stored column for one value, or a list of them, where it can", () => {
      const on = engine();
      if (on === undefined) return;
      const whereOf = (filter: ReturnType<typeof call>) => {
        const request = compiled(on, { filters: [filter], fields: [col(name)] }, through);
        return (request.text.split("WHERE")[1] ?? "").trimStart();
      };
      // A table's column by its name; a native question's by its position.
      const position = (COLUMNS[id] ?? []).indexOf(column) + 1;
      const quoted =
        through === "native question"
          ? `t\\d+\\.c${position}`
          : `t0\\.${on.dialect.quoteIdentifier(name).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`;
      const stored =
        through === "native question" ? (column.native?.stored ?? column.stored) : column.stored;
      const one = whereOf(call("=", [col(name), lit("x")]));
      expect({ one, stored: new RegExp(`^\\(${quoted} = `).test(one) }).toEqual({ one, stored });
      const list = whereOf(call("in", [col(name), lit("x"), lit("y"), lit(null)]));
      expect({ list, stored: new RegExp(`^\\(\\(${quoted} = `).test(list) }).toEqual({
        list,
        stored,
      });
    });

    it("is text to text functions", async () => {
      const on = engine();
      if (on === undefined) return;
      const scalar = (fn: string) =>
        last(
          on,
          {
            custom: [{ name: "f", expr: call(fn, [col(name)]) }],
            fields: [col("id"), { type: "custom", name: "f" }],
            orderBy: [byId],
          },
          through,
        );
      expect(await scalar("upper")).toEqual(
        column.values.map((value) => value?.toUpperCase() ?? null),
      );
      expect(await scalar("length")).toEqual(
        column.values.map((value) => (value === null ? null : String([...value].length))),
      );
      const needle = (sorted[0] as string).slice(0, 2).toUpperCase();
      expect(await filtered(on, call("contains", [col(name), lit(needle)]))).toEqual(
        present((value) => value.toUpperCase().includes(needle)),
      );
    });

    it("groups by its text", async () => {
      const on = engine();
      if (on === undefined) return;
      const groups = await rows(
        on,
        {
          breakouts: [{ name: "g", expr: col(name) }],
          aggregations: [{ name: "n", expr: call("count", []) }],
        },
        through,
      );
      expect(groups.map((row) => row[0] ?? null)).toEqual([...sorted, null]);
    });
  },
);

describe("text on engines with no server here", () => {
  const where = (dialect: Dialect, type: string, operator: "=" | "<") =>
    compileFor(
      dialect,
      [{ schema: "shop", name: TABLE, displayName: TABLE, columns: [info("v", "string", type)] }],
      tableQuery("shop", TABLE, {
        filters: [call(operator, [col("v"), lit("n")])],
        fields: [col("v")],
        orderBy: [{ by: col("v"), direction: "asc" }],
      }),
    ).text;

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

  it("leaves PostgreSQL's text types as they are and reads citext as text", () => {
    for (const type of ["text", "character varying(20)", "character varying", '"char"', "name"]) {
      expect(where(postgres, type, "<")).toContain('(t0."v" < ');
    }
    expect(where(postgres, "citext", "<")).toContain('(CAST(t0."v" AS text) < ');
  });
});

describe("a foreign key stored as a UUID", () => {
  it("joins on the stored columns", async () => {
    for (const on of engines.filter((engine) => engine.id === "postgres")) {
      const [ada, nobody] = [UUIDS[1] as string, UUIDS[0] as string];
      await on.create(
        "owners",
        [
          ["id", "uuid"],
          ["name", "text"],
        ],
        [[ada, "Ada"]],
      );
      await on.create(
        "pets",
        [
          ["id", "integer"],
          ["owner_id", "uuid"],
        ],
        [
          [1, ada],
          [2, nobody],
        ],
      );
      const schema = SCHEMAS.postgres;
      const owners: RelationInfo = {
        schema,
        name: "owners",
        displayName: "owners",
        columns: [
          { ...info("id", "string", "uuid"), primaryKey: true },
          info("name", "string", "text"),
        ],
      };
      const pets: RelationInfo = {
        schema,
        name: "pets",
        displayName: "pets",
        columns: [
          info("id", "integer", "integer"),
          {
            ...info("owner_id", "string", "uuid"),
            foreignKey: { schema, table: "owners", column: "id" },
          },
        ],
      };
      const request = compileFor(
        on.dialect,
        [owners, pets],
        tableQuery(schema, "pets", {
          fields: [col("id"), col("name", { via: ["owner_id"] })],
          orderBy: [byId],
        }),
      );
      expect(request.text).toMatch(/ON t0\."owner_id" = t\d+\."id"/);
      const result = await on.raw(request.text, request.params, request.kinds);
      expect({ engine: on.name, rows: result.map((row) => row.map(text)) }).toEqual({
        engine: on.name,
        rows: [
          ["1", "Ada"],
          ["2", null],
        ],
      });
    }
  });
});

describe("MySQL's and MariaDB's text under a binary collation without padding", () => {
  it("joins on the stored columns, and text under other collations by its characters", async () => {
    for (const on of engines.filter((engine) => engine.id === "mariadb" || engine.id === "mysql")) {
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
      const schema = SCHEMAS[on.id];
      const table = (name: string, type: string): RelationInfo => ({
        schema,
        name,
        displayName: name,
        columns: [info("id", "integer", "int"), info("code", "string", type)],
      });
      const joined = async (right: string) => {
        const request = compileFor(
          on.dialect,
          [table("left_codes", exact), table("right_codes", exact), table("loose_codes", loose)],
          tableQuery(schema, "left_codes", {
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
      expect(stored.text).toMatch(/ON \(t0\.`code` = t\d+\.`code`\)/);
      expect({ engine: on.id, pairs: stored.pairs }).toEqual({ engine: on.id, pairs });
      // A collation that ignores case and trailing spaces is not compared as stored.
      const read = await joined("loose_codes");
      expect(read.text).not.toMatch(/ON \(t0\.`code` = t\d+\.`code`\)/);
      expect({ engine: on.id, pairs: read.pairs }).toEqual({ engine: on.id, pairs });
    }
  });
});

describe("ClickHouse reads only the granules one value or a list of them needs", () => {
  it("on a sorted IPv4 column", async (context) => {
    const all = await openEngines();
    const on = all.find((engine) => engine.id === "clickhouse");
    if (on === undefined) {
      for (const engine of all) await engine.close();
      context.skip();
      return;
    }
    try {
      const schema = SCHEMAS.clickhouse as string;
      await on.raw(
        `CREATE TABLE \`${schema}\`.\`addresses\` (\`id\` UInt64, \`ip\` IPv4)
         ENGINE = MergeTree ORDER BY (\`ip\`) SETTINGS index_granularity = 1024`,
        [],
      );
      await on.raw(
        `INSERT INTO \`${schema}\`.\`addresses\` SELECT number, toIPv4(167772160 + number) FROM numbers(200000)`,
        [],
      );
      const relation: RelationInfo = {
        schema,
        name: "addresses",
        displayName: "addresses",
        columns: [info("id", "integer", "UInt64"), info("ip", "string", "IPv4")],
      };
      const read = async (filter: ReturnType<typeof call>) => {
        const request = compileFor(
          on.dialect,
          [relation],
          tableQuery(schema, "addresses", { filters: [filter], fields: [col("id")] }),
        );
        const rows = await on.raw(request.text, request.params, request.kinds);
        const plan = (await on.raw(`EXPLAIN indexes = 1 ${request.text}`, request.params))
          .map((row) => String(row[0]))
          .join("\n");
        const granules = /Parts: \d+ \| Granules: (\d+)/.exec(plan)?.[1];
        return { rows: rows.map((row) => String(row[0])), granules: Number(granules) };
      };
      // 10.0.0.2 is 167772162: row 2.
      expect(await read(call("=", [col("ip"), lit("10.0.0.2")]))).toEqual({
        rows: ["2"],
        granules: 1,
      });
      expect(await read(call("in", [col("ip"), lit("10.0.0.2"), lit("nope"), lit(null)]))).toEqual({
        rows: ["2"],
        granules: 1,
      });
    } finally {
      for (const engine of all) await engine.close();
    }
  }, 60_000);
});
