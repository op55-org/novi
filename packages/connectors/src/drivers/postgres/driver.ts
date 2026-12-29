import { NoviError } from "@novi/core";
import type pg from "pg";
import { timeOfKeys } from "../../main-time.ts";
import {
  type Connection,
  DEFAULT_STATEMENT_LIMIT,
  type Driver,
  type IntrospectedTable,
  type IntrospectOptions,
  type RunHandle,
  type RunOptions,
  type RunRequest,
} from "../../types.ts";
import { readServerSettings, type ServerFormOptions, serverForm } from "../server-settings.ts";
import {
  postgresBaseType,
  postgresCsv,
  postgresTemporalStorage,
  postgresTypeName,
  postgresTypeParser,
} from "./types.ts";
import { type WireEngine, WirePool } from "./wire.ts";

/** The time limit for reading the catalog. */
const INTROSPECT_TIMEOUT_MS = 60_000;
/** The time limit for the statement that tests a connection. */
const TEST_TIMEOUT_MS = 15_000;
const PAGE_SIZE = 100;

const FORM_OPTIONS: ServerFormOptions = { port: 5432 };

/**
 * PostgreSQL and engines that speak its protocol, through `pg`. Each run is
 * one statement through the extended protocol, inside a read-only
 * transaction that is rolled back.
 */
export function postgresDriver(): Driver {
  return {
    id: "postgres",
    displayName: "PostgreSQL",
    experimental: false,
    form: serverForm(FORM_OPTIONS),
    schemaChoices: { list: "schemas", requires: ["host", "database", "user"] },
    async listChoices(config, context, { search, signal, limit }) {
      signal.throwIfAborted();
      // This pool belongs only to the picker. Its socket follows the request from
      // the host check through startup, the catalog read and the final rollback.
      const wire = new WirePool(
        readServerSettings(config, FORM_OPTIONS),
        context,
        POSTGRES_WIRE,
        signal,
      );
      try {
        const { rows } = await wire.session(8000, (client) =>
          client.query<{ name: string; total: string }>(SCHEMA_CHOICES, [search, limit]),
        );
        // Cleanup can discard a broken connection after a successful query.
        signal.throwIfAborted();
        return {
          choices: rows.map((row) => row.name),
          more: Number(rows[0]?.total ?? 0) - rows.length,
        };
      } finally {
        await wire.close();
      }
    },
    // A server, which every server of an installation shares.
    defaultStatementLimit: DEFAULT_STATEMENT_LIMIT,
    statementLimitPerServer: false,
    capabilities: {
      structured: true,
      native: true,
      schemas: true,
      foreignKeys: true,
      // A cancel request through the protocol; the statement then fails as
      // cancelled. One that does not stop in time has its connection destroyed.
      cancellation: "confirmed",
      readOnly: "transaction",
      binds: true,
      limits: { time: true, rows: false, bytes: false, read: false },
      billsByRead: false,
      resumesListing: true,
    },
    async connect(config, context) {
      return new PostgresConnection(
        new WirePool(readServerSettings(config, FORM_OPTIONS), context, {
          ...POSTGRES_WIRE,
          // Here alone, so that an engine made from `POSTGRES_WIRE` with a text of its own has none of it.
          csv: postgresCsv,
        }),
      );
    },
  };
}

/** How often a running statement checks that its client is still there, in milliseconds. */
const CLIENT_CHECK_MS = 1000;

/**
 * What every run sets first, inside its transaction, so `ROLLBACK` undoes
 * it. `label` names the run in `pg_stat_activity` and the server's log
 * (`application_name`); `runLabel` makes it safe to write.
 *
 * Where the server has it (PostgreSQL 14 and later, on Linux, macOS, the
 * BSDs, and illumos), a running statement checks every second that its
 * client is still connected (`client_connection_check_interval`, which any
 * session may set), so a statement of a Novi server that died ends within
 * a second or two instead of running on to its own end. Set through
 * `pg_settings`, so a server without the setting sets nothing.
 */
