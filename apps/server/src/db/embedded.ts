import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { startParams } from "./buffers.ts";
import { type Database, type DatabaseHandle, migrateChecked, schemaState } from "./database.ts";
import { type EmbeddedClient, keepingStatements } from "./kept-statements.ts";
import { embeddedSignals } from "./signals.ts";

/**
 * The application database in embedded mode. A module of its own, so that
 * a server in PostgreSQL mode never loads PGlite.
 */

/**
 * Opens PGlite: in `dataDir`, or in memory when it is null (tests). With
 * `held`, every statement and transaction waits for it first and fails
 * when it rejects: the data directory's lock (`DataDirectory.held`), so a
 * process that lost the directory writes nothing more to it.
 */
export async function openEmbeddedDatabase(
  dataDir: string | null,
  options: { held?: () => Promise<void> } = {},
): Promise<DatabaseHandle> {
  const client =
    dataDir === null
      ? new PGlite()
      : new PGlite(dataDir, { startParams: await startParams(dataDir) });
  await client.waitReady;
  return embeddedDatabase(await keepingStatements(client, { held: options.held }));
}

/** The application database over a PGlite instance that is ready; closing the handle closes it. */
export function embeddedDatabase(client: EmbeddedClient): DatabaseHandle {
  // Drizzle asks a PGlite of `query` and `transaction` alone.
  const db = drizzle({ client: client as PGlite }) as unknown as Database;
  return {
    db,
    heartbeat: db,
    mode: "embedded",
    // PGlite serves one process, which holds the data directory's lock: no advisory lock needed.
    migrate: () => migrateChecked(db),
    ready: () => schemaState(db),
    signals: (logger) => embeddedSignals(client, db, logger),
    close: () => client.close(),
  };
}
