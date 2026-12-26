import type { BigIntStats } from "node:fs";
import { readdir, realpath, stat } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";

/**
 * Where files are, by what their folders are and not by how a path spells
 * them. One folder can have several real paths: macOS shows its data
 * volume at `/` and again at `/System/Volumes/Data`, and an operator can
 * mount a folder, or a part of one, at a second place. A rule that refuses
 * a folder must refuse it at each.
 */

/** What a folder is: its number on its device, and when it was made. */
interface Folder {
  device: bigint;
  number: bigint;
  /** In nanoseconds; 0 where its file system does not say. */
  made: bigint;
}

/** A folder's or a file's place: its real path, and the folders it is in. */
export interface Place {
  path: string;
  /** From the place itself, where it is a folder, up to the top; none for one that does not exist. */
  folders: readonly Folder[];
}

const folderOf = (info: BigIntStats): Folder => ({
  device: info.dev,
  number: info.ino,
  made: info.birthtimeNs,
});

/**
 * Whether two are one folder, or cannot be told apart. A number is one
 * folder's on its device. The same file system mounted twice over a
 * network can be two devices, where the number and the time are all there
 * is to compare; two folders of other file systems that share a number (the
 * top of a disk has the same one on every disk) were made at other times.
 */
const same = (one: Folder, other: Folder): boolean =>
  one.number === other.number && (one.device === other.device || one.made === other.made);

const isMissing = (error: unknown): boolean =>
  ["ENOENT", "ENOTDIR"].includes(String((error as { code?: unknown }).code));

/** Whether `path` is `folder` or lies inside it, as they are written. */
export const pathInside = (path: string, folder: string): boolean =>
  path === folder || path.startsWith(folder.endsWith(sep) ? folder : folder + sep);

/** The folder at `path` and those it is in, up to the top. */
async function foldersFrom(path: string): Promise<Folder[]> {
  const paths = [path];
  for (let above = dirname(path); above !== paths.at(-1); above = dirname(above)) paths.push(above);
  return Promise.all(paths.map(async (each) => folderOf(await stat(each, { bigint: true }))));
}

/**
 * The place of a folder named in the configuration. One that does not
 * exist has only its path. Throws where the folders it is in cannot be
 * read.
 */
export async function placeOfFolder(path: string): Promise<Place> {
  let real: string;
  try {
    real = await realpath(path);
  } catch (error) {
    if (!isMissing(error)) throw error;
    return { path: resolve(path), folders: [] };
  }
  return { path: real, folders: await foldersFrom(real) };
}

/** The place of the file at the real path `path`. Throws where a folder it is in cannot be read. */
export const placeOfFile = async (path: string): Promise<Place> => ({
  path,
  folders: await foldersFrom(dirname(path)),
});

/** Whether `place` is `folder` or lies inside it, by path or by what the folders are. */
export function liesIn(place: Place, folder: Place): boolean {
  const [itself] = folder.folders;
  return (
    pathInside(place.path, folder.path) ||
    (itself !== undefined && place.folders.some((each) => same(each, itself)))
  );
}

/**
 * Whether `place` lies in some folder inside `folder`: true also where only
 * that part of `folder` is mounted at a second place, so that `folder`
 * itself is not above it there (`liesIn` finds nothing then). Reads every
 * folder in `folder`, so it is asked last. Throws where one cannot be read.
 */
export async function liesInPartOf(place: Place, folder: Place): Promise<boolean> {
  const { folders } = place;
  const search = async (path: string): Promise<boolean> => {
    let inside: string[];
    try {
      const found = folderOf(await stat(path, { bigint: true }));
      if (folders.some((each) => same(each, found))) return true;
      const entries = await readdir(path, { withFileTypes: true });
      inside = entries.filter((entry) => entry.isDirectory()).map(({ name }) => join(path, name));
    } catch (error) {
      // Removed meanwhile, as working copies' folders are.
      if (isMissing(error)) return false;
      throw error;
    }
    for (const each of inside) if (await search(each)) return true;
    return false;
  };
  return search(folder.path);
}
