import { randomUUID } from "node:crypto";
import { link, lstat, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { NoviError } from "@novi/core";
import { eq } from "drizzle-orm";
import { z } from "zod";
import type { Executor } from "../db/database.ts";
import { settings } from "../db/schema.ts";

/**
 * The folder synced sources keep their copies in (`NOVI_SYNC_DIR`) belongs
 * to one installation: the first server to use it writes a marker naming
 * the installation (`MARKER`, the id kept in the application database) and
 * the folder itself (an id of its own), and a server of any other
 * installation refuses it: it does not start, syncs nothing there, and
 * removes nothing there. Two installations pointed at one folder would
 * otherwise each take the other's copies for copies of sources that are
 * gone.
 *
 * The folder's id is recorded with each copy published in it
 * (`synced_copies.folder`), so a server that cannot find a copy can tell a
 * folder it does not share with the server that made it from a copy that
 * is gone from the folder they share (`copyNotFound`).
 *
 * A marker Novi cannot read is refused too, with words that say what it
 * is (empty, damaged, of a newer release, a link to nothing, a folder, or
 * unreadable), as nothing then says the folder is this installation's.
 */

/** The marker's file in the sync folder. */
export const MARKER = ".novi-installation.json";

/** The marker's shape this release writes; it reads this one and the one before. */
const MARKER_VERSION = 2;

const SETTING = "installation";

const installationSchema = z.strictObject({ version: z.literal(1), id: z.uuid() });
const markerSchema = z.discriminatedUnion("version", [
  // A folder marked before folders had ids of their own is known by its installation's id.
  z.strictObject({ version: z.literal(1), installation: z.uuid() }),
  z.strictObject({ version: z.literal(2), installation: z.uuid(), folder: z.uuid() }),
]);

/** What a marker says: the installation the folder belongs to, and the folder's id. */
interface Marker {
  installation: string;
  folder: string;
}

/** A folder's marker as read: none yet, what it says, or why it cannot be used, in words. */
type MarkerRead =
  | { kind: "none" }
  | { kind: "ok"; marker: Marker }
  | { kind: "unusable"; why: string };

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

/** Reads the folder's marker, saying what is wrong with one Novi cannot use. */
async function readMarker(folder: string): Promise<MarkerRead> {
  const path = join(folder, MARKER);
  const link = await lstat(path).catch((error: NodeJS.ErrnoException) => error);
  if (link instanceof Error) {
    if (link.code === "ENOENT") return { kind: "none" };
    return { kind: "unusable", why: `Novi cannot look at its marker (${MARKER}): ${link.code}.` };
  }
  if (link.isSymbolicLink() && (await stat(path).catch(() => null)) === null) {
    return {
      kind: "unusable",
      why: `Its marker (${MARKER}) is a link to a file that is not there.`,
    };
  }
  if ((await stat(path).catch(() => null))?.isDirectory()) {
    return { kind: "unusable", why: `Its marker (${MARKER}) is a folder, not a file.` };
  }
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? "an error";
    return {
      kind: "unusable",
      why: `Novi cannot read its marker (${MARKER}): ${code}. Check that the user Novi runs as may read it.`,
    };
  }
  if (text.trim() === "") {
    return { kind: "unusable", why: `Its marker (${MARKER}) is empty.` };
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { kind: "unusable", why: `Its marker (${MARKER}) is damaged: it is not JSON.` };
  }
  const parsed = markerSchema.safeParse(value);
  if (parsed.success) {
    const read = parsed.data;
    return {
      kind: "ok",
      marker: {
        installation: read.installation,
        folder: read.version === 1 ? read.installation : read.folder,
      },
    };
  }
  const version =
    typeof value === "object" && value !== null && "version" in value ? value.version : null;
  if (typeof version === "number" && version > MARKER_VERSION) {
    return {
      kind: "unusable",
      why: `Its marker (${MARKER}) was written by a newer release of Novi, which this server cannot read. Run that release or a later one.`,
    };
  }
  return { kind: "unusable", why: `Its marker (${MARKER}) is damaged: it is not one Novi wrote.` };
}

