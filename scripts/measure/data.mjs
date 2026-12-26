// The data sources `pnpm measure` reads: a catalog of 2,000 tables and a
// table of 1,000,000 orders on a PostgreSQL server the script starts, and
// the same orders in a DuckDB file. The same rows on every run: each value
// is worked out from its row's number.
import { mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { SERVER } from "../served-app.mjs";

const require = createRequire(join(SERVER, "package.json"));
const pg = require("pg");

export const SIZES = {
  tables: 2_000,
  schemas: 8,
  fieldsPerTable: 20,
  orders: 1_000_000,
};

export const COUNTRIES = [
  ...["Albania", "Austria", "Belgium", "Bulgaria", "Croatia", "Czechia", "Denmark", "Finland"],
  ...["France", "Germany", "Greece", "Hungary", "Ireland", "Italy", "Montenegro", "Netherlands"],
  ...["Norway", "Poland", "Portugal", "Spain"],
];
const STATUSES = ["completed", "shipped", "pending", "returned", "cancelled"];
const CHANNELS = ["web", "store", "phone", "partner"];
const CATEGORIES = [
  ...["Books", "Clothing", "Electronics", "Garden", "Grocery", "Health"],
  ...["Home", "Jewelry", "Music", "Outdoors", "Sports", "Toys"],
];

/** A whole number that differs from row to row, from the row's number `i`, in SQL both engines read. */
const spread = (turn) => `((i * ${7919 + turn * 104_730} + ${turn * 31}) % 1000003)`;
/** One of `values` for each row, the `turn`th such choice. */
const pick = (values, turn) =>
  `case ${spread(turn)} % ${values.length} ${values
    .map((value, index) => `when ${index} then '${value}'`)
    .join(" ")} end`;

/** The orders' twelve columns as a query over `i`, the row's number; `at(seconds)` writes a time. */
const ordersQuery = (from, at) => `select
    i as id,
    ${at("i * 95")} as ordered_at,
    cast(1 + ${spread(1)} % 50000 as integer) as customer_id,
    ${pick(STATUSES, 2)} as status,
    ${pick(CHANNELS, 3)} as channel,
    ${pick(COUNTRIES, 4)} as country,
    concat('City ', ${spread(5)} % 200) as city,
    ${pick(CATEGORIES, 6)} as category,
    concat('Product ', ${spread(7)} % 400) as product,
    cast(1 + ${spread(8)} % 9 as integer) as quantity,
    cast(5 + (${spread(9)} % 50000) / 100.0 as decimal(10, 2)) as total,
    concat('Order ', i, ' of the season') as note
  from ${from}`;

async function withClient(url, work) {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    return await work(client);
  } finally {
    await client.end();
  }
}

/** Makes a database named `name` on the server at `url`; returns its address. */
export async function makeDatabase(url, name) {
  await withClient(url, (client) => client.query(`create database "${name}"`));
  const made = new URL(url);
  made.pathname = `/${name}`;
  return made.toString();
}

const TYPES = [
  ...["integer", "text", "timestamp", "numeric(12, 2)", "boolean"],
  ...["date", "bigint", "double precision", "varchar(80)"],
];

/** The table of the catalog the builder's scenes ask about, and how many rows it holds. */
export const LEDGER = { schema: "area_5", name: "ledger_1001", rows: 50_000 };

/**
 * 2,000 tables of 20 columns in eight schemas: each with a primary key,
 * and all but a schema's first with a foreign key to it. All are empty but
 * `LEDGER`.
 */
export function writeCatalog(url) {
  const perSchema = SIZES.tables / SIZES.schemas;
  return withClient(url, async (client) => {
    for (let s = 0; s < SIZES.schemas; s++) {
      const schema = `area_${s + 1}`;
      const statements = [`create schema ${schema}`];
      for (let t = 0; t < perSchema; t++) {
        const columns = Array.from(
          { length: SIZES.fieldsPerTable - 2 },
          (_, c) => `measure_${c + 1} ${TYPES[c % TYPES.length]}`,
        );
        const key =
          t === 0 ? "account_id bigint" : `account_id bigint references ${schema}.accounts (id)`;
        const name = t === 0 ? "accounts" : `ledger_${String(s * perSchema + t).padStart(4, "0")}`;
        statements.push(
          `create table ${schema}.${name} (id bigint primary key, ${key}, ${columns.join(", ")})`,
        );
      }
      await client.query(statements.join(";\n"));
    }
    const { schema, name, rows } = LEDGER;
    await client.query(`insert into ${schema}.accounts (id) select generate_series(1, 40)`);
    await client.query(
      `insert into ${schema}.${name} (id, account_id, measure_1, measure_2, measure_4)
       select i, 1 + i % 40, i % 1000, 'entry ' || i, i / 7.0
       from generate_series(1, ${rows}) as numbers(i)`,
    );
    await client.query(`analyze ${schema}.${name}`);
  });
}

/** The million orders on PostgreSQL. */
export function writeOrders(url) {
  return withClient(url, async (client) => {
    const at = (seconds) => `timestamp '2023-01-01' + (${seconds}) * interval '1 second'`;
    await client.query(
      `create table orders as ${ordersQuery(`generate_series(1, ${SIZES.orders}::bigint) as numbers(i)`, at)}`,
    );
    await client.query("alter table orders add primary key (id)");
    await client.query("create index orders_ordered_at on orders (ordered_at)");
    await client.query("analyze orders");
  });
}

/** The million orders in a DuckDB file at `path`. */
export async function writeOrdersFile(path) {
  mkdirSync(dirname(path), { recursive: true });
  const { DuckDBInstance } = require("@duckdb/node-api");
  const instance = await DuckDBInstance.create(path);
  const connection = await instance.connect();
  const at = (seconds) => `timestamp '2023-01-01' + to_seconds(${seconds})`;
  await connection.run(
    `create table orders as ${ordersQuery(`range(1, ${SIZES.orders + 1}) as numbers(i)`, at)}`,
  );
  await connection.run("alter table orders add primary key (id)");
  await connection.run("checkpoint");
  connection.closeSync();
  instance.closeSync();
}
