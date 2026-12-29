import { promisify } from "node:util";
import { deserialize, serialize } from "node:v8";
import { deflateRaw, inflateRaw } from "node:zlib";
import { type CollectedColumn, plainData } from "@novi/connectors";
import { newId, typeFamily } from "@novi/core";
import { and, asc, eq, inArray, lte, sql } from "drizzle-orm";
import { inIds } from "../db/arrays.ts";
import { type Database, type Executor, rowsOf } from "../db/database.ts";
import { dataSources, storedResultChunks, storedResults } from "../db/schema.ts";
import { transaction } from "../db/transactions.ts";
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
 * - **Encoded** with V8's serializer on the server's main thread,
 *   compressed with raw deflate at level 1 off it, and sealed with the
 *   installation's secret key, bound to the entry's id and key: results
 *   are people's data. The sealed bytes are kept in chunks of at most
 *   `CHUNK_BYTES`, stored without the database's own compression. Results
 *   are encoded and decoded at most `maxResultBytes` (as sent) at a time
 *   (`CodecGate`): doing so holds memory beyond the result.
 * - **Keyed** by a keyed digest of the run's cache key, so neither a key
 *   nor anything else in the tables tells a statement or its values.
 * - **Timed by the database.** Every time an entry is compared with is the
 *   database's (`now()`, in the statement): a cached entry's expiry is set
 *   from its source's cache lifetime as the database holds it when the
 *   entry is written (nothing is kept for a source that no longer caches,
 *   or whose connection or metadata moved on), and what is found is
 *   returned with what is left of its life, which a server then counts on
 *   its own clock.
 * - **Bounded.** Entries expire by their source's cache lifetime (handed
 *   over ones within `HANDOVER_MS`), entries of a source's older
 *   connection or metadata are removed, every entry of a source goes with
 *   the source and when its cache lifetime changes, an entry kept for a
 *   saved question goes with the question, and past `maxBytes`
 *   (as stored) the least recently used cached entries are removed; a
 *   handed-over result is exempt from the bound for the minute it is kept
 *   for its waiters. Tidying runs in the background after writes, once
 *   every `TIDY_EVERY_MS` per server, or at once when the server has
 *   written a quarter of `maxBytes` since its last, and never decides
 *   whether a write succeeded. Between tidies the store may hold more than
 *   `maxBytes`: what the servers wrote since, about a quarter of it each.
 * - **Versioned.** The encoding starts with its version (`ENCODING`, or
 *   `PACKED`); an entry this release cannot read, whose seal does not open, or that holds a number
 *   no result may (one that is not finite, as a double or among a column's
 *   digits, which would be shown as missing without a word), is a miss,
 *   and is removed: the question runs again.
 */

/** Bytes of one stored chunk at most. */
export const CHUNK_BYTES = 1024 * 1024;
/** How long a handed-over result is kept for the runs waiting on it. */
const HANDOVER_MS = 60_000;
/** A server tidies the stored results at most this often, in milliseconds. */
export const TIDY_EVERY_MS = 10_000;
/** The encoding's version, its first byte. */
const ENCODING = 1;
/**
 * Of a result with a packed column (`HeldData`), which a server that knows
 * none passes over. The others are kept as such a server keeps them, so both
 * read them while an installation is upgraded.
 */
const PACKED = 2;
/** An entry's last use is written at most this often. */
const USED_EVERY_MS = 60_000;
/** Least recently used entries read at a time when the store is over its bound. */
const EVICT_BATCH = 500;

const deflate = promisify(deflateRaw);
const inflate = promisify(inflateRaw);

const isPacked = ({ data }: CollectedColumn): boolean =>
  "parts" in data || ("dictionary" in data && "parts" in data.codes);

/** A result as bytes: its encoding's version, then the compressed serialization. */
export async function encodeResult(result: CachedResult): Promise<Buffer> {
  const encoding = result.collected.columns.some(isPacked) ? PACKED : ENCODING;
  const deflated = await deflate(serialize(result), { level: 1 });
  return Buffer.concat([Buffer.from([encoding]), deflated]);
}

/**
 * Whether every number is finite, as a result's are: what is not arrives as
 * missing, and its column says so. A number carried as digits is held to the
 * same: neither an infinity's word nor digits past the largest double.
 */
