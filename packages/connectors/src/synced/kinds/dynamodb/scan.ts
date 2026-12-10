import {
  type DynamoDBClient,
  ScanCommand,
  type ScanCommandOutput,
  type AttributeValue as SdkValue,
} from "@aws-sdk/client-dynamodb";
import { type Json, NoviError } from "@novi/core";
import type { PullBatch, PullEnd } from "../../types.ts";
import { awsError } from "./aws.ts";
import type { Item, ItemColumns } from "./items.ts";

/**
 * Reading a DynamoDB table whole: a parallel `Scan`, eventually consistent
 * (half the cost of a consistent one), under a ceiling of read units a
 * second, a page at a time.
 *
 * - **Segments.** The table is read in `segments` parts at once, each a
 *   page after another, its next page asked for while the last is written.
 *   What the sync holds at once is a page per segment and the one being
 *   written.
 * - **The ceiling.** Each page is paid for before it is asked for, at what
 *   a page is expected to cost, and settled when DynamoDB says what it
 *   cost (`ConsumedCapacity`): a page waits while more has been spent than
 *   the ceiling allows by now. So the table's reads average at most the
 *   ceiling, and no page is more than about a second of it.
 * - **Where it goes on from.** Each batch's `resume` holds every segment's
 *   next key (`LastEvaluatedKey`) as written so far, so a sync that stopped,
 *   or that DynamoDB asked to wait, goes on from each segment's last page
 *   written. A page read but not written is read again.
 * - **Bounded by what was asked.** A page of more items than its `Limit`
 *   is DynamoDB's failure, and stops the sync.
 */

/** Where a scan stands: each segment's next key (base64 of its JSON), null to begin, or done. */
interface ScanPlace {
  version: 1;
  segments: { next: string | null; done: boolean }[];
}

/** The most segments a table is read in at once. */
export const MAX_SEGMENTS = 8;
/** The most items Novi asks for in one page. */
export const MAX_PAGE_ITEMS = 5_000;
/** The fewest items Novi asks for in one page. */
const MIN_PAGE_ITEMS = 10;
/** Bytes an eventually consistent read unit reads in a scan. */
export const BYTES_PER_UNIT = 8 * 1024;

/** How a table is read: in how many segments, pages of how many items, at what ceiling. */
export interface ScanPlan {
  segments: number;
  pageItems: number;
  /** Read units a second, at most, averaged. */
  ceiling: number;
}

/**
 * How to read a table of `bytes` in `items` at `ceiling` read units a
 * second: pages of about a second of the ceiling, and as many segments as
 * the ceiling can keep busy (one segment reads a page every few tenths of
 * a second), never more than a segment for each 16 MB of the table.
 */
export function planScan(ceiling: number, items: number, bytes: number): ScanPlan {
  const itemBytes = items > 0 && bytes > 0 ? bytes / items : 1024;
  const pageItems = Math.round(
    Math.min(MAX_PAGE_ITEMS, Math.max(MIN_PAGE_ITEMS, (ceiling * BYTES_PER_UNIT) / itemBytes)),
  );
  const segments = Math.max(
    1,
    Math.min(MAX_SEGMENTS, Math.ceil(ceiling / 500), Math.ceil(bytes / (16 * 1024 * 1024))),
  );
  return { segments, pageItems, ceiling };
}

