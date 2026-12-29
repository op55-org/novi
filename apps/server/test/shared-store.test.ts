import { createHash, randomBytes } from "node:crypto";
import { serialize, setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { deflateRawSync } from "node:zlib";
import { collect, type RunHandle } from "@novi/connectors";
import { type ColumnData, questionRoutes, ROOT_COLLECTION_ID, runRoutes } from "@novi/core";
import { type Dialect, postgres } from "@novi/sql";
import { sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { type Database, type Executor, rowsOf } from "../src/db/database.ts";
import { sharedExecutions } from "../src/db/schema.ts";
import {
  type CachedResult,
  COLUMN_BYTES,
  COPY_ANSWER_SECONDS,
  ENTRY_BYTES,
  type EntryMeta,
  expiryOf,
  MemoryResultStore,
  refreshWindowMs,
} from "../src/pipeline/cache.ts";
import { type ClaimedWrite, ClaimLost } from "../src/pipeline/claims.ts";
import {
  DatabaseResultStore,
  decodeResult,
  encodeResult,
  TieredResultStore,
  tidyStoredResults,
} from "../src/pipeline/store.ts";
import { memoryLogger } from "../src/platform/logger.ts";
import { createSecretBox } from "../src/platform/secret-box.ts";
import { type Cluster, startCluster } from "./support/cluster.ts";
import { run } from "./support/cluster-runs.ts";
import { deleteForGood, trash } from "./support/deletions.ts";
import { changeSource, TEST_KEY } from "./support/server.ts";
import { opening, sleep, waitFor } from "./support/waiting.ts";

/**
 * The results kept in the application database for every server: what a
 * write keeps and removes, what a read opens, and that every time an entry
 * is compared with is the database's.
 */

/** One server, for the tests of the store by itself: each starts with nothing kept. */
let on: Cluster;
beforeAll(async () => {
  on = await startCluster({ servers: 1, statementLimit: 5, cacheTtlSeconds: 600 });
});
afterAll(() => on?.stop());

/** The servers of a test that needs others. */
let cluster: Cluster | null = null;
afterEach(async () => {
  await cluster?.stop();
  cluster = null;
  vi.restoreAllMocks();
  await on.db.execute(sql`delete from stored_results`);
});

const resultOf = (text: string, computedAt = Date.now()): CachedResult =>
  ({
    collected: {
      columns: [
        {
          name: "n",
          databaseType: "text",
          baseType: "string",
          encoding: "string",
          data: [text],
        },
      ],
      rowCount: 1,
      truncated: false,
      bytes: text.length,
    },
    durationMs: 1,
    computedAt,
  }) as CachedResult;

type Column = CachedResult["collected"]["columns"][number];
type Held = Pick<Column, "baseType" | "encoding"> & { data: ColumnData };

/** `result` with one column of the values given, whatever they are. */
const holding = (result: CachedResult, held: Held): CachedResult => ({
  ...result,
  collected: {
    ...result.collected,
    columns: result.collected.columns.slice(0, 1).map((column) => ({ ...column, ...held })),
    rowCount: Array.isArray(held.data) ? held.data.length : held.data.codes.length,
  },
});

const doubles = (...data: (number | null)[]): Held => ({
  baseType: "integer",
  encoding: "f64",
  data,
});
const times = (...data: (number | null)[]): Held => ({
  baseType: "datetime",
  encoding: "epoch-ms",
  data,
});
/** Whole numbers one of which is past 2^53. */
const digits = (...data: (string | null)[]): Held => ({
  baseType: "integer",
  encoding: "string",
  data,
});
const LARGE = "9223372036854775807";

/** A result whose column is packed, in the parts given, each said to be one row. */
const packed = (...json: (string | [string])[]): CachedResult => {
  const result = resultOf("");
  const parts = json.map((each) => ({ rows: 1, bytes: 1, json: each }));
  const data = { parts, rows: parts.length, bytes: parts.length };
  const columns = result.collected.columns.map((column) => ({ ...column, data }));
  return { ...result, collected: { ...result.collected, columns } };
};

const noise = (bytes: number) => randomBytes(bytes).toString("base64");

/** A store on the cluster's database, as a server with this clock and these keys would make it. */
function storeOn(
  on: Cluster,
  options: { maxBytes?: number; key?: Buffer; aheadMs?: number; db?: Database } = {},
) {
  const logs = memoryLogger();
  const store = new DatabaseResultStore({
    db: options.db ?? on.db,
    secrets: createSecretBox([options.key ?? TEST_KEY]),
    logger: logs,
    clock: { now: () => new Date(Date.now() + (options.aheadMs ?? 0)) },
    maxBytes: options.maxBytes ?? 64 * 1024 * 1024,
    codecBytes: 64 * 1024 * 1024,
  });
  return { store, logs };
}

async function versionsOf(on: Cluster) {
  const [row] = rowsOf(
    await on.db.execute(
      sql`select settings_version, metadata_generation, cache_ttl_seconds from data_sources where id = ${on.datasourceId}`,
    ),
  );
  return {
    settingsVersion: Number(row?.settings_version),
    metadataGeneration: Number(row?.metadata_generation),
    ttlSeconds: Number(row?.cache_ttl_seconds ?? 0),
  };
}

/** What a run on a server with `now` as its clock keeps a result with. */
async function metaOf(
  on: Cluster,
  kind: EntryMeta["kind"] = "cache",
  now = Date.now(),
  generation?: number,
): Promise<EntryMeta> {
  const versions = await versionsOf(on);
  return {
    datasourceId: on.datasourceId,
    settingsVersion: versions.settingsVersion,
    metadataGeneration: generation ?? versions.metadataGeneration,
    expiresAt: expiryOf(now, versions.ttlSeconds, 1),
    spread: 1,
    kind,
  };
}

const count = async (on: Cluster, where = sql`true`) =>
  Number(
    rowsOf(
      await on.db.execute(sql`select count(*)::int as n from stored_results where ${where}`),
    )[0]?.n,
  );

const setGeneration = (on: Cluster, generation: number) =>
  on.db.execute(
    sql`update data_sources set metadata_generation = ${generation} where id = ${on.datasourceId}`,
  );

describe("the shared result store", () => {
  it("keeps the current generation's entries when a run of an older one writes late, and keeps nothing for it", async () => {
    const { store } = storeOn(on);
    const { metadataGeneration: older } = await versionsOf(on);
    // A sync finished: runs that loaded the source after it write entries of the new generation.
    await setGeneration(on, older + 1);
    await store.write("current A", resultOf("a"), await metaOf(on));
    await store.write("current B", resultOf("b"), await metaOf(on));
    // A run that loaded the source before the sync finishes last.
    const late = await store.write(
      "late",
      resultOf("late"),
      await metaOf(on, "cache", Date.now(), older),
    );
    expect(late).toBeNull();
    const kept = rowsOf(
      await on.db.execute(sql`select metadata_generation as g from stored_results order by g`),
    );
    expect(kept.map((row) => Number(row.g))).toEqual([older + 1, older + 1]);
  });

  it("removes only the entries of an older connection or metadata when it tidies", async () => {
    const { store } = storeOn(on);
    const { metadataGeneration: first } = await versionsOf(on);
    await store.write("before the sync", resultOf("old"), await metaOf(on));
    await setGeneration(on, first + 1);
    await store.write("after the sync", resultOf("new"), await metaOf(on));
    await tidyStoredResults(on.db, 64 * 1024 * 1024);
    const kept = rowsOf(
      await on.db.execute(sql`select metadata_generation as g from stored_results`),
    );
    expect(kept.map((row) => Number(row.g))).toEqual([first + 1]);
  });

  it("counts finding an entry as its use, for a server that holds its rows, and evicts by it", async () => {
    const { store } = storeOn(on);
    for (const key of ["found", "forgotten"]) {
      await store.write(key, resultOf(noise(50_000)), {
        ...(await metaOf(on)),
        lifetime: key === "found" ? 60 : COPY_ANSWER_SECONDS,
      });
    }
    await on.db.execute(sql`update stored_results set used_at = now() - interval '1 hour'`);
    expect(await store.find("found")).not.toBeNull();
    // Room for one: the month one has to live counts for nothing.
    await tidyStoredResults(on.db, 60_000);
    expect(await store.find("found")).not.toBeNull();
    expect(await store.find("forgotten")).toBeNull();
  });

  it("finds the entry that replaced one a server holds, also when its use cannot be written", async () => {
    const { store, logs } = storeOn(on);
    const server = new TieredResultStore(new MemoryResultStore(1_000_000), store);
    const meta = await metaOf(on);
    await server.write("k", resultOf("old"), meta);
    // Another server's.
    const newer = await store.write("k", resultOf("new"), meta);
    await on.db.execute(sql`update stored_results set used_at = now() - interval '1 hour'`);
    vi.spyOn(on.db, "update").mockImplementationOnce(() => {
      throw new Error("The database went away.");
    });
    const found = await server.find("k", Date.now());
    expect(found?.id).toBe(newer?.id);
    expect(found && (await server.read(found))?.collected.columns[0]?.data).toEqual(["new"]);
    expect(logs.lines.map((line) => line.msg)).toEqual([
      "The use of a stored result could not be recorded.",
    ]);
  });

  it("says how long an entry a server holds has left as the database does", async () => {
    const { store } = storeOn(on);
    const server = new TieredResultStore(new MemoryResultStore(1_000_000), store);
    await server.write("k", resultOf("held"), await metaOf(on));
    await on.db.execute(sql`update stored_results set expires_at = now() + interval '30 seconds'`);
    const found = await server.find("k", Date.now());
    expect(found?.inMemory).toBe(true);
    expect(Number(found?.expiresAt) - Date.now()).toBeLessThanOrEqual(30_000);
  });

  it("is in demand again in the last tenth of a lifetime, for a second at least and a minute at most", () => {
    expect([7, 100, 86_400].map(refreshWindowMs)).toEqual([1_000, 10_000, 60_000]);
  });

  it("keeps a handed-over result larger than the bound for its waiters, and evicts only cached ones", async () => {
    const { store } = storeOn(on, { maxBytes: 1024 * 1024 });
    const handed = await store.write(
      "handed",
      resultOf(noise(3_000_000)),
      await metaOf(on, "handover"),
    );
    expect(handed).not.toBeNull();
    // Cached entries within the bound, the oldest used first.
    await store.write("cached 1", resultOf(noise(150_000)), await metaOf(on));
    await on.db.execute(
      sql`update stored_results set used_at = now() - interval '1 hour' where kind = 'cache'`,
    );
    await store.write("cached 2", resultOf(noise(150_000)), await metaOf(on));
    await store.write("cached 3", resultOf(noise(150_000)), await metaOf(on));
    await tidyStoredResults(on.db, 1024 * 1024);
    expect(handed && (await store.read(handed))).not.toBeNull();
    // The three fit in 1 MB; with a bound a byte less than they take as stored, the oldest goes.
    const [stored] = rowsOf(
      await on.db.execute(
        sql`select sum(stored_bytes)::int as bytes from stored_results where kind = 'cache'`,
      ),
    );
    await tidyStoredResults(on.db, Number(stored?.bytes) - 1);
    expect(await store.find("cached 1")).toBeNull();
    expect(await store.find("cached 2")).not.toBeNull();
    expect(await store.find("cached 3")).not.toBeNull();
    expect(handed && (await store.read(handed))).not.toBeNull();
    // A cached result larger than a quarter of the bound is not kept.
    expect(await store.write("too large", resultOf(noise(3_000_000)), await metaOf(on))).toBeNull();
  });

  /** `claim`, whose first look at whether it holds fails as the database going away does. */
  const failingOnce = (claim?: ClaimedWrite): ClaimedWrite => {
    let failed = false;
    return {
      ...claim,
      holds: async (tx: Executor) => {
        if (failed) return claim === undefined || claim.holds(tx);
        failed = true;
        throw new Error("the database went away");
      },
    } as ClaimedWrite;
  };

  it("drops the older result of a statement whose newer one it does not keep: too large, or failed", async () => {
    const { store } = storeOn(on, { maxBytes: 1024 * 1024 });
    for (const [text, claim] of [
      [noise(3_000_000), undefined],
      ["newer", failingOnce()],
    ] as const) {
      expect(await store.write("a", resultOf("older"), await metaOf(on))).not.toBeNull();
      expect(await store.write("a", resultOf(text), await metaOf(on), claim)).toBeNull();
      expect(await store.find("a")).toBeNull();
    }
    // A run that ends late, its result too large, leaves one computed after it.
    const newer = await store.write("a", resultOf("newer"), await metaOf(on));
    const late = resultOf(noise(3_000_000), Date.now() - 60_000);
    expect(await store.write("a", late, await metaOf(on))).toBeNull();
    expect((await store.find("a"))?.id).toBe(newer?.id);
  });

  it("leaves the result of the run that took a claim over, when the first run's is too large, or failed", async () => {
    const { store } = storeOn(on, { maxBytes: 1024 * 1024 });
    const claims = on.servers[0]?.novi.services.pipeline.claims;
    if (!claims) throw new Error("No claims on a server of a cluster.");
    const claimed = async (key: string) => {
      const claim = await claims.claim(key, on.datasourceId, Date.now() + 60_000);
      if (claim === null) throw new Error("Not claimed.");
      return claim.write;
    };
    for (const how of ["too large", "failed"]) {
      const first = await claimed(how);
      // Its server is suspended: the lease ends, and another run takes the statement over.
      await on.db
        .update(sharedExecutions)
        .set({ leaseExpiresAt: sql`now() - interval '1 second'` });
      const second = await claimed(how);
      const kept = await store.write(how, resultOf("taken over"), await metaOf(on), second);
      expect(kept).not.toBeNull();
      const late =
        how === "failed"
          ? store.write(how, resultOf("late"), await metaOf(on), failingOnce(first))
          : store.write(how, resultOf(noise(3_000_000)), await metaOf(on), first);
      if (how === "failed") expect(await late).toBeNull();
      else await expect(late).rejects.toThrow(ClaimLost);
      expect((await store.find(how))?.id).toBe(kept?.id);
    }
  });

  it("drops the older result from a server's memory when the newer is too large for it", async () => {
    const store = new MemoryResultStore(100_000);
    const meta = await metaOf(on);
    expect(await store.write("a", resultOf("older"), meta)).not.toBeNull();
    expect(await store.write("a", resultOf(noise(100_000)), meta)).toBeNull();
    expect(await store.find("a", 0)).toBeNull();
    expect(store.memoryBytes).toBe(0);
  });

  it("gives one execution to three servers waiting when the store is smaller than the result", async () => {
    cluster = await startCluster({
      servers: 3,
      statementLimit: 5,
      delayMs: 30,
      runLimits: { sharedCacheBytes: 100 },
    });
    const on = cluster;
    const gate = opening();
    on.source.hold = () => gate.promise;
    const query = on.native("select 'wide' as n");
    const runs = [0, 1, 2].map((server) => run(on, server, "analyst", query));
    await waitFor(() =>
      on.servers.every((server) => server.novi.services.pipeline.executions.waiters === 1),
    );
    on.source.hold = undefined;
    gate.open();
    const answers = await Promise.all(runs);
    expect(answers.map((answer) => answer.error)).toEqual([null, null, null]);
    expect(on.source.received).toHaveLength(1);
  });

  it("opens an entry only under its own key: rows moved under another key are not read", async () => {
    const { store } = storeOn(on);
    const a = await store.write("key of person A", resultOf("rows of A"), await metaOf(on));
    const b = await store.write("key of person B", resultOf("rows of B"), await metaOf(on));
    // Someone who can write the database, without the secret key, swaps the two rows' keys.
    await on.db.execute(sql`update stored_results set key = 'swapping' where id = ${a?.id}`);
    await on.db.execute(
      sql`update stored_results set key = ${store.storedKey("key of person A")} where id = ${b?.id}`,
    );
    await on.db.execute(
      sql`update stored_results set key = ${store.storedKey("key of person B")} where id = ${a?.id}`,
    );
    const found = await store.find("key of person A");
    expect(found).not.toBeNull();
    expect(found && (await store.read(found))).toBeNull();
    // An entry that does not open is removed.
    expect(await count(on, sql`id = ${b?.id}`)).toBe(0);
    // With another secret key, the same cache key is another stored key, and an entry does not open.
    const other = storeOn(on, { key: Buffer.alloc(32, 9) }).store;
    expect(other.storedKey("key of person B")).not.toBe(store.storedKey("key of person B"));
    const kept = await store.write("kept", resultOf("kept"), await metaOf(on));
    expect(kept && (await other.read(kept))).toBeNull();
  });

  it("does not serve a result that holds a number no result may, and removes it", async () => {
    const { store } = storeOn(on);
    for (const held of [
      doubles(Number.POSITIVE_INFINITY),
      doubles(3, Number.NEGATIVE_INFINITY),
      doubles(Number.NaN),
      times(Number.POSITIVE_INFINITY),
      digits("3", "Infinity", LARGE),
      digits("3", LARGE, "-Infinity"),
      digits("3", "9".repeat(400)),
    ]) {
      const entry = await store.write("numbers", holding(resultOf(""), held), await metaOf(on));
      expect(entry && (await store.read(entry))).toBeNull();
      expect(await store.find("numbers")).toBeNull();
      expect(await count(on)).toBe(0);
    }
    // Every number a result may hold, a missing one, and the word as text are served as they were.
    for (const held of [
      doubles(Number.MAX_VALUE, null),
      times(0, null),
      digits("3", null, `-${LARGE}`, "0.0000001", String(BigInt(Number.MAX_VALUE))),
      { baseType: "string", encoding: "string", data: ["Infinity", "-Infinity", "9".repeat(400)] },
    ] as Held[]) {
      const result = holding(resultOf(""), held);
      const entry = await store.write("numbers", result, await metaOf(on));
      expect(entry && (await store.read(entry))).toEqual(result);
    }
  });

  it("keeps a packed column under a version of its own, and reads and writes the others as before", async () => {
    // A server that knows no packed column reads entries of version 1 alone.
    const plain = resultOf("a text");
    const old = Buffer.concat([
      Buffer.from([1]),
      deflateRawSync(serialize(holding(plain, digits(...Array(5000).fill(LARGE))))),
    ]);
    expect(await decodeResult(old)).toMatchObject({ collected: { rowCount: 5000 } });
    const as1 = await encodeResult(plain);
    expect(as1[0]).toBe(1);
    expect(await decodeResult(as1)).toEqual(plain);
    const long = packed('["a \\"text\\"",null]', ["a long one"]);
    const as2 = await encodeResult(long);
    expect(as2[0]).toBe(2);
    expect(await decodeResult(as2)).toEqual(long);
    // Of a version it does not know a server reads nothing, and asks the source.
    expect(await decodeResult(Buffer.concat([Buffer.from([3]), as2.subarray(1)]))).toBeNull();
    // A number no result may hold is found among packed digits too.
    const wrong = packed(`["3","${LARGE}"]`, '["-Infinity"]');
    for (const column of wrong.collected.columns) column.baseType = "integer";
    expect(await decodeResult(await encodeResult(wrong))).toBeNull();
  });

  it("counts a packed column in a server's memory by its characters, and lets the oldest go", () => {
    const store = new MemoryResultStore(250_000, 250_000);
    const meta = {
      id: "",
      datasourceId: "",
      metadataGeneration: 1,
      expiresAt: Number.POSITIVE_INFINITY,
      questionId: "",
    };
    const texts = JSON.stringify(["a".repeat(100_000)]);
    for (const key of ["a", "b", "c"]) store.keep(key, packed(texts), meta);
    expect(["a", "b", "c"].map((key) => store.peek(key, 0) !== undefined)).toEqual([
      false,
      true,
      true,
    ]);
  });

  /** What the values of an answer's only column count in a server's memory. */
  async function countedOf(values: (string | number | null)[], baseType: "string" | "float") {
    const handle: RunHandle = {
      engineId: null,
      readAhead: () => ({ rows: 0, bytes: 0 }),
      columns: [{ name: "a", databaseType: "text", baseType }],
      batches: (async function* () {
        yield values.map((value) => [value]);
        return { complete: true };
      })(),
    };
    const zones = { timeZone: "UTC", sourceTimeZone: "UTC" };
    const collected = await collect(handle, { maxRows: 10_000, maxBytes: 1e9, ...zones });
    const store = new MemoryResultStore(1e9);
    const meta = {
      id: "",
      datasourceId: "",
      metadataGeneration: 1,
      expiresAt: 1,
      questionId: "",
    };
    store.keep("", { ...resultOf(""), collected }, meta);
    return store.memoryBytes - ENTRY_BYTES - COLUMN_BYTES - 2 * "atext".length;
  }

  /** What texts count each by itself: a character as two bytes, 16 beside them, 8 for a blank. */
  const byThemselves = (texts: readonly (string | null)[]) =>
    texts.reduce((sum, text) => sum + (text === null ? 8 : 2 * text.length + 16), 0);
  it.each([
    // Among blanks, with a text past Latin-1 in each part.
    [
      "texts held apart",
      (row: number) => (row % 3 ? null : `${row}`.padEnd(99, "a") + (row % 12 ? "a" : "’")),
      byThemselves,
      10_000,
    ],
    ["texts JSON escapes", (row: number) => `${row}`.padEnd(24, "\u0001"), byThemselves, 10_000],
    [
      "a dictionary's codes",
      (row: number) => String(row % 2200),
      (texts: (string | null)[]) => 4 * texts.length + byThemselves([...new Set(texts)]),
      10_000,
    ],
    [
      "a short dictionary's codes",
      () => "same",
      (texts: (string | null)[]) => 8 * texts.length + byThemselves([...new Set(texts)]),
      255,
    ],
  ])("counts %s in a server's memory as they are held", async (_, text, bytes, rows) => {
    const values = Array.from({ length: rows }, (_, row) => text(row));
    expect(await countedOf(values, "string")).toBe(bytes(values));
  });

  it.each([
    ["fractions", (row: number) => row + 0.5, 0],
    ["fractions, one missing", (row: number) => (row === 7 ? null : row + 0.5), 1999],
    ["whole numbers, one missing", (row: number) => (row === 7 ? null : row), 0],
    ["whole numbers past 32 bits, one missing", (row: number) => (row ? 1.7e12 + row : null), 1999],
    [
      "a fraction and whole numbers, one missing",
      (row: number) => (row === 1000 ? null : row || 0.5),
      1,
    ],
  ])("counts %s in a server's memory as they are held", async (_, number, apart) => {
    const values = Array.from({ length: 2000 }, (_, row) => number(row));
    expect(await countedOf(values, "float")).toBe(8 * 2000 + 16 * apart);
  });

  it("makes anew the lists of an answer it keeps, and none of one too large to keep", () => {
    const meta = { id: "", datasourceId: "", metadataGeneration: 1, questionId: undefined };
    const listsOf = (largest: number) => {
      const head = { name: "n", databaseType: "text" };
      const plain = { ...head, data: ["a"] };
      const coded = { ...head, data: { codes: [0], dictionary: ["a"] } };
      const input = { ...head, values: ["a"] };
      const result = { kept: { columns: [input] }, collected: { columns: [plain, coded] } };
      const lists = () => [plain.data, coded.data.codes, input.values];
      const before = lists();
      const store = new MemoryResultStore(1e6, largest);
      store.keep("", result as unknown as CachedResult, { ...meta, expiresAt: 1 });
      const after = lists();
      expect(after).toEqual(before);
      return after.map((list, at) => list === before[at]);
    };
    expect(listsOf(1e6)).toEqual([false, false, false]);
    expect(listsOf(1)).toEqual([true, true, true]);
  });

  it.each([
    ["one number", 1, 1],
    ["one row of fifty columns", 50, 1],
    ["fractions, read back from the shared store", 1, 2000],
  ])("holds answers of %s in little more than its limit", async (_, width, rows) => {
    setFlagsFromString("--expose-gc");
    const collectGarbage = runInNewContext("gc") as () => void;
    const heap = () => {
      collectGarbage();
      collectGarbage();
      return process.memoryUsage().heapUsed;
    };
    const limit = 4 * 1024 ** 2;
    const store = new MemoryResultStore(limit);
    const before = heap();
    // Until one more is no more: each with texts of its own, as an engine's process sends them.
    for (let n = 0, held = -1; store.memoryBytes > held; n++) {
      held = store.memoryBytes;
      const columns = Array.from({ length: width }, (_, at) => ({
        name: `column ${at}`,
        databaseType: "INTEGER",
        baseType: "integer" as const,
      }));
      const handle: RunHandle = {
        engineId: null,
        readAhead: () => ({ rows: 0, bytes: 0 }),
        columns: structuredClone(columns),
        batches: (async function* () {
          yield Array.from({ length: rows }, (_, row) =>
            columns.map((_, at) => (rows > 1 ? n + row + 0.5 : n + at)),
          );
          return { complete: true };
        })(),
      };
      const zones = { timeZone: "UTC", sourceTimeZone: "UTC" };
      const collected = await collect(handle, { maxRows: 2_000, maxBytes: 1e6, ...zones });
      const key = createHash("sha256").update(String(n)).digest("hex");
      const made: CachedResult = { ...resultOf(""), collected };
      const read = rows > 1 ? await decodeResult(await encodeResult(made)) : made;
      await store.write(key, read as CachedResult, {
        datasourceId: structuredClone("00000000-0000-7000-8000-000000000001"),
        settingsVersion: 1,
        metadataGeneration: 1,
        expiresAt: Date.now(),
        spread: 1,
        kind: "cache",
      });
    }
    const took = heap() - before;
    expect(took).toBeLessThan(1.5 * limit);
    expect(store.memoryBytes).toBeGreaterThan(limit / 2);
    expect(store.memoryBytes).toBeLessThanOrEqual(limit);
  });

  it("runs a question again when what is stored for it holds a number no result may", async () => {
    cluster = await startCluster({
      servers: 2,
      statementLimit: 5,
      delayMs: 10,
      cacheTtlSeconds: 600,
    });
    const on = cluster;
    const write = DatabaseResultStore.prototype.write;
    const kept = [
      doubles(3, Number.POSITIVE_INFINITY),
      digits("3", "Infinity", LARGE),
      digits("3", LARGE, "-Infinity"),
    ];
    for (const [index, held] of kept.entries()) {
      // What the first server stores holds an infinity, as a release that let one through stored it.
      vi.spyOn(DatabaseResultStore.prototype, "write").mockImplementationOnce(function (
        this: DatabaseResultStore,
        key,
        result,
        meta,
        claim,
      ) {
        return write.call(this, key, holding(result, held), meta, claim);
      });
      const query = on.native(`select 'large ${index}' as n`);
      const asked = on.source.received.length;
      const first = await run(on, 0, "analyst", query);
      expect(first.result?.fromCache).toBe(false);
      expect(await count(on, sql`kind = 'cache'`)).toBe(index + 1);
      // The other server finds it, does not serve it, and asks the source.
      const again = await run(on, 1, "analyst", query);
      expect(again).toMatchObject({ error: null, result: { fromCache: false } });
      expect(again.result?.data).toEqual(first.result?.data);
      expect(on.source.received).toHaveLength(asked + 2);
      // What it stored in its place is served, by both.
      for (const server of [0, 1]) {
        const after = await run(on, server, "analyst", query);
        expect(after.result?.fromCache).toBe(true);
        expect(after.result?.data).toEqual(first.result?.data);
      }
      expect(on.source.received).toHaveLength(asked + 2);
    }
  });

  it("times entries by the database's clock, whatever the clock of the server that wrote them", async () => {
    const right = storeOn(on).store;
    // A server whose clock is an hour ahead keeps a result with a lifetime of ten minutes.
    const hour = 60 * 60_000;
    const ahead = storeOn(on, { aheadMs: hour }).store;
    const computed = Date.now() + hour;
    const written = await ahead.write(
      "ahead",
      resultOf("ahead", computed),
      await metaOf(on, "cache", computed),
    );
    expect(written).not.toBeNull();
    // A server whose clock is an hour behind keeps another.
    const behind = storeOn(on, { aheadMs: -hour }).store;
    const earlier = Date.now() - hour;
    await behind.write("behind", resultOf("behind", earlier), await metaOf(on, "cache", earlier));
    // Each is served now, by a server with the right clock, with what is left of its life.
    const found = await right.find("ahead");
    expect(found).not.toBeNull();
    expect((found?.expiresAt ?? 0) - Date.now()).toBeLessThanOrEqual(600_000);
    expect(await right.find("behind")).not.toBeNull();
    // And neither once the database's clock has passed its lifetime.
    await on.db.execute(
      sql`update stored_results set expires_at = expires_at - interval '10 minutes'`,
    );
    expect(await right.find("ahead")).toBeNull();
    expect(await right.find("behind")).toBeNull();
  });

  it("serves nothing kept under a lifetime that was lowered or turned off", async () => {
    cluster = await startCluster({
      servers: 2,
      statementLimit: 5,
      delayMs: 10,
      cacheTtlSeconds: 86_400,
    });
    const on = cluster;
    const admin = on.client(0, "admin");
    const query = on.native("select 'daily' as n");
    const patch = async (cacheTtlSeconds: number | null) => {
      await changeSource(admin, on.datasourceId, { cacheTtlSeconds });
    };
    expect((await run(on, 0, "analyst", query)).result?.fromCache).toBe(false);
    expect((await run(on, 1, "analyst", query)).result?.fromCache).toBe(true);
    expect(on.source.received).toHaveLength(1);
    // Lowered from a day to a second: what was kept for a day is not served.
    await patch(1);
    await sleep(1_200);
    expect((await run(on, 1, "analyst", query)).result?.fromCache).toBe(false);
    expect(on.source.received).toHaveLength(2);
    // Turned off: nothing is kept or served.
    await patch(null);
    expect((await run(on, 0, "analyst", query)).result?.fromCache).toBe(false);
    expect((await run(on, 1, "analyst", query)).result?.fromCache).toBe(false);
    expect(on.source.received).toHaveLength(4);
    expect(await count(on, sql`kind = 'cache'`)).toBe(0);
    // Turned on again: computed afresh, then served.
    await patch(60);
    expect((await run(on, 0, "analyst", query)).result?.fromCache).toBe(false);
    expect((await run(on, 1, "analyst", query)).result?.fromCache).toBe(true);
    expect(on.source.received).toHaveLength(5);
  });

  it("counts what it would serve of a question deleted for good, which goes with it, and no other's", async () => {
    cluster = await startCluster({ servers: 2, statementLimit: 5, cacheTtlSeconds: 600 });
    const on = cluster;
    const [first] = on.servers;
    if (!first) throw new Error("The cluster has no server.");
    const { store } = storeOn(on);
    const asked = async (name: string) =>
      (
        await on.client(0, "admin").ok(questionRoutes.create, {
          body: { name, collectionId: ROOT_COLLECTION_ID, query: on.byRegion() },
        })
      ).id;
    const keep = async (key: string, questionId: string, kind: EntryMeta["kind"] = "cache") =>
      store.write(key, resultOf(key), { ...(await metaOf(on, kind)), questionId });
    const goes = await asked("Goes");
    const stays = await asked("Stays");
    await keep("one", goes);
    await keep("another", goes);
    await keep("beside", stays);
    // Neither is served to who opens the question: one was handed to runs that waited, one ran out.
    await keep("handed", goes, "handover");
    const late = await keep("late", goes);
    await on.db.execute(
      sql`update stored_results set expires_at = now() - interval '1 second' where id = ${late?.id}`,
    );
    await trash(first.novi, on.client(0, "admin"), "question", goes);
    expect((await deleteForGood(on.client(1, "admin"), "question", goes)).results).toBe(2);
    expect(await count(on, sql`question_id = ${stays}`)).toBe(1);
    expect(await count(on)).toBe(1);
  });

  it("tidies in the background, at most once in its interval, and a failed tidy fails no write", async () => {
    let tidies = 0;
    let failing = true;
    // The database as the store sees it: every statement of a tidy (outside a transaction) fails.
    const db = new Proxy(on.db, {
      get(target, property, receiver) {
        const value = Reflect.get(target, property, receiver);
        if (property === "delete" || property === "execute") {
          return (...args: unknown[]) => {
            if (property === "delete") tidies++;
            if (failing) throw new Error("The database refused the tidy.");
            return (value as (...a: unknown[]) => unknown).apply(target, args);
          };
        }
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const { store, logs } = storeOn(on, { db });
    const first = await store.write("one", resultOf("one"), await metaOf(on));
    expect(first).not.toBeNull();
    await waitFor(() =>
      logs.lines.some(
        (line) => line.msg === "Tidying the stored results failed; the next write tries again.",
      ),
    );
    expect(tidies).toBe(1);
    failing = false;
    // Writes within the interval wait for it to end: one tidy for all of them.
    const second = await store.write("two", resultOf("two"), await metaOf(on));
    await store.write("three", resultOf("three"), await metaOf(on));
    expect(second).not.toBeNull();
    await sleep(200);
    expect(tidies).toBe(1);
    await store.stop();
    expect(await count(on)).toBe(3);
  });

  it("tidies at once when a quarter of its bound was written since, so it overshoots by about that", async () => {
    // Results that do not compress, each about a tenth of the bound as stored.
    const maxBytes = 400 * 1024;
    const { store } = storeOn(on, { maxBytes });
    const stored = async () =>
      Number(
        rowsOf(
          await on.db.execute(
            sql`select coalesce(sum(stored_bytes), 0)::int as n from stored_results`,
          ),
        )[0]?.n,
      );
    let most = 0;
    // Thirty of them: three times the bound. The clock is held, so the interval never comes round
    // and only what was written asks for a tidy: a timer due at once, let go after each write.
    vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
    try {
      for (let entry = 0; entry < 30; entry++) {
        const text = noise(30 * 1024);
        expect(await store.write(`many-${entry}`, resultOf(text), await metaOf(on))).not.toBeNull();
        most = Math.max(most, await stored());
        await vi.advanceTimersByTimeAsync(0);
      }
      await store.stop();
    } finally {
      vi.useRealTimers();
    }
    // At most the bound, a quarter of it written since a tidy began, and one entry more.
    expect(most).toBeLessThanOrEqual(maxBytes + maxBytes / 4 + maxBytes / 8);
    expect(await stored()).toBeLessThanOrEqual(maxBytes + maxBytes / 4 + maxBytes / 8);
  });

  it("keeps apart results of values bound differently, though their text is the same", async () => {
    // An engine whose driver types each parameter from its kind: the text says nothing of it.
    const typedByDriver: Dialect = {
      ...postgres,
      bind: (index, value) => ({ text: `$${index}`, value }),
    };
    cluster = await startCluster({
      servers: 1,
      statementLimit: 5,
      cacheTtlSeconds: 600,
      dialect: typedByDriver,
    });
    const on = cluster;
    const client = on.client(0, "analyst");
    const ask = async (type: "text" | "date") => {
      const response = await client.call(runRoutes.adHoc, {
        body: {
          query: {
            type: "native",
            version: 1,
            datasourceId: on.datasourceId,
            text: "select {{day}} as day",
            tags: [{ name: "day", kind: "value", type }],
          },
          parameters: { day: "2026-01-02" },
        },
      });
      expect(response.status).toBe(200);
      return String(response.body);
    };
    // The same text and the same value: a date the second time, not text.
    expect(await ask("text")).toContain('"fromCache":false');
    expect(await ask("date")).toContain('"fromCache":false');
    expect(on.source.received).toHaveLength(2);
    expect(on.source.received[0]?.text).toBe(on.source.received[1]?.text);
    expect(on.source.received[0]?.params).toEqual(on.source.received[1]?.params);
    expect(await ask("date")).not.toContain('"fromCache":false');
    expect(on.source.received).toHaveLength(2);
  });
});