function numbersAreFinite(columns: readonly CollectedColumn[]): boolean {
  for (const { baseType, encoding, data } of columns) {
    const digits = encoding === "string" && typeFamily(baseType) === "number";
    if (!digits && encoding !== "f64" && encoding !== "epoch-ms") continue;
    for (const value of plainData(data) as readonly (number | string | null)[]) {
      if (value !== null && !Number.isFinite(Number(value))) return false;
    }
  }
  return true;
}

/**
 * The result `encodeResult` made; null for an encoding this release does
 * not read, and for a result that holds a number no result may.
 */
export async function decodeResult(bytes: Buffer): Promise<CachedResult | null> {
  if (bytes[0] !== ENCODING && bytes[0] !== PACKED) return null;
  const raw = await inflate(bytes.subarray(1));
  const value = deserialize(raw) as Partial<CachedResult> | null;
  if (
    value === null ||
    typeof value !== "object" ||
    typeof value.durationMs !== "number" ||
    typeof value.computedAt !== "number" ||
    (value.asOf !== undefined && typeof value.asOf !== "number") ||
    typeof value.collected !== "object" ||
    value.collected === null ||
    !Array.isArray(value.collected.columns) ||
    !numbersAreFinite(value.collected.columns)
  ) {
    return null;
  }
  return value as CachedResult;
}

/**
 * How many results are encoded or decoded at once, by their size as sent:
 * at most `budget` bytes together, and one larger than that alone. Each
 * holds memory beyond its result while it is encoded or decoded (the
 * serialization, its compression, the sealed copy), which the server's
 * result budget does not count; this bounds it to what one result at the
 * limit costs.
 */
class CodecGate {
  readonly #budget: number;
  #used = 0;
  #queue: { bytes: number; go: () => void }[] = [];

  constructor(budget: number) {
    this.#budget = budget;
  }

