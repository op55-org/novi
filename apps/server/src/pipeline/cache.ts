import { createHash, randomUUID } from "node:crypto";
import { type Collected, type Kept, packedBytes } from "@novi/connectors";
import type { ColumnDecoding } from "@novi/core";
import type { Executor } from "../db/database.ts";
import type { ClaimedWrite } from "./claims.ts";

/**
 * Results kept for data sources that allow it (a cache lifetime set on the
 * source), and the key that finds them.
 *
 * An entry is found by its statement exactly as the data source would
 * receive it, so it holds rows only for people who would get the same rows:
 *
 * - the data source, the version of its connection settings, and the
 *   generation of its metadata (raised by any sync or edit that changes its
 *   tables or fields, and kept in the database, so every server sees it:
 *   a cached `SELECT *` is not served after its table changed);
 * - the statement's text and its bound values, which include each row
 *   policy as applied (user attributes become bound values), with what
 *   each value stands for (a date and text of the same characters bind
 *   differently);
 * - the policies as applied, again, so the key says what it covers even
 *   for a statement that would read them some other way;
 * - the report and source time zones and the week start;
 * - how the rows are read: the row and byte limits, each column's decoding,
 *   and the revision of the driver's own reading (`Driver.readingRevision`).
 *
 * Two people whose effective statements are the same share an entry; two
 * whose attributes differ never do. Authorization always happens before a
 * lookup, so a change of access applies at once.
 *
 * Where entries are kept is a `ResultStore`: in this server's memory
 * (`MemoryResultStore`, embedded mode), or in the application database for
 * every server with the small ones also in each server's memory
 * (`TieredResultStore` over `DatabaseResultStore`, in `store.ts`).
 */

/** What a cache entry is found by. */
export interface CacheKeyParts {
  /** Reuse only within this sending, including a takeover. */
  sending?: string;
  datasourceId: string;
  settingsVersion: number;
  metadataGeneration: number;
  /** How the source's driver reads values (`Driver.readingRevision`). */
  reading: number;
  /** The language the statement is in (`RunRequest.kind`). */
  kind: string;
  text: string;
  params: readonly unknown[];
  /** What each value stands for, which decides how the source binds it. */
  kinds: readonly string[];
  /**
   * For a synced source: the copy it reads (a file's name, made anew for
   * each copy and never used again), and the release and engine that compute.
   */
  copy?: readonly (string | null)[] | undefined;
  /** Each table's row policy as applied, by table. */
  policies: Readonly<Record<string, unknown>>;
  reportTimeZone: string;
  sourceTimeZone: string;
  weekStart: number;
  maxRows: number;
  maxBytes: number;
  decodings: readonly ColumnDecoding[] | null;
  /** Direct SQL is projected before caching. Different approvals cannot share it. */
  confirmed?: readonly string[];
  /** SQL questions and the names, kinds and used places checked on a miss. */
  native?:
    | {
        id: string;
        columns: string[][];
        used: number[];
        positional: boolean;
        confirmed?: readonly string[] | undefined;
      }[]
    | undefined;
  /**
   * `combining` for an input of a question over several data sources,
   * whose values are kept exactly rather than collected; absent otherwise,
   * so no other run's entry is found by it.
   */
  purpose?: "combining" | undefined;
}

// Change when the same statement and inputs would be collected, kept or
// validated differently for every engine. What one engine's driver reads
// differently is its own `readingRevision`. A stale answer can survive an
// upgrade in the shared store.
const RESULT_SEMANTICS = "4";

/** The key for these parts: a digest, so entries hold no statement text or values as keys. */
export function cacheKey(parts: CacheKeyParts): string {
  const json = JSON.stringify(parts, (_key, value: unknown) =>
    typeof value === "bigint" ? `${value}n` : value,
  );
  return createHash("sha256").update(RESULT_SEMANTICS).update(json).digest("hex");
}

/** A result as cached: the collected rows, how long the data source took, and when. */
export interface CachedResult {
  /**
   * The rows as a result holds them; for an input of a question over
   * several data sources (`kept`), no columns, and its row count and bytes.
   */
  collected: Collected;
  /** For an input of a question over several data sources: its values, kept exactly. */
  kept?: Kept | undefined;
  durationMs: number;
  /** Epoch milliseconds. */
  computedAt: number;
  /**
   * For a synced source: when the copy the statement read was taken, in
   * epoch milliseconds. Absent for a database.
   */
  asOf?: number | undefined;
}

