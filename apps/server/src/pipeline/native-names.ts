import { NoviError, type QueryColumn } from "@novi/core";
import { generatedName, legacyFallback } from "@novi/query";
import { changedQualifications, type Dialect } from "@novi/sql";
import type { QuestionRow } from "../content/items.ts";
import {
  currentLayout,
  previousColumns,
  RESERVATION_LIMIT,
  type Reservations,
  reservations,
  type StoredColumns,
  withReservations,
} from "../db/result-columns.ts";
import { digestOf } from "./readings.ts";

// Count all possible owners under the dialect's identifier rules, but
// require the exact spelling to survive. A case change alone is a loss.
function counts(list: readonly string[], key?: (name: string) => string) {
  const map = new Map<string, number>();
  for (const name of list) {
    const folded = key ? key(name) : name;
    map.set(folded, (map.get(folded) ?? 0) + 1);
  }
  if (!key) return map;
  return new Map(list.map((name) => [name, map.get(key(name)) ?? 0]));
}

function sameLayout(before: string[], after: string[]) {
  return after.length === before.length && after.every((name, i) => name === before[i]);
}

/** An unchanged SQL text may have had different columns when it was published.
 * Only accept a shared builder name for the same output, including when the
 * question was edited away from this SQL and then restored.
 */
export function publishedColumns(
  saved: QueryColumn[],
  live: QueryColumn[],
  confirmed: readonly string[],
): QueryColumn[] {
  const original = saved.map((c) => c.reportedName ?? c.displayName);
  const current = live.map((c) => c.reportedName ?? c.displayName);
  const same = sameLayout(original, current);
  const before = counts(original);
  const after = counts(current);
  const indices = new Map(live.map((column, i) => [column.name, i]));
  for (const [i, column] of saved.entries()) {
    const j = indices.get(column.name);
    if (j === undefined) continue;
    const name = original[i] ?? "";
    if (
      name === current[j] &&
      ((same && i === j) || (name.trim() !== "" && before.get(name) === 1 && after.get(name) === 1))
    )
      continue;
    throw new NoviError("invalid-query", "This question cannot be shown.");
  }
  // Check identity against the complete layout before dropping unreviewed
  // outputs. A signed-in refresh may teach a kind, never another key.
  const keys = new Set(saved.map((c) => c.name));
  const allowed = new Set(confirmed);
  return live.filter((c) => keys.has(c.name) && allowed.has(c.reportedName ?? c.name));
}

// A question may pass another question's key through a builder. Only the
// issuing question can retire whole generations without listing their keys.
const prefixOf = (id: string) => `__novi_${digestOf(id).slice(0, 32)}_`;

function history(id: string, stored: StoredColumns) {
  const prefix = prefixOf(id);
  const { generation, retiredNames } = reservations(stored);
  let retired = retiredNames === null ? null : new Set(retiredNames);
  const issued = (name: string) => name.startsWith(prefix) && generatedName(name);
  return {
    prefix,
    issued,
    generation,
    blocked: (name: string) =>
      retired === null || (retired.size > 0 && retired.has(digestOf(name))),
    retire(name: string) {
      if (retired === null || issued(name)) return;
      retired.add(digestOf(name));
      if (retired.size > RESERVATION_LIMIT) retired = null;
    },
    state(): Reservations {
      return { generation: this.generation, retiredNames: retired && [...retired] };
    },
  };
}

const label = (c: QueryColumn) => c.reportedName ?? c.displayName;

function positional(column: QueryColumn, labels: Map<string, number>) {
  const real = label(column);
  return (
    !real.trim() || labels.get(real) !== 1 || (column.name !== real && !generatedName(column.name))
  );
}

/** A name must stay single on both sides of every refresh. A position
 * must keep the entire layout and the SQL. Decide all retirements before
 * assigning keys, including where the last retirement fills the budget. */
