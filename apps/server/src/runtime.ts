import { memoryLimit } from "@novi/connectors";
import { type Config, mayHoldSecret } from "./config.ts";
import { type DatabaseHandle, openPostgresDatabase } from "./db/database.ts";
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

/** What a server in embedded mode needs to start, in MB, as a container's limit counts it. */
const EMBEDDED_NEEDS_MB = 256;

/**
 * Says so where a container's limit leaves embedded mode too little memory:
 * the system ends a process over it without a word.
 */
function warnOfLittleMemory(logger: Logger): void {
  const limitMb = Math.floor(memoryLimit() / 1024 ** 2);
  if (limitMb >= EMBEDDED_NEEDS_MB) return;
  logger.warn(
    `Novi may use ${limitMb} MB of memory here, and embedded mode needs ${EMBEDDED_NEEDS_MB} MB. If it stops without another word, the system ended it for its memory: give the container more.`,
    { limitMb, neededMb: EMBEDDED_NEEDS_MB },
  );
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
  warnOfLittleMemory(logger);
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
      async () => {
        const { databasePath, held, heldNow } = directory;
        const { ensureDatabase } = await import("./db/new-database.ts");
        const { openEmbeddedDatabase } = await import("./db/embedded.ts");
        if (!(await ensureDatabase(databasePath, held))) {
          logger.warn(
            "The file system of the data directory cannot confirm that new files keep their names. A power cut may lose the secret key or the whole database, whatever Novi said was saved. Keep the data directory on another disk, or use PostgreSQL (NOVI_DATABASE_URL).",
            { dataDir: directory.path },
          );
        }
        return openEmbeddedDatabase(databasePath, {
          held,
          heldNow,
          onDiskFailure: (error) => {
            logger.error(
              "The disk failed to keep what Novi wrote to its embedded database. This process stops now, so that nothing is said to be saved that is not. Check the disk, and that it is not full, then start Novi again: it goes on from what the disk holds.",
              { database: databasePath, error },
            );
            process.exit(1);
          },
        });
      },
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
