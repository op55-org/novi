import type { Cell, Script, Scripted, StandInColumn, Submitted } from "./snowflake-standin.ts";

/**
 * The conformance suite's fixture as the stand-in answers it: a small
 * catalog, read through `INFORMATION_SCHEMA` and `SHOW … KEYS` as
 * Snowflake's reference describes them, and the rows of the statements the
 * suite and the Snowflake descriptor (`test/engines/snowflake.ts`) run. A
 * statement it does not know is refused as a mistake in the SQL.
 */

export interface FixtureColumn {
  name: string;
  /** As `INFORMATION_SCHEMA.COLUMNS` gives it. */
  type: string;
  characters?: number;
  precision?: number;
  scale?: number;
  fraction?: number;
  nullable?: boolean;
  comment?: string;
}

export interface FixtureTable {
  schema: string;
  name: string;
  type?: string;
  comment?: string;
  rows?: number;
  clustering?: string;
  hybrid?: boolean;
  columns: FixtureColumn[];
  primaryKey?: string[];
  foreignKeys?: FixtureKey[];
}

/** A foreign key: its columns, and those of the other table they refer to, in the same order. */
export interface FixtureKey {
  columns: string[];
  schema: string;
  table: string;
  to: string[];
}

export interface FixtureCatalog {
  database: string;
  schemas: string[];
  tables: FixtureTable[];
}

const text = (name: string): StandInColumn => ({ name, type: "TEXT", length: 16_777_216 });
const whole = (name: string, precision = 38): StandInColumn => ({
  name,
  type: "FIXED",
  precision,
  scale: 0,
});
const cell = (value: string | number | undefined): Cell =>
  value === undefined ? null : String(value);

/** As Snowflake orders text that has no collation: by its UTF-8 bytes. */
const order = (one: string, other: string): number =>
  Buffer.compare(Buffer.from(one), Buffer.from(other));

/** The names a statement gives its columns (`… AS "name"`), in order. */
const aliases = (statement: string): string[] =>
  [...statement.matchAll(/ AS "([a-z]+)"/g)].map((match) => match[1] ?? "");

/** Rows whose values are named, in the order the statement names them. */
function named(statement: string, rows: Record<string, Cell>[]): Scripted {
  const names = aliases(statement);
  return {
    columns: names.map(text),
    rows: rows.map((row) =>
      names.map((name) => {
        const value = row[name];
        if (value === undefined) throw new Error(`The fixture has no ${name} to give.`);
        return value;
      }),
    ),
  };
}

const KEY_COLUMNS = {
  PRIMARY: ["database_name", "schema_name", "table_name", "column_name", "key_sequence"],
  IMPORTED: [
    "pk_database_name",
    "pk_schema_name",
    "pk_table_name",
    "pk_column_name",
    "fk_database_name",
    "fk_schema_name",
    "fk_table_name",
    "fk_column_name",
    "key_sequence",
    "fk_name",
  ],
};

/** What `catalog` answers a statement that reads it; undefined for any other. */
export function catalogAnswer(
  catalog: FixtureCatalog,
  { statement, bindings }: Submitted,
): Scripted | undefined {
  const bound = bindings.map((each) => each.value ?? "");
  const inSchema = (schema: string | undefined) =>
    catalog.tables
      .filter((table) => table.schema === schema)
      .sort((one, other) => order(one.name, other.name));
  if (/FROM INFORMATION_SCHEMA\.SCHEMATA\b/.test(statement)) {
    const names = [...catalog.schemas, "INFORMATION_SCHEMA"].sort(order);
    return named(
      statement,
      names.filter((name) => order(name, bound[0] ?? "") >= 0).map((name) => ({ name })),
    );
  }
  if (/FROM INFORMATION_SCHEMA\.TABLES\b/.test(statement)) {
    const [schema, after = ""] = bound;
    const limit = Number(/\bLIMIT (\d+)$/.exec(statement)?.[1]);
    return named(
      statement,
      inSchema(schema)
        .filter((table) => order(table.name, after) > 0)
        .slice(0, limit)
        .map((table) => ({
          name: table.name,
          type: table.type ?? "BASE TABLE",
          comment: table.comment ?? "",
          rows: cell(table.rows),
          clustering: cell(table.clustering),
          hybrid: table.hybrid === true ? "YES" : "NO",
        })),
    );
  }
  if (/FROM INFORMATION_SCHEMA\.COLUMNS\b/.test(statement)) {
    const [schema, first = "", last = ""] = bound;
    return named(
      statement,
      inSchema(schema)
        .filter((table) => order(table.name, first) >= 0 && order(table.name, last) <= 0)
        .flatMap((table) =>
          table.columns.map((column) => ({
            table: table.name,
            name: column.name,
            type: column.type,
            nullable: column.nullable === false ? "NO" : "YES",
            comment: cell(column.comment),
            characters: cell(column.characters),
            precision: cell(column.precision),
            scale: cell(column.scale),
            fraction: cell(column.fraction),
          })),
        ),
    );
  }
  const keys = /^SHOW (PRIMARY|IMPORTED) KEYS IN SCHEMA "((?:[^"]|"")+)"$/.exec(statement);
  if (keys !== null) {
    const what = keys[1] === "PRIMARY" ? "PRIMARY" : "IMPORTED";
    const tables = inSchema(keys[2]?.replaceAll('""', '"'));
    const { database } = catalog;
    return {
      columns: KEY_COLUMNS[what].map(text),
      rows: tables.flatMap((table) =>
        what === "PRIMARY"
          ? (table.primaryKey ?? []).map((column, index) => [
              database,
              table.schema,
              table.name,
              column,
              String(index + 1),
            ])
          : (table.foreignKeys ?? []).flatMap((key, at) =>
              // A row for each column of a key, counted from 1 in it.
              key.columns.map((column, index) => [
                database,
                key.schema,
                key.table,
                key.to[index] ?? null,
                database,
                table.schema,
                table.name,
                column,
                String(index + 1),
                `SYS_CONSTRAINT_${table.name}_${at}`,
              ]),
            ),
      ),
    };
  }
  return undefined;
}

