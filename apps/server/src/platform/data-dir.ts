import { randomBytes } from "node:crypto";
import { existsSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { link, mkdir, readdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { dirname, join, resolve } from "node:path";
import { decodeSecretKey } from "../config.ts";
import type { Logger } from "./logger.ts";
import { syncFolder } from "./on-disk.ts";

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
 *   if that name exists: of two processes taking it at once, one gets it.
 *   Taking over an abandoned lock is taking the next number the same way,
 *   so two processes taking over at once cannot both succeed, and nothing
 *   is removed before it is replaced. The highest number is the lock.
 * - **A number is used once.** The highest file is never removed, so what
 *   a process held up at any step still does (writing, tidying, giving its
 *   lock back) meets only files no one holds the directory by.
 * - **A holder is alive if, and only if, its lock is seen to change.** The
 *   holder rewrites its lock every `heartbeatMs`. A process that finds a
 *   lock watches it for `watchMs` (several heartbeats), measured on its
 *   monotonic clock, so a wall clock stepped forward or back changes
 *   nothing: a lock that changes meanwhile is held, and the process is
 *   refused; one that does not change is free, and is taken over. What the
 *   lock names (a process id, a host) is never evidence either way: two
 *   containers on one volume may both be process 1 on the same host name,
 *   and an id left by a crash may belong to another program now. Those are
 *   for the messages.
 * - **The one fast path is a clean release:** a holder that stops says so
 *   in its lock (`released`), and the next process takes the next number at
 *   once. After a crash, the next start waits `watchMs`.
 * - **The holder checks its lock is still its own** at each heartbeat, and
 *   before a statement whenever its last heartbeat is older than a
 *   heartbeat can be (`DataDirectory.held`), so a holder that was stopped
 *   (SIGSTOP, a paused machine) past `watchMs` finds the newer lock before
 *   it writes anything more, and stops: it logs why and exits at once.
 * - **A statement keeps the heartbeat's timer waiting** until it ends, since
 *   the database's engine runs in the process. So what one is about to
 *   change in the directory asks too, standing still
 *   (`DataDirectory.heldNow`), and renews the lock as the timer would: a
 *   server at work on a long one is seen to be alive, and one that was
 *   overtaken makes no change after the one it was held up in.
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
  /**
   * Resolves while this process still holds the lock, checking it first
   * when its last heartbeat is older than a heartbeat can be; rejects
   * (`DataDirectoryError`) once it is lost, after `onLost` was called.
   * Everything that writes to the directory waits for it first.
   */
  held(): Promise<void>;
  /**
   * `held` for what cannot wait: returns while this process holds the lock,
   * looking at it and renewing it first, standing still, when its last
   * heartbeat was missed; throws once it is lost, after `onLost` was
   * called, or where that cannot be told. Whatever changes a file of the
   * directory after it began to stand still asks it just before.
   */
  heldNow(): void;
  /** Gives up the lock. Safe to call more than once. */
  release(): Promise<void>;
}

/** How the lock is kept; the defaults suit a server, and tests shorten them. */
export interface LockOptions {
  /** How often the holder rewrites its lock, in milliseconds. */
  heartbeatMs?: number;
  /**
   * How long a process watches a lock it found before taking it over, in
   * milliseconds of its monotonic clock: a lock that changes meanwhile is
   * held. More than twice `heartbeatMs`.
   */
  watchMs?: number;
  /** How often a watching process looks at the lock again. */
  pollMs?: number;
  /** The host name written into the lock, for messages; this machine's. */
  host?: string;
  /**
   * What happens when the holder finds its lock taken: by default, log why
   * and exit the process at once, so it writes nothing more.
   */
  onLost?: (reason: string) => void;
  /**
   * Called when this process has decided to place a lock file and is about
   * to: tests make two processes meet here.
   */
  beforePlace?: () => Promise<void>;
  /** Writes a file; `fs.writeFile` unless a test makes it fail. */
  writeFile?: typeof writeFile;
}

/** The holder's heartbeat. */
const LOCK_HEARTBEAT_MS = 1_000;
/** How long a lock that does not change is watched before it is taken over: four heartbeats. */
const LOCK_WATCH_MS = 4_000;
const POLL_MS = 250;

interface LockContent {
  pid: number;
  host: string;
  /** Random, so a process knows its own lock from another's. */
  holder: string;
  startedAt: string;
  /** Counts heartbeats, so each one changes the file. */
  beat: number;
  /** Its holder gave the directory up, and writes it no more. */
  released?: boolean;
}

const isCode = (error: unknown, code: string): boolean =>
  typeof error === "object" && error !== null && "code" in error && error.code === code;

/** A lock file's number: `novi.lock.<n>`, or 0 for the `novi.lock` of earlier releases. */
function generationOf(name: string): number | null {
  if (name === "novi.lock") return 0;
  const match = /^novi\.lock\.(\d{1,15})$/.exec(name);
  return match ? Number(match[1]) : null;
}

/** The lock files among the names in the directory, highest number first. */
function locksAmong(names: string[], dir: string): { generation: number; path: string }[] {
  const found: { generation: number; path: string }[] = [];
  for (const name of names) {
    const generation = generationOf(name);
    if (generation !== null) found.push({ generation, path: join(dir, name) });
  }
  return found.sort((a, b) => b.generation - a.generation);
}

const lockFiles = async (dir: string) => locksAmong(await readdir(dir), dir);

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
      released: value.released === true,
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

/**
 * Writes `content` to `path` whole: under a temporary name first, then moved
 * (`replace`) or hard-linked (`link`, which fails when `path` exists) into
 * place. The temporary file is removed however the write ends. Returns false
 * when `link` found `path` taken.
 */
async function writeWhole(
  path: string,
  content: LockContent,
  place: "link" | "replace",
  write: typeof writeFile,
): Promise<boolean> {
  const temporary = `${path}.${content.holder}.${content.beat}.tmp`;
  try {
    await write(temporary, JSON.stringify(content), { flag: "wx", mode: 0o600 });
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

/** Who wrote a lock, in words: `process 1 on host "a"`. */
function writer(content: LockContent | null): string {
  if (content === null) return "a process whose lock file cannot be read";
  const started = content.startedAt === "" ? "" : `, started ${content.startedAt}`;
  return `process ${content.pid} on host "${content.host}"${started}`;
}

/** A moment on both clocks. */
interface Moment {
  /** `performance.now()`: never steps; may stand still while the machine is suspended. */
  monotonic: number;
  /** `Date.now()`: follows the system's time, so it passes while a machine is paused. */
  wall: number;
}

const momentNow = (): Moment => ({ monotonic: performance.now(), wall: Date.now() });

/** The lock and what keeps it. */
type HeldLock = Pick<DataDirectory, "held" | "heldNow" | "release">;

/** Takes the directory's lock, or throws `DataDirectoryError` saying who holds it. */
async function acquireLock(dir: string, logger: Logger, options: LockOptions): Promise<HeldLock> {
  const heartbeatMs = options.heartbeatMs ?? LOCK_HEARTBEAT_MS;
  const watchMs = options.watchMs ?? LOCK_WATCH_MS;
  const pollMs = options.pollMs ?? POLL_MS;
  const write = options.writeFile ?? writeFile;
  if (watchMs <= 2 * heartbeatMs) {
    throw new Error("A lock must be watched for more than two of its heartbeats.");
  }
  const mine: LockContent = {
    pid: process.pid,
    host: options.host ?? hostname(),
    holder: randomBytes(12).toString("hex"),
    startedAt: new Date().toISOString(),
    beat: 0,
  };
  const busy = (path: string, holder: LockContent | null, mtimeMs: number) =>
    new DataDirectoryError(
      `Another Novi process is using the data directory ${dir}: its lock file ${path}, written by ${writer(holder)}, changed at ${new Date(mtimeMs).toISOString()} and is still changing. Only one process may use an embedded installation. Stop the other process, then start this one again.`,
    );
  /** The lock being watched, and when (monotonic) this process first saw it as it is. */
  let watched: { generation: number; text: string; mtimeMs: number; since: number } | null = null;
  let path: string | null = null;

  /** Just before the lock was written: what this process may write under it counts from here. */
  let placed = momentNow();
  /**
   * Writes the lock `next`, and keeps it only while it is the newest: this
   * process may have been held up since it chose the name, and find it free
   * because others took the directory meanwhile and tidied it away. Whoever
   * tidies holds a newer lock, placed before the older ones went.
   */
  const place = async (next: string): Promise<boolean> => {
    await options.beforePlace?.();
    placed = momentNow();
    if (!(await writeWhole(next, mine, "link", write))) return false;
    const [newest] = await lockFiles(dir);
    if (newest?.path === next) return true;
    await unlink(next).catch(() => {});
    return false;
  };

  while (path === null) {
    const [newest] = await lockFiles(dir);
    const next = join(dir, `novi.lock.${(newest?.generation ?? 0) + 1}`);
    if (newest === undefined) {
      if (await place(next)) path = next;
      continue;
    }
    const lock = await readLock(newest.path);
    if (lock === null) continue;
    const holder = lock.content;
    const now = performance.now();
    if (holder?.released === true) {
      // Nothing to watch: whoever wrote it writes it no more.
      if (await place(next)) path = next;
      continue;
    }
    if (watched === null) {
      logger.warn(
        "The data directory is locked; watching the lock to see whether its holder is running.",
        { dataDir: dir, lockFile: newest.path, writtenBy: writer(holder), watchMs },
      );
      watched = {
        generation: newest.generation,
        text: lock.text,
        mtimeMs: lock.mtimeMs,
        since: now,
      };
    } else if (
      watched.generation !== newest.generation ||
      watched.text !== lock.text ||
      watched.mtimeMs !== lock.mtimeMs
    ) {
      // It changed while watched (rewritten, or replaced by a newer one): someone holds it.
      throw busy(newest.path, holder, lock.mtimeMs);
    } else if (now - watched.since >= watchMs) {
      logger.warn("Taking over a lock on the data directory that stopped changing.", {
        dataDir: dir,
        lockFile: newest.path,
        writtenBy: writer(holder),
        unchangedMs: Math.round(now - watched.since),
      });
      if (!(await place(next))) continue;
      // Its holder may have been held up and gone on since the last look. It looks for a newer
      // lock after it renews its own (`beatOnce`), and this looks at the renewal after placing
      // the newer one, so at least one of the two sees the other.
      const since = await readLock(newest.path);
      if (since === null) {
        // Tidied away by one that has a newer lock than this one by now.
        await unlink(next).catch(() => {});
        continue;
      }
      // One that gave it up since the last look holds nothing, and this one goes on.
      const wentOn = since.text !== lock.text || since.mtimeMs !== lock.mtimeMs;
      if (wentOn && since.content?.released !== true) {
        await unlink(next).catch(() => {});
        throw busy(newest.path, since.content, since.mtimeMs);
      }
      path = next;
      continue;
    }
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }

  const own = path;
  // Those before this one, never one placed after it: whoever placed that has the directory.
  const found = await lockFiles(dir);
  const at = found.findIndex((each) => each.path === own);
  for (const older of at < 0 ? [] : found.slice(at + 1)) await unlink(older.path).catch(() => {});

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
  let lostReason: string | null = null;
  let timer: NodeJS.Timeout | null = null;
  /** When the last heartbeat that was written began: a contender's watch cannot end before it plus `watchMs`. */
  let confirmed = placed;
  /** How long after `confirmed` this process may still write without looking: a margin short of `watchMs`. */
  const freshMs = watchMs - heartbeatMs;
  /** How long after `confirmed` the timer's next heartbeat is late: something keeps it waiting. */
  const missedMs = Math.min(2 * heartbeatMs, freshMs);

  /** Whether what was found is still this process's lock; where it is not, says so once and stops. */
  const isMine = (newest: string | undefined, content: LockContent | null | undefined): boolean => {
    if (stopped) return false;
    if (newest === own && content?.holder === mine.holder) return true;
    stopped = true;
    lostReason =
      newest === own ? "the lock file no longer names this process" : "a newer lock file exists";
    lost(lostReason);
    return false;
  };
  const stillMine = async (): Promise<boolean> => {
    const [newest] = await lockFiles(dir);
    return isMine(newest?.path, newest?.path === own ? (await readLock(own))?.content : null);
  };
  /** `stillMine`, standing still. */
  const stillMineNow = (): boolean => {
    const [newest] = locksAmong(readdirSync(dir), dir);
    let content: LockContent | null = null;
    try {
      if (newest?.path === own) content = parseLock(readFileSync(own, "utf8"));
    } catch (error) {
      // Tidied away since by one that has a newer lock.
      if (!isCode(error, "ENOENT")) throw error;
    }
    return isMine(newest?.path, content);
  };
  /**
   * Checks the lock, rewrites it, and checks again: another process may
   * have taken it between the two, after a wait in which nothing was
   * written (this process was held up).
   */
  const beatOnce = async (): Promise<void> => {
    try {
      if (stopped || !(await stillMine())) return;
      const began = momentNow();
      mine.beat++;
      await writeWhole(own, mine, "replace", write);
      if (await stillMine()) confirmed = began;
    } catch (error) {
      logger.warn("Writing the data directory's heartbeat failed.", { dataDir: dir, error });
    }
  };
  /** `beatOnce`, standing still; one the timer began may be under way, and ends after it. */
  const beatNow = (): void => {
    if (!stillMineNow()) return;
    const began = momentNow();
    mine.beat++;
    const temporary = `${own}.${mine.holder}.${mine.beat}.tmp`;
    let isWritten = false;
    try {
      writeFileSync(temporary, JSON.stringify(mine), { flag: "wx", mode: 0o600 });
      renameSync(temporary, own);
      isWritten = true;
    } catch {
      // The next change tries again, and looks first. The timer's says why it cannot be written.
      rmSync(temporary, { force: true });
    }
    if (stillMineNow() && isWritten) confirmed = began;
  };
  /** One heartbeat waited for at a time: the timer's and one `held` asks for are the same. */
  let beating: Promise<void> | null = null;
  const beat = (): Promise<void> => {
    beating ??= beatOnce().finally(() => {
      beating = null;
    });
    return beating;
  };
  const schedule = () => {
    if (stopped) return;
    timer = setTimeout(() => {
      void beat().then(schedule);
    }, heartbeatMs);
    timer.unref();
  };
  schedule();

  const isYounger = (ms: number) => {
    const now = momentNow();
    return now.monotonic - confirmed.monotonic < ms && now.wall - confirmed.wall < ms;
  };
  const fresh = () => isYounger(freshMs);
  let released = false;
  const refuseLost = () => {
    if (lostReason !== null) {
      throw new DataDirectoryError(
        `Another process has taken over the data directory ${dir} (${lostReason}); this process writes nothing more to it.`,
      );
    }
    if (released) throw new DataDirectoryError(`This process gave up the data directory ${dir}.`);
  };
  return {
    async held() {
      if (lostReason === null && !released && fresh()) return;
      if (lostReason === null && !released) await beat();
      // The heartbeat waited for may have begun before this process was held up (opening an
      // embedded database takes seconds of the processor on a slow machine), and says nothing of
      // now: one begun since does.
      if (lostReason === null && !released && !fresh()) await beat();
      refuseLost();
      if (!fresh()) {
        throw new DataDirectoryError(
          `Novi could not renew its lock on the data directory ${dir}, so it does not write to it. Check that the directory can be written to and is not full.`,
        );
      }
    },
    heldNow() {
      if (lostReason === null && !released && isYounger(missedMs)) return;
      try {
        if (lostReason === null && !released) beatNow();
      } catch (error) {
        // Nobody can have taken it yet, whatever kept this from looking.
        if (!fresh()) throw error;
      }
      refuseLost();
    },
    async release() {
      if (released) return;
      released = true;
      stopped = true;
      if (timer) clearTimeout(timer);
      await beating;
      const current = await readLock(own).catch(() => null);
      if (current?.content?.holder !== mine.holder) return;
      // Where it cannot be written, the next start watches the lock as after a crash.
      await writeWhole(
        own,
        { ...mine, beat: mine.beat + 1, released: true },
        "replace",
        write,
      ).catch(() => {});
    },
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
      `The data directory ${dir} holds a database but no secret key (${path}). Without the key, the secrets in the database cannot be read. Restore secret.key from the backup you made with the database, or set NOVI_SECRET_KEY to the key. If the key is lost, set NOVI_SECRET_KEY to a new one (openssl rand -base64 32): the passwords of data sources, the secrets of sign-in providers, and the password of the email relay are lost with it and have to be entered again; everything else is kept.`,
    );
  }
  const key = randomBytes(32);
  // On the disk before it has its name: cut off, a start leaves no key, or a whole one. Its name is
  // on the disk before anything is saved with it (`ensureDatabase`).
  const whole = `${path}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    await writeFile(whole, `${key.toString("base64")}\n`, { flag: "wx", mode: 0o600, flush: true });
    await link(whole, path);
  } finally {
    await unlink(whole).catch(() => {});
  }
  logger.info(
    "Created a secret key for the embedded installation. Back it up with the data directory.",
    {
      path,
    },
  );
  return [key];
}

/**
 * Resolves once the names of `dir` and of the folders above it are on the
 * disk: this start made some of them, `made` the first, or one before it
 * that was cut off. A folder Novi may not read was there before, and so was
 * all above it: a name made in one cannot be confirmed.
 */
async function syncAbove(dir: string, made: string | undefined, logger: Logger): Promise<void> {
  for (let folder = resolve(dir); folder !== dirname(folder); ) {
    folder = dirname(folder);
    try {
      await syncFolder(folder);
    } catch (error) {
      if (!["EACCES", "EPERM", "EROFS"].some((code) => isCode(error, code))) throw error;
      if (made !== undefined && dirname(resolve(made)) === folder) {
        logger.warn(
          "Novi made its data directory in a folder it may not read, so it cannot confirm that the directory keeps its name. A power cut in the next minute may lose the whole installation. Let Novi read that folder before you start it there again.",
          { folder },
        );
      }
      return;
    }
  }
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
  const made = await mkdir(dir, { recursive: true, mode: 0o700 });
  const databasePath = join(dir, "db");
  if (!existsSync(databasePath)) await syncAbove(dir, made, logger);
  const lock = await acquireLock(dir, logger, options);
  try {
    const secretKeys = await loadKeys(dir, databasePath, configuredKeys, logger);
    return { path: dir, databasePath, secretKeys, ...lock };
  } catch (error) {
    await lock.release();
    throw error;
  }
}
