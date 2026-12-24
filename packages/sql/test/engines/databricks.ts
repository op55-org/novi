import type { ParamKind } from "@novi/core";
import { databricks, type SqlParam } from "../../src/index.ts";
import { OWN_SCHEMA } from "./common.ts";
import {
  decimal,
  type Engine,
  type EngineDescriptor,
  FLOAT32,
  FLOAT64,
  float,
  int,
  type Lacking,
} from "./descriptor.ts";

/**
 * Databricks, on the SQL warehouse `NOVI_TEST_DATABRICKS_URL` names
 * (`docs/running.md`): `https://token:<token>@<workspace>/<warehouse id>?catalog=<catalog>`.
 * Nothing stands in for it here, so without one its cases are skipped.
 */
interface Warehouse {
  origin: string;
  token: string;
  id: string;
  catalog: string;
}

const NO_WAREHOUSE =
  "No Databricks warehouse: set NOVI_TEST_DATABRICKS_URL to run on one (docs/running.md).";

/** The warehouse the environment names; null for none. */
function warehouse(): Warehouse | null {
  const address = process.env.NOVI_TEST_DATABRICKS_URL;
  if (address === undefined || address === "") return null;
  const url = new URL(address);
  return {
    origin: url.origin,
    token: decodeURIComponent(url.password),
    id: url.pathname.replace(/^\//, ""),
    catalog: url.searchParams.get("catalog") ?? "main",
  };
}

/** The type each kind of bound value is declared as, as the driver declares it. */
const PARAM_TYPES: Record<Exclude<ParamKind, "list" | "exact">, string> = {
  text: "STRING",
  zone: "STRING",
  integer: "BIGINT",
  number: "DOUBLE",
  boolean: "BOOLEAN",
  date: "DATE",
  local: "TIMESTAMP_NTZ",
  instant: "TIMESTAMP",
};

interface Answer {
  statement_id: string;
  status: { state: string; error?: { message?: string }; sql_state?: string };
  manifest?: {
    total_chunk_count?: number;
    schema: { columns?: { name: string; type_name: string }[] };
  };
  result?: { data_array?: (string | null)[][] };
}

/** A value as its driver would hand it over, from the service's text. */
function readValue(text: string | null, type: string): unknown {
  if (text === null) return null;
  if (type === "DOUBLE" || type === "FLOAT") return Number(text);
  return type === "BOOLEAN" ? text === "true" : text;
}

/** Runs statements through the Statement Execution API, their rows in its answers. */
function client(target: Warehouse) {
  const ask = async (path: string, body?: unknown): Promise<unknown> => {
    const response = await fetch(`${target.origin}/api/2.0/sql/statements${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: { Authorization: `Bearer ${target.token}`, "Content-Type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const answer: unknown = await response.json();
    if (!response.ok) throw new Error(`Databricks answered ${response.status}.`);
    return answer;
  };
  return async (
    text: string,
    params: readonly SqlParam[] = [],
    kinds: readonly ParamKind[] = [],
  ): Promise<{ names: string[]; rows: unknown[][] }> => {
    const parameters = params.map((value, index) => {
      const kind = kinds[index] ?? "text";
      return {
        name: `p${index + 1}`,
        // Exact digits are cast where they are written (`databricks.bind`).
        type: kind === "exact" || kind === "list" ? "STRING" : PARAM_TYPES[kind],
        ...(value === null ? {} : { value: String(value) }),
      };
    });
    let answer = (await ask("", {
      statement: text,
      warehouse_id: target.id,
      parameters,
      wait_timeout: "50s",
    })) as Answer;
    while (answer.status.state === "PENDING" || answer.status.state === "RUNNING") {
      await new Promise((resolve) => setTimeout(resolve, 500));
      answer = (await ask(`/${answer.statement_id}`)) as Answer;
    }
    if (answer.status.state !== "SUCCEEDED") {
      const { error, sql_state } = answer.status;
      throw Object.assign(new Error(error?.message ?? answer.status.state), {
        sqlState: sql_state,
      });
    }
    const columns = answer.manifest?.schema.columns ?? [];
    const rows = [...(answer.result?.data_array ?? [])];
    for (let chunk = 1; chunk < (answer.manifest?.total_chunk_count ?? 1); chunk++) {
      const next = (await ask(`/${answer.statement_id}/result/chunks/${chunk}`)) as {
        data_array?: (string | null)[][];
      };
      rows.push(...(next.data_array ?? []));
    }
    return {
      names: columns.map((column) => column.name),
      rows: rows.map((row) =>
        row.map((value, index) => readValue(value, columns[index]?.type_name ?? "STRING")),
      ),
    };
  };
}

const quote = (name: string): string => databricks.quoteIdentifier(name);

/** The warehouse, in a schema of this process's own, dropped when it closes. */
async function open(): Promise<Engine | Lacking> {
  const target = warehouse();
  if (target === null) return { lacking: NO_WAREHOUSE };
  const statement = client(target);
  const schema = `${quote(target.catalog)}.${quote(OWN_SCHEMA)}`;
  await statement(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
  await statement(`CREATE SCHEMA ${schema}`);
  return {
    id: "databricks",
    name: "databricks",
    dialect: databricks,
    descriptor: DATABRICKS,
    inProcess: false,
    names: async (text, params) => (await statement(text, params)).names,
    raw: async (text, params, kinds) => (await statement(text, params, kinds)).rows,
    async create(table, columns, rows) {
      const name = `${schema}.${quote(table)}`;
      await statement(
        `CREATE TABLE ${name} (${columns.map(([column, type]) => `${quote(column)} ${type}`).join(", ")})`,
      );
      // Rows a few at a time: each value is a parameter, cast from its text to its column's type.
      const size = Math.max(1, Math.floor(200 / Math.max(1, columns.length)));
      for (let at = 0; at < rows.length; at += size) {
        const some = rows.slice(at, at + size);
        const values = some.map(
          (row, r) =>
            `(${row.map((_, c) => `CAST(:p${r * columns.length + c + 1} AS ${columns[c]?.[1]})`).join(", ")})`,
        );
        await statement(`INSERT INTO ${name} VALUES ${values.join(", ")}`, some.flat());
      }
    },
    close: async () => {
      await statement(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    },
  };
}

/** Why Databricks' dialect offers no variance or standard deviation. */
const SPREAD =
  "Databricks' reference promises no numerically stable computation of VAR_SAMP and STDDEV_SAMP";

const NOT_READ = "Databricks' plans are not read: none could be looked at without a warehouse";

export const DATABRICKS: EngineDescriptor = {
  id: "databricks",
  dialect: databricks,
  languages: [databricks],
  schema: `${warehouse()?.catalog ?? "main"}.${OWN_SCHEMA}`,
  instances: [{ name: "databricks", open }],
  keys: {
    catalog: (engine, table) =>
      engine.raw(
        "SELECT column_name, UPPER(full_data_type) FROM system.information_schema.columns WHERE CONCAT(table_catalog, '.', table_schema) = :p1 AND table_name = :p2",
        [engine.descriptor.schema, table],
      ),
    spellings: [
      ["decimal", null, "DECIMAL"],
      ["string", null, "STRING COLLATE UTF8_LCASE", "CHAR(4)", "VARCHAR(20)"],
      ["datetime", null, "TIMESTAMP(9)"],
    ],
    numbers: "whole",
    text: (left, right) => `${left} = ${right}`,
    other: { binary: "BINARY", json: "VARIANT" },
  },
  types: {
    integer: "INT",
    bigint: "BIGINT",
    double: "DOUBLE",
    text: "STRING",
    shortText: "STRING",
    tag: "STRING",
    boolean: "BOOLEAN",
    date: "DATE",
    wideDate: "DATE",
    instant: "TIMESTAMP",
    commonInstant: "TIMESTAMP",
    local: "TIMESTAMP_NTZ",
    wideInstant: "TIMESTAMP",
  },
  asDouble: (v) => `CAST(${v} AS DOUBLE)`,
  nullable: (type) => type,
  asText: (c) => `CAST(${c} AS STRING)`,
  decimals: { type: (p, s) => `DECIMAL(${p},${s})`, most: 38, places: 38 },
  numberTypes: [
    int("TINYINT", 8, true),
    int("SMALLINT", 16, true),
    int("INT", 32, true),
    int("BIGINT", 64, true),
    decimal("DECIMAL(4,1)", 4, 1),
    decimal("DECIMAL(38,10)", 38, 10),
    float("FLOAT", FLOAT32),
    float("DOUBLE", FLOAT64),
  ],
  nonFinite: {
    infinity: "CAST('Infinity' AS DOUBLE)",
    negativeInfinity: "CAST('-Infinity' AS DOUBLE)",
    nan: "CAST('NaN' AS DOUBLE)",
  },
  sequence: (from, to) => ({ from: `RANGE(${from}, ${to} + 1)`, n: "id" }),
  textTypes: [
    {
      name: "label",
      type: "STRING COLLATE UTF8_LCASE",
      values: ["b", "A", "a", null],
      foreign: ["B"],
      stored: true,
    },
  ],
  flagTypes: { lacking: "Databricks keeps true and false in BOOLEAN, which holds nothing else" },
  fineInstant: { type: "TIMESTAMP", storage: "instant", value: (iso) => iso },
  fineLocal: {
    type: "TIMESTAMP_NTZ",
    storage: "local",
    value: (iso) => iso.replace("T", " ").replace("Z", ""),
  },
  times: {
    instant: (seconds) => `TIMESTAMP_SECONDS(${seconds})`,
    local: (seconds) =>
      `(TIMESTAMP_NTZ'1970-01-01 00:00:00' + MAKE_DT_INTERVAL(0, 0, 0, ${seconds}))`,
    date: (days) => `DATE_ADD(DATE'1970-01-01', CAST(${days} AS INT))`,
    read: (column) => column,
    add: (column, days, hours) => `(${column} + MAKE_DT_INTERVAL(${days}, ${hours}))`,
  },
  rangeIndex: { lacking: "Databricks keeps no index: it skips files by the ranges they hold" },
  orderedTable: {
    lacking: "Databricks enforces no key and keeps no index of one: no order is kept",
  },
  plan: { lacking: NOT_READ },
  differences: {
    lacks: { variance: SPREAD, stddev: SPREAD },
  },
};
