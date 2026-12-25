import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import type * as files from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createConnectContext } from "../src/index.ts";

/**
 * Folders reached at a second place: a mount of one, or of a part of one,
 * is what `stat` says it is, whatever its path. Mounting needs rights a
 * test does not have, so a second place is made here by `stat` alone; the
 * one macOS itself has is asked as it is.
 */

interface Mount {
  /** Where it is seen again, and what is seen there. */
  at: string;
  shows: string;
  /** Another device, as the same file system has when a network mounts it twice. */
  device?: bigint;
  /** Another time it was made. */
  made?: bigint;
}
const world = vi.hoisted(() => ({ mounts: [] as Mount[], unreadable: "" }));

vi.mock("node:fs/promises", async (original) => {
  const real = await original<typeof files>();
  return {
    ...real,
    stat: async (path: string, options: { bigint: true }) => {
      if (path === world.unreadable) throw Object.assign(new Error("refused"), { code: "EACCES" });
      const mount = world.mounts.find(({ at }) => path === at || path.startsWith(`${at}/`));
      if (mount === undefined) return real.stat(path, options);
      const info = await real.stat(mount.shows + path.slice(mount.at.length), options);
      if (mount.device !== undefined) info.dev = mount.device;
      if (mount.made !== undefined) info.birthtimeNs = mount.made;
      return info;
    },
  };
});

const base = realpathSync(mkdtempSync(join(tmpdir(), "novi-folders-")));
const data = join(base, "novi");
const synced = join(data, "synced");
const again = join(base, "again");
afterAll(() => rmSync(base, { recursive: true, force: true }));

/** A file at `path`, in folders made for it. */
function put(path: string): string {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, "x");
  return path;
}
put(join(synced, "source", "deeper", "copy.duckdb"));
put(join(data, "files", "sample.sqlite"));

beforeEach(() => {
  world.mounts = [];
  world.unreadable = "";
  rmSync(again, { recursive: true, force: true });
});

const context = (...roots: string[]) =>
  createConnectContext({
    fileRoots: [join(data, "files"), ...roots],
    deniedDirectories: [data],
    privateDirectories: [synced],
    ownFiles: join(data, "files"),
  });
const opening = (path: string, ...roots: string[]) =>
  context(...roots)
    .resolveFile(path)
    .then(
      () => "opened",
      (error: { code: string; message: string }) => error.message,
    );
const KEPT = /is in Novi's own data folder/;

describe("a folder data sources may not read, reached at a second place", () => {
  it.each([
    ["the data directory", data, "synced/source/deeper/copy.duckdb"],
    ["the folder of copies", synced, "source/deeper/copy.duckdb"],
    ["one source's folder alone", join(synced, "source"), "deeper/copy.duckdb"],
    ["a folder further in, alone", join(synced, "source", "deeper"), "copy.duckdb"],
  ])("is refused there where the place shows %s", async (_, shows, file) => {
    const path = put(join(again, file));
    expect(await opening(path, again)).toBe("opened");
    world.mounts = [{ at: again, shows }];
    expect(await opening(path, again)).toMatch(KEPT);
    expect(await opening(path, dirname(path))).toMatch(KEPT);
  });

  it("is refused on another device too, unless it was made at another time", async () => {
    const path = put(join(again, "copy.duckdb"));
    const mount = { at: again, shows: join(synced, "source", "deeper"), device: 77n };
    world.mounts = [mount];
    expect(await opening(path, again)).toMatch(KEPT);
    // The top of every disk has one and the same number.
    world.mounts = [{ ...mount, made: 1n }];
    expect(await opening(path, again)).toBe("opened");
  });

  it("does not take the data directory's own files with it", async () => {
    const path = put(join(again, "files", "sample.sqlite"));
    world.mounts = [{ at: again, shows: data }];
    expect(await opening(path, again)).toBe("opened");
  });

  it("is refused where what it is cannot be read", async () => {
    const path = put(join(again, "sales.db"));
    world.unreadable = join(synced, "source", "deeper");
    expect(await opening(path, again)).toMatch(/^Novi cannot tell whether/);
    world.unreadable = again;
    expect(await opening(path, again)).toMatch(/^Novi cannot tell whether/);
    // A root that cannot be read stops only itself.
    world.unreadable = join(base, "elsewhere");
    mkdirSync(world.unreadable, { recursive: true });
    expect(await opening(path, again, world.unreadable)).toBe("opened");
  });

  it.skipIf(!existsSync(`/System/Volumes/Data${base}`))(
    "is refused where macOS shows its data volume again",
    async () => {
      const volume = (path: string) => `/System/Volumes/Data${path}`;
      const copy = join(synced, "source", "deeper", "copy.duckdb");
      for (const roots of [[volume(base)], [base, volume(base)], [volume(dirname(copy))]]) {
        expect(await opening(volume(copy), ...roots)).toMatch(KEPT);
      }
      const own = volume(join(data, "files", "sample.sqlite"));
      expect(await opening(own, volume(base))).toBe("opened");
    },
  );
});