/** The conformance suite's fixture, its names in small letters as the suite gives them. */
export const SCHEMA = "novi_conformance";
const id: FixtureColumn = { name: "id", type: "NUMBER", precision: 38, scale: 0, nullable: false };
const orderColumns: FixtureColumn[] = [
  id,
  { name: "customer_id", type: "NUMBER", precision: 38, scale: 0 },
  { name: "total", type: "NUMBER", precision: 12, scale: 2 },
  { name: "created_at", type: "TIMESTAMP_NTZ", fraction: 9 },
];
const CATALOG = (database: string): FixtureCatalog => ({
  database,
  schemas: [SCHEMA],
  tables: [
    {
      schema: SCHEMA,
      name: "customers",
      comment: "People who buy",
      rows: 3,
      clustering: 'LINEAR("id")',
      columns: [
        id,
        {
          name: "name",
          type: "TEXT",
          characters: 256,
          nullable: false,
          comment: "Full name",
        },
      ],
      primaryKey: ["id"],
    },
    {
      schema: SCHEMA,
      name: "orders",
      rows: 3,
      columns: orderColumns,
      primaryKey: ["id"],
      foreignKeys: [{ columns: ["customer_id"], schema: SCHEMA, table: "customers", to: ["id"] }],
    },
    { schema: SCHEMA, name: "big_orders", type: "VIEW", columns: orderColumns },
    { schema: SCHEMA, name: "types_demo", rows: 2, columns: [id] },
    {
      schema: SCHEMA,
      name: "branches",
      columns: ["region", "number"].map((name) => ({ ...id, name })),
      primaryKey: ["region", "number"],
    },
    {
      schema: SCHEMA,
      name: "visits",
      columns: [id, ...["region", "branch"].map((name) => ({ ...id, name, nullable: true }))],
      primaryKey: ["id"],
      foreignKeys: [
        {
          columns: ["region", "branch"],
          schema: SCHEMA,
          table: "branches",
          to: ["region", "number"],
        },
      ],
    },
  ],
});

const CUSTOMERS = ["Ann Okafor", "Bo Lindqvist", "O'Brien; DROP TABLE customers"];

/** `types_demo`: a row of every type, as the API writes each unasked (`timeIn`), and a row of nulls. */
const TYPES: [StandInColumn, string][] = [
  [whole("small_int"), "42"],
  [whole("big_int"), "9007199254740993"],
  [{ name: "ratio", type: "REAL" }, "1.25"],
  [{ name: "amount", type: "FIXED", precision: 12, scale: 2 }, "12345.67"],
  [{ name: "wide", type: "FIXED", precision: 38, scale: 6 }, "12345678901234567890.123000"],
  [{ name: "flag", type: "BOOLEAN" }, "true"],
  [{ name: "day", type: "DATE" }, "19792"],
  [{ name: "local_ts", type: "TIMESTAMP_NTZ", scale: 9 }, "1710073800.000000000"],
  [{ name: "instant", type: "TIMESTAMP_LTZ", scale: 9 }, "1710073800.000000000"],
  [{ name: "clock", type: "TIME", scale: 9 }, "49530.000000000"],
  [{ name: "doc", type: "VARIANT" }, '{\n  "a": 1\n}'],
  [{ name: "bytes", type: "BINARY", length: 8_388_608 }, "0102"],
  [{ name: "label", type: "TEXT", length: 64 }, "héllo"],
];

