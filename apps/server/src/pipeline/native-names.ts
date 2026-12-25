import {
  type Json,
  MAX_IDENTIFIER_LENGTH,
  NoviError,
  type Query,
  type QueryColumn,
} from "@novi/core";
import { blankColumn, columnHint, generatedName, legacyFallback } from "@novi/query";
import { changedQualifications, type Dialect } from "@novi/sql";
import { eq } from "drizzle-orm";
import type { QuestionRow } from "../content/items.ts";
import type { Executor } from "../db/database.ts";
import {
  awaitsRun,
  currentLayout,
  previousColumns,
  RESERVATION_LIMIT,
  type Reservations,
  reservations,
  type StoredColumns,
  withReservations,
} from "../db/result-columns.ts";
import { dataSources } from "../db/schema.ts";
import type { EngineRegistry } from "../engines.ts";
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
      ((same && i === j) || (!blankColumn(name) && before.get(name) === 1 && after.get(name) === 1))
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

// Only an untransformed field of the starting table has an identity
// we can prove after removing it from the selection. SQL labels and
// computed fields have no such identity.
function selectedField(query: Query, column: QueryColumn): string | null {
  const field = column.field;
  if (
    !field ||
    query.type !== "structured" ||
    query.source.type !== "table" ||
    column.kind !== "raw" ||
    column.calculated ||
    column.unit ||
    column.binning ||
    field.via ||
    field.table !== query.source.table ||
    field.schema !== query.source.schema ||
    field.column !== column.name
  )
    return null;
  return digestOf(
    field.datasourceId ?? query.datasourceId,
    field.schema,
    field.table,
    field.column,
  );
}

function history(id: string, stored: StoredColumns) {
  const prefix = prefixOf(id);
  const { generation, retiredNames } = reservations(stored);
  let retired = retiredNames === null ? null : new Map<string, string | null>();
  for (const entry of retiredNames ?? []) {
    if (typeof entry === "string") retired?.set(entry, null);
    else retired?.set(entry[0], entry[1]);
  }
  const issued = (name: string) => name.startsWith(prefix) && generatedName(name);
  return {
    prefix,
    issued,
    generation,
    blocked(name: string, query?: Query, column?: QueryColumn) {
      if (retired === null) return true;
      if (!retired.size) return false;
      const field = retired.get(digestOf(name));
      if (field === undefined) return false;
      return !field || !query || !column || field !== selectedField(query, column);
    },
    retire(name: string, field: string | null = null) {
      if (retired === null || issued(name)) return;
      const key = digestOf(name);
      if (!retired.has(key) || retired.get(key) !== field)
        retired.set(key, retired.has(key) ? null : field);
      if (retired.size > RESERVATION_LIMIT) retired = null;
    },
    state(): Reservations {
      return {
        generation: this.generation,
        retiredNames:
          retired &&
          Array.from(retired, ([key, field]): string | [string, string] =>
            field === null ? key : [key, field],
          ),
      };
    },
  };
}

const label = (c: QueryColumn) => c.reportedName ?? c.displayName;

/** The outputs whose names stood for a place, not for the only output of
 * that name, by the identifier rules of the engine that issued them. That
 * is decided once, by the edit that leaves the layout: names that wait for
 * a run after it were single, and another engine's rules must not count
 * them again. */
function positions(stored: StoredColumns, key?: (name: string) => string): Set<QueryColumn> {
  if (awaitsRun(stored)) return new Set();
  const columns = previousColumns(stored);
  const labels = counts(columns.map(label), key);
  return new Set(
    columns.filter((column, index) => {
      const real = label(column);
      return (
        legacyFallback(column, index) ||
        blankColumn(real) ||
        labels.get(real) !== 1 ||
        (column.name !== real && !generatedName(column.name))
      );
    }),
  );
}

