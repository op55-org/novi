import childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import fs, { type PathLike } from "node:fs";
import { cp, mkdir, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { dirname, join, relative } from "node:path";
import { PassThrough } from "node:stream";
import { syncEach } from "../../src/platform/on-disk.ts";

/**
 * A power cut, simulated. A `Recording` notes all that is written in a
 * folder and every sync, in order, and answers the syncs itself: the disk is
 * a pretended one. `cut` gives the folder as that disk may hold it after a
 * cut at any moment: all that was synced, and of what was not, any part.
 *
 * - Of a file, each write is there or not, or some of its sectors are, or
 *   only the room it took; a cut of its length is there or not.
 * - Of the names in folders, each one made, renamed, or removed is there or
 *   not: the first of them, as a file system with a journal has them, or
 *   any. A name may lead to a file with nothing in it. A file's sync keeps
 *   its name too, as the file systems do that PostgreSQL relies on: it
 *   syncs no folder for a table's new file.
 */

const SECTOR = 512;
/** What is in the folder of PostgreSQL's log. */
const OF_LOG = /(^|\/)pg_wal\//;
const NOTHING = Buffer.alloc(1024 ** 2);

/** A file or folder, whatever its name; `base` is its path in the folder's first copy. */
interface Content {
  folder: boolean;
  ofLog: boolean;
  base?: string;
}

type Event =
  /** `data` is null where all of it is zeros. */
  | { kind: "write"; of: Content; offset: number; length: number; data: Buffer | null }
  | { kind: "length"; of: Content; length: number }
  /** `of` has the name `path`, in one of `folders`, or no more; `from` is the one it had before. */
  | { kind: "name"; of: Content; path: string | null; from?: string; folders: Content[] }
  /** What was written of `of` before the event `upTo` is on the disk. */
  | { kind: "synced"; of: Content; upTo: number }
  | { kind: "note"; note: string };

/** What a folder holds, by path: a file's bytes, and null for a folder. */
export type Files = Map<string, Buffer | null>;

/** How long the pretended disk takes for a sync that nothing stands still for, in milliseconds. */
const SYNC_MS = 2;

/**
 * What is there of what was not synced: `names` is no file's bytes, and
 * `others` all but what is in the log's folder.
 */
export type Kept = "none" | "some" | "names" | "others" | "all";

// biome-ignore lint/suspicious/noExplicitAny: stands in for functions of many forms.
type Any = (...given: any[]) => any;

export class Recording {
  readonly events: Event[] = [];
  readonly #folder: string;
  readonly #base: string;
  readonly #open = new Map<number, Content>();
  readonly #read = new Map<string, Buffer>();
  /** What each path leads to now, and led to at first. */
  readonly #names = new Map<string, Content>([["", { folder: true, ofLog: false, base: "" }]]);
  readonly #first: Map<string, Content>;
  readonly #undo: (() => void)[] = [];

  private constructor(folder: string, base: string) {
    this.#folder = folder;
    this.#base = base;
    for (const each of fs.readdirSync(base, { recursive: true, withFileTypes: true })) {
      const path = relative(base, join(each.parentPath, each.name));
      this.#names.set(path, {
        folder: each.isDirectory(),
        ofLog: OF_LOG.test(path),
        base: path,
      });
    }
    this.#first = new Map(this.#names);
  }

  /** Records what happens in `folder` until `stop`; all that is there now is on the disk. `base` keeps a copy. */
  static async of(folder: string, base: string): Promise<Recording> {
    await copy(folder, base);
    const recording = new Recording(folder, base);
    recording.#start();
    return recording;
  }

  /** Notes something as said at this moment. */
  note(note: string): void {
    this.events.push({ kind: "note", note });
  }

  /**
   * After which events something else had changed while some of the log was
   * not on the disk: where a cut shows whether the log had to go first.
   */
  logBehind(): number[] {
    const found: number[] = [];
    const behind = new Map<Content, number>();
    for (const [at, event] of this.events.entries()) {
      if (event.kind === "note") continue;
      if (event.kind === "synced") {
        if ((behind.get(event.of) ?? at) < event.upTo) behind.delete(event.of);
      } else if (event.kind === "write" && event.of.ofLog) behind.set(event.of, at);
      else if (behind.size > 0) found.push(at + 1);
    }
    return found;
  }

  stop(): void {
    for (const undo of this.#undo.splice(0)) undo();
    syncBuiltinESMExports();
  }

  #path(path: PathLike): string | null {
    const name = relative(this.#folder, String(path));
    return name.startsWith("..") ? null : name;
  }

  /** Calls `work` with the path in the folder and what it leads to, where it is in the folder. */
  #at(path: PathLike, work: (name: string, of: Content | undefined) => void): void {
    const name = this.#path(path);
    if (name !== null) work(name, this.#names.get(name));
  }

  #make(path: string, folder: boolean): Content {
    const of: Content = { folder, ofLog: OF_LOG.test(path) };
    this.#names.set(path, of);
    this.events.push({ kind: "name", of, path, folders: this.#foldersOf(path) });
    return of;
  }

  #foldersOf(...paths: string[]): Content[] {
    return paths.flatMap((path) => {
      const folder = dirname(path);
      return this.#names.get(folder === "." ? "" : folder) ?? [];
    });
  }

  /** The library's storage calls what `require("fs")` gives, and Novi's code the same by name. */
  #start(): void {
    const patch = (on: object, name: string, make: (own: Any) => Any) => {
      const functions = on as Record<string, Any>;
      const own = functions[name] as Any;
      functions[name] = make(own.bind(on));
      this.#undo.push(() => {
        functions[name] = own;
      });
    };
    const after = (name: string, note: (result: never, ...given: never[]) => void) =>
      patch(fs, name, (own) => (...given) => {
        const result = own(...given);
        note(result as never, ...(given as never[]));
        return result;
      });
    const { events } = this;
    const synced = (of: Content | undefined, upTo = events.length) => {
      if (of) events.push({ kind: "synced", of, upTo });
    };
    const moved = (from: string, to: string) => {
      const [old, path] = [this.#path(from), this.#path(to)];
      const of = old === null ? undefined : this.#names.get(old);
      if (!of || old === null || path === null) return;
      const folders = this.#foldersOf(old, path);
      move(this.#names, old, path);
      events.push({ kind: "name", of, path, from: old, folders });
    };
    const removed = (path: string) =>
      this.#at(path, (name, of) => {
        if (!of) return;
        this.#names.delete(name);
        events.push({ kind: "name", of, path: null, from: name, folders: this.#foldersOf(name) });
      });
    const cut = (of: Content | undefined, length: number) => {
      if (of) events.push({ kind: "length", of, length });
    };

    after("openSync", (fd: number, path: string) =>
      this.#at(path, (name, of) => this.#open.set(fd, of ?? this.#make(name, false))),
    );
    after("closeSync", (_, fd: number) => this.#open.delete(fd));
    after("writeSync", (length: number, fd: number, from: Uint8Array, start: number, _, offset) => {
      const of = this.#open.get(fd);
      if (!of) return;
      const data = Buffer.from(from.buffer, from.byteOffset + start, length);
      const kept = NOTHING.subarray(0, length).equals(data) ? null : Buffer.from(data);
      events.push({ kind: "write", of, offset, length, data: kept });
    });
    after("ftruncateSync", (_, fd: number, length: number) => cut(this.#open.get(fd), length));
    after("truncateSync", (_, path: string, length: number) =>
      this.#at(path, (_name, of) => cut(of, length)),
    );
    // The storage writes no other than new, empty files so.
    after("writeFileSync", (_, path: string) => this.#at(path, (name) => this.#make(name, false)));
    after("mkdirSync", (_, path: string) => this.#at(path, (name) => this.#make(name, true)));
    after("renameSync", (_, from: string, to: string) => moved(from, to));
    after("unlinkSync", (_, path: string) => removed(path));
    after("rmdirSync", (_, path: string) => removed(path));
    patch(fs, "fsyncSync", () => (fd: number) => {
      // Fails, as a sync does, where no file is open by that number.
      fs.fstatSync(fd);
      synced(this.#open.get(fd));
    });
    patch(fs, "fsync", () => (fd: number, done: (error: Error | null) => void) => {
      const of = this.#open.get(fd);
      const upTo = events.length;
      setTimeout(() => {
        synced(of, upTo);
        done(null);
      }, SYNC_MS);
    });
    this.#startPromises(patch, { synced, moved, removed });
    syncBuiltinESMExports();
  }

  /** The same of what Novi's own code does beside the storage, and of the process it has sync a folder. */
  #startPromises(
    patch: (on: object, name: string, make: (own: Any) => Any) => void,
    note: {
      synced: (of: Content | undefined, upTo?: number) => void;
      moved: (from: string, to: string) => void;
      removed: (path: string) => void;
    },
  ): void {
    const { events } = this;
    const after = (name: string, what: (result: never, ...given: never[]) => void) =>
      patch(fs.promises, name, (own) => async (...given) => {
        const result = await own(...given);
        what(result as never, ...(given as never[]));
        return result;
      });
    after("open", (handle: fs.promises.FileHandle, path: string) =>
      this.#at(path, (name, there) => {
        const of = there ?? this.#make(name, false);
        const write = handle.writeFile.bind(handle);
        let offset = 0;
        handle.writeFile = async (piece) => {
          await write(piece);
          const data = Buffer.from(piece as Uint8Array);
          events.push({ kind: "write", of, offset, length: data.length, data });
          offset += data.length;
        };
        handle.sync = async () => {
          const upTo = events.length;
          await new Promise((resolve) => setTimeout(resolve, SYNC_MS));
          note.synced(of, upTo);
        };
      }),
    );
    after("writeFile", (_, path: string, text: string, options?: { flush?: boolean }) =>
      this.#at(path, (name, there) => {
        const of = there ?? this.#make(name, false);
        const data = Buffer.from(text);
        events.push({ kind: "length", of, length: 0 });
        events.push({ kind: "write", of, offset: 0, length: data.length, data });
        if (options?.flush) note.synced(of);
      }),
    );
    after("mkdir", (made: string | undefined, path: string) => {
      const folders: string[] = [];
      for (let each = path; made && each.length >= made.length; each = dirname(each)) {
        folders.unshift(each);
      }
      for (const each of folders) this.#at(each, (name) => this.#make(name, true));
    });
    after("mkdtemp", (path: string) => this.#at(path, (name) => this.#make(name, true)));
    after("rename", (_, from: string, to: string) => note.moved(from, to));
    after("link", (_, from: string, to: string) =>
      this.#at(from, (_name, of) => {
        const path = this.#path(to);
        if (!of || path === null) return;
        this.#names.set(path, of);
        events.push({ kind: "name", of, path, folders: this.#foldersOf(path) });
      }),
    );
    after("unlink", (_, path: string) => note.removed(path));
    after("rm", (_, path: string) => note.removed(path));
    patch(childProcess, "spawn", () => (_: string, [, path = ""]: string[]) => {
      const child = Object.assign(new EventEmitter(), { stderr: new PassThrough() });
      syncEach(path).then(
        () => child.emit("close", 0),
        (error) => child.emit("error", error),
      );
      return child;
    });
  }

  /** What a file held at first. */
  #at0(path: string): Buffer {
    let data = this.#read.get(path);
    if (!data) {
      data = fs.readFileSync(join(this.#base, path));
      this.#read.set(path, data);
    }
    return data;
  }

  /** The folder as the disk may hold it once the first `at` events have happened. */
  cut(at: number, kept: Kept, random: () => number): Files {
    const events = this.events.slice(0, at);
    const syncedUpTo = new Map<Content, number>();
    for (const event of events) {
      if (event.kind !== "synced") continue;
      syncedUpTo.set(event.of, Math.max(event.upTo, syncedUpTo.get(event.of) ?? 0));
    }
    const isSynced = (of: Content, when: number) => when < (syncedUpTo.get(of) ?? 0);
    /** How much of something not synced is there, from 0 to 1. */
    const part = (of: Content) =>
      kept === "some" ? random() : kept === "all" || (kept === "others" && !of.ofLog) ? 1 : 0;

    const names = new Map(this.#first);
    const journal = kept === "some" && random() < 0.5 ? random() * at : null;
    const files = new Map<Content, { data: Buffer; length: number }>();
    for (const [when, event] of events.entries()) {
      if (event.kind === "note" || event.kind === "synced") continue;
      const { of } = event;
      if (event.kind === "name") {
        const isThere =
          [...event.folders, ...(event.path === null ? [] : [of])].some((each) =>
            isSynced(each, when),
          ) || (journal === null ? kept === "names" || part(of) > 0.5 : when < journal);
        if (!isThere) continue;
        if (event.path === null) names.delete(event.from ?? "");
        else if (event.from !== undefined) move(names, event.from, event.path, of);
        else names.set(event.path, of);
        continue;
      }
      const there = isSynced(of, when) ? 1 : part(of);
      if (there < 0.35) continue;
      let file = files.get(of);
      if (!file) {
        const data = Buffer.from(
          of.base === undefined ? NOTHING.subarray(0, 0) : this.#at0(of.base),
        );
        file = { data, length: data.length };
        files.set(of, file);
      }
      const end = event.kind === "length" ? event.length : event.offset + event.length;
      if (end > file.data.length) {
        const longer = Buffer.alloc(Math.max(end, 2 * file.data.length));
        file.data.copy(longer);
        file.data = longer;
      }
      if (event.kind === "length") {
        file.data.fill(0, end);
        file.length = end;
        continue;
      }
      file.length = Math.max(file.length, end);
      if (there < 0.45) continue;
      const data = event.data ?? Buffer.alloc(event.length);
      for (let from = 0; from < event.length; from += SECTOR) {
        if (there < 0.65 && random() < 0.5) continue;
        data.copy(file.data, event.offset + from, from, from + SECTOR);
      }
    }

    const there: Files = new Map();
    for (const [path, of] of [...names].sort(([a], [b]) => (a < b ? -1 : 1))) {
      const file = files.get(of);
      const folder = dirname(path);
      // What is in a folder that is not there is not there.
      if (path === "" || (folder !== "." && there.get(folder) !== null)) continue;
      if (of.folder) there.set(path, null);
      else if (file) there.set(path, file.data.subarray(0, file.length));
      else there.set(path, of.base === undefined ? Buffer.alloc(0) : this.#at0(of.base));
    }
    return there;
  }
}

/** Has `folder` hold `files` and nothing else. */
export async function put(files: Files, folder: string): Promise<void> {
  await rm(folder, { recursive: true, force: true });
  await mkdir(folder, { recursive: true });
  for (const [path, data] of files) {
    if (data === null) await mkdir(join(folder, path));
    else await writeFile(join(folder, path), data);
  }
}

/** `files` as a tar file, which PGlite makes a database in memory of (`loadDataDir`). */
export function tarOf(files: Files): Blob {
  const parts: Uint8Array[] = [];
  for (const [path, data] of files) {
    const header = Buffer.alloc(SECTOR);
    header.write(path, 0);
    header.write(data === null ? "0000700" : "0000600", 100);
    header.write((data?.length ?? 0).toString(8).padStart(11, "0"), 124);
    header.write("00000000000", 136);
    header.write("        ", 148);
    header.write(data === null ? "5" : "0", 156);
    header.write("ustar\u000000", 257);
    const sum = header.reduce((all, byte) => all + byte, 0);
    header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148);
    parts.push(header);
    if (data) parts.push(data, Buffer.alloc((SECTOR - (data.length % SECTOR)) % SECTOR));
  }
  return new Blob([Buffer.concat([...parts, Buffer.alloc(2 * SECTOR)])]);
}

/** Has what `from` leads to, and all in it, be at `to`. */
function move(names: Map<string, Content>, from: string, to: string, of = names.get(from)): void {
  names.delete(from);
  for (const [path, each] of [...names]) {
    if (!path.startsWith(`${from}/`)) continue;
    names.delete(path);
    names.set(`${to}${path.slice(from.length)}`, each);
  }
  if (of) names.set(to, of);
}

async function copy(from: string, to: string): Promise<void> {
  await rm(to, { recursive: true, force: true });
  await cp(from, to, { recursive: true, mode: fs.constants.COPYFILE_FICLONE });
}