/** What a result is kept with, besides its key. */
export interface EntryMeta {
  /** Seconds it lives, where that is not its source's cache lifetime: a public page's, or a copy's (`COPY_ANSWER_SECONDS`). */
  lifetime?: number | undefined;
  datasourceId: string;
  /** The saved question whose run it is kept for: it goes when that question is deleted for good. */
  questionId?: string | undefined;
  settingsVersion: number;
  metadataGeneration: number;
  /** Epoch milliseconds: when it expires, for a store in this server's memory. */
  expiresAt: number;
  /**
   * The part of its source's cache lifetime it lives (`expirySpread`): a
   * store in the application database sets its expiry from the lifetime the
   * database holds when it is written, by the database's clock.
   */
  spread: number;
  /**
   * `cache`: served to later runs until it expires. `handover`: kept only
   * for the runs on other servers waiting for it, never served as cached.
   */
  kind: "cache" | "handover";
}

/** An entry kept, without its rows. */
export interface StoredEntry {
  /** Changes whenever the result kept for a key is replaced. */
  id: string;
  key: string;
  datasourceId: string;
  metadataGeneration: number;
  /** Epoch milliseconds. */
  computedAt: number;
  /** Epoch milliseconds. */
  expiresAt: number;
  /** Bytes of its result as sent: what holding it in memory is counted as. */
  resultBytes: number;
  /** Whether it is served to later runs, or only handed to runs that waited for it. */
  kind: EntryMeta["kind"];
  /** Whether its rows are in this server's memory, so reading them costs nothing. */
  inMemory: boolean;
}

/** Where results are kept for later runs. */
export interface ResultStore {
  /** Whether other servers read what it keeps. */
  readonly shared: boolean;
  /** The cached entry for `key` that has not expired at `now` (epoch milliseconds), without its rows. */
  find(key: string, now: number): Promise<StoredEntry | null>;
  /** An entry's rows; null when it is gone or cannot be read. */
  read(entry: StoredEntry): Promise<CachedResult | null>;
  /**
   * Keeps a result for `key`, replacing the cached one (for `kind: "cache"`).
   * Returns the entry, or null when it was not kept (too large, or the store
   * failed): the cached one is dropped then too, so that no later run is
   * answered with rows older than this one's. With `claim`, the result is
   * kept only while the claim holds, in one transaction with ending the
   * claim; when it no longer holds, nothing is kept and `ClaimLost` is
   * thrown.
   */
  write(
    key: string,
    result: CachedResult,
    meta: EntryMeta,
    claim?: ClaimedWrite,
  ): Promise<StoredEntry | null>;
  /**
   * An entry by its id, for runs that waited on another server's execution
   * of the statement whose cache key is `key`.
   */
  handed(id: string, key: string): Promise<StoredEntry | null>;
  /** Removes every entry of a data source; `gone`: the source was deleted, so no run asks for one again. */
  forget(datasourceId: string, gone?: boolean): Promise<void>;
  /**
   * How often this server's memory was told to forget a source that is
   * there. A run that read its source before the latest keeps nothing by the
   * cache lifetime it read then, which may have changed since. 0 where the
   * database says the lifetime as an entry is written.
   */
  forgotten(datasourceId: string): number;
  /**
   * How many results it keeps for these questions and would serve: not
   * expired at `now` (epoch milliseconds), or by the database's clock where
   * they are kept in the application database, which is read with `executor`.
   */
  keptFor(questionIds: readonly string[], now: number, executor: Executor): Promise<number>;
  /**
   * Drops from this server's memory what was kept for these questions, once
   * they were deleted for good. What the application database keeps goes
   * with the question itself, and no copy in memory is served without it.
   * It remembers none of them: a run that kept a result for a question
   * deleted meanwhile finds that out, and has it dropped the same way.
   */
  forgetQuestions(ids: readonly string[]): void;
  /** Ends its background work; waits for what is under way. */
  stop(): Promise<void>;
  /** Bytes it holds in this server's memory, about. */
  readonly memoryBytes: number;
}

interface MemoryEntry {
  entry: StoredEntry;
  result: CachedResult;
  bytes: number;
  questionId: string | undefined;
}

/**
 * What an entry takes beside its texts and values, in bytes: itself, its key
 * and ids, and its place in the map; and each of its columns, however few
 * its rows: its own objects, and the list of its values, made anew
 * (`remakeLists`). Measured with Node 22 on 64-bit Linux. Of a small answer they
 * are nearly all there is.
 */
