import {
  type ConnectContext,
  type Connection,
  createConnectContext,
  DEFAULT_STATEMENT_LIMIT,
  type Driver,
  type DriverValue,
  type IntrospectedColumn,
  type IntrospectedTable,
  type RunColumn,
  type RunEnd,
} from "@novi/connectors";
import { type FormValue, type NativeSyntax, NoviError, type SessionNeeds } from "@novi/core";

/**
 * A driver over tables held in memory, for server tests. Its form has a
 * host, a database, and a secret password; a connection whose password is
 * not `state.password` fails its test like a real engine would.
 */

export interface FakeColumn {
  name: string;
  databaseType?: string;
  exactGrouping?: IntrospectedColumn["exactGrouping"];
  baseType: IntrospectedColumn["baseType"];
  nullable?: boolean;
  primaryKey?: boolean;
  declaredPrimaryKey?: boolean;
  temporalStorage?: IntrospectedColumn["temporalStorage"];
  /** The column's comment in the database. */
  description?: string;
}

export interface FakeTable {
  schema: string | null;
  name: string;
  kind?: IntrospectedTable["kind"];
  /** The table's comment in the database. */
  description?: string;
  columns: FakeColumn[];
  foreignKeys?: IntrospectedTable["foreignKeys"];
  partitionKey?: string[];
  sortKey?: string[];
  mainTime?: string | null;
  /** The engine's estimate of its rows; none when absent. */
  rowEstimate?: number | null;
  /** Why the listing could not read the table: it is listed so, and nothing else of it counts. */
  unread?: string;
}

export interface FakeState {
  tables: FakeTable[];
  password: string;
  /** What `connect` received, newest last (secrets included: tests check decryption). */
  connects: { config: FormValue; context: ConnectContext }[];
  closes: number;
  /** When set, introspection fails with this. */
  introspectError?: NoviError;
  /** When set, introspection fails with `introspectError` after this many pages. */
  introspectFailAfter?: number;
  /**
   * When set, introspection fails with `introspectError` as it reaches this
   * table, wherever the listing began: a catalog that cannot be read there.
   */
  introspectFailAt?: { schema: string | null; name: string };
  /** Tables per page of a listing; half of them when absent (two pages). */
  pageSize?: number;
  /** The schemas each listing was asked for, newest last. */
  listings: (readonly string[] | undefined)[];
  /**
   * The tables of each database by the host a connection was opened with,
   * for sources that move from one database to another; a host not named
   * here has `tables`. A connection keeps listing its own host's tables
   * after the source's settings change, as a pool still open does.
   */
  databases?: Record<string, FakeTable[]>;
  /** Called before each page of a listing is given, with the page's number from 0: a listing can be made to wait. */
  beforePage?: (page: number) => void | Promise<void>;
  /**
   * When set, the database cannot be reached: testing, listing, and running
   * fail with this, as a driver says where it could not connect.
   */
  unreachable?: string;
  /** Whether the driver can begin a listing after a table (`resumesListing`); true unless set false. */
  resumes?: boolean;
  /** Where each listing was asked to begin (`after`), newest last. */
  starts: ({ schema: string | null; name: string } | undefined)[];
  /**
   * Runs a statement, for a test whose tables hold rows (`buildWorld` with
   * `rows`): its columns and every row. When absent, a statement is
   * refused as `unsupported`.
   */
  runs?: (text: string, params: readonly unknown[]) => Promise<FakeAnswer>;
}

/** A statement's answer, from `FakeState.runs`. */
export interface FakeAnswer {
  columns: RunColumn[];
  rows: DriverValue[][];
}

export function fakeState(tables: FakeTable[] = []): FakeState {
  return { tables, password: "right", connects: [], closes: 0, listings: [], starts: [] };
}