/** Constants the suite selects, and the value the API writes for each. */
const CONSTANTS: Readonly<Record<string, [StandInColumn, string]>> = {
  "SELECT DATE '0001-01-01'": [{ name: "D", type: "DATE" }, "-719162"],
  "SELECT DATE '9999-12-31'": [{ name: "D", type: "DATE" }, "2932896"],
  "SELECT CAST('0001-01-01 00:00:00' AS TIMESTAMP_NTZ)": [
    { name: "T", type: "TIMESTAMP_NTZ", scale: 9 },
    "-62135596800.000000000",
  ],
  "SELECT CAST('9999-12-31 23:59:59.999999999' AS TIMESTAMP_NTZ)": [
    { name: "T", type: "TIMESTAMP_NTZ", scale: 9 },
    "253402300799.999999999",
  ],
  "SELECT CAST('1969-12-31 23:59:59.9 +00:00' AS TIMESTAMP_TZ)": [
    { name: "T", type: "TIMESTAMP_TZ", scale: 9 },
    "-0.100000000 1440",
  ],
  "SELECT CAST('00:00:00' AS TIME)": [{ name: "T", type: "TIME", scale: 9 }, "0.000000000"],
  "SELECT CAST('23:59:59.999999999' AS TIME)": [
    { name: "T", type: "TIME", scale: 9 },
    "86399.999999999",
  ],
};

/** Rows of a number from 1 and, with `width`, a text of its own. */
const generated = (
  count: number,
  width: ((x: number) => string) | null,
  partitionRows: number,
): Scripted => ({
  columns: width === null ? [whole("x")] : [whole("x", 18), text("label")],
  rows: {
    count,
    row: (index) =>
      width === null ? [String((index + 1) % 2)] : [String(index + 1), width(index + 1)],
  },
  partitionRows,
});

/** What the fixture answers in `database`. */
export function fixtureScript(database: string): Script {
  const catalog = CATALOG(database);
  return (submitted) => {
    const { statement, bindings } = submitted;
    const listed = catalogAnswer(catalog, submitted);
    if (listed !== undefined) return listed;
    const constant = CONSTANTS[statement];
    if (constant !== undefined) return { columns: [constant[0]], rows: [[constant[1]]] };
    const count = Number(/ROWCOUNT => (\d+)\)/.exec(statement)?.[1]);
    if (/REPEAT\('x', MOD\(g \* 7919, \d+\)\)/.test(statement)) {
      const most = Number(/7919, (\d+)/.exec(statement)?.[1]);
      return generated(count, (x) => "x".repeat((x * 7919) % most), 20);
    }
    if (/REPEAT\('x', \d+\)/.test(statement)) {
      const width = Number(/REPEAT\('x', (\d+)\)/.exec(statement)?.[1]);
      const label = "x".repeat(width);
      return generated(count, () => label, Math.max(1, Math.floor(16_000_000 / width)));
    }
    if (/MOD\(g, 2\)/.test(statement)) return generated(count, null, 200_000);
    if (/'row ' \|\|/.test(statement)) return generated(count, (x) => `row ${x}`, 10_000);
    if (/GENERATOR\(TIMELIMIT => 600\)/.test(statement)) {
      return { columns: [whole("COUNT(*)", 18)], rows: [["1"]], runsFor: 600_000 };
    }
    if (/^SELECT \* FROM "types_demo" ORDER BY "id"$/.test(statement)) {
      return {
        columns: [whole("id"), ...TYPES.map(([column]) => column)],
        rows: [
          ["1", ...TYPES.map(([, value]) => value)],
          ["2", ...TYPES.map(() => null)],
        ],
      };
    }
    if (/^SELECT CAST\(\? AS VARCHAR\) AS code$/.test(statement)) {
      return { columns: [text("CODE")], rows: [[bindings[0]?.value ?? null]] };
    }
    if (/^SELECT created_at FROM orders$/.test(statement)) {
      return {
        columns: [{ name: "CREATED_AT", type: "TIMESTAMP_NTZ", scale: 9 }],
        rows: [["1704189600.000000000"], ["1706958000.000000000"], ["1709553600.000000000"]],
      };
    }
    if (/^SELECT count\(\*\) AS n, min\(name\) AS first FROM customers$/.test(statement)) {
      return { columns: [whole("N", 18), text("FIRST")], rows: [["3", CUSTOMERS[0] ?? null]] };
    }
    if (/^SELECT name FROM customers WHERE id = .+ OR name = .+ ORDER BY id$/.test(statement)) {
      const [key, name] = bindings.map((each) => each.value);
      return {
        columns: [text("NAME")],
        rows: CUSTOMERS.filter((each, index) => String(index + 1) === key || each === name).map(
          (each) => [each],
        ),
      };
    }
    if (/^SELECT id FROM customers WHERE name = CAST\(\? AS VARCHAR\)$/.test(statement)) {
      const at = CUSTOMERS.indexOf(bindings[0]?.value ?? "");
      return { columns: [whole("ID")], rows: at < 0 ? [] : [[String(at + 1)]] };
    }
    if (/^SELECT id FROM customers WHERE id = 1$/.test(statement)) {
      return { columns: [whole("ID")], rows: [["1"]] };
    }
    const one = /^SELECT (\d+)(?: AS (\w+))?$/.exec(statement);
    if (one !== null) {
      return { columns: [whole((one[2] ?? "1").toUpperCase(), 1)], rows: [[one[1] ?? null]] };
    }
    return undefined;
  };
}