function preamble(timeoutMs: number, label: string): string {
  const limit = Math.max(1, Math.min(2_147_483_647, Math.floor(timeoutMs)));
  return [
    "BEGIN READ ONLY",
    `SET LOCAL application_name = '${label}'`,
    "SET LOCAL TimeZone = 'UTC'",
    "SET LOCAL DateStyle = 'ISO, YMD'",
    "SET LOCAL IntervalStyle = 'postgres'",
    "SET LOCAL extra_float_digits = 3",
    "SET LOCAL bytea_output = 'hex'",
    `SET LOCAL statement_timeout = ${limit}`,
    `SELECT set_config(name, '${CLIENT_CHECK_MS}', true) FROM pg_settings WHERE name = 'client_connection_check_interval'`,
  ].join("; ");
}

/** What PostgreSQL is to the module the engines of its protocol share. */
export const POSTGRES_WIRE: WireEngine = {
  displayName: "PostgreSQL",
  reads: new Set(["SELECT", "VALUES", "TABLE", "SHOW", "EXPLAIN"]),
  parser: postgresTypeParser,
  column: (oid) => ({ databaseType: postgresTypeName(oid), baseType: postgresBaseType(oid) }),
  preamble,
  // What a rollback keeps: advisory locks, prepared statements, session settings.
  reset: ["DISCARD ALL"],
  // PostgreSQL acts on a cancel request at once; one that does not take in
  // this time (a server that ignores them) has its connection cut.
  cancelGraceMs: 1500,
};

class PostgresConnection implements Connection {
  readonly #wire: WirePool;

  constructor(wire: WirePool) {
    this.#wire = wire;
  }

  test(): Promise<{ version: string }> {
    return this.#wire.session(TEST_TIMEOUT_MS, async (client) => {
      const result = await client.query<{ version: string }>("SELECT version() AS version");
      return { version: String(result.rows[0]?.version ?? "PostgreSQL") };
    });
  }

  /**
   * Pages of the catalog by keyset: the schemas in order, then each one's
   * relations by name through the catalog's own index on (name, schema),
   * so a page costs what it holds, not what the catalog does, and a listing
   * begins after `options.after` at the same cost. Names compare as the
   * catalog's `name` type does (byte order), the order they are listed in.
   */
  async *introspect(options: IntrospectOptions = {}): AsyncIterable<IntrospectedTable[]> {
    const schemas =
      options.schemas === undefined || options.schemas.length === 0 ? null : [...options.schemas];
    const cancelled = () => {
      if (options.signal?.aborted) {
        throw new NoviError("query-cancelled", "Reading the tables was cancelled.");
      }
    };
    const start = options.after ?? null;
    cancelled();
    const namespaces = await this.#wire.session(INTROSPECT_TIMEOUT_MS, async (client) =>
      (
        await client.query<{ oid: string; name: string }>(NAMESPACES, [
          schemas,
          start?.schema ?? "",
        ])
      ).rows.map((row) => ({ oid: String(row.oid), name: String(row.name) })),
    );
    let index = 0;
    let after = start !== null && namespaces[0]?.name === start.schema ? start.name : "";
    while (index < namespaces.length) {
      cancelled();
      const page = await this.#wire.session(INTROSPECT_TIMEOUT_MS, async (client) => {
        const relations: Record<string, unknown>[] = [];
        // A page may take the end of one schema and the start of the next.
        while (relations.length < PAGE_SIZE && index < namespaces.length) {
          const namespace = namespaces[index] as { oid: string; name: string };
          const wanted = PAGE_SIZE - relations.length;
          const rows = (await client.query(RELATIONS, [namespace.oid, after, wanted])).rows;
          relations.push(...rows);
          if (rows.length < wanted) {
            index++;
            after = "";
          } else {
            after = String((rows[rows.length - 1] as Record<string, unknown>).name);
          }
        }
        return describeRelations(client, relations);
      });
      if (page.length > 0) yield page;
    }
  }

  run(request: RunRequest, options: RunOptions): Promise<RunHandle> {
    return this.#wire.run(request, options);
  }

  close(): Promise<void> {
    return this.#wire.close();
  }
}

/** Schema choices and sync list exactly the same accessible namespaces. */
const READABLE_SCHEMAS = `
FROM pg_catalog.pg_namespace n
WHERE n.nspname NOT IN ('pg_catalog', 'information_schema')
  AND n.nspname NOT LIKE 'pg\\_toast%'
  AND n.nspname NOT LIKE 'pg\\_temp\\_%'
  AND has_schema_privilege(n.oid, 'USAGE')`;