  /** Runs `work` once `bytes` fit, in order of arrival. */
  async run<T>(bytes: number, work: () => Promise<T>): Promise<T> {
    const wanted = Math.min(Math.max(0, bytes), this.#budget);
    if (this.#queue.length > 0 || this.#used + wanted > this.#budget) {
      await new Promise<void>((go) => this.#queue.push({ bytes: wanted, go }));
    } else {
      this.#used += wanted;
    }
    try {
      return await work();
    } finally {
      this.#used -= wanted;
      this.#admit();
    }
  }

  #admit(): void {
    while (this.#queue.length > 0) {
      const next = this.#queue[0] as { bytes: number; go: () => void };
      if (this.#used + next.bytes > this.#budget) return;
      this.#queue.shift();
      this.#used += next.bytes;
      next.go();
    }
  }
}

/** Sealed for its entry alone, by id and key: bytes moved to another entry or key do not open. */
const binding = (id: string, storedKey: string) => ({
  entity: "stored-result",
  id,
  field: storedKey,
});

type EntryRow = {
  id: string;
  kind: StoredEntry["kind"];
  datasourceId: string;
  metadataGeneration: number;
  computedAt: Date;
  /** Milliseconds of its life left, by the database's clock. */
  leftMs: number;
  resultBytes: number;
};

const entryColumns = {
  id: storedResults.id,
  kind: storedResults.kind,
  datasourceId: storedResults.datasourceId,
  metadataGeneration: storedResults.metadataGeneration,
  computedAt: storedResults.computedAt,
  leftMs: sql<number>`(extract(epoch from (${storedResults.expiresAt} - now())) * 1000)::float8`,
  resultBytes: storedResults.resultBytes,
};

export class DatabaseResultStore implements ResultStore {
  readonly shared = true;
  readonly memoryBytes = 0;
  readonly #db: Database;
  readonly #secrets: SecretBox;
  readonly #logger: Logger;
  readonly #clock: Clock;
  readonly #maxBytes: number;
  readonly #codec: CodecGate;
  #tidyTimer: NodeJS.Timeout | null = null;
  #tidying: Promise<void> | null = null;
  #lastTidy = Number.NEGATIVE_INFINITY;
  /** Bytes this server stored since its last tidy began. */
  #writtenSinceTidy = 0;
  #stopped = false;

  /**
   * `maxBytes`: bytes stored (sealed and compressed) at most, every server's
   * cached entries together. `codecBytes`: bytes of results (as sent)
   * encoded or decoded at once. What is left of an entry's life is counted
   * on `clock` once read.
   */
  constructor(deps: {
    db: Database;
    secrets: SecretBox;
    logger: Logger;
    clock: Clock;
    maxBytes: number;
    codecBytes: number;
  }) {
    this.#db = deps.db;
    this.#secrets = deps.secrets;
    this.#logger = deps.logger;
    this.#clock = deps.clock;
    this.#maxBytes = deps.maxBytes;
    this.#codec = new CodecGate(deps.codecBytes);
  }

  /** The key as stored: a keyed digest, the same on every server. */
  storedKey(key: string): string {
    return this.#secrets.digest("result", key);
  }

  #entryOf(row: EntryRow, key: string): StoredEntry {
    return {
      id: row.id,
      key,
      kind: row.kind,
      datasourceId: row.datasourceId,
      metadataGeneration: row.metadataGeneration,
      computedAt: row.computedAt.getTime(),
      expiresAt: this.#clock.now().getTime() + Math.max(0, Number(row.leftMs)),
      resultBytes: row.resultBytes,
      inMemory: false,
    };
  }

  /**
   * The cached entry for `key` that has not expired by the database's clock;
   * `now` is not used. Finding it is its use: a server that has its rows in
   * memory reads no more than this.
   */
  async find(key: string, _now?: number): Promise<StoredEntry | null> {
    const [row] = await this.#db
      .select({
        ...entryColumns,
        idle: sql<boolean>`${storedResults.usedAt} < now() - make_interval(secs => ${USED_EVERY_MS / 1000})`,
      })
      .from(storedResults)
      .where(
        and(
          eq(storedResults.key, this.storedKey(key)),
          eq(storedResults.kind, "cache"),
          sql`${storedResults.expiresAt} > now()`,
        ),
      );
    if (!row) return null;
    // Before the update: what is left of its life counts from when it was read.
    const entry = this.#entryOf(row, key);
    if (row.idle) {
      // Its use only says what goes first: unwritten, what was found is still the entry.
      try {
        await this.#db
          .update(storedResults)
          .set({ usedAt: sql`now()` })
          .where(eq(storedResults.id, row.id));
      } catch (error) {
        this.#logger.warn("The use of a stored result could not be recorded.", {
          entryId: entry.id,
          error,
        });
      }
    }
    return entry;
  }

  async handed(id: string, key: string): Promise<StoredEntry | null> {
    const [row] = await this.#db
      .select(entryColumns)
      .from(storedResults)
      .where(and(eq(storedResults.id, id), eq(storedResults.key, this.storedKey(key))));
    return row ? this.#entryOf(row, key) : null;
  }

  async read(entry: StoredEntry): Promise<CachedResult | null> {
    try {
      // Fetching, opening, and decoding all hold copies of the result: one gate for all three.
      const result = await this.#codec.run(entry.resultBytes, () => this.#open(entry));
      if (result === null) {
        await this.#db.delete(storedResults).where(eq(storedResults.id, entry.id));
        return null;
      }
      return result;
    } catch (error) {
      this.#logger.warn("A stored result could not be read; the query runs instead.", {
        entryId: entry.id,
        error,
      });
      return null;
    }
  }

  /** An entry's result; null when its chunks are gone, its seal does not open here, or it is not one (`decodeResult`). */
  async #open(entry: StoredEntry): Promise<CachedResult | null> {
    const chunks = await this.#db
      .select({ data: storedResultChunks.data })
      .from(storedResultChunks)
      .where(eq(storedResultChunks.resultId, entry.id))
      .orderBy(asc(storedResultChunks.seq));
    if (chunks.length === 0) return null;
    const sealed = Buffer.concat(chunks.map((chunk) => chunk.data));
    let opened: Buffer;
    try {
      opened = this.#secrets.openBytes(sealed, binding(entry.id, this.storedKey(entry.key)));
    } catch {
      // Sealed for another entry or key, or with another key of the installation.
      return null;
    }
    return decodeResult(opened);
  }

  async write(
    key: string,
    result: CachedResult,
    meta: EntryMeta,
    claim?: ClaimedWrite,
  ): Promise<StoredEntry | null> {
    const id = newId();
    const storedKey = this.storedKey(key);
    let written: StoredEntry | null = null;
    try {
      const sealed = await this.#codec.run(result.collected.bytes, async () =>
        this.#secrets.sealBytes(await encodeResult(result), binding(id, storedKey)),
      );
      // A result waiters need is handed over however large; one only cached keeps within a quarter.
      if (meta.kind === "cache" && sealed.length > this.#maxBytes / 4) {
        await this.#dropOlder(storedKey, result, claim);
        return null;
      }
      const chunks: { resultId: string; seq: number; data: Buffer }[] = [];
      for (let at = 0, seq = 0; at < sealed.length; at += CHUNK_BYTES, seq++) {
        chunks.push({ resultId: id, seq, data: sealed.subarray(at, at + CHUNK_BYTES) });
      }
      // How long ago it was computed, on this server's clock: the database counts its life from then.
      const ageSeconds = Math.max(0, this.#clock.now().getTime() - result.computedAt) / 1000;
      const leftMs = await transaction(this.#db, async (tx) => {
        // Only while its claim holds: a runner whose claim was taken over stores nothing.
        if (claim && !(await claim.holds(tx))) throw new ClaimLost();
        if (meta.kind === "cache") {
          // The source's row before its entries, as a change of its lifetime takes them: taken
          // the other way round, the two would wait for each other.
          await tx.execute(
            sql`select 1 from ${dataSources} where ${dataSources.id} = ${meta.datasourceId} for key share`,
          );
          await this.#dropCached(tx, storedKey);
        }
        const inserted = await this.#insert(tx, {
          id,
          storedKey,
          meta,
          resultBytes: result.collected.bytes,
          storedBytes: sealed.length,
          chunks: chunks.length,
          computedAt: new Date(result.computedAt),
          ageSeconds,
        });
        // The source no longer caches, or its connection or metadata moved on.
        if (inserted === null) return null;
        for (const chunk of chunks) await tx.insert(storedResultChunks).values(chunk);
        await claim?.done(tx, id);
        return inserted;
      });
      if (leftMs !== null) {
        this.#writtenSinceTidy += sealed.length;
        await claim?.committed();
        written = {
          id,
          key,
          datasourceId: meta.datasourceId,
          metadataGeneration: meta.metadataGeneration,
          computedAt: result.computedAt,
          expiresAt: this.#clock.now().getTime() + Math.max(0, leftMs),
          resultBytes: result.collected.bytes,
          kind: meta.kind,
          inMemory: false,
        };
      }
    } catch (error) {
      if (error instanceof ClaimLost) throw error;
      this.#logger.warn("A result could not be stored for other servers.", {
        datasourceId: meta.datasourceId,
        error,
      });
      // Where the database takes nothing at all, the older one goes with its lifetime.
      if (meta.kind === "cache") await this.#dropOlder(storedKey, result, claim).catch(() => {});
      return null;
    }
    this.#scheduleTidy();
    return written;
  }

  /**
   * Drops the cached result that `result`, which is not kept, would have
   * replaced: only while its claim holds, else that of the run that took it
   * over would go. Without a claim, none computed after it.
   */
  async #dropOlder(storedKey: string, result: CachedResult, claim?: ClaimedWrite): Promise<void> {
    await transaction(this.#db, async (tx) => {
      if (claim && !(await claim.holds(tx))) throw new ClaimLost();
      await this.#dropCached(tx, storedKey, claim ? undefined : new Date(result.computedAt));
    });
  }

  /** Drops a statement's cached result, where it was computed by `until` when that is given. */
  async #dropCached(on: Executor, storedKey: string, until?: Date): Promise<void> {
    await on
      .delete(storedResults)
      .where(
        and(
          eq(storedResults.key, storedKey),
          eq(storedResults.kind, "cache"),
          until && lte(storedResults.computedAt, until),
        ),
      );
  }

  /**
   * Inserts an entry's row; returns what is left of its life in
   * milliseconds, or null when nothing was inserted. A cached entry lives
   * its source's cache lifetime as the database holds it now (times its
   * spread, from when it was computed), and is kept only while the source
   * caches and its connection settings and metadata are those the result
   * was computed with; a handed-over one lives `HANDOVER_MS`.
   */
  async #insert(
    tx: Executor,
    entry: {
      id: string;
      storedKey: string;
      meta: EntryMeta;
      resultBytes: number;
      storedBytes: number;
      chunks: number;
      computedAt: Date;
      ageSeconds: number;
    },
  ): Promise<number | null> {
    const { meta } = entry;
    const lifetime =
      meta.lifetime === undefined ? dataSources.cacheTtlSeconds : sql`${meta.lifetime}::int`;
    const values = sql`${entry.id}::uuid, ${entry.storedKey}, ${meta.kind}, ${meta.datasourceId}::uuid,
      ${meta.questionId ?? null}::uuid, ${meta.settingsVersion}::int, ${meta.metadataGeneration}::int, ${entry.resultBytes}::bigint,
      ${entry.storedBytes}::bigint, ${entry.chunks}::int, ${entry.computedAt.toISOString()}::timestamptz`;
    const columns = sql`(id, key, kind, datasource_id, question_id, settings_version, metadata_generation,
      result_bytes, stored_bytes, chunks, computed_at, expires_at, used_at)`;
    const left = sql`(extract(epoch from (expires_at - now())) * 1000)::float8 as left_ms`;
    const result =
      meta.kind === "handover"
        ? await tx.execute(sql`insert into ${storedResults} ${columns}
            values (${values}, now() + make_interval(secs => ${HANDOVER_MS / 1000}), now())
            returning ${left}`)
        : await tx.execute(sql`insert into ${storedResults} ${columns}
            select ${values},
              now() - make_interval(secs => ${entry.ageSeconds})
                + make_interval(secs => ${lifetime} * ${meta.spread}::float8),
              now()
            from ${dataSources}
            where ${dataSources.id} = ${meta.datasourceId}
              and ${dataSources.settingsVersion} = ${meta.settingsVersion}
              and ${dataSources.metadataGeneration} = ${meta.metadataGeneration}
              and ${lifetime} > 0
              and (${meta.questionId ?? null}::uuid is null or exists (
                select 1 from questions where id = ${meta.questionId ?? null}::uuid))
            -- A change of the source's lifetime (made holding its row for update) waits for
            -- this write, whose entry it then removes, or this write waits for it, and reads it.
            for key share
            returning ${left}`);
    const [row] = rowsOf(result);
    return row === undefined ? null : Number(row.left_ms);
  }

  /**
   * Tidies soon, in the background: at once if it has not for
   * `TIDY_EVERY_MS` or has written a quarter of `maxBytes` since, else then.
   */
  #scheduleTidy(): void {
    if (this.#tidying !== null || this.#stopped) return;
    const wait =
      this.#writtenSinceTidy >= this.#maxBytes / 4
        ? 0
        : Math.max(0, this.#lastTidy + TIDY_EVERY_MS - performance.now());
    if (this.#tidyTimer !== null) {
      if (wait > 0) return;
      clearTimeout(this.#tidyTimer);
    }
    this.#tidyTimer = setTimeout(() => {
      this.#tidyTimer = null;
      this.#lastTidy = performance.now();
      this.#writtenSinceTidy = 0;
      this.#tidying = tidyStoredResults(this.#db, this.#maxBytes)
        .catch((error: unknown) => {
          this.#logger.warn("Tidying the stored results failed; the next write tries again.", {
            error,
          });
        })
        .finally(() => {
          this.#tidying = null;
          // What was written while it ran may be due at once.
          if (this.#writtenSinceTidy > 0) this.#scheduleTidy();
        });
    }, wait);
    this.#tidyTimer.unref();
  }

  async forget(datasourceId: string): Promise<void> {
    await this.#db.delete(storedResults).where(eq(storedResults.datasourceId, datasourceId));
  }

  async keptFor(questionIds: readonly string[], _now: number, executor: Executor): Promise<number> {
    const [row] = await executor
      .select({ kept: sql<number>`count(*)::int` })
      .from(storedResults)
      .where(
        and(
          inIds(storedResults.questionId, questionIds),
          eq(storedResults.kind, "cache"),
          sql`${storedResults.expiresAt} > now()`,
        ),
      );
    return Number(row?.kept ?? 0);
  }

  forgotten(): number {
    return 0;
  }

  /** Nothing to do: an entry's row goes with its question's (`stored_results.question_id`). */
  forgetQuestions(): void {}

  async stop(): Promise<void> {
    this.#stopped = true;
    if (this.#tidyTimer !== null) clearTimeout(this.#tidyTimer);
    await this.#tidying;
  }
}