export const ENTRY_BYTES = 1_100;
export const COLUMN_BYTES = 210;

/**
 * Results in this server's memory, bounded by bytes, oldest use evicted
 * first. An entry larger than `largestBytes` is not kept.
 */
export class MemoryResultStore implements ResultStore {
  readonly shared = false;
  readonly #maxBytes: number;
  readonly #largestBytes: number;
  readonly #entries = new Map<string, MemoryEntry>();
  #bytes = 0;
  /** By source, for those forgotten since this server started; one deleted leaves it. */
  readonly #forgotten = new Map<string, number>();

  /** `maxBytes`: what it holds at most; `largestBytes`: the largest entry it keeps (a quarter by default). */
  constructor(maxBytes: number, largestBytes = maxBytes / 4) {
    this.#maxBytes = maxBytes;
    this.#largestBytes = largestBytes;
  }

  get memoryBytes(): number {
    return this.#bytes;
  }

  forgotten(datasourceId: string): number {
    return this.#forgotten.get(datasourceId) ?? 0;
  }

  async find(key: string, now: number): Promise<StoredEntry | null> {
    return this.peek(key, now)?.entry ?? null;
  }

  /** The entry for `key`, with its rows, if it has not expired at `now`; marks it used. */
  peek(key: string, now: number): { entry: StoredEntry; result: CachedResult } | undefined {
    const held = this.#entries.get(key);
    if (!held) return undefined;
    this.#entries.delete(key);
    if (held.entry.expiresAt <= now) {
      this.#bytes -= held.bytes;
      return undefined;
    }
    // Most recently used last.
    this.#entries.set(key, held);
    return held;
  }

  async read(entry: StoredEntry): Promise<CachedResult | null> {
    const held = this.#entries.get(entry.key);
    return held && held.entry.id === entry.id ? held.result : null;
  }

  async write(key: string, result: CachedResult, meta: EntryMeta): Promise<StoredEntry | null> {
    if (meta.kind !== "cache") return null;
    return this.keep(key, result, { ...meta, id: randomUUID() });
  }

