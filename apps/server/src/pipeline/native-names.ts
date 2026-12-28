import {
  type Json,
  MAX_IDENTIFIER_LENGTH,
  NoviError,
  type Query,
  type QueryColumn,
  resultColumnsSchema,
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
import type { SecretBox } from "../platform/secret-box.ts";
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

/**
 * Beside a reservation: that it is of a layout the question left while its
 * SQL stayed, whose keys are of the generation in use (`leftLayout`).
 */
const LEFT = digestOf("left-layout");

/** What the keys of one layout share: their generation and the digest of its ordered names. */
const leftLayout = (key: IssuedKey) => digestOf("layout", key.generation, key.names.slice(0, 16));

function history(id: string, stored: StoredColumns) {
  const prefix = prefixOf(id);
  const { generation, retiredNames } = reservations(stored);
  let retired = retiredNames === null ? null : new Map<string, string | null>();
  for (const entry of retiredNames ?? []) {
    if (typeof entry === "string") retired?.set(entry, null);
    else retired?.set(entry[0], entry[1]);
  }
  const issued = (name: string) => name.startsWith(prefix) && generatedName(name);
  const layouts = () => [...(retired ?? [])].filter(([, field]) => field === LEFT);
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
      if (retired.size > RESERVATION_LIMIT && layouts().length) this.giveUp();
      if (retired.size > RESERVATION_LIMIT) retired = null;
    },
    /** Names no answer by the generation after this one, which some may have been named by already. */
    giveUp() {
      if (Number.isSafeInteger(this.generation + 1)) this.reach(this.generation + 1);
    },
    /** Goes on to a generation. The layouts left were of the one before, whose keys are never given again. */
    reach(generation: number) {
      if (generation === this.generation) return;
      this.generation = generation;
      for (const [layout] of layouts()) retired?.delete(layout);
    },
    /**
     * Keeps the layout of a key of this generation from coming back, while
     * other answers of the same SQL go on in the generation. False where
     * there is no room to say so.
     */
    leave(key: IssuedKey) {
      if (retired === null) return false;
      const layout = leftLayout(key);
      if (!retired.has(layout) && retired.size >= RESERVATION_LIMIT) return false;
      retired.set(layout, LEFT);
      return true;
    },
    /** Whether a key is of a layout this question left and never gives again. */
    left(name: string) {
      const key = readKey(name);
      return (
        key?.prefix === prefix &&
        key.generation === this.generation &&
        retired?.get(leftLayout(key)) === LEFT
      );
    },
    /** Whether the SQL has left a layout, and so holds this generation, whatever layout it has now. */
    hasLeft: () => layouts().length > 0,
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

const issuedKey =
  /^(__novi_[a-f0-9]{32}_)g([1-9]\d{0,15})p(\d{1,8})_([a-f0-9]{16})([a-f0-9]{16}_.*)$/s;

interface IssuedKey {
  prefix: string;
  generation: number;
  index: number;
  mark: string;
  /** The digest of the layout's ordered names, and the hint. */
  names: string;
}

/** What a key says of the output it was made for. Nothing of it is proven yet. */
function readKey(name: string): IssuedKey | undefined {
  const [, prefix, generation, index, mark, names] = issuedKey.exec(name) ?? [];
  if (!prefix || !mark || !names) return undefined;
  return { prefix, generation: Number(generation), index: Number(index), mark, names };
}

/** What the keys of a query's outputs are signed with. */
export const sqlSignature = (secrets: Pick<SecretBox, "digest">, query: Query) =>
  secrets.digest("sql-output", digestOf(query));

// A key carries a short hint of its label, for display only.
const hintOf = (name: string) => [...(columnHint(name) ?? "")].slice(0, 72).join("");

const tokenOf = (prefix: string, generation: number, index: number) =>
  `${prefix}g${generation}p${index}_`;

// Half of a key's digest proves its question, SQL and place, and the other
// the SQL and its ordered names, whatever the question. So a save, which has
// no answer to compare, can tell that a key is of the SQL it writes, and
// carry it to the question it writes to. The run then checks the names.
const markOf = (signature: string, token: string) => digestOf(signature, token).slice(0, 16);

/** Makes the key of an output of these ordered names, and makes it again to check one. */
function issuer(names: readonly string[], sign: () => string) {
  const taken = new Set(names);
  let signed: { signature: string; binding: string } | undefined;
  return (prefix: string, generation: number, index: number) => {
    const real = names[index];
    if (real === undefined || !Number.isSafeInteger(generation)) return undefined;
    if (!signed) {
      const signature = sign();
      signed = { signature, binding: digestOf(signature, names) };
    }
    const token = tokenOf(prefix, generation, index);
    const mark = markOf(signed.signature, token);
    const hint = blankColumn(real) ? `column_${index + 1}` : hintOf(real);
    let salt = 0;
    let key: string;
    do {
      const rest = digestOf(signed.binding, salt++).slice(0, 16);
      key = `${token}${mark}${rest}_${hint}`;
    } while (taken.has(key));
    return key;
  };
}

type Issued = Pick<ReturnType<typeof history>, "prefix" | "generation" | "hasLeft" | "left">;

/** A key of the question's generation in use, made for this SQL: one kept from SQL before is of that SQL's. */
function keyOfSql(name: string, book: Issued, sign: () => string): IssuedKey | undefined {
  const { prefix, generation } = book;
  const key = readKey(name);
  return key?.prefix === prefix &&
    key.generation === generation &&
    key.mark === markOf(sign(), tokenOf(prefix, generation, key.index))
    ? key
    : undefined;
}

/**
 * The generation that names every answer of the question's SQL: the one a
 * layout of its own took, or, where none needed a key or it waits for a
 * run, the next. The ordered names in a key tell the answers of one SQL
 * apart, so an answer that a variable's value gives other columns shares
 * the generation and has the same keys before and after the question ran
 * without the value, and before and after what the SQL reads changed. A
 * layout the question left is the exception: should an answer have it
 * again, the next generation names it (`nativeNames`).
 */
function sqlGeneration(book: Issued, stored: StoredColumns, sign: () => string): number {
  const took =
    book.hasLeft() || currentLayout(stored).some((column) => keyOfSql(column.name, book, sign));
  return took ? book.generation : book.generation + 1;
}

/** Whether a key can be of an answer that the question does not keep: one
 * with a value for a variable, or a draft that found other columns than its
 * last run did, which its next run takes over. */
const answersBy = (
  name: string,
  generation: number,
  book: Issued,
  stored: StoredColumns,
  sign: () => string,
) =>
  generation === book.generation + 1 ||
  (generation === sqlGeneration(book, stored, sign) && !book.left(name));

/** Every text in a chart's settings, the keys of its maps included. */
export function settingTexts(settings: Json): Set<string> {
  const texts = new Set<string>();
  const pending = [settings];
  while (pending.length) {
    const entry = pending.pop();
    if (typeof entry === "string") texts.add(entry);
    else if (entry && typeof entry === "object")
      for (const [name, value] of Object.entries(entry)) pending.push(name, value);
  }
  return texts;
}

/** A name must stay single on both sides of every refresh. A position
 * must keep the entire layout and the SQL. Decide all retirements before
 * assigning keys, including where the last retirement fills the budget.
 * `variables` says that the SQL has some, so other answers of it may have
 * been named already: they and this one share a generation, and only the
 * layout before is given up. `withValues` says that this answer had a value
 * for one. The question never keeps such an answer. */
export function nativeNames(
  names: string[],
  stored: StoredColumns,
  dialect: Dialect | null,
  id: string,
  sign: () => string,
  settings: Json | undefined,
  { variables, withValues }: { variables: boolean; withValues: boolean },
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
      const key = variables ? keyOfSql(c.name, book, sign) : undefined;
      if (key && !book.leave(key) && !withValues) book.giveUp();
    } else if (!same) keep.set(real, c.name);
  }
  const issue = issuer(names, sign);
  // A chart saved before the first run of its SQL can hold the key of an
  // output that has an ordinary name here, where the answer it was chosen in
  // could not use that name.
  const texts = settings && !currentLayout(stored).length ? [...settingTexts(settings)] : undefined;
  const chosen = new Set(texts?.filter((text) => text.startsWith(book.prefix)));
  const next = book.generation + 1;
  let generation: number | undefined;
  const keys = names.map((real, index) => {
    const priorKey = same ? previous[index]?.name : keep.get(real);
    if (priorKey && (book.issued(priorKey) || !book.blocked(priorKey))) return priorKey;
    if (
      real.length <= MAX_IDENTIFIER_LENGTH &&
      !blankColumn(real) &&
      current.get(real) === 1 &&
      !generatedName(real) &&
      !book.blocked(real) &&
      !(chosen.size && chosen.has(issue(book.prefix, next, index) ?? ""))
    )
      return real;
    if (generation === undefined) {
      generation = variables ? sqlGeneration(book, stored, sign) : book.generation + 1;
      if (book.left(issue(book.prefix, generation, index) ?? "")) generation = book.generation + 1;
      if (Number.isSafeInteger(generation)) book.reach(generation);
      else
        throw new NoviError(
          "invalid-query",
          "Save this SQL as a new question to assign column names.",
        );
    }
    const key = issue(book.prefix, generation, index);
    if (!key) throw Error("Missing SQL output");
    return key;
  });
  return { keys, state: book.state() };
}