export function nativeNames(
  names: string[],
  stored: StoredColumns,
  dialect: Dialect | null,
  id: string,
) {
  const previous = previousColumns(stored);
  const before = previous.map(label);
  const same = currentLayout(stored).length > 0 && sameLayout(before, names);
  const prior = counts(before, dialect?.nativeColumns.key);
  const current = counts(names, dialect?.nativeColumns.key);
  const changed = dialect && changedQualifications(before, names, dialect);
  const keep = new Map<string, string>();
  const book = history(id, stored);
  for (const [i, c] of previous.entries()) {
    const real = label(c);
    if (
      legacyFallback(c, i) ||
      changed?.has(real) ||
      (positional(c, prior) ? !same : current.get(real) !== 1)
    ) {
      book.retire(c.name);
    } else if (!same) keep.set(real, c.name);
  }
  const shape = digestOf(names);
  let issued = false;
  const keys = names.map((real, index) => {
    const priorKey = same ? previous[index]?.name : keep.get(real);
    if (priorKey && (book.issued(priorKey) || !book.blocked(priorKey))) return priorKey;
    if (real.trim() && current.get(real) === 1 && !generatedName(real) && !book.blocked(real))
      return real;
    if (!issued) {
      if (!Number.isSafeInteger(++book.generation))
        throw new NoviError(
          "invalid-query",
          "Save this SQL as a new question to assign column names.",
        );
      issued = true;
    }
    let salt = 0;
    let key: string;
    const hint = [...(real.trim() ? real : `column_${index + 1}`)].slice(0, 80).join("");
    do {
      key = `${book.prefix}${digestOf(book.generation, shape, index, salt++).slice(0, 32)}_${hint}`;
    } while (current.has(key));
    return key;
  });
  return { keys, state: book.state() };
}

type Owner = Pick<QuestionRow, "id" | "resultColumns">;

/** A saved array can still contain a reserved key, for example after
 * restoring a builder. Never hand it to another reader. Drop the whole
 * layout on a conflict, since removing a column would shift positions. */
export function availableColumns(row: Owner): QueryColumn[] {
  const columns = currentLayout(row.resultColumns);
  if (!columns.length) return [];
  const first = columns[0];
  if (Array.isArray(row.resultColumns) && !first?.retiredNames) return columns;
  const book = history(row.id, row.resultColumns);
  if (columns.some((c) => !book.issued(c.name) && book.blocked(c.name))) return [];
  return first?.retiredNames ? columns.map(({ retiredNames: _, ...column }) => column) : columns;
}

/** A published reference can outlive the SQL and even a change to a builder. */
export function publishedKeys(live: Owner, columns: QueryColumn[]) {
  const book = history(live.id, live.resultColumns);
  const active = new Set(availableColumns(live).map((c) => c.name));
  return columns.filter((c) => (book.issued(c.name) ? active.has(c.name) : !book.blocked(c.name)));
}

/** A builder can inherit new columns without an edit. Check before offering
 * them to another query as well as when saving or running the builder itself. */
export function builderConflict(row: Owner, columns: QueryColumn[]): string | null {
  const book = history(row.id, row.resultColumns);
  const conflict = columns.find((c) => book.issued(c.name) || book.blocked(c.name));
  if (!conflict) return null;
  if (reservations(row.resultColumns).retiredNames === null)
    return "This question has used up its column names. Save it as a new question.";
  return `“${conflict.displayName}” has a name reserved for a missing column. Give that column another name.`;
}

/** Use the locked question's history even when restoring an old revision.
 * A SQL edit breaks positions immediately. Keep single names pending until
 * the next run can tell which survived. */
export function columnsAfterEdit(
  current: Pick<QuestionRow, "id" | "query" | "resultColumns">,
  described: QueryColumn[] | null,
  cause: "edit" | "run" = "edit",
): StoredColumns {
  const stored = current.resultColumns;
  const tracked =
    current.query.type === "native" || !Array.isArray(stored) || !!stored[0]?.retiredNames?.length;
  // A builder-only revision describes the author's selection. Editing it
  // does not retire the other fields of the table. A run that observes
  // an output disappearing under an unchanged query does.
  if (described && !tracked && cause === "edit") return described;
  const book = history(current.id, stored);
  const previous = previousColumns(stored);
  const prior = counts(previous.map(label));
  const retained = described && new Set(described.map((c) => c.name));
  for (const [i, c] of previous.entries()) {
    if (
      (current.query.type === "native" && (positional(c, prior) || legacyFallback(c, i))) ||
      (retained && !retained.has(c.name))
    )
      book.retire(c.name);
  }
  if (!described) {
    const pending = previous.map(({ retiredNames: _, ...c }) =>
      current.query.type === "native" ? c : { ...c, reportedName: c.name },
    );
    return withReservations(pending, book.state(), "pending");
  }
  const resultColumns = withReservations(described, book.state(), tracked ? "builder" : "known");
  const conflict = builderConflict({ id: current.id, resultColumns }, described);
  if (conflict) throw new NoviError("invalid-query", conflict);
  return resultColumns;
}
