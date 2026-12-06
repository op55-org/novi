import { promisify } from "node:util";
import { deserialize, serialize } from "node:v8";
import { deflateRaw, inflateRaw } from "node:zlib";
import { newId } from "@novi/core";
import { and, asc, eq, gt, lt, ne, or, sql } from "drizzle-orm";
import type { Database } from "../db/database.ts";
import { storedResultChunks, storedResults } from "../db/schema.ts";
import type { Clock } from "../platform/clock.ts";
import type { Logger } from "../platform/logger.ts";
import type { SecretBox } from "../platform/secret-box.ts";
import type {
  CachedResult,
  EntryMeta,
  MemoryResultStore,
  ResultStore,
  StoredEntry,
} from "./cache.ts";
import { type ClaimedWrite, ClaimLost } from "./claims.ts";

/**
 * Results kept in the application database, so every server reads them:
 * cached results of sources that allow it, and results handed to runs that
 * waited on another server's execution.
 *
 * - **Encoded** with V8's serializer (it keeps every number, `NaN` and
 *   infinities included), compressed with raw deflate at level 1 off the
 *   main thread, and sealed with the installation's secret key, bound to
 *   the entry's id: results are people's data. The sealed bytes are kept in
 *   chunks of at most `CHUNK_BYTES`, stored without the database's own
 *   compression.
 * - **Keyed** by a keyed digest of the run's cache key, so neither a key
 *   nor anything else in the tables tells a statement or its values.
 * - **Bounded.** Entries expire by their source's cache lifetime (handed
 *   over ones within `HANDOVER_MS`), entries of an older connection or
 *   metadata of their source are removed when a newer one is written,
 *   every entry of a source goes with the source, and past `maxBytes` (as
 *   stored) the least recently used are removed.
 * - **Versioned.** The encoding starts with its version; an entry this
 *   release cannot read is a miss, and is removed.
 */

/** Bytes of one stored chunk at most. */
export const CHUNK_BYTES = 1024 * 1024;
/** How long a handed-over result is kept for the runs waiting on it. */
export const HANDOVER_MS = 60_000;
/** The encoding's version, its first byte. */
const ENCODING = 1;
/** An entry's last use is written at most this often. */
const USED_EVERY_MS = 60_000;

const deflate = promisify(deflateRaw);
const inflate = promisify(inflateRaw);

/** A result as bytes: its encoding's version, then the compressed serialization. */
export async function encodeResult(result: CachedResult): Promise<Buffer> {
  const packed = await deflate(serialize(result), { level: 1 });
  return Buffer.concat([Buffer.from([ENCODING]), packed]);
}

/** The result `encodeResult` made; null for an encoding this release does not read. */
export async function decodeResult(bytes: Buffer): Promise<CachedResult | null> {
  if (bytes[0] !== ENCODING) return null;
  const raw = await inflate(bytes.subarray(1));
  const value = deserialize(raw) as Partial<CachedResult> | null;
  if (
    value === null ||
    typeof value !== "object" ||
    typeof value.durationMs !== "number" ||
    typeof value.computedAt !== "number" ||
    typeof value.collected !== "object" ||
    value.collected === null ||
    !Array.isArray(value.collected.columns)
  ) {
    return null;
  }
  return value as CachedResult;
}

/** Sealed for its entry alone: bytes moved to another entry do not open. */
const binding = (id: string) => ({ entity: "stored-result", id, field: "result" });

type EntryRow = {
  id: string;
  key: string;
  kind: StoredEntry["kind"];
  datasourceId: string;
  computedAt: Date;
  expiresAt: Date;
  resultBytes: number;
};

const entryColumns = {
  id: storedResults.id,
  key: storedResults.key,
  kind: storedResults.kind,
  datasourceId: storedResults.datasourceId,
  computedAt: storedResults.computedAt,
  expiresAt: storedResults.expiresAt,
  resultBytes: storedResults.resultBytes,
};

const entryOf = (row: EntryRow, key: string): StoredEntry => ({
  id: row.id,
  key,
  kind: row.kind,
  datasourceId: row.datasourceId,
  computedAt: row.computedAt.getTime(),
  expiresAt: row.expiresAt.getTime(),
  resultBytes: row.resultBytes,
  inMemory: false,
});

