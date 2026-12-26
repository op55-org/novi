import { type Config, mayHoldSecret } from "./config.ts";
import { type DatabaseHandle, openEmbeddedDatabase, openPostgresDatabase } from "./db/database.ts";
import { openDataDirectory } from "./platform/data-dir.ts";
import type { Logger } from "./platform/logger.ts";
import type { StopStep } from "./platform/stopping.ts";
import { fileFailure, ownWords, startStep } from "./starting.ts";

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
  /** The application database, as messages name it: "the database at db:5432/novi" (never a password). */
  where: string;
  /** Closes the database and gives up the data directory. */
  close(step?: StopStep): Promise<void>;
}

/**
 * Where a PostgreSQL URL points, without its credentials: a password with a
 * `/` in it that is not escaped is read as part of the database's name.
 */
function describePostgres(url: string): string {
  try {
    const parsed = new URL(url);
    const name = mayHoldSecret(parsed.pathname)
      ? "/(a name not shown here, as it may hold a secret)"
      : parsed.pathname;
    return `${parsed.hostname}${parsed.port ? `:${parsed.port}` : ""}${name}`;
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
      where: `the database at ${describePostgres(config.databaseUrl)}`,
      close: (step) => database.close(step),
    };
  }
  const directory = await startStep(
    {
      doing: `opening its data directory ${config.dataDir}`,
      cause: fileFailure,
      left: "Novi stopped before opening its database.",
    },
    () => openDataDirectory(config.dataDir, config.secretKeys, logger),
  );
  try {
    const database = await startStep(
      {
        doing: `opening the embedded database in ${directory.databasePath}`,
        cause: ownWords,
        left: "Novi stopped before changing anything in it. If its files are damaged, restore the data directory from your backup.",
      },
      () => openEmbeddedDatabase(directory.databasePath, { held: directory.held }),
    );
    return {
      database,
      secretKeys: directory.secretKeys,
      description: `Embedded mode: the application database is PGlite in ${directory.path}, which this process holds alone. Use PostgreSQL (NOVI_DATABASE_URL) for production.`,
      where: `the embedded database in ${directory.databasePath}`,
      async close(step) {
        step?.("embedded database");
        await database.close();
        step?.("data directory");
        await directory.release();
      },
    };
  } catch (error) {
    await directory.release();
    throw error;
  }
}
