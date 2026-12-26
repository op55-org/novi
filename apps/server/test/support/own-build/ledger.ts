import type { SyncedKind, SyncedRow, SyncedTable } from "@novi/connectors";

/**
 * A synced source of one's own: a ledger in memory, standing for a service
 * that says which of its entries changed since a version.
 */

const ENTRIES: SyncedTable = {
  name: "entries",
  key: ["id"],
  columns: [
    { name: "id", type: "integer" },
    { name: "account", type: "text" },
    { name: "amount", type: "decimal", scale: 2 },
  ],
};

/** The entries in the order they were written: an entry's version is its place. */
export class Ledger {
  readonly #entries: SyncedRow[] = [
    { id: 1, account: "Rent", amount: "1200.00" },
    { id: 2, account: "Coffee", amount: "4.50" },
  ];

  get version(): number {
    return this.#entries.length;
  }

  /** The entries written after a version, or every one. */
  changedSince(version: number | null): SyncedRow[] {
    return this.#entries.slice(version ?? 0);
  }
}

export const ledgerKind = (ledger: Ledger): SyncedKind => ({
  id: "ledger",
  displayName: "Ledger",
  experimental: true,
  form: {
    sections: [
      {
        controls: [
          { key: "book", kind: "text", label: "Book", required: true },
          { key: "key", kind: "secret", label: "Key", required: true },
        ],
      },
    ],
  },
  limits: { defaultIntervalMinutes: 30, minIntervalMinutes: 10 },
  scope: (config) => ({ book: String(config.book ?? "") }),
  async connect() {
    return {
      test: async () => ({ version: "ledger 1" }),
      tables: async () => [ENTRIES],
      async pull(_table, request) {
        const since = typeof request.mark === "number" ? request.mark : null;
        const changed = ledger.changedSince(since);
        const version = ledger.version;
        async function* batches() {
          yield { rows: changed, resume: version };
          return { mark: version };
        }
        return {
          replaces: since === null ? { kind: "table" } : { kind: "rows" },
          batches: batches(),
        };
      },
      async close() {},
    };
  },
});
