import { NoviError } from "@novi/core";
import { duckdbDriver } from "../drivers/duckdb/driver.ts";
import {
  type Connection,
  DEFAULT_STATEMENT_LIMIT,
  type Driver,
  type IntrospectedTable,
  type IntrospectOptions,
  type RunHandle,
  type RunOptions,
  type RunRequest,
} from "../types.ts";
import {
  errorWithoutSecrets,
  holdsSecret,
  SECRET_VERSION,
  secretsOf,
  watchService,
} from "./errors.ts";
import { checkScope } from "./scope.ts";
import type { CopyDeclaration } from "./store.ts";
import type { SyncedContext, SyncedKind } from "./types.ts";

/**
 * A synced source as an engine: the kind's form and test, and questions run
 * on the data source's copy through the DuckDB driver, so the pipeline, the
 * compiler, and the builder treat it as they treat any DuckDB file.
 *
 * The copy is opened as DuckDB files are: read-only, with access to other
 * files, extensions, and attached databases off and the configuration
 * locked; the one file it may open is the copy itself. Its tables are
 * listed from DuckDB's catalog, with what the store declared of them: their
 * descriptions, their keys (which the store keeps unique, so they are
 * primary keys), and their relations (not checked, so not enforced).
 */

/** A data source's copy as its questions read it. */
export interface SyncedCopy {
  /** The copy's DuckDB file. */
  file: string;
  /** What the store declared of its tables. */
  declaration: CopyDeclaration;
}

/** What a synced source's driver is given in its `ConnectContext` (`synced`). */
export interface SyncedSourceContext {
  /** The copy questions read now; null before the first sync has published one. */
  copy: SyncedCopy | null;
  /** How the kind reaches its service, for a connection test. */
  service: SyncedContext;
}

/** How long a connection test may take, in milliseconds (the server also bounds it). */
const TEST_MS = 30_000;

/**
 * What a person reads when a copy cannot be opened: what to do about a
 * copy, never about a file someone chose. Starting the copy over makes it
 * again whatever became of it.
 */
const COPY_OPEN_WORDS = {
  locked:
    "Another program has this data source's copy open. Try again in a minute; if it goes on, an administrator can start the copy over on the data source's page.",
  "not-duckdb":
    "This data source's copy is damaged. An administrator can start the copy over on the data source's page to make it again.",
  version:
    "This data source's copy was written by another version of Novi's store. An administrator can start the copy over on the data source's page to make it again.",
  other:
    "This data source's copy is missing or cannot be read. An administrator can start the copy over on the data source's page to make it again.",
} as const;

/**
 * The engine a kind of synced source is registered as.
 *
 * @throws Error when the kind's `scope` does not follow its form (`checkScope`).
 */
export function syncedDriver(kind: SyncedKind): Driver {
  checkScope(kind);
  const duckdb = duckdbDriver({ openWords: COPY_OPEN_WORDS });
  return {
    id: kind.id,
    displayName: kind.displayName,
    experimental: kind.experimental,
    form: kind.form,
    // The copy's tables live in one schema, which people need not see.
    capabilities: { ...duckdb.capabilities, schemas: false },
    // Each server reads the copy on its own disk.
    defaultStatementLimit: DEFAULT_STATEMENT_LIMIT,
    statementLimitPerServer: true,
    // What reads the copy decides how its values arrive.
    readingRevision: duckdb.readingRevision,
    engineVersion: duckdb.engineVersion,
    async connect(config, context) {
      const synced = context.synced;
      if (synced === undefined) {
        throw new NoviError(
          "internal",
          "A synced source opens only with its copy and its service at hand.",
        );
      }
      const copy = synced.copy;
      const reader =
        copy === null
          ? null
          : await duckdb.connect(
              { path: copy.file, maxConnections: 4, memoryLimitMb: 1024 },
              {
                ...context,
                // The one file this engine may open is the copy.
                resolveFile: async (path) => {
                  if (path === copy.file) return copy.file;
                  throw new NoviError("forbidden", "A synced source reads its own copy only.");
                },
                workDirectory: undefined,
              },
            );
      return new SyncedSource(kind, config, synced, reader);
    },
  };
}

const notYet = () =>
  new NoviError(
    "datasource-unavailable",
    "Novi is making this data source's copy from its service. Its questions run once the copy is made.",
  );

class SyncedSource implements Connection {
  readonly #kind: SyncedKind;
  readonly #config: Parameters<SyncedKind["connect"]>[0];
  readonly #synced: SyncedSourceContext;
  readonly #reader: Connection | null;

  constructor(
    kind: SyncedKind,
    config: Parameters<SyncedKind["connect"]>[0],
    synced: SyncedSourceContext,
    reader: Connection | null,
  ) {
    this.#kind = kind;
    this.#config = config;
    this.#synced = synced;
    this.#reader = reader;
  }

  /** Reaches the service, as the kind tests it. */
  async test(): Promise<{ version: string }> {
    const signal = AbortSignal.timeout(TEST_MS);
    const watched = watchService(this.#synced.service);
    const secrets = () => [...secretsOf(this.#kind.form, this.#config), ...watched.held];
    try {
      const connection = await this.#kind.connect(this.#config, watched.context);
      try {
        const { version } = await connection.test(signal);
        return { version: holdsSecret(version, secrets()) ? SECRET_VERSION : version };
      } finally {
        await connection.close().catch(() => undefined);
      }
    } catch (error) {
      // What the service said may echo a credential: none of the form's, or the kind's, comes back.
      throw errorWithoutSecrets(error, secrets(), {
        doing: "The connection test failed.",
        trace: watched.trace,
      });
    }
  }

  async *introspect(options: IntrospectOptions = {}): AsyncIterable<IntrospectedTable[]> {
    const reader = this.#reader;
    const copy = this.#synced.copy;
    if (reader === null || copy === null) return;
    const declared = new Map(copy.declaration.tables.map((table) => [table.name, table]));
    for await (const page of reader.introspect({
      schemas: ["main"],
      ...(options.signal ? { signal: options.signal } : {}),
    })) {
      yield page.map((found): IntrospectedTable => {
        const table = declared.get(found.name);
        const key = new Set(table?.key ?? []);
        const columns = new Map((table?.columns ?? []).map((column) => [column.name, column]));
        return {
          ...found,
          schema: null,
          kind: "table",
          description: table?.description ?? null,
          columns: found.columns.map((column) => ({
            ...column,
            // The store keeps one row per key.
            primaryKey: key.has(column.name),
            declaredPrimaryKey: false,
            description: columns.get(column.name)?.description ?? null,
          })),
          foreignKeys: (table?.relations ?? []).map((relation) => ({
            column: relation.column,
            references: { schema: null, table: relation.table, column: relation.references },
            enforced: false,
          })),
        };
      });
    }
  }

  run(request: RunRequest, options: RunOptions): Promise<RunHandle> {
    if (this.#reader === null) return Promise.reject(notYet());
    return this.#reader.run(request, options);
  }

  async close(): Promise<void> {
    await this.#reader?.close();
  }
}
