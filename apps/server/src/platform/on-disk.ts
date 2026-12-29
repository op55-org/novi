import { spawn } from "node:child_process";
import { open, readdir } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/** How many files are synced at once: a disk that is slow to answer serves many in one go. */
const AT_ONCE = 128;

/**
 * Whether `error`, of a folder's sync, says that the file system has none for
 * folders: there is nothing to wait for then, as PostgreSQL too takes it.
 */
export const cannotBeSynced = (error: unknown): boolean =>
  error instanceof Error && "code" in error && (error.code === "EINVAL" || error.code === "EBADF");

/**
 * Resolves once the names in the folder at `path` are on the disk; what they
 * lead to may not be. To false where the file system has no sync for
 * folders, and a power cut may lose the names.
 */
export async function syncFolder(path: string): Promise<boolean> {
  const folder = await open(path, "r");
  try {
    await folder.sync();
    return true;
  } catch (error) {
    if (!cannotBeSynced(error)) throw error;
    return false;
  } finally {
    await folder.close();
  }
}

/**
 * Resolves once the folder at `path` and all in it is on the disk. For a
 * folder of many files, a process of its own does it: Node syncs four files
 * at a time, and only a process that begins can be told to sync more.
 */
export async function syncAll(path: string): Promise<void> {
  const child = spawn(
    process.execPath,
    [fileURLToPath(new URL("./sync-all.ts", import.meta.url)), path],
    {
      env: { UV_THREADPOOL_SIZE: String(AT_ONCE) },
      stdio: ["ignore", "ignore", "pipe"],
    },
  );
  let said = "";
  child.stderr.setEncoding("utf8").on("data", (text: string) => {
    said += text;
  });
  const code = await new Promise((resolve, reject) => {
    child.once("error", reject).once("close", resolve);
  });
  if (code !== 0) throw new Error(`Writing ${path} to the disk failed. ${said}`.trim());
}

/** What the process of `syncAll` does. */
export async function syncEach(path: string): Promise<void> {
  const files: string[] = [];
  const folders = [path];
  for (const each of await readdir(path, { recursive: true, withFileTypes: true })) {
    (each.isDirectory() ? folders : files).push(join(each.parentPath, each.name));
  }
  const next = async () => {
    for (let name = files.pop(); name !== undefined; name = files.pop()) {
      const file = await open(name, "r");
      try {
        await file.sync();
      } finally {
        await file.close();
      }
    }
  };
  await Promise.all(Array.from({ length: AT_ONCE }, next));
  await Promise.all(folders.map(syncFolder));
}
