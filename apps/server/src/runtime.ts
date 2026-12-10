import type { Config } from "./config.ts";
import { type DatabaseHandle, openEmbeddedDatabase, openPostgresDatabase } from "./db/database.ts";
import { openDataDirectory } from "./platform/data-dir.ts";
import type { Logger } from "./platform/logger.ts";

/**
 * Opening the application database in the configured mode, for the server
 * and the commands alike.
 */
export interface Runtime {
  database: DatabaseHandle;
  /** Keys for the secret box; the first encrypts. */
  secretKeys: Buffer[];
  /** What the startup log says about where data lives (never a password). */
  description: string;
  /** Closes the database and gives up the data directory. */
  close(): Promise<void>;
}

/** Where a PostgreSQL URL points, without its credentials. */
function describePostgres(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.hostname}${parsed.port ? `:${parsed.port}` : ""}${parsed.pathname}`;
  } catch {
    return "the configured server";
  }
}

export async function openRuntime(config: Config, logger: Logger): Promise<Runtime> {
  if (config.mode === "postgres" && config.databaseUrl !== null) {
    const database = await openPostgresDatabase(config.databaseUrl, { logger });
    return {
      database,
      secretKeys: config.secretKeys,
      description: `PostgreSQL mode: the application database is at ${describePostgres(config.databaseUrl)}. Any number of servers may share it.`,
      close: () => database.close(),
    };
  }
  const directory = await openDataDirectory(config.dataDir, config.secretKeys, logger);
  try {
    const database = await openEmbeddedDatabase(directory.databasePath, { held: directory.held });
    return {
      database,
      secretKeys: directory.secretKeys,
      description: `Embedded mode: the application database is PGlite in ${directory.path}, which this process holds alone. Use PostgreSQL (NOVI_DATABASE_URL) for production.`,
      async close() {
        await database.close();
        await directory.release();
      },
    };
  } catch (error) {
    await directory.release();
    throw error;
  }
}
