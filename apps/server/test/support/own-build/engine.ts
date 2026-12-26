import { DatabaseSync } from "node:sqlite";
import {
  type Connection,
  DEFAULT_STATEMENT_LIMIT,
  type Driver,
  type DriverValue,
  queryFailed,
  type RunHandle,
} from "@novi/connectors";
import { NoviError, SQLITE_FUNCTIONS } from "@novi/core";
import { type Dialect, sqlite } from "@novi/sql";

/**
 * An engine of one's own, whole: a driver over four sales held in memory,
 * and the dialect its SQL is written in, SQLite's under an id of its own.
 */
export const myDialect: Dialect = { ...sqlite, id: "till", displayName: "Till SQL" };

export function myDriver(): Driver {
  return {
    id: "till",
    displayName: "Till",
    experimental: false,
    form: { sections: [{ controls: [{ key: "shop", kind: "text", label: "Shop" }] }] },
    defaultStatementLimit: DEFAULT_STATEMENT_LIMIT,
    statementLimitPerServer: false,
    capabilities: {
      structured: true,
      native: true,
      schemas: false,
      foreignKeys: false,
      cancellation: "abandon",
      readOnly: "connection",
      binds: true,
      limits: { time: false, rows: false, bytes: false, read: false },
      billsByRead: false,
      resumesListing: false,
    },
    async connect(_settings, context): Promise<Connection> {
      const db = new DatabaseSync(":memory:");
      // What the dialect's SQL calls that SQLite does not have, as the server names it.
      for (const name of context.session.functions ?? []) {
        const scalar = SQLITE_FUNCTIONS.scalar[name];
        const aggregate = SQLITE_FUNCTIONS.aggregate[name];
        if (scalar) db.function(name, { deterministic: true }, scalar as never);
        else if (aggregate) db.aggregate(name, aggregate as never);
        else throw new NoviError("unsupported", `The till has no function ${name}.`);
      }
      db.exec(`
        CREATE TABLE sales (id INTEGER, region TEXT, crates INTEGER);
        INSERT INTO sales VALUES (1, 'North', 2), (2, 'South', 3), (3, 'North', 1), (4, 'East', 4);
        PRAGMA query_only = ON;
      `);
      return {
        async test() {
          return { version: "Till 1" };
        },
        async *introspect() {
          const columns = [
            ["id", "integer"],
            ["region", "string"],
            ["crates", "integer"],
          ] as const;
          yield [
            {
              schema: null,
              name: "sales",
              kind: "table",
              description: null,
              rowEstimate: 4,
              columns: columns.map(([name, baseType], position) => ({
                name,
                databaseType: baseType,
                baseType,
                temporalStorage: null,
                nullable: false,
                primaryKey: name === "id",
                declaredPrimaryKey: false,
                position,
                description: null,
              })),
              foreignKeys: [],
              partitionKey: [],
              sortKey: [],
              mainTime: null,
            },
          ];
        },
        async run(request, { runId }): Promise<RunHandle> {
          if (typeof request.text !== "string") {
            throw new NoviError("unsupported", "The till runs SQL.");
          }
          const params = (Array.isArray(request.params) ? request.params : []) as never[];
          try {
            const statement = db.prepare(request.text);
            statement.setReturnArrays(true);
            const rows = statement.all(...params) as unknown as DriverValue[][];
            return {
              columns: statement.columns().map((column, index) => ({
                name: column.name,
                databaseType: column.type ?? "",
                baseType: typeof rows[0]?.[index] === "number" ? "float" : "string",
              })),
              engineId: runId,
              readAhead: () => ({ rows: 0, bytes: 0 }),
              batches: (async function* () {
                if (rows.length > 0) yield rows;
                return { complete: true } as const;
              })(),
            };
          } catch (error) {
            throw queryFailed(error instanceof Error ? error.message : String(error));
          }
        },
        async close() {
          db.close();
        },
      };
    },
  };
}