// A draft or copied chart can name an output in a picker, a list, or
// settings keyed by column. A setting proves nothing by itself. Check
// the complete issued key against this query and ordered layout.
function chartChoices(
  settings: Json,
  issue: (prefix: string, generation: number, index: number) => string | undefined,
) {
  const choices = new Map<number, string | null>();
  const pending = [settings];
  while (pending.length) {
    const entry = pending.pop();
    if (entry && typeof entry === "object") {
      for (const [name, value] of Object.entries(entry)) pending.push(name, value);
    } else if (typeof entry === "string") {
      const match = /^(__novi_[a-f0-9]{32}_)g([1-9]\d{0,15})p(\d{1,8})_/.exec(entry);
      if (!match?.[1]) continue;
      const index = Number(match[3]);
      if (issue(match[1], Number(match[2]), index) !== entry) continue;
      if (!choices.has(index)) choices.set(index, entry);
      else if (choices.get(index) !== entry) choices.set(index, null);
    }
  }
  return choices;
}

/** A name must stay single on both sides of every refresh. A position
 * must keep the entire layout and the SQL. Decide all retirements before
 * assigning keys, including where the last retirement fills the budget. */
export function nativeNames(
  names: string[],
  stored: StoredColumns,
  dialect: Dialect | null,
  id: string,
  sign: () => string,
  settings?: Json,
) {
  const previous = previousColumns(stored);
  const before = previous.map(label);
  const same = currentLayout(stored).length > 0 && sameLayout(before, names);
  const placed = positions(stored, dialect?.nativeColumns.key);
  const current = counts(names, dialect?.nativeColumns.key);
  const changed = dialect && changedQualifications(before, names, dialect);
  const keep = new Map<string, string>();
  const book = history(id, stored);
  for (const [i, c] of previous.entries()) {
    const real = label(c);
    if (
      legacyFallback(c, i) ||
      changed?.has(real) ||
      (placed.has(c) ? !same : current.get(real) !== 1)
    ) {
      book.retire(c.name);
    } else if (!same) keep.set(real, c.name);
  }
  let binding: string | undefined;
  function issue(prefix: string, generation: number, index: number) {
    const real = names[index];
    if (real === undefined || !Number.isSafeInteger(generation)) return undefined;
    binding ??= digestOf(sign(), names);
    const token = `${prefix}g${generation}p${index}_`;
    const hint = [...(blankColumn(real) ? `column_${index + 1}` : (columnHint(real) ?? ""))]
      .slice(0, 72)
      .join("");
    let salt = 0;
    let key: string;
    do {
      key = `${token}${digestOf(binding, token, salt++).slice(0, 32)}_${hint}`;
    } while (current.has(key));
    return key;
  }
  // Only a new question can import a key. An edited or restored
  // question must consult its own history even when it has no outputs.
  const choices =
    settings && Array.isArray(stored) && !stored.length ? chartChoices(settings, issue) : undefined;
  let issued = false;
  const keys = names.map((real, index) => {
    const priorKey = same ? previous[index]?.name : (keep.get(real) ?? choices?.get(index));
    if (priorKey && (book.issued(priorKey) || !book.blocked(priorKey))) return priorKey;
    if (
      real.length <= MAX_IDENTIFIER_LENGTH &&
      !blankColumn(real) &&
      current.get(real) === 1 &&
      !generatedName(real) &&
      !book.blocked(real)
    )
      return real;
    if (!issued) {
      if (!Number.isSafeInteger(++book.generation))
        throw new NoviError(
          "invalid-query",
          "Save this SQL as a new question to assign column names.",
        );
      issued = true;
    }
    const key = issue(book.prefix, book.generation, index);
    if (!key) throw Error("Missing SQL output");
    return key;
  });
  return { keys, state: book.state() };
}

type Owner = Pick<QuestionRow, "id" | "query" | "resultColumns">;

/** A saved array can still contain a reserved key, for example after
 * restoring a builder. Never hand it to another reader. Drop the whole
 * layout on a conflict, since removing a column would shift positions. */
