import { type FormValue, type Json, NoviError } from "@novi/core";
import {
  type Pull,
  type PullBatch,
  type PullEnd,
  type PullRequest,
  type Replaces,
  type SyncedColumn,
  type SyncedKind,
  type SyncedRow,
  type SyncedTable,
  throttled,
} from "../../src/index.ts";

/**
 * A synced source made for the tests: a service held in memory, whose
 * tables are read in the three ways the contract allows.
 *
 * | `mode` | A pull |
 * | --- | --- |
 * | `changes` | In full without a mark; then the rows changed and deleted since the mark's version. |
 * | `sweep` | As `changes`, but it never says what was deleted: it lists every key it has instead. |
 * | `full` | Always in full, finding columns as rows bring them (an open table, as DynamoDB's items). |
 * | `from` | The rows whose `fromColumn` is at or after the last value read, replacing that slice. |
 *
 * It pages by `pageSize`, counts its pulls and pages, and can be told to
 * ask Novi to wait, or to fail, on a coming page.
 */

export interface FeedTable {
  declaration: SyncedTable;
  mode: "changes" | "sweep" | "full" | "from";
  fromColumn?: string;
  /** Rows by key. */
  rows: Map<string, SyncedRow>;
  /** When each key last changed (and whether it was deleted), by the feed's version. */
  changed: Map<string, { version: number; deleted: boolean }>;
}

export class Feed {
  version = 0;
  readonly tables = new Map<string, FeedTable>();
  pageSize = 2;
  /** Pages sent, over every pull. */
  pages = 0;
  /** Pulls begun, by table. */
  readonly pulls = new Map<string, number>();
  /** Before the page with this number (counting from 1 over every pull), ask Novi to wait this many seconds. */
  throttleAt: { page: number; seconds: number } | null = null;
  /** Before the page with this number, fail with this error. */
  failAt: { page: number; error: Error } | null = null;

  declare(table: SyncedTable, mode: FeedTable["mode"] = "changes", fromColumn?: string): void {
    const existing = this.tables.get(table.name);
    this.tables.set(table.name, {
      declaration: table,
      mode,
      ...(fromColumn ? { fromColumn } : {}),
      rows: existing?.rows ?? new Map(),
      changed: existing?.changed ?? new Map(),
    });
  }

  #table(name: string): FeedTable {
    const table = this.tables.get(name);
    if (!table) throw new Error(`No feed table ${name}`);
    return table;
  }

  keyOf(name: string, row: SyncedRow): string {
    return JSON.stringify(
      this.#table(name).declaration.key.map((column) => String(row[column] ?? "")),
    );
  }

  put(name: string, ...rows: SyncedRow[]): void {
    const table = this.#table(name);
    for (const row of rows) {
      const key = this.keyOf(name, row);
      this.version++;
      table.rows.set(key, row);
      table.changed.set(key, { version: this.version, deleted: false });
    }
  }

  remove(name: string, key: SyncedRow): void {
    const table = this.#table(name);
    const id = this.keyOf(name, key);
    this.version++;
    table.rows.delete(id);
    table.changed.set(id, { version: this.version, deleted: true });
  }

  /** The next page's turn: counts it, and waits or fails where the test asked. */
  page(): void {
    this.pages++;
    if (this.throttleAt?.page === this.pages) {
      const { seconds } = this.throttleAt;
      this.throttleAt = null;
      throw throttled(seconds, "The feed asked Novi to wait.");
    }
    if (this.failAt?.page === this.pages) {
      const { error } = this.failAt;
      this.failAt = null;
      throw error;
    }
  }
}

/** What a column of an open table is, from a value it holds. */
function columnFor(name: string, value: unknown): SyncedColumn {
  if (typeof value === "boolean") return { name, type: "boolean" };
  if (typeof value === "number")
    return { name, type: Number.isInteger(value) ? "integer" : "number" };
  if (typeof value === "object" && value !== null) return { name, type: "json" };
  return { name, type: "text" };
}

/** Pages of `rows`, from the index `resume` says, each batch saying where the next starts. */
async function* pages(
  feed: Feed,
  rows: SyncedRow[],
  start: number,
  request: PullRequest,
  extra: (slice: SyncedRow[]) => Partial<PullBatch>,
  mark: Json,
): AsyncGenerator<PullBatch, PullEnd> {
  for (let index = start; index < rows.length; index += feed.pageSize) {
    if (request.signal.aborted) throw request.signal.reason;
    feed.page();
    const slice = rows.slice(index, index + feed.pageSize);
    yield { rows: slice, ...extra(slice), resume: { index: index + slice.length, mark } };
  }
  return { mark };
}