export function createFakeDriver(state: FakeState, id = "fake"): Driver {
  return {
    id,
    displayName: "Fake engine",
    experimental: false,
    form: {
      sections: [
        {
          controls: [
            { kind: "text", key: "host", label: "Host", required: true },
            { kind: "number", key: "port", label: "Port", default: 5432, integer: true },
            { kind: "text", key: "database", label: "Database", required: true },
            { kind: "secret", key: "password", label: "Password" },
            { kind: "toggle", key: "ssl", label: "Use TLS", default: true, advanced: true },
          ],
        },
      ],
    },
    defaultStatementLimit: DEFAULT_STATEMENT_LIMIT,
    statementLimitPerServer: false,
    capabilities: {
      structured: true,
      native: true,
      schemas: true,
      foreignKeys: true,
      cancellation: "abandon",
      readOnly: "transaction",
      binds: true,
      limits: { time: false, rows: false, bytes: false, read: false },
      billsByRead: false,
      get resumesListing() {
        return state.resumes !== false;
      },
    },
    async connect(config, context): Promise<Connection> {
      state.connects.push({ config, context });
      return {
        async test() {
          if (state.unreachable !== undefined) {
            throw new NoviError("datasource-unavailable", state.unreachable);
          }
          if (config.password !== state.password) {
            throw new NoviError(
              "datasource-unavailable",
              `The database refused the password for ${String(config.host)}. Check the password and try again.`,
            );
          }
          return { version: "Fake 1.0" };
        },
        async *introspect(options = {}) {
          if (state.unreachable !== undefined) {
            throw new NoviError("datasource-unavailable", state.unreachable);
          }
          state.listings.push(options.schemas);
          state.starts.push(options.after);
          if (
            state.introspectError &&
            state.introspectFailAfter === undefined &&
            state.introspectFailAt === undefined
          ) {
            throw state.introspectError;
          }
          const chosen = options.schemas;
          const order = (a: { schema: string | null; name: string }, b: typeof a) =>
            (a.schema ?? "").localeCompare(b.schema ?? "") || a.name.localeCompare(b.name);
          // A driver that cannot begin after a table is not asked to.
          if (state.resumes === false && options.after !== undefined) {
            throw new Error("A listing was asked to begin after a table.");
          }
          const after = options.after;
          // Each schema's tables together, in order of schema and name, as the contract says.
          const listed = (state.databases?.[String(config.host)] ?? state.tables)
            .filter((table) => chosen === undefined || chosen.includes(table.schema ?? ""))
            .filter((table) => after === undefined || order(table, after) > 0)
            .sort(order);
          const tables: IntrospectedTable[] = listed.map((table) => ({
            schema: table.schema,
            name: table.name,
            kind: table.kind ?? "table",
            description: table.description ?? null,
            rowEstimate: table.rowEstimate ?? null,
            columns: table.columns.map((column, position) => ({
              name: column.name,
              databaseType:
                column.databaseType ?? (column.baseType === "string" ? "text" : column.baseType),
              baseType: column.baseType,
              temporalStorage: column.temporalStorage ?? null,
              nullable: column.nullable ?? true,
              primaryKey: column.primaryKey ?? false,
              declaredPrimaryKey: column.declaredPrimaryKey ?? false,
              ...(column.exactGrouping ? { exactGrouping: column.exactGrouping } : {}),
              position,
              description: column.description ?? null,
            })),
            foreignKeys: table.foreignKeys ?? [],
            partitionKey: table.partitionKey ?? [],
            sortKey: table.sortKey ?? [],
            mainTime: table.mainTime ?? null,
            ...(table.unread === undefined ? {} : { unread: table.unread }),
          }));
          const size = state.pageSize ?? Math.max(1, Math.ceil(tables.length / 2));
          for (let start = 0, page = 0; start < tables.length; start += size, page++) {
            if (options.signal?.aborted) {
              throw new NoviError("query-cancelled", "Reading the tables was cancelled.");
            }
            if (state.introspectError && page === state.introspectFailAfter) {
              throw state.introspectError;
            }
            const failAt = state.introspectFailAt;
            if (
              state.introspectError &&
              failAt !== undefined &&
              tables
                .slice(start, start + size)
                .some((table) => table.schema === failAt.schema && table.name === failAt.name)
            ) {
              throw state.introspectError;
            }
            await state.beforePage?.(page);
            yield tables.slice(start, start + size);
          }
        },
        async run(request, options) {
          if (state.unreachable !== undefined) {
            throw new NoviError("datasource-unavailable", state.unreachable);
          }
          if (state.runs === undefined || request.kind !== "sql") {
            throw new NoviError("unsupported", "The fake driver does not run queries.");
          }
          const answer = await state.runs(
            String(request.text),
            request.params as readonly unknown[],
          );
          async function* batches(): AsyncGenerator<DriverValue[][], RunEnd> {
            if (answer.rows.length > 0) yield answer.rows;
            return { complete: true };
          }
          return {
            columns: answer.columns,
            batches: batches(),
            engineId: options.runId,
            // It holds nothing between its engine and the reader.
            readAhead: () => ({ rows: 0, bytes: 0 }),
          };
        },
        async close() {
          state.closes++;
        },
      };
    },
  };
}

/** A context that allows every host and file, for tests. */
export const permissiveContext = (options: {
  sourceTimeZone: string;
  session: SessionNeeds;
  languages: Readonly<Record<string, NativeSyntax>>;
}): ConnectContext => ({
  resolveHost: async () => ({ address: "127.0.0.1", family: 4 }),
  resolveFile: async (path) => path,
  sourceTimeZone: options.sourceTimeZone,
  session: options.session,
  // As the server's own: a language it was given no syntax for is refused.
  syntax: (language) => createConnectContext({ languages: options.languages }).syntax(language),
});