/** Why a sync folder cannot be used, in words for whoever runs Novi. */
function notOurs(folder: string): NoviError {
  return new NoviError(
    "unavailable",
    `The folder synced data sources keep their copies in (${folder}, NOVI_SYNC_DIR) belongs to another Novi installation, so this one does not use it: two installations in one folder would delete each other's copies. Give this installation a folder of its own in NOVI_SYNC_DIR, or point it at the application database of the installation the folder belongs to.`,
  );
}

/** A marker Novi cannot read: what is wrong with it, and what to do. */
function unusable(folder: string, why: string): NoviError {
  return new NoviError(
    "unavailable",
    `Novi cannot tell whether the folder synced data sources keep their copies in (${folder}, NOVI_SYNC_DIR) is this installation's, so it does not use it. ${why} If the folder is this installation's alone, remove the marker and Novi writes it again; otherwise give this installation a folder of its own.`,
  );
}

/**
 * Makes sure the sync folder belongs to this installation, writing the
 * marker if the folder has none, and answers the folder's id. Throws when
 * it belongs to another, or its marker cannot be read.
 */
export async function claimSyncFolder(db: Executor, folder: string): Promise<string> {
  const id = await installationId(db);
  const path = join(folder, MARKER);
  await mkdir(folder, { recursive: true, mode: 0o700 });
  const mine = randomUUID();
  const marker = JSON.stringify({ version: MARKER_VERSION, installation: id, folder: mine });
  // Written whole beside it, then linked into place only if there is none: two servers starting at
  // once make one marker, and neither reads one half written, nor does a start after a power cut.
  const whole = `${path}.${mine}.tmp`;
  await writeFile(whole, marker, { flag: "wx", mode: 0o600, flush: true });
  try {
    await link(whole, path);
    return mine;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  } finally {
    await rm(whole, { force: true });
  }
  const read = await readMarker(folder);
  if (read.kind === "unusable") throw unusable(folder, read.why);
  // Gone again since it was there: written by none of this installation's servers.
  if (read.kind === "none") throw unusable(folder, `Its marker (${MARKER}) came and went.`);
  if (read.marker.installation !== id) throw notOurs(folder);
  return read.marker.folder;
}

/** Whether the sync folder belongs to this installation, without writing anything. */
export async function ownsSyncFolder(db: Executor, folder: string): Promise<boolean> {
  const read = await readMarker(folder);
  return read.kind === "ok" && read.marker.installation === (await installationId(db));
}

/** The sync folder's id as its marker says, or null where it has none Novi can read. */
export async function syncFolderId(folder: string): Promise<string | null> {
  const read = await readMarker(folder);
  return read.kind === "ok" ? read.marker.folder : null;
}

/**
 * Why a published copy cannot be found in this server's sync folder, in
 * words that are true of it: the folder is not the one the copy was made in
 * (the servers do not share it), or it is, and the copy is gone from it.
 * `madeIn` is the id of the folder the copy was published in, null for a
 * copy published before copies recorded it.
 */
export async function copyNotFound(syncDir: string, madeIn: string | null): Promise<NoviError> {
  const here = await syncFolderId(syncDir);
  if (madeIn !== null && here !== null && madeIn !== here) {
    return new NoviError(
      "datasource-unavailable",
      "This data source's copy is not in this server's folder of copies: it was made in another. Every Novi server that shares the application database must share the folder synced data sources keep their copies in (NOVI_SYNC_DIR); ask whoever runs Novi. Once they do, sync now; to make the copy again from the service, start the copy over.",
    );
  }
  if (madeIn !== null && here === madeIn) {
    return new NoviError(
      "datasource-unavailable",
      "This data source's copy is missing from the folder Novi keeps copies in, the one it was made in: something other than Novi removed or moved it. An administrator can start the copy over to make it again from the service.",
    );
  }
  return new NoviError(
    "datasource-unavailable",
    "This data source's copy is not in the folder Novi keeps copies in (NOVI_SYNC_DIR). If Novi runs on several servers, each must share that folder; ask whoever runs Novi. Otherwise, an administrator can start the copy over to make it again from the service.",
  );
}
