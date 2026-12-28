import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../src/config.ts";
import { startParams } from "../src/db/buffers.ts";
import { rowsOf } from "../src/db/database.ts";
import { openEmbeddedDatabase } from "../src/db/embedded.ts";
import { ensureDatabase } from "../src/db/new-database.ts";
import { memoryLogger } from "../src/platform/logger.ts";
import { openRuntime } from "../src/runtime.ts";

/**
 * An embedded installation's first start. That the image starts on the
 * database made ahead for it is in `build-server.test.ts`.
 */

let folder: string;
beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), "novi-new-database-"));
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(folder, { recursive: true, force: true });
});

/** Says that the data directory is still held. */
const held = async () => {};
/** By which PostgreSQL tells one `initdb`'s files from another's: the first 8 bytes of this file. */
const drawn = async (database: string) =>
  (await readFile(join(database, "global/pg_control"))).readBigUInt64LE(0);
/** The folders of attempts under way, or cut off. */
const attempts = async () =>
  (await readdir(folder)).filter((name) => /^db\.being-made-\w{6}$/.test(name));

describe("a new database", () => {
  it("is there whole or not at all, its owner's alone, beside whatever else is there", async () => {
    const path = join(folder, "db");
    const cutOff = `${path}.being-made-aB3dE6`;
    const others = [`${path}.new`, `${path}.being-made-by-hand`];
    for (const made of [cutOff, ...others]) {
      await mkdir(made);
      await writeFile(join(made, "PG_VERSION"), "half");
    }
    const there = await readdir(folder);

    const lost = async () => {
      expect(existsSync(path)).toBe(false);
      throw new Error("The directory is another's.");
    };
    await expect(ensureDatabase(path, lost)).rejects.toThrow("The directory is another's.");
    // Until there is a database, nobody else's attempt is touched: it may be under way.
    expect(await readdir(folder)).toEqual(there);

    await ensureDatabase(path, held);
    expect((await readdir(folder)).sort()).toEqual(["db", "db.being-made-by-hand", "db.new"]);
    for (const other of others) expect(await readdir(other)).toEqual(["PG_VERSION"]);
    const modes = await Promise.all(
      ["", ...(await readdir(path, { recursive: true }))].map(
        async (name) => (await stat(join(path, name))).mode,
      ),
    );
    expect(modes.filter((mode) => (mode & 0o077) !== 0)).toEqual([]);
    const database = await openEmbeddedDatabase(path);
    try {
      expect(await database.ready()).toEqual({ ok: true });
      // PostgreSQL's own default is eight times that, held from the start.
      expect(rowsOf(await database.db.execute(sql`show shared_buffers`))).toEqual([
        { shared_buffers: "16MB" },
      ]);
    } finally {
      await database.close();
    }

    // One held up until there was a database may leave its own as it stops.
    await mkdir(cutOff);
    await ensureDatabase(path, held);
    expect(await attempts()).toEqual([]);
  });

  it("is the first to be placed, where a server is held up just before and another takes over", async () => {
    const path = join(folder, "db");
    let first: bigint | undefined;
    const heldUp = async () => {
      await ensureDatabase(path, held);
      first = await drawn(path);
    };
    await expect(ensureDatabase(path, heldUp)).rejects.toThrow(
      `Another Novi process made ${path} while this one was starting.`,
    );
    expect(await drawn(path)).toBe(first);
    expect(await attempts()).toEqual([]);
  });

  it("is its own of a server that goes on while the one that took over is still making another", async () => {
    const path = join(folder, "db");
    let letGoOn = () => {};
    const goOn = new Promise<void>((resolve) => {
      letGoOn = resolve;
    });
    let own: bigint | undefined;
    let second: Promise<unknown> | undefined;
    const heldUp = async () => {
      const [mine = ""] = await attempts();
      own = await drawn(join(folder, mine));
      await new Promise<void>((reached) => {
        second = ensureDatabase(path, () => {
          reached();
          return goOn;
        }).catch((error: unknown) => error);
      });
    };
    await ensureDatabase(path, heldUp);
    letGoOn();
    expect(String(await second)).toContain(`Another Novi process made ${path}`);
    expect(await drawn(path)).toBe(own);
    expect(await attempts()).toEqual([]);
  });
});

describe("a container's memory", () => {
  it.each([
    { limitMb: 384, says: 1 },
    { limitMb: 512, says: 0 },
    // Nothing limits it.
    { limitMb: 0, says: 0 },
  ])("of $limitMb MB is said to be too little $says times", async ({ limitMb, says }) => {
    vi.spyOn(process, "constrainedMemory").mockReturnValue(limitMb * 1024 ** 2);
    // Whatever stops it later, it was said before: a file is where its database should be.
    await writeFile(join(folder, "db"), "");
    const logger = memoryLogger();
    const config = loadConfig({
      NOVI_DATA_DIR: folder,
      NOVI_SECRET_KEY: Buffer.alloc(32, 3).toString("base64"),
    });
    await expect(openRuntime(config, logger)).rejects.toThrow("could not start");
    const warned = logger.lines.filter(({ msg }) => /embedded mode needs 512 MB/.test(String(msg)));
    expect(warned).toHaveLength(says);
  });
});

describe("an embedded database's room in memory", () => {
  /** What a database whose files are of `sizes` MB is started with, PostgreSQL's templates beside it. */
  async function room(sizes: number[]): Promise<string | undefined> {
    for (const [name, files] of [
      ["1", [3, 4]],
      ["4", [3, 4]],
      ["5", sizes],
    ] as const) {
      const at = join(folder, "base", name);
      await mkdir(at, { recursive: true });
      for (const [file, size] of files.entries()) {
        // They take no room on the disk.
        await writeFile(join(at, String(file)), "");
        await truncate(join(at, String(file)), size * 1024 ** 2);
      }
    }
    return (await startParams(folder)).at(-1);
  }

  it.each([
    ["the least for a small one", [3, 4, 4], 16],
    ["all of one of small tables", Array.from({ length: 10 }, () => 6), 64],
    ["no more than PostgreSQL's default", [200, 300], 128],
  ])("holds %s", async (_, sizes, buffers) => {
    expect(await room(sizes)).toBe(`shared_buffers=${buffers}MB`);
  });

  it("is enough for a second reading of the largest table to read no file", async () => {
    const path = join(folder, "database");
    const reads = async (fill: boolean): Promise<unknown> => {
      const { db, close } = await openEmbeddedDatabase(path);
      try {
        if (fill) {
          await db.execute(sql`create table large as
            select n, repeat('x', 180) as word from generate_series(1, 95000) n`);
          await db.execute(sql`vacuum large`);
          return null;
        }
        const counted = async () =>
          JSON.stringify(
            rowsOf(await db.execute(sql`explain (analyze, buffers) select count(*) from large`)),
          );
        await counted();
        return / read=/.test(await counted());
      } finally {
        await close();
      }
    };
    await reads(true);
    expect(await reads(false)).toBe(false);
  });
});
