import { existsSync } from "node:fs";
import { chmod, cp, mkdir, mkdtemp, readdir, rename, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { DataDirectoryError } from "../platform/data-dir.ts";
import { syncAll, syncFolder } from "../platform/on-disk.ts";
import { markOnDisk } from "./disk.ts";
import { embeddedDatabase } from "./embedded.ts";

/**
 * A new embedded database: the files PGlite's `initdb` makes, brought to
 * this release's schema, with nothing in them of an installation's own.
 *
 * `initdb` takes some 600 MB more than a server needs from then on, and the
 * process keeps most of it, so the image has the files made ahead: in the
 * source nothing is at this name, and `pnpm build:server` has this module
 * make it, from the PGlite and the migrations it ships beside it.
 *
 * Installations of one image share what `initdb` draws at random: the
 * system identifier, by which a replica knows its primary, and what the
 * password of an unknown user is checked against. Nothing reaches this
 * database but its own process, by no password, and it has no replicas.
 */
const MADE_AHEAD = new URL("./new-database", import.meta.url);

/** Makes a new database in `folder`, which is not there yet or empty. */
export default async function makeNewDatabase(folder: string): Promise<void> {
  await mkdir(folder, { recursive: true });
  const database = embeddedDatabase(await PGlite.create(folder));
  try {
    await database.migrate();
  } finally {
    await database.close();
  }
}

/**
 * Leaves `folder` to its owner alone: the image's files are everyone's to
 * read, and `initdb`'s to write too. The folder's own mode keeps the rest:
 * PGlite makes some files anyone may read as it runs.
 */
async function ownerOnly(folder: string): Promise<void> {
  await chmod(folder, 0o700);
  for (const each of await readdir(folder, { recursive: true, withFileTypes: true })) {
    await chmod(join(each.parentPath, each.name), each.isDirectory() ? 0o700 : 0o600);
  }
}

/** What an attempt's own folder is called, beside the database: this, and six letters or digits (`mkdtemp`). */
const BEING_MADE = ".being-made-";

/**
 * Sees to it that a database is at `path`, putting a new one there where
 * nothing is: whole or not at all, and for this process's user alone. Only
 * who holds the data directory may call this; `held` is the directory's
 * (`DataDirectory.held`).
 *
 * A holder may be held up at any step and another take the directory over,
 * so an attempt makes its database in a folder no other knows, and renames
 * it, which replaces nothing that has something in it. Of several, the
 * first to rename has made the database; the others stop here.
 *
 * It is on the disk before it has its name. The name is on it before this
 * resolves, and with it the secret key's beside it: at every start, since
 * the one before may have been cut off just then. Resolves to false where
 * the file system cannot say that names are on the disk (`syncFolder`).
 */
export async function ensureDatabase(path: string, held: () => Promise<void>): Promise<boolean> {
  if (!existsSync(path)) await placeNewDatabase(path, held);
  // `db/` may be a volume, on a file system of its own.
  const areKept = [await syncFolder(dirname(path)), await syncFolder(path)];
  await removeAttempts(path);
  return !areKept.includes(false);
}

async function placeNewDatabase(path: string, held: () => Promise<void>): Promise<void> {
  const own = await mkdtemp(`${path}${BEING_MADE}`);
  try {
    if (existsSync(MADE_AHEAD)) await cp(MADE_AHEAD, own, { recursive: true });
    else await makeNewDatabase(own);
    await ownerOnly(own);
    await syncAll(own);
    await markOnDisk(own);
    await held();
    await rename(own, path);
  } catch (error) {
    await rm(own, { recursive: true, force: true }).catch(() => {});
    if (!existsSync(path)) throw error;
    throw new DataDirectoryError(
      `Another Novi process made ${path} while this one was starting. Only one process may use an embedded installation. Make sure that no other is running, then start this one again.`,
    );
  }
}

/**
 * Removes what attempts that were cut off left. Only once a database is at
 * `path`: none of them can be renamed there any more, so one still under way
 * loses nothing it could have used.
 */
async function removeAttempts(path: string): Promise<void> {
  const folder = dirname(path);
  const start = `${basename(path)}${BEING_MADE}`;
  for (const name of await readdir(folder)) {
    if (!name.startsWith(start) || !/^[A-Za-z0-9]{6}$/.test(name.slice(start.length))) continue;
    // One that cannot be removed now is in nobody's way: the next start tries again.
    await rm(join(folder, name), { recursive: true, force: true }).catch(() => {});
  }
}