/**
 * What a SQL question holds, for an answer of it (`read`) that overlapped
 * the one stored. Which of the two read last cannot be known, so a name that
 * one gives and the other does not may be gone, and is given up: here those
 * of `read` alone, with the generation of any key it issued, and by
 * `nativeNames` those stored alone. Answers with the same names agree.
 */
export function agreed(id: string, stored: StoredColumns, read: QueryColumn[]): StoredColumns {
  const held = currentLayout(stored);
  if (sameLayout(held.map(label), read.map(label))) return stored;
  const book = history(id, stored);
  const names = new Set(held.map((column) => column.name));
  for (const { name } of read) if (!names.has(name)) book.retire(name);
  book.giveUp();
  return withReservations(held, book.state(), "saved");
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

/**
 * The name a column chosen for a chart has in this question's answers, or
 * null where that cannot be told from what the question holds. `row` is the
 * question as the save leaves it. While its SQL waits for a run, a key made
 * for the same SQL becomes the one this question's next run gives the same
 * place. Once the columns are known, a key made for the same SQL and the
 * same ordered names is the column in its place, under the name it has now.
 * One made for other names is kept only where a variable's value can have
 * given them.
 */
export function chosenColumn(name: string, row: Owner, sign: () => string): string | null {
  const waits = !currentLayout(row.resultColumns).length;
  const columns = waits ? previousColumns(row.resultColumns) : availableColumns(row);
  if (columns.some((column) => column.name === name)) return name;
  const book = history(row.id, row.resultColumns);
  const key = readKey(name);
  if (!key) {
    // An ordinary name the question gives another key is not the one to store.
    const other = columns.some((column) => label(column) === name);
    return other || generatedName(name) || book.blocked(name) ? null : name;
  }
  const { prefix, generation, index } = key;
  if (!waits) {
    const made = issuer(columns.map(label), sign)(prefix, generation, index);
    if (made === name) return columns[index]?.name ?? null;
    // A value for a variable can give the SQL other columns than those the
    // question keeps, which are its columns without one.
    const answers =
      prefix === book.prefix
        ? answersBy(name, generation, book, row.resultColumns, sign)
        : prefix === prefixOf("");
    if (!answers || row.query.type !== "native" || !row.query.tags.length) return null;
  }
  if (key.mark !== markOf(sign(), tokenOf(prefix, generation, index))) return null;
  // Another question gives keys to single names it may not use. This one can
  // keep that name for the same output, which only its run can tell.
  if (
    prefix !== book.prefix &&
    prefix !== prefixOf("") &&
    columns.some((column) => hintOf(label(column)) === hintOf(name))
  )
    return null;
  if (!waits && prefix === book.prefix) return name;
  const given = (by: number) => {
    const token = tokenOf(book.prefix, by, index);
    return Number.isSafeInteger(by) ? `${token}${markOf(sign(), token)}${key.names}` : null;
  };
  const shared = given(sqlGeneration(book, row.resultColumns, sign));
  return shared && book.left(shared) ? given(book.generation + 1) : shared;
}

/** The layout another question starts from when it takes this one's chart: the
 * names as they are here, and a history of its own. Of what this one may not
 * give again it reserves the names that `chart` holds, so that none of them
 * stands for another column there. Null where there is nothing to start from. */
export function copiedLayout(row: Owner, chart: Iterable<string> = []): StoredColumns | null {
  const waits = awaitsRun(row.resultColumns);
  const columns = waits ? previousColumns(row.resultColumns) : availableColumns(row);
  const from = history(row.id, row.resultColumns);
  const own = history("", []);
  for (const text of chart) {
    // A key is made where its output may not have the name in its hint.
    for (const name of [text, columnHint(text)]) if (name && from.blocked(name)) own.retire(name);
  }
  const state = own.state();
  if (!columns.length && state.retiredNames?.length === 0) return null;
  return withReservations(columns, state, waits || !columns.length ? "pending" : "known");
}

/** What a column chosen for a chart of this question is called in a copy that
 * starts from its layout. What that layout holds keeps its name. The key of
 * an answer the question does not keep is another there: the copy's own
 * answer gives it in the copy's name. */
export function copiedName(name: string, row: Owner, copy: string, sign: () => string): string {
  const book = history(row.id, row.resultColumns);
  const key = readKey(name);
  if (!key || key.prefix !== book.prefix) return name;
  if (previousColumns(row.resultColumns).some((column) => column.name === name)) return name;
  if (!answersBy(name, key.generation, book, row.resultColumns, sign)) return name;
  if (key.mark !== markOf(sign(), tokenOf(key.prefix, key.generation, key.index))) return name;
  const token = tokenOf(prefixOf(copy), 1, key.index);
  return `${token}${markOf(sign(), token)}${key.names}`;
}

/** A published reference can outlive the SQL and even a change to a builder.
 * One made by a review before the question's own run is of a generation it
 * has not reached, or, where the statement is still the question's (`same`)
 * and has variables, of the one its answers share. Neither was retired. */
export function publishedKeys(live: Owner, columns: QueryColumn[], same: boolean) {
  const book = history(live.id, live.resultColumns);
  const active = new Set(availableColumns(live).map((c) => c.name));
  const shares = same && live.query.type === "native" && live.query.tags.length > 0;
  const ahead = (name: string) => {
    const generation = readKey(name)?.generation ?? 0;
    return (
      generation > book.generation || (shares && generation === book.generation && !book.left(name))
    );
  };
  return columns.filter((c) =>
    book.issued(c.name) ? active.has(c.name) || ahead(c.name) : !book.blocked(c.name),
  );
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

/** Whether a question's query gave a name no more, when that was asked. */
export type LostNames = (name: string) => boolean;

/** Resolve the issuing dialect before removing any positions. Even
 * on the same source, removing two exact matches first could leave
 * another spelling of that name looking single. `lost` tells the names
 * the current query no longer gives (`lostNames`). */
export async function columnsForSave(
  tx: Executor,
  engines: EngineRegistry,
  current: Owner,
  described: QueryColumn[] | null,
  next: Query,
  lost: LostNames,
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
  next: Query,
  previousKey?: Dialect["nativeColumns"]["key"] | null,
  lost?: LostNames,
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
      lost?.(c.name) ||
      (retained && !retained.has(c.name))
    ) {
      book.retire(c.name, selectedField(current.query, c));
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
  // What answers with a value for a variable were named by is nowhere stored,
  // so the SQL gives it up when it goes. Should it come back, a column that
  // was lost with it stays lost.
  if (current.query.type === "native" && current.query.tags.length) book.giveUp();
  if (!described) {
    return withReservations(pending, book.state(), "pending");
  }
  const resultColumns = withReservations(
    described,
    book.state(),
    Array.isArray(stored) ? "known" : "saved",
  );
  const conflict = builderConflict({ id: current.id, query: next, resultColumns }, described);
  if (conflict) throw new NoviError("invalid-query", conflict);
  return resultColumns;
}

/**
 * What a builder's question holds once a run that read `read` from it joins
 * that to what it holds now. Names it does not hold join those it does, but
 * for the ones it gave up, which stay so. A whole answer of the question
 * itself also says which names are `gone`: those held when it began that it
 * does not give. They are given up. It says nothing of a name that another
 * run added meanwhile. Any other run takes none away: the question's next
 * edit or answer finds which are gone. Only where all names come to more
 * than a question may hold are those not in `read` given up now.
 */
export function columnsSeen(
  current: Owner,
  read: QueryColumn[],
  gone?: ReadonlySet<string>,
): StoredColumns {
  const stored = current.resultColumns;
  const held = previousColumns(stored);
  const known = new Set(held.map((column) => column.name));
  if (!gone && read.every((column) => known.has(column.name))) return stored;
  const book = history(current.id, stored);
  const given = read.filter(
    (c) => known.has(c.name) || !(book.issued(c.name) || book.blocked(c.name, current.query, c)),
  );
  if (!gone && given.every((column) => known.has(column.name))) return stored;
  const names = new Set(given.map((column) => column.name));
  const others = held.flatMap(({ retiredNames: _, ...column }) =>
    names.has(column.name) ? [] : [column],
  );
  const kept = others.filter((column) => !gone?.has(column.name));
  const fits = resultColumnsSchema.safeParse([...given, ...kept]).success;
  // Giving names up can use up the history. The loss and the layout are one
  // write, so readers see the new reservation even for names that survive.
  for (const { name } of others) if (!fits || gone?.has(name)) book.retire(name);
  return withReservations(
    fits ? [...given, ...kept] : given,
    book.state(),
    Array.isArray(stored) ? "known" : "saved",
  );
}
