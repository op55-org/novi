import { randomBytes } from "node:crypto";
import { mkdir, readdir, readFile, stat, unlink, utimes, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { join } from "node:path";
import { decodeSecretKey } from "../config.ts";
import type { Logger } from "./logger.ts";

/**
 * The embedded mode's data directory: the PGlite database, a lock that
 * keeps a second process out, and the secret key when `NOVI_SECRET_KEY` is
 * not set.
 *
 * ```
 * <NOVI_DATA_DIR>/
 *   db/          the PGlite database
 *   novi.lock    which process holds the directory
 *   secret.key   the key secrets are encrypted with (owner-only)
 * ```
 */

/** Thrown when the data directory cannot be used; the message says what to do. */
export class DataDirectoryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DataDirectoryError";
  }
}

export interface DataDirectory {
  path: string;
  /** Where PGlite keeps the database. */
  databasePath: string;
  /** The secret keys to use, from the environment or the key file; the first encrypts. */
  secretKeys: Buffer[];
  /** Gives up the lock. Safe to call more than once. */
  release(): Promise<void>;
}

/** How often the holder refreshes the lock, and when a lock not refreshed counts as abandoned. */
const HEARTBEAT_MS = 5_000;
const STALE_MS = 20_000;

interface LockContent {
  pid: number;
  host: string;
  /** Random, so a process knows its own lock from another's. */
  holder: string;
  startedAt: string;
}

/**
 * Lock files this process holds. A lock naming this process's pid that is
 * not among them was left by an earlier process that had the same pid (a
 * restarted container's pid 1), so it is abandoned.
 */
const heldHere = new Set<string>();

const isCode = (error: unknown, code: string): boolean =>
  typeof error === "object" && error !== null && "code" in error && error.code === code;

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return !isCode(error, "ESRCH");
  }
}

async function readLock(
  path: string,
): Promise<{ content: LockContent | null; mtimeMs: number } | null> {
  try {
    const [text, info] = await Promise.all([readFile(path, "utf8"), stat(path)]);
    let content: LockContent | null = null;
    try {
      content = JSON.parse(text) as LockContent;
    } catch {
      content = null;
    }
    return { content, mtimeMs: info.mtimeMs };
  } catch (error) {
    if (isCode(error, "ENOENT")) return null;
    throw error;
  }
}

/**
 * Takes the directory's lock. A lock is abandoned when its process is gone
 * (same host) or it has not been refreshed for `STALE_MS` (any host, so a
 * container recreated on a shared volume can take over). A lock held by a
 * running process on this host is refused at once; one held from another
 * host is watched for up to `STALE_MS` and refused if it stays fresh.
 */
async function acquireLock(
  dir: string,
  logger: Logger,
  sleep: (ms: number) => Promise<void>,
): Promise<() => Promise<void>> {
  const path = join(dir, "novi.lock");
  const mine: LockContent = {
    pid: process.pid,
    host: hostname(),
    holder: randomBytes(12).toString("hex"),
    startedAt: new Date().toISOString(),
  };
  const deadline = Date.now() + STALE_MS + HEARTBEAT_MS;
  let warned = false;

  for (;;) {
    try {
      await writeFile(path, JSON.stringify(mine), { flag: "wx", mode: 0o600 });
      break;
    } catch (error) {
      if (!isCode(error, "EEXIST")) throw error;
    }
    const existing = await readLock(path);
    if (!existing) continue;
    const { content, mtimeMs } = existing;
    const sameHost = content?.host === mine.host;
    const abandoned =
      content === null ||
      Date.now() - mtimeMs > STALE_MS ||
      (sameHost &&
        (content.pid === process.pid ? !heldHere.has(path) : !processAlive(content.pid)));
    if (abandoned) {
      logger.warn("Taking over an abandoned lock on the data directory.", {
        dataDir: dir,
        previousPid: content?.pid,
        previousHost: content?.host,
      });
      await unlink(path).catch((error: unknown) => {
        if (!isCode(error, "ENOENT")) throw error;
      });
      continue;
    }
    // On this host the holder is known to be running; elsewhere, wait to see whether it keeps the lock fresh.
    if (sameHost || Date.now() > deadline) {
      throw new DataDirectoryError(
        `Another Novi process (pid ${content.pid} on ${content.host}) is using the data directory ${dir}. Only one process may use an embedded installation: stop the other one, or set NOVI_DATA_DIR to another directory. If no other process is running, delete ${path}.`,
      );
    }
    if (!warned) {
      logger.warn(
        "The data directory is locked by another process; waiting to see if it is still running.",
        {
          dataDir: dir,
          pid: content.pid,
          host: content.host,
        },
      );
      warned = true;
    }
    await sleep(1_000);
  }

  heldHere.add(path);
  const heartbeat = setInterval(() => {
    const now = new Date();
    utimes(path, now, now).catch(() => {});
  }, HEARTBEAT_MS);
  heartbeat.unref();

  let released = false;
  return async () => {
    if (released) return;
    released = true;
    heldHere.delete(path);
    clearInterval(heartbeat);
    const current = await readLock(path).catch(() => null);
    if (current?.content?.holder === mine.holder) await unlink(path).catch(() => {});
  };
}

async function hasContent(dir: string): Promise<boolean> {
  try {
    return (await readdir(dir)).length > 0;
  } catch (error) {
    if (isCode(error, "ENOENT")) return false;
    throw error;
  }
}

/**
 * The secret keys: those from the environment if given, else the key file,
 * made on first start. A directory that already holds a database but no key
 * is refused: the secrets in it could not be read, and a new key would hide
 * that until someone needed them.
 */
async function loadKeys(
  dir: string,
  databasePath: string,
  configured: Buffer[],
  logger: Logger,
): Promise<Buffer[]> {
  if (configured.length > 0) return configured;
  const path = join(dir, "secret.key");
  let text: string | null = null;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if (!isCode(error, "ENOENT")) throw error;
  }
  if (text !== null) {
    const key = decodeSecretKey(text);
    if (!key) {
      throw new DataDirectoryError(
        `The secret key file ${path} is damaged: it must hold 32 bytes in base64. Restore it from a backup, or set NOVI_SECRET_KEY to the key.`,
      );
    }
    const mode = (await stat(path)).mode & 0o777;
    if ((mode & 0o077) !== 0) {
      logger.warn(
        "The secret key file can be read by other users of this machine; limit it to its owner.",
        {
          path,
          mode: mode.toString(8),
        },
      );
    }
    return [key];
  }
  if (await hasContent(databasePath)) {
    throw new DataDirectoryError(
      `The data directory ${dir} holds a database but no secret key (${path}). Without the key, the secrets in the database cannot be read. Restore secret.key from the backup you made with the database, or set NOVI_SECRET_KEY to the key.`,
    );
  }
  const key = randomBytes(32);
  await writeFile(path, `${key.toString("base64")}\n`, { flag: "wx", mode: 0o600 });
  logger.info(
    "Created a secret key for the embedded installation. Back it up with the data directory.",
    {
      path,
    },
  );
  return [key];
}

/**
 * Opens the embedded data directory: creates it if needed, takes its lock,
 * and loads (or makes) the secret key. Release it at shutdown.
 */
export async function openDataDirectory(
  dir: string,
  configuredKeys: Buffer[],
  logger: Logger,
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
): Promise<DataDirectory> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const release = await acquireLock(dir, logger, sleep);
  const databasePath = join(dir, "db");
  try {
    const secretKeys = await loadKeys(dir, databasePath, configuredKeys, logger);
    return { path: dir, databasePath, secretKeys, release };
  } catch (error) {
    await release();
    throw error;
  }
}