/**
 * Removes stored results that expired, cached entries of an older
 * connection or metadata of their source than the source has now, and,
 * past `maxBytes` (as stored), the least recently used cached entries,
 * every time compared by the database's clock. A handed-over result is
 * never evicted for the bound: it is kept for its waiters until it expires.
 * Run by each server after writes (at most every `TIDY_EVERY_MS`) and by
 * the hourly prune. Costs a sum over the table, and reads only as many of
 * the oldest entries as it removes.
 */
export async function tidyStoredResults(db: Database, maxBytes: number): Promise<void> {
  await db.delete(storedResults).where(sql`${storedResults.expiresAt} < now()`);
  await db.execute(sql`
    delete from ${storedResults} using ${dataSources}
    where ${storedResults.datasourceId} = ${dataSources.id}
      and ${storedResults.kind} = 'cache'
      and (${storedResults.settingsVersion} < ${dataSources.settingsVersion}
        or ${storedResults.metadataGeneration} < ${dataSources.metadataGeneration})`);
  const [total] = rowsOf(
    await db.execute(
      sql`select coalesce(sum(${storedResults.storedBytes}), 0)::float8 as bytes from ${storedResults} where ${storedResults.kind} = 'cache'`,
    ),
  );
  let excess = Number(total?.bytes ?? 0) - maxBytes;
  while (excess > 0) {
    const oldest = await db
      .select({ id: storedResults.id, bytes: storedResults.storedBytes })
      .from(storedResults)
      .where(eq(storedResults.kind, "cache"))
      .orderBy(asc(storedResults.usedAt), asc(storedResults.id))
      .limit(EVICT_BATCH);
    if (oldest.length === 0) return;
    const removed: string[] = [];
    for (const row of oldest) {
      if (excess <= 0) break;
      removed.push(row.id);
      excess -= row.bytes;
    }
    await db.delete(storedResults).where(inArray(storedResults.id, removed));
  }
}

