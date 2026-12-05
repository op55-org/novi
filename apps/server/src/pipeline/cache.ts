import { createHash } from "node:crypto";
import type { Collected, RunRead } from "@novi/connectors";
import type { ColumnDecoding } from "@novi/core";

/**
 * Results kept in memory for data sources that allow it (a cache lifetime
 * set on the source), bounded by bytes, oldest use evicted first.
 *
 * An entry is found by its statement exactly as the data source would
 * receive it, so it holds rows only for people who would get the same rows:
 *
 * - the data source, the version of its connection settings, and the
 *   generation of its metadata (raised by any sync or edit that changes its
 *   tables or fields, and kept in the database, so every server sees it:
 *   a cached `SELECT *` is not served after its table changed);
 * - the statement's text and its bound values, which include each row
 *   policy as applied (user attributes become bound values);
 * - the policies as applied, again, so the key says what it covers even
 *   for a statement that would read them some other way;
 * - the report and source time zones and the week start;
 * - how the rows are read: the row and byte limits and each column's decoding.
 *
 * Two people whose effective statements are the same share an entry; two
 * whose attributes differ never do. Authorization always happens before a
 * lookup, so a change of access applies at once. The cache is this server's;
 * replicas keep their own.
 */

/** What a cache entry is found by. */
export interface CacheKeyParts {
  datasourceId: string;
  settingsVersion: number;
  metadataGeneration: number;
  text: string;
  params: readonly unknown[];
  /** Each table's row policy as applied, by table. */
  policies: Readonly<Record<string, unknown>>;
  reportTimeZone: string;
  sourceTimeZone: string;
  weekStart: number;
  maxRows: number;
  maxBytes: number;
  decodings: readonly ColumnDecoding[] | null;
}

/** The key for these parts: a digest, so entries hold no statement text or values as keys. */
export function cacheKey(parts: CacheKeyParts): string {
  const json = JSON.stringify(parts, (_key, value: unknown) =>
    typeof value === "bigint" ? `${value}n` : value,
  );
  return createHash("sha256").update(json).digest("hex");
}

/** A result as cached: the collected rows, how long the data source took, and when. */
export interface CachedResult {
  collected: Collected;
  /** What the statement read in the engine, by the engine's account; null where it does not say. */
  read: RunRead | null;
  durationMs: number;
  /** Epoch milliseconds. */
  computedAt: number;
}

interface Entry extends CachedResult {
  expiresAt: number;
  bytes: number;
}

export class ResultCache {
  readonly #maxBytes: number;
  readonly #entries = new Map<string, Entry>();
  #bytes = 0;

  constructor(maxBytes: number) {
    this.#maxBytes = maxBytes;
  }

  /** The bytes held, about. */
  get bytes(): number {
    return this.#bytes;
  }

  /** The entry for `key` if it has not expired at `now`. */
  get(key: string, now: number): CachedResult | undefined {
    const entry = this.#entries.get(key);
    if (!entry) return undefined;
    this.#entries.delete(key);
    if (entry.expiresAt <= now) {
      this.#bytes -= entry.bytes;
      return undefined;
    }
    // Most recently used last.
    this.#entries.set(key, entry);
    return entry;
  }

  /** Keeps a result until `expiresAt`. One larger than a quarter of the cache is not kept. */
  set(key: string, result: CachedResult, expiresAt: number): void {
    const bytes = resultBytes(result.collected) + key.length + 256;
    if (bytes > this.#maxBytes / 4) return;
    const prior = this.#entries.get(key);
    if (prior) {
      this.#entries.delete(key);
      this.#bytes -= prior.bytes;
    }
    this.#entries.set(key, { ...result, expiresAt, bytes });
    this.#bytes += bytes;
    for (const [oldest, entry] of this.#entries) {
      if (this.#bytes <= this.#maxBytes) break;
      this.#entries.delete(oldest);
      this.#bytes -= entry.bytes;
    }
  }

  clear(): void {
    this.#entries.clear();
    this.#bytes = 0;
  }
}

/** About how many bytes a collected result takes in memory. */
function resultBytes(collected: Collected): number {
  let bytes = 0;
  for (const column of collected.columns) {
    const data = column.data;
    if (Array.isArray(data)) {
      for (const value of data) bytes += typeof value === "string" ? 2 * value.length + 16 : 8;
    } else {
      bytes += 4 * data.codes.length;
      for (const word of data.dictionary) bytes += 2 * word.length + 16;
    }
  }
  return bytes;
}