/** Waits `ms`, ending early with the signal's reason when it aborts. */
function sleepFor(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/** Read units spent beyond what the ceiling allows by now: a page waits while there are any. */
class ReadCeiling {
  readonly #perSecond: number;
  readonly #now: () => number;
  readonly #sleep: (ms: number, signal: AbortSignal) => Promise<void>;
  #owed = 0;
  #at: number;

  constructor(
    perSecond: number,
    now: () => number,
    sleep: (ms: number, signal: AbortSignal) => Promise<void>,
  ) {
    this.#perSecond = perSecond;
    this.#now = now;
    this.#sleep = sleep;
    this.#at = now();
  }

  #settle(): void {
    const now = this.#now();
    this.#owed = Math.max(0, this.#owed - ((now - this.#at) / 1000) * this.#perSecond);
    this.#at = now;
  }

  /** Waits until nothing is owed, then books `expected` units. */
  async take(expected: number, signal: AbortSignal): Promise<void> {
    for (;;) {
      this.#settle();
      if (this.#owed <= 0) break;
      await this.#sleep(Math.ceil((this.#owed / this.#perSecond) * 1000), signal);
    }
    this.#owed += expected;
  }

  /** Settles a page's booking with what it cost. */
  spent(expected: number, actual: number): void {
    this.#settle();
    this.#owed = Math.max(0, this.#owed + actual - expected);
  }
}

/** A key as the place keeps it: base64 of its JSON, so no character of a key reaches the database. */
const keyText = (key: Record<string, unknown>) =>
  Buffer.from(
    JSON.stringify(key, (_, value: unknown) =>
      value instanceof Uint8Array ? { $bytes: Buffer.from(value).toString("base64") } : value,
    ),
  ).toString("base64");

const keyOf = (text: string): Item =>
  JSON.parse(Buffer.from(text, "base64").toString("utf8"), (_, value: unknown) =>
    typeof value === "object" &&
    value !== null &&
    "$bytes" in value &&
    typeof (value as { $bytes: unknown }).$bytes === "string"
      ? new Uint8Array(Buffer.from((value as { $bytes: string }).$bytes, "base64"))
      : value,
  ) as Item;

/**
 * A place given back, if it is one this scan can go on from; null to begin
 * again. A place of another number of segments than the plan's is gone on
 * with as it is: a segment's keys belong to the number it was read with.
 */
function readPlace(given: Json | null): ScanPlace | null {
  if (typeof given !== "object" || given === null || Array.isArray(given)) return null;
  const place = given as Partial<ScanPlace>;
  if (place.version !== 1 || !Array.isArray(place.segments)) return null;
  if (place.segments.length < 1 || place.segments.length > MAX_SEGMENTS) return null;
  const ok = place.segments.every(
    (each) =>
      typeof each === "object" &&
      each !== null &&
      typeof each.done === "boolean" &&
      (each.next === null || typeof each.next === "string"),
  );
  return ok ? (place as ScanPlace) : null;
}

export interface ScanOptions {
  client: DynamoDBClient;
  table: string;
  region: string;
  plan: ScanPlan;
  columns: ItemColumns;
  /** Where the pull stopped (`PullRequest.resume`); null to begin. */
  resume: Json | null;
  signal: AbortSignal;
  /** Told of the read units each page cost, for the sync's record and tests. */
  onPage?: ((page: { segment: number; items: number; units: number }) => void) | undefined;
  now?: (() => number) | undefined;
  sleep?: ((ms: number, signal: AbortSignal) => Promise<void>) | undefined;
}

/** A page DynamoDB answered for one segment. */
interface Page {
  segment: number;
  items: Item[];
  next: Item | undefined;
  units: number;
}

/** The batches of a whole table's scan, then its end (no mark: every pull reads in full). */
export async function* scanTable(options: ScanOptions): AsyncGenerator<PullBatch, PullEnd> {
  const { client, table, plan, columns } = options;
  const now = options.now ?? Date.now;
  const place: ScanPlace = readPlace(options.resume) ?? {
    version: 1,
    segments: Array.from({ length: plan.segments }, () => ({ next: null, done: false })),
  };
  const total = place.segments.length;
  const ceiling = new ReadCeiling(plan.ceiling, now, options.sleep ?? sleepFor);
  // What a page is expected to cost before it is asked for: at most a second of the ceiling.
  const expected = Math.max(0.5, Math.min(plan.ceiling, 128));
  const stop = new AbortController();
  const onAbort = () => stop.abort(options.signal.reason);
  options.signal.addEventListener("abort", onAbort, { once: true });

  const ask = async (segment: number, from: string | null): Promise<Page> => {
    await ceiling.take(expected, stop.signal);
    let answer: ScanCommandOutput;
    try {
      answer = await client.send(
        new ScanCommand({
          TableName: table,
          ConsistentRead: false,
          ReturnConsumedCapacity: "TOTAL",
          Limit: plan.pageItems,
          ...(total > 1 ? { Segment: segment, TotalSegments: total } : {}),
          ...(from === null ? {} : { ExclusiveStartKey: keyOf(from) as Record<string, SdkValue> }),
        }),
        { abortSignal: stop.signal },
      );
    } catch (error) {
      ceiling.spent(expected, 0);
      throw awsError(error, { region: options.region, action: "scan", table });
    }
    const items = (answer.Items ?? []) as Item[];
    if (items.length > plan.pageItems) {
      throw new NoviError(
        "datasource-unavailable",
        `DynamoDB sent ${items.length.toLocaleString("en-US")} items of ${table} in one page, more than the ${plan.pageItems.toLocaleString("en-US")} Novi asked for, so the sync stopped.`,
      );
    }
    const units = answer.ConsumedCapacity?.CapacityUnits ?? expected;
    ceiling.spent(expected, units);
    options.onPage?.({ segment, items: items.length, units });
    return { segment, items, next: answer.LastEvaluatedKey as Item | undefined, units };
  };

  const pending = new Map<number, Promise<Page>>();
  const start = (segment: number) => {
    const at = place.segments[segment];
    if (at === undefined || at.done) return;
    const page = ask(segment, at.next);
    // A page nobody waits for any more (the pull stopped) fails quietly.
    page.catch(() => undefined);
    pending.set(segment, page);
  };
  try {
    for (let segment = 0; segment < total; segment++) start(segment);
    while (pending.size > 0) {
      const page = await Promise.race(pending.values());
      pending.delete(page.segment);
      const at = place.segments[page.segment] as ScanPlace["segments"][number];
      const next = page.next === undefined ? null : keyText(page.next);
      if (at.next !== null && next === at.next) {
        throw new NoviError(
          "datasource-unavailable",
          `DynamoDB led the scan of ${table} back to the page it was on, so the sync stopped.`,
        );
      }
      place.segments[page.segment] = { next, done: next === null };
      // The segment's next page is asked for while this one is written.
      start(page.segment);
      const { rows, columns: found } = columns.read(page.items);
      yield {
        rows,
        ...(found.length > 0 ? { columns: found } : {}),
        resume: structuredClone(place) as unknown as Json,
      };
    }
    return { mark: null };
  } finally {
    options.signal.removeEventListener("abort", onAbort);
    stop.abort(new NoviError("query-cancelled", "The scan was stopped."));
  }
}