export class DatabaseResultStore implements ResultStore {
  readonly shared = true;
  readonly memoryBytes = 0;
  readonly #db: Database;
  readonly #secrets: SecretBox;
  readonly #logger: Logger;
  readonly #clock: Clock;
  readonly #maxBytes: number;

  /**
   * `maxBytes`: bytes stored (sealed and compressed) at most, every server's
   * entries together. Expiry is by `clock`, the clock entries' times come from.
   */
  constructor(deps: {
    db: Database;
    secrets: SecretBox;
    logger: Logger;
    clock: Clock;
    maxBytes: number;
  }) {
    this.#db = deps.db;
    this.#secrets = deps.secrets;
    this.#logger = deps.logger;
    this.#clock = deps.clock;
    this.#maxBytes = deps.maxBytes;
  }

  /** The key as stored: a keyed digest, the same on every server. */
  storedKey(key: string): string {
    return this.#secrets.digest("result", key);
  }

  async find(key: string, now: number): Promise<StoredEntry | null> {
    const [row] = await this.#db
      .select(entryColumns)
      .from(storedResults)
      .where(
        and(
          eq(storedResults.key, this.storedKey(key)),
          eq(storedResults.kind, "cache"),
          gt(storedResults.expiresAt, new Date(now)),
        ),
      );
    return row ? entryOf(row, key) : null;
  }

  async handed(id: string, key: string): Promise<StoredEntry | null> {
    const [row] = await this.#db
      .select(entryColumns)
      .from(storedResults)
      .where(and(eq(storedResults.id, id), eq(storedResults.key, this.storedKey(key))));
    return row ? entryOf(row, key) : null;
  }

  async read(entry: StoredEntry): Promise<CachedResult | null> {
    try {
      const chunks = await this.#db
        .select({ data: storedResultChunks.data })
        .from(storedResultChunks)
        .where(eq(storedResultChunks.resultId, entry.id))
        .orderBy(asc(storedResultChunks.seq));
      if (chunks.length === 0) return null;
      const sealed = Buffer.concat(chunks.map((chunk) => chunk.data));
      const result = await decodeResult(this.#secrets.openBytes(sealed, binding(entry.id)));
      if (result === null) {
        await this.#db.delete(storedResults).where(eq(storedResults.id, entry.id));
        return null;
      }
      await this.#db
        .update(storedResults)
        .set({ usedAt: sql`now()` })
        .where(
          and(
            eq(storedResults.id, entry.id),
            lt(storedResults.usedAt, sql`now() - make_interval(secs => ${USED_EVERY_MS / 1000})`),
          ),
        );
      return result;
    } catch (error) {
      this.#logger.warn("A stored result could not be read; the query runs instead.", {
        entryId: entry.id,
        error,
      });
      return null;
    }
  }

  async write(
    key: string,
    result: CachedResult,
    meta: EntryMeta,
    claim?: ClaimedWrite,
  ): Promise<StoredEntry | null> {
    const id = newId();
    const storedKey = this.storedKey(key);
    try {
      const sealed = this.#secrets.sealBytes(await encodeResult(result), binding(id));
      // A result waiters need is handed over however large; one only cached keeps within a quarter.
      if (meta.kind === "cache" && sealed.length > this.#maxBytes / 4) return null;
      const expiresAt =
        meta.kind === "handover"
          ? new Date(this.#clock.now().getTime() + HANDOVER_MS)
          : new Date(meta.expiresAt);
      const chunks: { resultId: string; seq: number; data: Buffer }[] = [];
      for (let at = 0, seq = 0; at < sealed.length; at += CHUNK_BYTES, seq++) {
        chunks.push({ resultId: id, seq, data: sealed.subarray(at, at + CHUNK_BYTES) });
      }
      await this.#db.transaction(async (tx) => {
        // Only while its claim holds: a runner whose claim was taken over stores nothing.
        if (claim && !(await claim.holds(tx))) throw new ClaimLost();
        if (meta.kind === "cache") {
          await tx
            .delete(storedResults)
            .where(and(eq(storedResults.key, storedKey), eq(storedResults.kind, "cache")));
        }
        await tx.insert(storedResults).values({
          id,
          key: storedKey,
          kind: meta.kind,
          datasourceId: meta.datasourceId,
          settingsVersion: meta.settingsVersion,
          metadataGeneration: meta.metadataGeneration,
          resultBytes: result.collected.bytes,
          storedBytes: sealed.length,
          chunks: chunks.length,
          computedAt: new Date(result.computedAt),
          expiresAt,
          usedAt: sql`now()`,
        });
        for (const chunk of chunks) await tx.insert(storedResultChunks).values(chunk);
        await claim?.done(tx, id);
      });
      await claim?.committed();
      await this.#tidy(meta);
      return {
        id,
        key,
        datasourceId: meta.datasourceId,
        computedAt: result.computedAt,
        expiresAt: expiresAt.getTime(),
        resultBytes: result.collected.bytes,
        kind: meta.kind,
        inMemory: false,
      };
    } catch (error) {
      if (error instanceof ClaimLost) throw error;
      this.#logger.warn("A result could not be stored for other servers.", {
        datasourceId: meta.datasourceId,
        error,
      });
      return null;
    }
  }

  /**
   * After a write: removes entries of the source's older connection or
   * metadata, entries that expired, and the least recently used past the bound.
   */
  async #tidy(meta: EntryMeta): Promise<void> {
    await this.#db
      .delete(storedResults)
      .where(
        and(
          eq(storedResults.datasourceId, meta.datasourceId),
          or(
            ne(storedResults.settingsVersion, meta.settingsVersion),
            ne(storedResults.metadataGeneration, meta.metadataGeneration),
          ),
        ),
      );
    await pruneStoredResults(this.#db, this.#maxBytes, this.#clock.now());
  }

  async forget(datasourceId: string): Promise<void> {
    await this.#db.delete(storedResults).where(eq(storedResults.datasourceId, datasourceId));
  }
}

