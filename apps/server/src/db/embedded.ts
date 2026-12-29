import { existsSync } from "node:fs";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { syncAll } from "../platform/on-disk.ts";
import { startParams } from "./buffers.ts";
import { type Database, type DatabaseHandle, migrateChecked, schemaState } from "./database.ts";
import { waitingDisk } from "./disk.ts";
import { type EmbeddedClient, keepingStatements } from "./kept-statements.ts";
import { embeddedSignals } from "./signals.ts";

/**
 * The application database in embedded mode. A module of its own, so that
 * a server in PostgreSQL mode never loads PGlite.
 */

/**
 * Opens PGlite: in `dataDir`, whose disk every answer waits for
 * (`waitingDisk`), or in memory when it is null (tests). With
 * `held`, a start, and every statement and transaction, waits for it first
 * and fails when it rejects: the data directory's lock
 * (`DataDirectory.held`), so a process that lost the directory writes
 * nothing more to it, and closing changes nothing there. `heldNow` is asked
 * before each change a statement under way makes (`DataDirectory.heldNow`).
 * When the disk fails to keep what was written, or `heldNow` has thrown,
 * `onDiskFailure` is to end the process.
 */
export async function openEmbeddedDatabase(
  dataDir: string | null,
  {
    held,
    heldNow,
    onDiskFailure = () => {},
  }: {
    held?: () => Promise<void>;
    heldNow?: () => void;
    onDiskFailure?: (error: Error) => void;
  } = {},
): Promise<DatabaseHandle> {
  if (dataDir === null) {
    return embeddedDatabase(await keepingStatements(await PGlite.create(), { held }));
  }
  const isNew = !existsSync(join(dataDir, "PG_VERSION"));
  const disk = waitingDisk(dataDir, { held, heldNow, onFailure: onDiskFailure });
  const client = await PGlite.create({
    ...disk.options,
    startParams: [...(await startParams(dataDir)), ...disk.startParams],
  });
  // PGlite made it now, in a folder that was empty, and no log describes that.
  if (isNew) await syncAll(dataDir);
  await disk.check(client);
  return embeddedDatabase(
    await keepingStatements(client, { held, saved: disk.saved, closed: disk.closed }),
  );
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