const SCHEMA_CHOICES = `
SELECT n.nspname AS name, count(*) OVER () AS total
${READABLE_SCHEMAS}
  AND strpos(lower(n.nspname::text), lower($1::text)) > 0
ORDER BY n.nspname
LIMIT $2`;

/** The schemas people's tables may live in, in order, from `$2` on. */
const NAMESPACES = `
SELECT n.oid::int8 AS oid, n.nspname AS name
${READABLE_SCHEMAS}
  AND ($1::text[] IS NULL OR n.nspname = ANY($1::text[]))
  AND n.nspname >= $2::name
ORDER BY n.nspname`;

/**
 * At most `$3` relations of one schema (`$1`) after the name `$2`, in order
 * of name: `pg_class_relname_nsp_index` reads them in that order from `$2`.
 */
const RELATIONS = `
SELECT c.oid::int8 AS oid, n.nspname AS schema, c.relname AS name, c.relkind AS kind,
       obj_description(c.oid, 'pg_class') AS description,
       CASE WHEN c.relkind IN ('r', 'm') AND c.reltuples >= 0 THEN c.reltuples::float8 END AS estimate,
       (SELECT json_agg(a.attname ORDER BY k.ord)
          FROM pg_catalog.pg_partitioned_table pt
          CROSS JOIN LATERAL unnest(pt.partattrs::int2[]) WITH ORDINALITY AS k(attnum, ord)
          JOIN pg_catalog.pg_attribute a ON a.attrelid = pt.partrelid AND a.attnum = k.attnum
         WHERE pt.partrelid = c.oid) AS partition_key
FROM pg_catalog.pg_class c
JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
WHERE c.relnamespace = $1::oid
  AND c.relname > $2::name
  AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
  AND NOT c.relispartition
  AND has_any_column_privilege(c.oid, 'SELECT')
ORDER BY c.relname
LIMIT $3`;

/**
 * The rows PostgreSQL's statistics give each partitioned table's partitions
 * together, at any depth: the table itself holds none, and autovacuum
 * counts its partitions, not it. Partitions never counted are left out.
 */
const PARTITIONED_ROWS = `
WITH RECURSIVE parts AS (
  SELECT i.inhparent AS root, i.inhrelid AS oid
    FROM pg_catalog.pg_inherits i WHERE i.inhparent = ANY($1::oid[])
  UNION ALL
  SELECT parts.root, i.inhrelid
    FROM parts JOIN pg_catalog.pg_inherits i ON i.inhparent = parts.oid
)
SELECT parts.root::int8 AS rel, sum(c.reltuples::float8) AS estimate
FROM parts JOIN pg_catalog.pg_class c ON c.oid = parts.oid
WHERE c.relkind IN ('r', 'f') AND c.reltuples >= 0
GROUP BY parts.root`;

// Catalogs without the determinism flag supply no proof. Looking it
// up on the row also lets those servers describe their columns.
const COLUMNS = `
SELECT a.attrelid::int8 AS rel, a.attname AS name, format_type(a.atttypid, a.atttypmod) AS type,
       COALESCE(base.oid, t.oid)::int8 AS type_oid,
       COALESCE(base.typcategory, t.typcategory) AS category,
       (pg_catalog.to_jsonb(coll)->>'collisdeterministic')::boolean AS exact_grouping,
       a.attnotnull AS not_null, col_description(a.attrelid, a.attnum) AS description
FROM pg_catalog.pg_attribute a
JOIN pg_catalog.pg_type t ON t.oid = a.atttypid
LEFT JOIN pg_catalog.pg_collation coll ON coll.oid = a.attcollation
LEFT JOIN pg_catalog.pg_type base ON t.typtype = 'd' AND base.oid = t.typbasetype
WHERE a.attrelid = ANY($1::oid[]) AND a.attnum > 0 AND NOT a.attisdropped
ORDER BY a.attrelid, a.attnum`;

const PRIMARY_KEYS = `
SELECT con.conrelid::int8 AS rel, a.attname AS name
FROM pg_catalog.pg_constraint con
JOIN pg_catalog.pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = ANY(con.conkey)
WHERE con.contype = 'p' AND con.conrelid = ANY($1::oid[])`;