/** The kind, over `feed`. */
export function feedKind(feed: Feed, id = "feed"): SyncedKind {
  return {
    id,
    displayName: "Feed",
    experimental: false,
    form: {
      sections: [
        {
          controls: [
            { key: "account", kind: "text", label: "Account", required: true },
            { key: "token", kind: "secret", label: "Token", required: true },
          ],
        },
      ],
    },
    limits: { defaultIntervalMinutes: 30, minIntervalMinutes: 5 },
    scope: (config: FormValue) => ({ account: config.account ?? null }),
    async connect(config) {
      return {
        async test() {
          if (config.token !== "right") {
            throw new NoviError("datasource-unavailable", "The feed refused the token.");
          }
          return { version: "Feed 1" };
        },
        async tables() {
          return [...feed.tables.values()].map((table) => table.declaration);
        },
        async pull(table, request): Promise<Pull> {
          const held = feed.tables.get(table.name);
          if (!held) throw new Error(`No feed table ${table.name}`);
          feed.pulls.set(table.name, (feed.pulls.get(table.name) ?? 0) + 1);
          const resume = request.resume as { index: number; mark: Json } | null;
          const start = resume?.index ?? 0;
          const sorted = [...held.rows.entries()].sort(([a], [b]) => (a < b ? -1 : 1));
          if (held.mode === "full") {
            const known = new Map(table.columns.map((column) => [column.name, column.type]));
            const replaces: Replaces = { kind: "table" };
            return {
              replaces,
              batches: pages(
                feed,
                sorted.map(([, row]) => row),
                start,
                request,
                (slice) => {
                  const columns: SyncedColumn[] = [];
                  for (const row of slice) {
                    for (const [name, value] of Object.entries(row)) {
                      if (value === null) continue;
                      const found = columnFor(name, value);
                      const had = known.get(name);
                      if (had === found.type) continue;
                      // A whole number column that meets a fraction holds numbers from then on.
                      const type =
                        had === undefined
                          ? found.type
                          : had === "integer" && found.type === "number"
                            ? "number"
                            : had === "number" && found.type === "integer"
                              ? null
                              : "text";
                      if (type === null) continue;
                      known.set(name, type);
                      columns.push({ name, type });
                    }
                  }
                  return columns.length > 0 ? { columns } : {};
                },
                { version: feed.version },
              ),
            };
          }
          if (held.mode === "from") {
            const column = held.fromColumn ?? "";
            const since =
              (request.resumes?.kind === "from" ? request.resumes.value : null) ??
              (request.mark as { from: string } | null)?.from ??
              "";
            const rows = sorted
              .map(([, row]) => row)
              .filter((row) => String(row[column] ?? "") >= String(since));
            const last = rows
              .map((row) => String(row[column]))
              .sort()
              .reduce((_, value) => value, String(since));
            return {
              replaces: { kind: "from", column, value: since === "" ? "0000-01-01" : since },
              batches: pages(feed, rows, start, request, () => ({}), { from: last }),
            };
          }
          const mark = request.mark as { version: number } | null;
          const since = resume?.mark ?? mark;
          const at = feed.version;
          if (since === null || request.resumes?.kind === "table") {
            return {
              replaces: { kind: "table" },
              batches: pages(
                feed,
                sorted.map(([, row]) => row),
                start,
                request,
                () => ({}),
                (resume?.mark as Json | undefined) ?? { version: at },
              ),
            };
          }
          const from = (since as { version: number }).version;
          const sweep = held.mode === "sweep";
          const changes = [...held.changed.entries()]
            .filter(([, change]) => change.version > from && !(sweep && change.deleted))
            .sort(([a], [b]) => (a < b ? -1 : 1));
          const keys = sweep ? sorted.map(([key]) => key) : [];
          const keyOf = (key: string) => {
            const values = JSON.parse(key) as string[];
            return Object.fromEntries(
              table.key.map((column, position) => [column, values[position] ?? null]),
            );
          };
          return {
            replaces: sweep ? { kind: "rows", sweep: true } : { kind: "rows" },
            batches: (async function* (): AsyncGenerator<PullBatch, PullEnd> {
              const end = {
                version: (resume?.mark as { version: number } | undefined)?.version ?? at,
              };
              for (let index = start; index < changes.length; index += feed.pageSize) {
                if (request.signal.aborted) throw request.signal.reason;
                feed.page();
                const slice = changes.slice(index, index + feed.pageSize);
                yield {
                  rows: slice
                    .filter(([, change]) => !change.deleted)
                    .map(([key]) => held.rows.get(key) as SyncedRow),
                  deletes: slice.filter(([, change]) => change.deleted).map(([key]) => keyOf(key)),
                  resume: { index: index + slice.length, mark: end },
                };
              }
              // The keys it has, after the changes, a page at a time.
              for (
                let index = Math.max(0, start - changes.length);
                index < keys.length;
                index += feed.pageSize
              ) {
                if (request.signal.aborted) throw request.signal.reason;
                feed.page();
                yield {
                  rows: [],
                  keys: keys.slice(index, index + feed.pageSize).map(keyOf),
                  resume: { index: changes.length + index + feed.pageSize, mark: end },
                };
              }
              return { mark: end };
            })(),
          };
        },
        async close() {},
      };
    },
  };
}
