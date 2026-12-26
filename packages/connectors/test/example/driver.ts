import { NoviError } from "@novi/core";
import {
  type Connection,
  DEFAULT_STATEMENT_LIMIT,
  type Driver,
  type IntrospectedColumn,
  type IntrospectedTable,
  type IntrospectOptions,
  POSTGRES_WIRE,
  postgresBaseType,
  postgresTemporalStorage,
  readServerSettings,
  type ServerFormOptions,
  serverForm,
  type WireEngine,
  WirePool,
} from "../../src/index.ts";

/**
 * The example engine's driver (`docs/extending.md`, "Adding a data source
 * engine"): an engine that speaks PostgreSQL's wire protocol, written as
 * one from outside this package would be, from its entry point alone. It
 * runs statements through `WirePool` with PostgreSQL's own differences
 * (`POSTGRES_WIRE`) under a name of its own, and lists tables in one page
 * from the catalog, without foreign keys. `example.test.ts` holds it to
 * the entry point; the conformance suite runs on it.
 */

const FORM_OPTIONS: ServerFormOptions = { port: 5432 };
/** The time limit for the statements that test a connection and list tables, in milliseconds. */
const CATALOG_TIMEOUT_MS = 30_000;

/** What differs from PostgreSQL over the protocol: only the name in messages. */
const WIRE: WireEngine = { ...POSTGRES_WIRE, displayName: "Example" };

/** The example engine's driver. */
export function exampleDriver(): Driver {
  return {
    id: "example",
    displayName: "Example",
    experimental: false,
    form: serverForm(FORM_OPTIONS),
    // A server, which every server of an installation shares.
    defaultStatementLimit: DEFAULT_STATEMENT_LIMIT,
    statementLimitPerServer: false,
    capabilities: {
      structured: true,
      native: true,
      schemas: true,
      foreignKeys: false,
      cancellation: "confirmed",
      readOnly: "transaction",
      binds: true,
      limits: { time: true, rows: false, bytes: false, read: false },
      billsByRead: false,
      resumesListing: false,
    },
    async connect(config, context) {
      return new ExampleConnection(
        new WirePool(readServerSettings(config, FORM_OPTIONS), context, WIRE),
      );
    },
  };
}

/**
 * Every column of the tables and views of the schemas `$1` names (every
 * schema where it is null), but the catalog's own, in order of schema,
 * table, and position.
 */
const COLUMNS = `
SELECT n.nspname AS schema, c.relname AS name, c.relkind AS kind,
       obj_description(c.oid, 'pg_class') AS description,
       a.attname AS column, a.atttypid::int8 AS oid,
       format_type(a.atttypid, a.atttypmod) AS type, NOT a.attnotnull AS nullable,
       col_description(c.oid, a.attnum) AS column_description,
       EXISTS (
         SELECT 1 FROM pg_catalog.pg_index i
         WHERE i.indrelid = c.oid AND i.indisprimary AND a.attnum = ANY (i.indkey)
       ) AS key
FROM pg_catalog.pg_class c
JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
WHERE c.relkind IN ('r', 'v')
  AND n.nspname NOT IN ('pg_catalog', 'information_schema')
  AND n.nspname NOT LIKE 'pg\\_%'
  AND ($1::text[] IS NULL OR n.nspname = ANY ($1::text[]))
ORDER BY n.nspname, c.relname, a.attnum`;

class ExampleConnection implements Connection {
  readonly #wire: WirePool;

  constructor(wire: WirePool) {
    this.#wire = wire;
  }

  test(): Promise<{ version: string }> {
    return this.#wire.session(CATALOG_TIMEOUT_MS, async (client) => {
      const result = await client.query<{ version: string }>("SELECT version() AS version");
      return { version: String(result.rows[0]?.version ?? "Example") };
    });
  }

  async *introspect(options: IntrospectOptions = {}): AsyncIterable<IntrospectedTable[]> {
    const schemas =
      options.schemas === undefined || options.schemas.length === 0 ? null : [...options.schemas];
    const rows = await this.#wire.session(
      CATALOG_TIMEOUT_MS,
      async (client) => (await client.query(COLUMNS, [schemas])).rows,
    );
    if (options.signal?.aborted) {
      throw new NoviError("query-cancelled", "Reading the tables was cancelled.");
    }
    const tables = new Map<string, IntrospectedTable>();
    for (const row of rows as Record<string, unknown>[]) {
      const schema = String(row.schema);
      const name = String(row.name);
      const key = JSON.stringify([schema, name]);
      let table = tables.get(key);
      if (table === undefined) {
        table = {
          schema,
          name,
          kind: row.kind === "v" ? "view" : "table",
          description: typeof row.description === "string" ? row.description : null,
          rowEstimate: null,
          columns: [],
          foreignKeys: [],
          partitionKey: [],
          sortKey: [],
          mainTime: null,
        };
        tables.set(key, table);
      }
      const oid = Number(row.oid);
      const column: IntrospectedColumn = {
        name: String(row.column),
        databaseType: String(row.type),
        baseType: postgresBaseType(oid),
        temporalStorage: postgresTemporalStorage(oid),
        nullable: row.nullable === true,
        primaryKey: row.key === true,
        declaredPrimaryKey: false,
        position: table.columns.length,
        description: typeof row.column_description === "string" ? row.column_description : null,
      };
      table.columns.push(column);
    }
    if (tables.size > 0) yield [...tables.values()];
  }

  run: Connection["run"] = (request, options) => this.#wire.run(request, options);

  close(): Promise<void> {
    return this.#wire.close();
  }
}