export function availableColumns(row: Owner): QueryColumn[] {
  const columns = currentLayout(row.resultColumns);
  if (!columns.length) return [];
  const first = columns[0];
  if (Array.isArray(row.resultColumns) && !first?.retiredNames) return columns;
  const book = history(row.id, row.resultColumns);
  if (columns.some((c) => !book.issued(c.name) && book.blocked(c.name, row.query, c))) return [];
  return first?.retiredNames ? columns.map(({ retiredNames: _, ...column }) => column) : columns;
}

/** Whether a question built on this one can read its columns: once it has run
 * for SQL. A builder describes its own as they are read, unless its
 * reservations withhold them. */
export function offersColumns(row: Owner): boolean {
  if (availableColumns(row).length) return true;
  return (
    row.query.type === "structured" &&
    !currentLayout(row.resultColumns).length &&
    reservations(row.resultColumns).retiredNames !== null
  );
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
  const conflict = columns.find((c) => book.issued(c.name) || book.blocked(c.name, row.query, c));
  if (!conflict) return null;
  if (reservations(row.resultColumns).retiredNames === null)
    return "This question has used up its column names. Save it as a new question.";
  return `“${conflict.displayName}” has a name reserved for a missing column. Give that column another name by creating a custom column and omitting the original, or save a new question.`;
}

/** Resolve the issuing dialect before removing any positions. Even
 * on the same source, removing two exact matches first could leave
 * another spelling of that name looking single. `lost` are the names
 * the current query no longer gives (`lostNames`). */
export async function columnsForSave(
  tx: Executor,
  engines: EngineRegistry,
  current: Owner,
  described: QueryColumn[] | null,
  next: Query,
  lost: ReadonlySet<string>,
): Promise<StoredColumns> {
  let previousKey: Dialect["nativeColumns"]["key"] | null | undefined;
  if (current.query.type === "native" && previousColumns(current.resultColumns).length) {
    const [source] = await tx
      .select({ engine: dataSources.engine })
      .from(dataSources)
      .where(eq(dataSources.id, current.query.datasourceId));
    previousKey = (source && engines.get(source.engine)?.dialect?.nativeColumns.key) ?? null;
  }
  return columnsAfterEdit(current, described, next, previousKey, lost);
}

/** Use the locked question's history even when restoring an old revision.
 * A SQL edit breaks positions immediately. Keep single names pending until
 * the next run can tell which survived. */
export function columnsAfterEdit(
  current: Owner,
  described: QueryColumn[] | null,
  next: Query | "run",
  previousKey?: Dialect["nativeColumns"]["key"] | null,
  lost?: ReadonlySet<string>,
): StoredColumns {
  const stored = current.resultColumns;
  const book = history(current.id, stored);
  const previous = previousColumns(stored);
  const placed = positions(stored, previousKey ?? undefined);
  // Without the issuing engine's rules nothing that waits for no run yet is known to be single.
  const unknown = previousKey === null && !awaitsRun(stored);
  const retained = described && new Set(described.map((c) => c.name));
  const pending: QueryColumn[] = [];
  for (const c of previous) {
    if (
      (current.query.type === "native" && (unknown || placed.has(c))) ||
      lost?.has(c.name) ||
      (retained && !retained.has(c.name))
    ) {
      book.retire(c.name, next === "run" ? null : selectedField(current.query, c));
    } else if (!described) {
      // Pending layouts are private. A lost position must not become a
      // candidate for a single name, even when the question issues keys
      // by generation and need not store individual retired digests.
      const { retiredNames: _, ...column } = c;
      pending.push({
        ...column,
        reportedName: current.query.type === "native" ? label(c) : c.name,
      });
    }
  }
  if (!described) {
    return withReservations(pending, book.state(), "pending");
  }
  const resultColumns = withReservations(
    described,
    book.state(),
    Array.isArray(stored) ? "known" : "saved",
  );
  // The run checked its inputs and outputs before execution. It can
  // itself saturate the history. Store the loss and its layout together
  // so further readers see the new reservation even for surviving names.
  if (next === "run") return resultColumns;
  const conflict = builderConflict({ id: current.id, query: next, resultColumns }, described);
  if (conflict) throw new NoviError("invalid-query", conflict);
  return resultColumns;
}
