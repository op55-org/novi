import { randomBytes } from "node:crypto";
import { link, mkdir, readdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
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
 *   db/            the PGlite database
 *   novi.lock.<n>  which process holds the directory (the highest n)
 *   secret.key     the key secrets are encrypted with (owner-only)
 * ```
 *
 * The lock:
 *
 * - **Taking it is one atomic step.** Each lock file is written whole under
 *   a temporary name and then hard-linked to `novi.lock.<n>`, which fails
 *   if that name exists: of two processes starting at once, one gets it.
 *   Taking over an abandoned lock is taking the next number the same way,
 *   so two processes taking over at once cannot both succeed, and nothing
 *   is removed before it is replaced. The highest number is the lock.
 * - **On this host, whether the holder runs decides.** A lock whose process
 *   is running is never taken over, however long since its last heartbeat
 *   (a stopped or busy process still holds it); one whose process is gone
 *   is taken over at once.
 * - **From another host** (a container recreated on a shared volume),
 *   liveness cannot be seen, so the holder writes a heartbeat into its lock
 *   every `heartbeatMs`, and a lock is taken over only once this process
 *   has watched it stay unchanged for `graceMs`. A lock that changes while
 *   watched is held. The watching uses this process's clock alone, so
 *   clocks that differ between hosts do not matter.
 * - **A lock that cannot be read** (damaged) is held until it has stayed
 *   unreadable and unchanged for `graceMs`.
 * - **Each heartbeat first checks the lock is still this process's.** If a
 *   higher number exists or its own file is gone or changed, another
 *   process judged it abandoned (it was stopped past the grace period on
 *   another host): it logs why and exits at once, writing nothing more.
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

/** How the lock is kept; the defaults suit a server, and tests shorten them. */
export interface LockOptions {
  /** How often the holder writes its heartbeat, in milliseconds. */
  heartbeatMs?: number;
  /** How long a lock from another host, or an unreadable one, must stay unchanged to be taken over. */
  graceMs?: number;
  /** How often a waiting process looks at the lock again. */
  pollMs?: number;
  /** The host name written into the lock; this machine's. */
  host?: string;
  sleep?: (ms: number) => Promise<void>;
  /**
   * What happens when the holder finds its lock taken: by default, log why
   * and exit the process at once, so it writes nothing more.
   */
  onLost?: (reason: string) => void;
}

const HEARTBEAT_MS = 5_000;
const GRACE_MS = 20_000;
const POLL_MS = 1_000;

interface LockContent {
  pid: number;
  host: string;
  /** Random, so a process knows its own lock from another's. */
  holder: string;
  startedAt: string;
  /** Counts heartbeats, so each one changes the file. */
  beat: number;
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

/** A lock file's number: `novi.lock.<n>`, or 0 for the `novi.lock` of earlier releases. */
function generationOf(name: string): number | null {
  if (name === "novi.lock") return 0;
  const match = /^novi\.lock\.(\d{1,15})$/.exec(name);
  return match ? Number(match[1]) : null;
}

/** The lock files in the directory, highest number first. */
async function lockFiles(dir: string): Promise<{ generation: number; path: string }[]> {
  const found: { generation: number; path: string }[] = [];
  for (const name of await readdir(dir)) {
    const generation = generationOf(name);
    if (generation !== null) found.push({ generation, path: join(dir, name) });
  }
  return found.sort((a, b) => b.generation - a.generation);
}

function parseLock(text: string): LockContent | null {
  try {
    const value = JSON.parse(text) as Record<string, unknown>;
    if (
      typeof value.pid !== "number" ||
      typeof value.host !== "string" ||
      typeof value.holder !== "string"
    ) {
      return null;
    }
    return {
      pid: value.pid,
      host: value.host,
      holder: value.holder,
      startedAt: typeof value.startedAt === "string" ? value.startedAt : "",
      beat: typeof value.beat === "number" ? value.beat : 0,
    };
  } catch {
    return null;
  }
}

/**
 * A lock file as it is now: its text, what it says when it can be read, and
 * its modification time (which holders of earlier releases touched as their
 * heartbeat). Null when it is gone.
 */
async function readLock(
  path: string,
): Promise<{ text: string; content: LockContent | null; mtimeMs: number } | null> {
  try {
    const [text, info] = await Promise.all([readFile(path, "utf8"), stat(path)]);
    return { text, content: parseLock(text), mtimeMs: info.mtimeMs };
  } catch (error) {
    if (isCode(error, "ENOENT")) return null;
    throw error;
  }
}

/** Writes `content` to `path` whole: under a temporary name first, then moved or linked into place. */
async function writeWhole(
  path: string,
  content: LockContent,
  place: "link" | "replace",
): Promise<boolean> {
  const temporary = `${path}.${content.holder}.${content.beat}.tmp`;
  await writeFile(temporary, JSON.stringify(content), { flag: "wx", mode: 0o600 });
  try {
    if (place === "replace") {
      await rename(temporary, path);
      return true;
    }
    await link(temporary, path);
    return true;
  } catch (error) {
    if (place === "link" && isCode(error, "EEXIST")) return false;
    throw error;
  } finally {
    await unlink(temporary).catch(() => {});
  }
}

/** Takes the directory's lock, or throws `DataDirectoryError` saying who holds it. */
async function acquireLock(
  dir: string,
  logger: Logger,
  options: LockOptions,
): Promise<() => Promise<void>> {
  const heartbeatMs = options.heartbeatMs ?? HEARTBEAT_MS;
  const graceMs = options.graceMs ?? GRACE_MS;
  const pollMs = options.pollMs ?? POLL_MS;
  const sleep =
    options.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));
  const mine: LockContent = {
    pid: process.pid,
    host: options.host ?? hostname(),
    holder: randomBytes(12).toString("hex"),
    startedAt: new Date().toISOString(),
    beat: 0,
  };
  const busy = (holder: LockContent | null) =>
    new DataDirectoryError(
      `Another Novi process (${holder ? `pid ${holder.pid} on ${holder.host}` : "whose lock file cannot be read"}) is using the data directory ${dir}. Only one process may use an embedded installation: stop the other one, or set NOVI_DATA_DIR to another directory.`,
    );
  // A lock being watched: when it was first seen as it is, by this process's clock.
  let watched: { generation: number; text: string; mtimeMs: number; since: number } | null = null;
  // Watching ends: a lock that keeps changing without becoming readable is held.
  const giveUpAt = Date.now() + 3 * graceMs + pollMs;
  let path: string | null = null;

  while (path === null) {
    const [newest] = await lockFiles(dir);
    const next = join(dir, `novi.lock.${(newest?.generation ?? 0) + 1}`);
    if (newest === undefined) {
      if (await writeWhole(next, mine, "link")) path = next;
      continue;
    }
    const lock = await readLock(newest.path);
    if (lock === null) continue;
    const holder = lock.content;
    if (holder !== null && holder.host === mine.host) {
      const running =
        holder.pid === process.pid ? heldHere.has(newest.path) : processAlive(holder.pid);
      if (running) throw busy(holder);
      logger.warn("Taking over the lock of a Novi process that is no longer running.", {
        dataDir: dir,
        previousPid: holder.pid,
      });
      if (await writeWhole(next, mine, "link")) path = next;
      continue;
    }
    const same =
      watched !== null &&
      watched.generation === newest.generation &&
      watched.text === lock.text &&
      watched.mtimeMs === lock.mtimeMs;
    if (!same) {
      // A readable lock that changed while watched is being kept fresh: its holder runs.
      if (watched !== null && watched.generation === newest.generation && holder !== null) {
        throw busy(holder);
      }
      if (watched === null) {
        logger.warn(
          "The data directory is locked by another process; waiting to see whether it is still running.",
          { dataDir: dir, pid: holder?.pid, host: holder?.host },
        );
      }
      watched = {
        generation: newest.generation,
        text: lock.text,
        mtimeMs: lock.mtimeMs,
        since: Date.now(),
      };
    } else if (watched !== null && Date.now() - watched.since >= graceMs) {
      logger.warn("Taking over a lock on the data directory that stopped changing.", {
        dataDir: dir,
        previousPid: holder?.pid,
        previousHost: holder?.host,
      });
      if (await writeWhole(next, mine, "link")) path = next;
      continue;
    }
    if (Date.now() > giveUpAt) throw busy(holder);
    await sleep(pollMs);
  }

  const held = path;
  heldHere.add(held);
  for (const older of await lockFiles(dir)) {
    if (older.path !== held) await unlink(older.path).catch(() => {});
  }

  const lost =
    options.onLost ??
    ((reason: string) => {
      logger.error(
        "Another process has taken over the data directory. This process stops now, so that only one writes to it.",
        { dataDir: dir, reason },
      );
      process.exit(1);
    });
  let stopped = false;
  let timer: NodeJS.Timeout | null = null;

  /** Why the lock is no longer this process's, or null while it is. */
  const check = async (): Promise<string | null> => {
    const [newest] = await lockFiles(dir);
    if (newest?.path !== held) return "a newer lock file exists";
    const current = await readLock(held);
    if (current?.content?.holder !== mine.holder)
      return "the lock file no longer names this process";
    return null;
  };
  const beat = async () => {
    if (stopped) return;
    try {
      const reason = await check();
      if (stopped) return;
      if (reason !== null) {
        stopped = true;
        heldHere.delete(held);
        lost(reason);
        return;
      }
      mine.beat++;
      await writeWhole(held, mine, "replace");
    } catch (error) {
      logger.warn("Writing the data directory's heartbeat failed.", { dataDir: dir, error });
    }
    if (!stopped) {
      timer = setTimeout(() => void beat(), heartbeatMs);
      timer.unref();
    }
  };
  timer = setTimeout(() => void beat(), heartbeatMs);
  timer.unref();

  let released = false;
  return async () => {
    if (released) return;
    released = true;
    stopped = true;
    if (timer) clearTimeout(timer);
    heldHere.delete(held);
    const current = await readLock(held).catch(() => null);
    if (current?.content?.holder === mine.holder) await unlink(held).catch(() => {});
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
  options: LockOptions = {},
): Promise<DataDirectory> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const release = await acquireLock(dir, logger, options);
  const databasePath = join(dir, "db");
  try {
    const secretKeys = await loadKeys(dir, databasePath, configuredKeys, logger);
    return { path: dir, databasePath, secretKeys, release };
  } catch (error) {
    await release();
    throw error;
  }
}