  /** Keeps a result under an entry id given (the shared store's, for a copy of its entry). */
  keep(
    key: string,
    result: CachedResult,
    meta: Pick<StoredEntry, "id" | "datasourceId" | "metadataGeneration" | "expiresAt"> &
      Pick<EntryMeta, "questionId">,
  ): StoredEntry | null {
    // Kept or not, it is the newer: an older one under its key is never read again.
    this.delete(key);
    const { datasourceId, metadataGeneration } = meta;
    // What it holds of a source is of one generation: no run asks for an entry of one before.
    for (const { entry } of this.#entries.values()) {
      if (entry.datasourceId !== datasourceId) continue;
      if (entry.metadataGeneration > metadataGeneration) return null;
      if (entry.metadataGeneration === metadataGeneration) break;
      this.delete(entry.key);
    }
    const bytes = ENTRY_BYTES + resultBytes(result);
    if (bytes > this.#largestBytes || this.#maxBytes <= 0) return null;
    remakeLists(result);
    const entry: StoredEntry = {
      id: meta.id,
      key,
      datasourceId,
      metadataGeneration,
      computedAt: result.computedAt,
      expiresAt: meta.expiresAt,
      resultBytes: result.collected.bytes,
      kind: "cache",
      inMemory: true,
    };
    this.#entries.set(key, { entry, result, bytes, questionId: meta.questionId });
    this.#bytes += bytes;
    for (const [oldest, held] of this.#entries) {
      if (this.#bytes <= this.#maxBytes) break;
      this.#entries.delete(oldest);
      this.#bytes -= held.bytes;
    }
    return entry;
  }

  async handed(): Promise<StoredEntry | null> {
    return null;
  }

  /** Drops the entry for `key`, if any. */
  delete(key: string): void {
    const prior = this.#entries.get(key);
    if (!prior) return;
    this.#entries.delete(key);
    this.#bytes -= prior.bytes;
  }

  #drop(which: (held: MemoryEntry) => boolean): void {
    for (const [key, held] of this.#entries) if (which(held)) this.delete(key);
  }

  async forget(datasourceId: string, gone = false): Promise<void> {
    if (gone) this.#forgotten.delete(datasourceId);
    else this.#forgotten.set(datasourceId, this.forgotten(datasourceId) + 1);
    this.#drop(({ entry }) => entry.datasourceId === datasourceId);
  }

  async keptFor(questionIds: readonly string[], now: number): Promise<number> {
    const asked = new Set(questionIds);
    let kept = 0;
    for (const { entry, questionId } of this.#entries.values()) {
      if (questionId !== undefined && asked.has(questionId) && entry.expiresAt > now) kept++;
    }
    return kept;
  }

  forgetQuestions(ids: readonly string[]): void {
    const gone = new Set(ids);
    this.#drop(({ questionId }) => questionId !== undefined && gone.has(questionId));
  }

  clear(): void {
    this.#entries.clear();
    this.#bytes = 0;
  }

  async stop(): Promise<void> {}
}

/**
 * Makes a result's lists anew, by their values: one that grew a value at a time
 * has room for more (17 places for one value), and one of numbers alone may
 * hold each as an object, as V8 makes lists where it saw others mixed, and
 * those it reads back. `map` starts from nothing each time, as measured with
 * Node 22; a copy (`slice`) is as its list was.
 */
function remakeLists(result: CachedResult): void {
  const anew = <T>(list: readonly T[]): T[] => list.map((value) => value);
  for (const column of result.kept?.columns ?? []) column.values = anew(column.values);
  for (const column of result.collected.columns) {
    const { data } = column;
    if (Array.isArray(data)) column.data = anew<unknown>(data) as typeof data;
    else if ("codes" in data && Array.isArray(data.codes)) data.codes = anew(data.codes);
  }
}

/**
 * About how many bytes a list of values takes in memory, made anew. Numbers
 * alone are held in their places, 8 bytes each. In a list with a blank or a
 * text among them, a number that is not whole within 32 bits (a fraction, a
 * time) is an object of its own, 16 bytes more.
 */
function valuesBytes(values: readonly unknown[]): number {
  let bytes = 0;
  let objects = 0;
  let mixed = false;
  for (const value of values) {
    bytes += typeof value === "string" ? 2 * value.length + 16 : 8;
    if (typeof value !== "number") mixed = true;
    else if (!Object.is(value | 0, value)) objects++;
  }
  return mixed ? bytes + 16 * objects : bytes;
}

/**
 * About how many bytes a result takes in memory. A packed column never counts
 * more than its values would by themselves (`ValuePacker` keeps them so where
 * they take less), so packing keeps no result out of the cache.
 */
function resultBytes(result: CachedResult): number {
  const kept = result.kept?.columns ?? [];
  const { columns } = result.collected;
  let bytes = 0;
  // A query written by hand names its columns at any length, and an engine may spell a type out.
  for (const { name, databaseType } of [...kept, ...columns]) {
    bytes += COLUMN_BYTES + 2 * (name.length + databaseType.length);
  }
  for (const column of kept) bytes += valuesBytes(column.values);
  for (const { data } of columns) {
    if ("parts" in data) {
      for (const { json } of data.parts) {
        bytes += typeof json === "string" ? packedBytes(json) : valuesBytes(json);
      }
    } else if ("dictionary" in data) {
      const { codes, dictionary } = data;
      bytes += "parts" in codes ? 4 * codes.rows : 8 * codes.length;
      bytes += valuesBytes(dictionary);
    } else {
      bytes += valuesBytes(data);
    }
  }
  return bytes;
}

/**
 * How long an answer read from a copy Novi holds is kept, in seconds. It is
 * the same answer for as long as the copy its key names is the one read, so
 * this ends only what nobody has replaced in a month.
 */
export const COPY_ANSWER_SECONDS = 30 * 24 * 60 * 60;

/**
 * The part of its source's cache lifetime an entry lives: the whole less a
 * random part of up to 5%, so the cards of a dashboard computed together do
 * not all expire at the same moment. Never more than the whole.
 */
export function expirySpread(random = Math.random()): number {
  return 1 - 0.05 * random;
}

/**
 * When an entry of a source with a cache lifetime of `ttlSeconds`, computed
 * at `computedAt`, expires, living `spread` of the lifetime.
 */
export function expiryOf(computedAt: number, ttlSeconds: number, spread = expirySpread()): number {
  return computedAt + Math.round(ttlSeconds * 1000 * spread);
}

/**
 * How long before it expires an entry in demand is recomputed while it is
 * still served: a tenth of the source's cache lifetime, from 1 second to 1
 * minute.
 */
export function refreshWindowMs(ttlSeconds: number): number {
  return Math.min(60_000, Math.max(1_000, ttlSeconds * 100));
}