const FOREIGN_KEYS = `
SELECT con.conrelid::int8 AS rel, a.attname AS column, fn.nspname AS ref_schema,
       fc.relname AS ref_table, fa.attname AS ref_column
FROM pg_catalog.pg_constraint con
JOIN pg_catalog.pg_class fc ON fc.oid = con.confrelid
JOIN pg_catalog.pg_namespace fn ON fn.oid = fc.relnamespace
JOIN pg_catalog.pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = con.conkey[1]
JOIN pg_catalog.pg_attribute fa ON fa.attrelid = con.confrelid AND fa.attnum = con.confkey[1]
WHERE con.contype = 'f' AND cardinality(con.conkey) = 1 AND con.conrelid = ANY($1::oid[])
ORDER BY con.conname`;

const KINDS: Record<string, IntrospectedTable["kind"]> = {
  r: "table",
  p: "table",
  v: "view",
  m: "materialized-view",
  f: "external",
};

/**
 * The names in a JSON list of the catalog's, none where there is no list.
 * Lists are asked for as JSON: the connection hands every array over as the
 * server writes it, in PostgreSQL's own notation (`postgresTypeParser`).
 */
function namesIn(value: unknown): string[] {
  const names: unknown = typeof value === "string" ? JSON.parse(value) : null;
  return Array.isArray(names) ? names.map(String) : [];
}

/** The tables of one page's relations (rows of `RELATIONS`), with their columns and keys. */
async function describeRelations(
  client: pg.PoolClient,
  relations: Record<string, unknown>[],
): Promise<IntrospectedTable[]> {
  type Row = Record<string, unknown>;
  if (relations.length === 0) return [];
  const oids = relations.map((row) => String(row.oid));
  // One after another, as a connection answers one statement at a time: `pg` only queues a
  // statement given before the last is answered, and says it will stop doing so.
  const columns = await client.query<Row>(COLUMNS, [oids]);
  const primaryKeys = await client.query<Row>(PRIMARY_KEYS, [oids]);
  const foreignKeys = await client.query<Row>(FOREIGN_KEYS, [oids]);
  const partitioned = relations.filter((row) => row.kind === "p").map((row) => String(row.oid));
  const partitions =
    partitioned.length === 0 ? [] : (await client.query<Row>(PARTITIONED_ROWS, [partitioned])).rows;
  const partitionRows = new Map(partitions.map((row) => [String(row.rel), row.estimate]));
  const primary = new Set(
    primaryKeys.rows.map((row) => `${String(row.rel)}\u0000${String(row.name)}`),
  );
  const byTable = new Map<string, IntrospectedTable>();
  const tables = relations.map((row) => {
    const counted = row.estimate ?? partitionRows.get(String(row.oid));
    const estimate = counted === null || counted === undefined ? null : Number(counted);
    const table: IntrospectedTable = {
      schema: String(row.schema),
      name: String(row.name),
      kind: KINDS[String(row.kind)] ?? "table",
      description: typeof row.description === "string" ? row.description : null,
      rowEstimate: estimate !== null && Number.isFinite(estimate) ? estimate : null,
      columns: [],
      foreignKeys: [],
      // Columns of the partition key; one written as an expression is left out.
      partitionKey: namesIn(row.partition_key),
      sortKey: [],
      mainTime: null,
    };
    byTable.set(String(row.oid), table);
    return table;
  });
  for (const row of columns.rows) {
    const table = byTable.get(String(row.rel));
    if (table === undefined) continue;
    const oid = Number(row.type_oid);
    table.columns.push({
      name: String(row.name),
      databaseType: String(row.type),
      baseType: postgresBaseType(oid, String(row.category)),
      ...(row.exact_grouping === true ? { exactGrouping: true as const } : {}),
      temporalStorage: postgresTemporalStorage(oid),
      nullable: row.not_null !== true,
      primaryKey: primary.has(`${String(row.rel)}\u0000${String(row.name)}`),
      declaredPrimaryKey: false,
      position: table.columns.length,
      description: typeof row.description === "string" ? row.description : null,
    });
  }
  for (const row of foreignKeys.rows) {
    byTable.get(String(row.rel))?.foreignKeys.push({
      column: String(row.column),
      references: {
        schema: String(row.ref_schema),
        table: String(row.ref_table),
        column: String(row.ref_column),
      },
      enforced: true,
    });
  }
  // PostgreSQL keeps a table in no order of its own: a time is its partition key's or none.
  for (const table of tables) table.mainTime = timeOfKeys(table.columns, table.partitionKey);
  return tables;
}
