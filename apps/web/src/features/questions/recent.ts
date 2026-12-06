/**
 * The tables a person started questions on, most recent first, kept in
 * this browser so "New question" lists them first. The server's recent
 * items are questions and dashboards; tables are not among them.
 */

export interface RecentTable {
  datasourceId: string;
  schema: string | null;
  table: string;
}

const KEY = "novi.recent-tables";
const LIMIT = 8;

const same = (a: RecentTable, b: RecentTable) =>
  a.datasourceId === b.datasourceId && a.schema === b.schema && a.table === b.table;

/** The tables used recently, newest first. Empty when the browser keeps nothing. */
export function recentTables(): RecentTable[] {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(KEY) ?? "[]");
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (entry): entry is RecentTable =>
        typeof entry === "object" &&
        entry !== null &&
        typeof entry.datasourceId === "string" &&
        (typeof entry.schema === "string" || entry.schema === null) &&
        typeof entry.table === "string",
    );
  } catch {
    return [];
  }
}

/** Records that a question was started on `table`. */
export function rememberTable(table: RecentTable): void {
  try {
    const next = [table, ...recentTables().filter((entry) => !same(entry, table))].slice(0, LIMIT);
    localStorage.setItem(KEY, JSON.stringify(next));
  } catch {
    // A browser that keeps nothing lists tables without a recent group.
  }
}

/** Forgets the tables used recently, for when the person who used them signs out. */
export function forgetRecentTables(): void {
  try {
    localStorage.removeItem(KEY);
  } catch {
    // Nothing was kept.
  }
}