/**
 * The shared store with a tier in this server's memory in front of it, for
 * results up to the memory tier's largest entry. A result found in memory
 * is served only while the shared store still holds the same entry (one
 * read of its row), so a result replaced on another server (a refresh) is
 * not served from an old copy. How long it has left is then the database's
 * word too: the copy's own expiry was set by this server's clock, read some
 * time after the database set the entry's. When the database cannot be
 * asked, the copy in memory is served until that.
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
      shared = await this.#database.find(key);
    } catch {
      return local?.entry ?? null;
    }
    if (local && shared && local.entry.id === shared.id) {
      return { ...local.entry, expiresAt: shared.expiresAt };
    }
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
      this.#memory.keep(key, result, { ...stored, questionId: meta.questionId });
    } else if (meta.kind === "cache") {
      this.#memory.delete(key);
    }
    return stored;
  }

  handed(id: string, key: string): Promise<StoredEntry | null> {
    return this.#database.handed(id, key);
  }

  async forget(datasourceId: string, gone?: boolean): Promise<void> {
    await this.#memory.forget(datasourceId, gone);
    await this.#database.forget(datasourceId);
  }

  /** What it holds in memory are copies of what the database keeps. */
  keptFor(questionIds: readonly string[], now: number, executor: Executor): Promise<number> {
    return this.#database.keptFor(questionIds, now, executor);
  }

  forgotten(): number {
    return 0;
  }

  forgetQuestions(ids: readonly string[]): void {
    this.#memory.forgetQuestions(ids);
  }

  stop(): Promise<void> {
    return this.#database.stop();
  }
}
