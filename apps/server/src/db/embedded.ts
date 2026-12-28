import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { startParams } from "./buffers.ts";
import { type Database, type DatabaseHandle, migrateChecked, schemaState } from "./database.ts";
import * as schema from "./schema.ts";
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
  return embeddedDatabase(options.held ? guarded(client, options.held) : client);
}

/** `client`, whose statements and transactions each wait for `held` first. */
function guarded(client: PGlite, held: () => Promise<void>): PGlite {
  return new Proxy(client, {
    get(target, property) {
      const value = Reflect.get(target, property, target) as unknown;
      if (typeof value !== "function") return value;
      if (property === "query" || property === "exec" || property === "transaction") {
        return async (...args: unknown[]) => {
          await held();
          return (value as (...a: unknown[]) => unknown).apply(target, args);
        };
      }
      return value.bind(target);
    },
  });
}

/** The application database over a PGlite instance that is ready; closing the handle closes it. */
export function embeddedDatabase(client: PGlite): DatabaseHandle {
  const db = drizzle({ client, schema }) as unknown as Database;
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
