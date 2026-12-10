import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { NoviError } from "@novi/core";
import { eq } from "drizzle-orm";
import { z } from "zod";
import type { Executor } from "../db/database.ts";
import { settings } from "../db/schema.ts";

/**
 * The folder synced sources keep their copies in (`NOVI_SYNC_DIR`) belongs
 * to one installation: the first server to use it writes a marker naming
 * the installation (`MARKER`, the id kept in the application database), and
 * a server of any other installation refuses it: it does not start, syncs
 * nothing there, and removes nothing there. Two installations pointed at
 * one folder would otherwise each take the other's copies for copies of
 * sources that are gone.
 */

/** The marker's file in the sync folder. */
export const MARKER = ".novi-installation.json";

const SETTING = "installation";

const installationSchema = z.strictObject({ version: z.literal(1), id: z.uuid() });
const markerSchema = z.strictObject({ version: z.literal(1), installation: z.uuid() });

/** The installation's id: made once, by the first server that asks, and kept in `settings`. */
export async function installationId(db: Executor): Promise<string> {
  const read = async () => {
    const [row] = await db.select().from(settings).where(eq(settings.key, SETTING));
    return row === undefined ? null : installationSchema.parse(row.value).id;
  };
  const found = await read();
  if (found !== null) return found;
  await db
    .insert(settings)
    .values({ key: SETTING, value: { version: 1, id: randomUUID() }, updatedAt: new Date() })
    .onConflictDoNothing();
  const made = await read();
  if (made === null) throw new Error("The installation's id was not kept.");
  return made;
}

/** Why a sync folder cannot be used, in words for whoever runs Novi. */
function notOurs(folder: string): NoviError {
  return new NoviError(
    "unavailable",
    `The folder synced data sources keep their copies in (${folder}, NOVI_SYNC_DIR) belongs to another Novi installation, so this one does not use it: two installations in one folder would delete each other's copies. Give this installation a folder of its own in NOVI_SYNC_DIR, or point it at the application database of the installation the folder belongs to.`,
  );
}

/**
 * Makes sure the sync folder belongs to this installation, writing the
 * marker if the folder has none. Throws when it belongs to another, or its
 * marker is not one Novi wrote.
 */
export async function claimSyncFolder(db: Executor, folder: string): Promise<void> {
  const id = await installationId(db);
  const path = join(folder, MARKER);
  await mkdir(folder, { recursive: true, mode: 0o700 });
  const marker = JSON.stringify({ version: 1, installation: id });
  try {
    // Written only if there is none: two servers starting at once write one, and both read it.
    await writeFile(path, marker, { flag: "wx", mode: 0o600 });
    return;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  let owner: string;
  try {
    owner = markerSchema.parse(JSON.parse(await readFile(path, "utf8"))).installation;
  } catch {
    throw notOurs(folder);
  }
  if (owner !== id) throw notOurs(folder);
}

/** Whether the sync folder belongs to this installation, without writing anything. */
export async function ownsSyncFolder(db: Executor, folder: string): Promise<boolean> {
  try {
    const text = await readFile(join(folder, MARKER), "utf8");
    return markerSchema.parse(JSON.parse(text)).installation === (await installationId(db));
  } catch {
    return false;
  }
}