/**
 * Removes stored results that expired, and the least recently used past
 * `maxBytes` (as stored), at `now` (the clock entries' times come from).
 * Run after each write, and by the hourly prune.
 */
export async function pruneStoredResults(db: Database, maxBytes: number, now: Date): Promise<void> {
  await db.delete(storedResults).where(lt(storedResults.expiresAt, now));
  await db.execute(sql`
    delete from ${storedResults} where ${storedResults.id} in (
      select id from (
        select id, sum(stored_bytes) over (order by used_at desc, id desc) as kept
        from ${storedResults}
      ) ranked
      where kept > ${maxBytes}
    )`);
}

/**
 * The shared store with a tier in this server's memory in front of it, for
 * results up to the memory tier's largest entry. A result found in memory
 * is served only while the shared store still holds the same entry (one
 * read of its row), so a result replaced on another server (a refresh) is
 * not served from an old copy; when the database cannot be asked, the copy
 * in memory is served until its own expiry.
 */
export class TieredResultStore implements ResultStore {
  readonly shared = true;
  readonly #memory: MemoryResultStore;
  readonly #database: DatabaseResultStore;

  constructor(memory: MemoryResultStore, database: DatabaseResultStore) {
    this.#memory = memory;
    this.#database = database;
  }

  get memoryBytes(): number {
    return this.#memory.memoryBytes;
  }

  async find(key: string, now: number): Promise<StoredEntry | null> {
    const local = this.#memory.peek(key, now);
    let shared: StoredEntry | null;
    try {
      shared = await this.#database.find(key, now);
    } catch {
      return local?.entry ?? null;
    }
    if (local && shared && local.entry.id === shared.id) return local.entry;
    if (local) this.#memory.delete(key);
    return shared;
  }

  async read(entry: StoredEntry): Promise<CachedResult | null> {
    if (entry.inMemory) return this.#memory.read(entry);
    const result = await this.#database.read(entry);
    // Only an entry served to later runs is worth a copy in memory.
    if (result !== null && entry.kind === "cache") this.#memory.keep(entry.key, result, entry);
    return result;
  }

  async write(
    key: string,
    result: CachedResult,
    meta: EntryMeta,
    claim?: ClaimedWrite,
  ): Promise<StoredEntry | null> {
    const stored = await this.#database.write(key, result, meta, claim);
    if (stored !== null && meta.kind === "cache") {
      this.#memory.keep(key, result, { ...meta, id: stored.id });
    } else if (meta.kind === "cache") {
      this.#memory.delete(key);
    }
    return stored;
  }

  handed(id: string, key: string): Promise<StoredEntry | null> {
    return this.#database.handed(id, key);
  }

  async forget(datasourceId: string): Promise<void> {
    await this.#memory.forget(datasourceId);
    await this.#database.forget(datasourceId);
  }
}
