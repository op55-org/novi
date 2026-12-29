import { createHash } from "node:crypto";
import { closeSync, existsSync, fsync, fsyncSync, openSync, rmSync } from "node:fs";
import { readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { PGlite, PGliteOptions } from "@electric-sql/pglite";
import { NodeFS } from "@electric-sql/pglite/nodefs";
import { cannotBeSynced, syncAll } from "../platform/on-disk.ts";

/**
 * An embedded database waits for the disk: PGlite's own never does. By
 * PostgreSQL's rule, nothing of a database reaches the disk before the log
 * that describes it, and what it answers as saved is in the log there.
 *
 * PostgreSQL asks for each file's sync and stands still until it is done,
 * and the whole server with it, which is one process with its engine. So
 * the one sync a save asks for, of the log's file, is put off: the next
 * statement runs meanwhile, and `saved` says when the disk has it. One wait
 * serves all that was saved before it began. The log still comes first:
 * before anything else changes in the folder, what was put off is done.
 * Every other sync is done as PostgreSQL asks.
 *
 * After a sync that failed, the system may have thrown away what it could
 * not write, and the next would say all is well. So none is tried again:
 * the process ends there, with nothing more written or answered, and the
 * next start takes up the log as the disk has it.
 */

/** A file of the database as the engine has it open; `nfd` is the system's number for it. */
interface Stream {
  path: string;
  nfd: number;
  node: { mode: number; name: string };
}

type Operations = Record<string, (target: Stream, ...rest: unknown[]) => unknown>;

/** What Novi reaches into of PGlite's module: Emscripten's files, and its storage in a folder. */
interface Inside {
  FS: { isDir(mode: number): boolean };
  NODEFS: { node_ops: Operations; stream_ops: Operations; realPath(node: object): string };
}

/**
 * What the storage does that leaves the folder as it is. Anything else is a
 * change: a write, a cut, a new file or folder, a rename, a removal, and
 * whatever a later PGlite adds. `msync` writes by `write`. What an `open`
 * may make or cut is made and cut before it, by `mknod` and `setattr`.
 * Files are closed all the time, and only the log's matters (`close` below).
 */
const LEAVE_AS_IS = {
  node_ops: ["getattr", "lookup", "readdir", "readlink", "statfs"],
  stream_ops: ["getattr", "open", "close", "dup", "read", "llseek", "mmap", "msync"],
} as const;

/** The log's files, each of 16 MB. One being made has another name until it is whole. */
const LOG_FILE = /\/pg_wal\/[0-9A-F]{24}$/;

/** PostgreSQL's own lock: there while it runs, and after it was cut off. It writes it before all else. */
const OWN_LOCK = "postmaster.pid";

/**
 * A file of Novi's in the folder: that all beside it is on the disk, by the
 * state of the last file PostgreSQL writes as it closes. A database that ran
 * since, under any release, has changed what is in that file; and whatever
 * copied it, when it was last changed.
 */
const ON_DISK = "novi-on-disk";
async function stateOf(folder: string): Promise<string> {
  const control = join(folder, "global", "pg_control");
  const { ctimeNs } = await stat(control, { bigint: true });
  const content = createHash("sha256").update(await readFile(control));
  return `${ctimeNs} ${content.digest("hex")}`;
}

/**
 * Says that the database in `folder`, which nobody runs, is on the disk
 * whole. A start syncs one that does not say so. Not where `held` rejects,
 * asked once its state is known: it may be what another process left.
 */
export async function markOnDisk(folder: string, held?: () => Promise<void>): Promise<void> {
  const state = await stateOf(folder);
  await held?.();
  await writeFile(join(folder, ON_DISK), state, { mode: 0o600 });
}

async function isOnDisk(folder: string): Promise<boolean> {
  try {
    return (await readFile(join(folder, ON_DISK), "utf8")) === (await stateOf(folder));
  } catch {
    return false;
  }
}

const NOT_WAITING =
  "This release of PGlite does not wait for the disk as Novi expects, so what is saved might be lost. Use the PGlite that Novi was released with.";

export interface WaitingDisk {
  /** What PGlite is to be opened with, beside its other start parameters. */
  options: Pick<PGliteOptions, "fs">;
  startParams: string[];
  /** Fails unless a save of `client`, opened with those, is seen to ask for the disk. */
  check(client: PGlite): Promise<void>;
  /**
   * Resolves once all that is saved now is on the disk, and no wait begun
   * before is still under way; rejects once a sync has failed, then and ever
   * after.
   */
  saved(): Promise<void>;
  /** To be called once the client is closed: spares the next start syncing the whole folder. */
  closed(): Promise<void>;
}

/**
 * The disk of the database in `folder`. `held` is asked before anything in
 * the folder changes for a start, which fails when it rejects: the folder is
 * another process's then. `heldNow` is asked before each change, whatever
 * makes it, and throws where that is so by now. `onFailure`, called as a sync
 * has failed or `heldNow` has thrown, ends the process.
 */
export function waitingDisk(
  folder: string,
  {
    held,
    heldNow,
    onFailure,
  }: {
    held?: () => Promise<void>;
    heldNow?: () => void;
    onFailure: (error: Error) => void;
  },
): WaitingDisk {
  let inside: Inside | undefined;
  /** The log's file whose sync was put off last: the only one that may still wait. */
  let log: Stream | undefined;
  /** How many syncs were put off, and how many of those are done since, the first ones. */
  let putOff = 0;
  let done = 0;
  let failure: Error | undefined;
  /** Whether the whole folder is on the disk as it is: as a start begins, once it was synced. */
  let allSynced = false;
  /** The wait under way. */
  let waiting: Promise<void> | undefined;

  const failed = (cause: unknown): Error => {
    failure = new Error("Writing the embedded database to the disk failed.", { cause });
    onFailure(failure);
    return failure;
  };

  function takeOver({ FS, NODEFS }: Inside) {
    const syncNow = (stream: Stream) => {
      try {
        fsyncSync(stream.nfd);
      } catch (error) {
        if (FS.isDir(stream.node.mode) && cannotBeSynced(error)) return;
        throw failed(error);
      }
    };
    /** Before a change of the folder; one to `target`, the log's own file, needs no wait. */
    const logFirst = (target?: object) => {
      if (log === undefined || done === putOff || target === log) return;
      syncNow(log);
      done = putOff;
    };
    for (const kind of ["node_ops", "stream_ops"] as const) {
      const operations = NODEFS[kind];
      const leaveAsIs: readonly string[] = LEAVE_AS_IS[kind];
      for (const [name, own] of Object.entries(operations)) {
        if (leaveAsIs.includes(name)) continue;
        operations[name] = (target, ...rest) => {
          logFirst(target);
          // After the log's sync, which may take longer than the lock holds.
          try {
            heldNow?.();
          } catch (error) {
            throw failed(error);
          }
          const [named] = rest;
          const changed = typeof named === "string" ? named : (target.node ?? target).name;
          if (changed !== OWN_LOCK) allSynced = false;
          return own(target, ...rest);
        };
      }
    }
    const { close } = NODEFS.stream_ops;
    if (!close) throw new Error(NOT_WAITING);
    NODEFS.stream_ops.close = (stream) => {
      // Its number is needed for the sync, and may be another file's next.
      if (stream === log) logFirst();
      return close(stream);
    };
    NODEFS.stream_ops.fsync = (stream) => {
      if (allSynced) return 0;
      if (LOG_FILE.test(stream.path)) {
        logFirst(stream);
        log = stream;
        putOff++;
      } else {
        syncNow(stream);
      }
      return 0;
    };
  }

  /** Syncs the log's file aside, by a number of its own: the engine may close its own meanwhile. */
  async function wait(file: Stream, storage: Inside["NODEFS"]) {
    const upTo = putOff;
    try {
      const own = openSync(storage.realPath(file.node), "r+");
      try {
        await new Promise<void>((done, fail) => {
          fsync(own, (error) => (error ? fail(error) : done()));
        });
      } finally {
        closeSync(own);
      }
      done = Math.max(done, upTo);
    } catch (error) {
      failed(error);
    }
  }

  const saved = async () => {
    const upTo = putOff;
    // Also where the log went to the disk standing still meanwhile: the wait may yet fail.
    await waiting;
    while (!failure && done < upTo && log && inside) {
      waiting ??= wait(log, inside.NODEFS).finally(() => {
        waiting = undefined;
      });
      await waiting;
    }
    if (failure) throw failure;
  };

  class WaitingFS extends NodeFS {
    override async init(...given: Parameters<NodeFS["init"]>) {
      const made = await super.init(...given);
      made.emscriptenOpts.preRun?.push((module) => {
        inside = module as unknown as Inside;
        if (!inside.NODEFS?.node_ops || !inside.NODEFS.stream_ops) throw new Error(NOT_WAITING);
        takeOver(inside);
      });
      return made;
    }

    /** The last that PGlite waits for before PostgreSQL starts, and changes files. */
    override async initialSyncFs() {
      await super.initialSyncFs();
      const lock = join(folder, OWN_LOCK);
      const wasCutOff = existsSync(lock);
      // Where there is none, PGlite makes one now.
      const isThere = existsSync(join(folder, "PG_VERSION"));
      if (isThere && (wasCutOff || !(await isOnDisk(folder)))) {
        // Nothing would sync what was left unsynced here (by a first start that was cut off, a release
        // that did not wait, a copy put back) but PostgreSQL after it was cut off: one by one, standing
        // still, before it takes up its log.
        await syncAll(folder);
        allSynced = true;
      }
      await held?.();
      // It starts on no lock that a power cut left empty. Who holds the data directory holds this.
      if (wasCutOff) rmSync(lock);
    }
  }

  return {
    options: { fs: new WaitingFS(folder) },
    // PGlite's own say `-F`, no waiting; and `fdatasync`, PostgreSQL's choice here, does nothing in it.
    startParams: ["-c", "fsync=on", "-c", "wal_sync_method=fsync"],
    saved,
    async closed() {
      // Where it cannot be said, the next start syncs.
      if (!failure && done === putOff) await markOnDisk(folder, held).catch(() => {});
    },
    async check(client) {
      await held?.();
      const before = putOff;
      // The least there is to save: a word in the log, that nothing reads.
      await client.exec("select pg_logical_emit_message(true, 'novi', '')");
      if (putOff === before) throw new Error(NOT_WAITING);
      await saved();
    },
  };
}
