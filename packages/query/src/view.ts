import type {
  BaseType,
  Expr,
  NamedExpr,
  OrderBy,
  QueryColumn,
  RelationInfo,
  Stage,
  StructuredQuery,
  TableView,
  ViewAggregate,
  ViewGroupValue,
  ViewPivot,
  ViewPivotBlock,
  ViewWindow,
} from "@novi/core";
import {
  call,
  col,
  custom,
  lit,
  pivotColumns as namesOfPivot,
  ofPivot,
  pivotCountsWithin,
  pivotGroupsAll,
  QUERY_VERSION,
  viewColumnProblem,
  viewSorts,
} from "@novi/core";
import { z } from "zod";
import { rowsOf } from "./describe.ts";
import { valueConstant } from "./drills.ts";
import { builtinFunctions } from "./functions/index.ts";
import type { FunctionDef, FunctionRegistry } from "./functions/registry.ts";
import type { ResolveOptions } from "./resolve.ts";
import type { ResolvedExpr, ResolvedQuery, ResolvedStage } from "./resolved.ts";
import type { FunctionSupport } from "./support.ts";
import { literalProblem } from "./types.ts";

/**
 * Views of a question's answer, read a window at a time ("Large tables" in
 * the architecture): which of the answer's columns a view may aggregate
 * (which it may sort and group is `viewSorts` and `viewGroups` of
 * `@novi/core`, which a table's settings ask too); the one total order a
 * reading's windows share; places in that order; and the query a window
 * is, a stage over the question that the compiler writes like any other.
 */

/** The id a window's query names the question it reads by (`StatementOptions.questions`). */
export const VIEW_SOURCE = "view-source";

/** Why a view cannot be read, or a table cannot read on: words for the person, and a code. */
export interface ViewRefusal {
  refused: true;
  /**
   * - `invalid`: the view names a column the answer does not have, or asks
   *   of one what its type does not do.
   * - `no-order`: the rows come in no particular order: sorting reads on.
   * - `unsortable`: rows have no key, and a column cannot be put in an
   *   order (or the engine's text order is not total), so ties cannot be
   *   told apart.
   * - `limited`: the question keeps only some of its rows, which may differ
   *   between two windows.
   */
  code: "invalid" | "no-order" | "unsortable" | "limited";
  message: string;
}

const refuse = (code: ViewRefusal["code"], message: string): ViewRefusal => ({
  refused: true,
  code,
  message,
});

/** Whether a value is a refusal. */
export const isViewRefusal = (value: unknown): value is ViewRefusal =>
  typeof value === "object" && value !== null && (value as { refused?: unknown }).refused === true;

export { viewAggregates } from "@novi/core";

/** Refuse a view whose columns cannot supply what it asks for. */
export function viewProblem(view: TableView, columns: readonly QueryColumn[]): ViewRefusal | null {
  const problem = viewColumnProblem(view, columns);
  return problem === null ? null : refuse("invalid", problem);
}

/** A key of a reading's order: a column of the answer (or of a window of groups), and its direction. */
export interface ReadingKey {
  column: string;
  direction: "asc" | "desc";
  /** Set where the column holds no missing value (a primary key's). */
  present?: boolean | undefined;
  /**
   * Set where the column's text is compared by its bytes (`PLACE_BYTES`),
   * not as the engine compares it: so rows alike as a collation compares
   * them (case, accents, blanks, or forms set aside) but not the same text
   * are told apart, and the rows a place counts as tied are those the
   * database finds tied.
   */
  bytes?: true | undefined;
}

/** The total order a reading's windows of rows share. */
export interface ReadingOrder {
  keys: ReadingKey[];
  /**
   * Whether its last keys are a key of the answer, so no two rows tie.
   * Otherwise rows equal in every key are equal in every column, and a
   * place counts how many of them came before it.
   */
  unique: boolean;
}

/**
 * How an engine compares text by its bytes (`Dialect.textBytes` of
 * `@novi/sql`): always (`own`: no column has a collation of its own); where
 * a window writes it (`written`), a place holding the column's value; so,
 * with the text it compares read beside the column for a place to hold
 * (`read`, `TextBytes.text`); or not at all (null).
 */
export type TextBytesSupport = "own" | "written" | "read" | null;

/** What the library needs to know of the engine, from its own files. */
export interface ViewEngine {
  /** The columns the engine reads a table in for nothing (`Dialect.freeOrder`). */
  freeOrder: (table: RelationInfo) => readonly string[];
  /** How it compares text by its bytes. */
  textBytes: TextBytesSupport;
  /** Whether grouped text has an exact order even without a stored byte order. */
  groupedText?: boolean;
  /**
   * Whether it gives a time back exactly (`TimeDialect.exactTime` of
   * `@novi/sql`), so a place holds every key of its order rather than
   * stopping at the first time (`placeLength`).
   */
  exactTimes: boolean;
  /**
   * Whether a decimal it reads is exact (undefined: it is), so a place's
   * decimal compares as its shortest digits; false where it holds a column
   * of a decimal type as doubles (`Dialect.doubleDecimals` of `@novi/sql`),
   * so a decimal read from it is the double it held and a place compares
   * with that double.
   */
  exactDecimals?: boolean | undefined;
}

/**
 * The columns of the answer that are a key of it: no two of its rows have
 * the same values in all of them. A summarized question's groupings; the
 * primary key of the one table an unsummarized stage lists, where nothing
 * joined may repeat its rows and every column of it is in the answer (a
 * stage after keeps the key of the stage before where it keeps its
 * columns). Null where there is none.
 */
export function resultKey(resolved: ResolvedQuery): string[] | null {
  const last = resolved.stages.at(-1);
  return last === undefined ? null : stageKey(resolved, last);
}

function stageKey(resolved: ResolvedQuery, stage: ResolvedStage): string[] | null {
  if (stage.grouped) return stage.breakouts.map((breakout) => breakout.name);
  if (stage.joins.length > 0) return null;
  let names: string[];
  if (stage.index === 0) {
    const source = resolved.source;
    if (source.type !== "table") return null;
    names = source.relation.columns
      .filter((column) => column.primaryKey)
      .map((column) => column.name);
    if (names.length === 0) return null;
  } else {
    const before = resolved.stages[stage.index - 1];
    const key = before === undefined ? null : stageKey(resolved, before);
    if (key === null) return null;
    names = key;
  }
  const outputs: string[] = [];
  for (const name of names) {
    const output = stage.outputs.find((candidate) => readsSource(candidate.expr, name));
    if (output === undefined) return null;
    outputs.push(output.name);
  }
  return outputs;
}

/** Whether an expression is the stage input's column `name`, unchanged. */
function readsSource(expr: ResolvedExpr, name: string): boolean {
  return expr.kind === "column" && expr.column.from.kind === "source" && expr.column.name === name;
}

/** The output of the last stage an order key of it is, by name; undefined for one that is not an output. */
function outputOf(stage: ResolvedStage, expr: ResolvedExpr): string | undefined {
  if (expr.kind === "output") return expr.name;
  if (expr.kind === "custom")
    return stage.outputs.find((output) => output.name === expr.name)?.name;
  if (expr.kind !== "column") return undefined;
  const column = expr.column;
  return stage.outputs.find(
    (output) =>
      output.expr.kind === "column" &&
      output.expr.column.from.kind === column.from.kind &&
      output.expr.column.name === column.name &&
      output.expr.column.ref.join === column.ref.join &&
      JSON.stringify(output.expr.column.ref.via ?? null) === JSON.stringify(column.ref.via ?? null),
  )?.name;
}

/** What a reading's order is decided from. */
export interface ReadingSubject {
  /** The question's query, resolved; null for a question written in SQL. */
  resolved: ResolvedQuery | null;
  /** The answer's columns. */
  columns: readonly QueryColumn[];
  /** Whether no row policy narrows what the question reads. */
  unconditioned: boolean;
}

/**
 * The one total order a reading's windows of rows share, or why the table
 * cannot read on. The order is the view's sort (a header's), else the
 * question's own, made total by the answer's key; without a key, ties are
 * broken by every other column of the answer, each of which must sort (and
 * text only where the engine's order of it is total). A question that asks
 * for no order reads on only where its statement has no condition at all
 * and reads one table whole, in the order the engine reads it in for
 * nothing, or where the view groups its rows (which reads every row
 * already); nothing else is sorted that was not asked to be.
 */
export function readingOrder(
  subject: ReadingSubject,
  view: TableView,
  engine: ViewEngine,
): ReadingOrder | ViewRefusal {
  const { resolved, columns } = subject;
  const byName = new Map(columns.map((column) => [column.name, column]));
  const last = resolved?.stages.at(-1);
  const key = resolved === null ? null : resultKey(resolved);
  if (last !== undefined && last.limit !== undefined && (last.someRows || key === null)) {
    return refuse(
      "limited",
      "This question keeps only some of its rows, which can be different rows each time it runs, so the table cannot read on. Sort the question, or remove its limit.",
    );
  }
  // A pivot reads groups in their own total order, even when the
  // question's ungrouped rows would have no order at all.
  if (view.pivot) return { keys: [], unique: true };
  let keys: ReadingKey[] = view.sort.map((sort) => ({
    column: sort.column,
    direction: sort.direction,
  }));
  if (keys.length === 0 && last !== undefined && !last.someRows) {
    for (const order of last.orderBy) {
      const name = outputOf(last, order.expr);
      if (name === undefined) {
        keys = [];
        break;
      }
      keys.push({ column: name, direction: order.direction });
    }
  }
  if (keys.length === 0 && resolved !== null && subject.unconditioned) {
    const rows = rowsOf(resolved);
    const whole = rows.order === "none" ? rows.whole : undefined;
    const free = whole === undefined ? [] : engine.freeOrder(whole.relation);
    const outputs = free.map((name) =>
      last?.outputs.find((output) => readsSource(output.expr, name)),
    );
    if (free.length > 0 && outputs.every((output) => output !== undefined))
      keys = outputs.map((output) => ({ column: output.name, direction: "asc" }));
  }
  // A view that groups reads every row to group them already: a group's rows are listed in the
  // answer's key's order where nothing else orders them.
  if (keys.length === 0 && view.groups === undefined) {
    return refuse(
      "no-order",
      "These rows are in no particular order. Sort a column to read on: the database then sorts every row.",
    );
  }
  for (const sortKey of keys) {
    const column = byName.get(sortKey.column);
    if (!column || !viewSorts(column))
      return refuse(
        "unsortable",
        `“${column?.displayName ?? sortKey.column}” cannot be sorted in the database.`,
      );
  }
  const taken = new Set(keys.map((sortKey) => sortKey.column));
  const typeOf = (sortKey: ReadingKey) => byName.get(sortKey.column)?.baseType;
  if (key?.every((name) => byName.has(name))) {
    // A table's primary key is never missing; a grouping may be.
    const present =
      resolved?.source.type === "table" && resolved.stages.every((stage) => !stage.grouped);
    for (const name of key) {
      if (!taken.has(name))
        keys.push({ column: name, direction: "asc", ...(present ? { present } : {}) });
    }
    const counted = tiedText(keys, typeOf, engine);
    if (isViewRefusal(counted)) return counted;
    return { keys: counted, unique: true };
  }
  // No key: rows equal in every column are told apart by none, and need not be. Text is told
  // apart by its bytes after however it is sorted, so rows the database finds alike in every key
  // are the same rows.
  for (const column of columns) {
    if (!viewSorts(column))
      return refuse(
        "unsortable",
        `This table has no key, and “${column.displayName}” cannot be sorted, so rows that tie cannot be told apart. Filter it, or download it.`,
      );
    if (column.baseType === "string" && engine.textBytes === null)
      return refuse(
        "unsortable",
        `This table has no key, and this database compares text such as “${column.displayName}” loosely, so rows that tie cannot be told apart. Filter it, or download it.`,
      );
  }
  const told = engine.textBytes !== "own";
  const ordered = keys.flatMap((sortKey) =>
    told && typeOf(sortKey) === "string" ? [sortKey, bytesKey(sortKey)] : [sortKey],
  );
  for (const column of columns) {
    if (taken.has(column.name)) continue;
    const tie: ReadingKey = { column: column.name, direction: "asc" };
    ordered.push(told && column.baseType === "string" ? bytesKey(tie) : tie);
  }
  return { keys: ordered, unique: false };
}

/** A key of a column's text compared by its bytes, in the direction of `key`. */
const bytesKey = (key: ReadingKey): ReadingKey => ({
  column: key.column,
  direction: key.direction,
  ...(key.present === true ? { present: true } : {}),
  bytes: true,
});

/**
 * The keys of a list whose last are unique, with text told apart by its
 * bytes where a place counts the rows that tie on it: where the engine
 * does not give a time back exactly, a place stops at the first time and
 * counts the rows that share the keys before it (`placeLength`), so text
 * among those is followed by its bytes. Why the list cannot be read on,
 * where the engine compares text loosely and cannot write its bytes.
 */
function tiedText(
  keys: ReadingKey[],
  typeOf: (key: ReadingKey) => BaseType | undefined,
  engine: Pick<ViewEngine, "textBytes" | "exactTimes">,
): ReadingKey[] | ViewRefusal {
  if (engine.exactTimes || engine.textBytes === "own") return keys;
  const time = keys.findIndex((key) => typeOf(key) === "datetime");
  const text = keys.slice(0, Math.max(time, 0)).filter((key) => typeOf(key) === "string");
  if (text.length === 0) return keys;
  if (engine.textBytes === null)
    return refuse(
      "unsortable",
      "This database compares text loosely, and this table is sorted by text before a time, so rows that tie cannot be told apart. Sort it by one column, or filter it.",
    );
  return keys.flatMap((key, index) =>
    index < time && typeOf(key) === "string" && key.bytes !== true ? [key, bytesKey(key)] : [key],
  );
}

/** The comparisons a place's condition makes. */
export type PlaceOperator = "<" | "<=" | "=" | ">=" | ">";

/**
 * The types a place holds as the engine wrote them where it is `exact`
 * (`PLACE_TEXT`): a time, which the engine may store finer than shown, and
 * a date, which as shown (a day of the browser's calendar) may not read
 * back as the day the engine holds: one before Christ, or past a year of
 * four digits.
 */
const WRITTEN_PLACES: ReadonlySet<BaseType> = new Set(["datetime", "date"]);

/** A time as the engine wrote it for a place (`TimeDialect.exactTime` of `@novi/sql`). */
export const PLACE_TEXT = "novi-place-text";
/** A time compared with what `PLACE_TEXT` wrote of it, read back as the engine holds it. */
export const PLACE_COMPARE = "novi-place-compare";
/**
 * Whether a time is missing as the engine holds it, and so as an order
 * sorts it: one that is there and shows blank (an infinity, a year past the
 * calendar) keeps a place of its own among the others, unlike in `is-null`.
 */
export const PLACE_MISSING = "novi-place-missing";
/** Text as a value that sorts by its bytes (`TextBytes.order` of `@novi/sql`). */
export const PLACE_BYTES = "novi-place-bytes";
/** The text a column's value is compared by its bytes as (`TextBytes.text`), for a place to hold. */
export const PLACE_BYTES_TEXT = "novi-place-bytes-text";
/** Text compared by its bytes with text a place holds. */
export const PLACE_BYTES_COMPARE = "novi-place-bytes-compare";

/** Counts supplied by a pivot's grouping, before a page is selected. */
export const PIVOT_COUNT = "novi-pivot-count";

/** The millisecond a pivot groups a time by, including times finer than shown. */
export const VIEW_MILLISECOND = "novi-view-millisecond";

/**
 * The functions only a window's query calls, which no question names:
 * resolved through `windowResolveOptions`, written by `@novi/sql`. Text
 * they take is a place the server wrote, alike on every engine; a time, the
 * one the database holds and sorts by, though a result shows it blank.
 */
export const PLACE_FUNCTIONS: readonly FunctionDef[] = [
  {
    name: PIVOT_COUNT,
    kind: "aggregate",
    category: "aggregate",
    displayName: "Pivot count",
    description:
      "How many records this group holds, or how many groups or records in all: every record, or those with a value.",
    params: [{ name: "value", type: "any", optional: true }],
    options: z.strictObject({ of: z.enum(["members", "groups", "records"]) }),
    returns: "integer",
    missing: "never",
  },
  {
    name: VIEW_MILLISECOND,
    kind: "scalar",
    category: "time",
    displayName: "Millisecond",
    description: "The instant as a result holds it, in epoch milliseconds.",
    params: [{ name: "time", type: "temporal" }],
    returns: "integer",
    missing: "any",
    takesBlankTimes: true,
  },
  {
    name: PLACE_TEXT,
    kind: "scalar",
    category: "time",
    displayName: "As the database holds it",
    description: "A time as text the database reads back as the same time.",
    params: [{ name: "time", type: "temporal" }],
    returns: "string",
    missing: "any",
    takesBlankTimes: true,
  },
  {
    name: PLACE_COMPARE,
    kind: "scalar",
    category: "comparison",
    displayName: "Compared with a time as the database holds it",
    description: "Whether a time compares so with the time the text stands for.",
    params: [
      { name: "time", type: "temporal" },
      { name: "text", type: "string", literal: true },
    ],
    options: z.strictObject({ operator: z.enum(["<", "<=", "=", ">=", ">"]) }),
    returns: "boolean",
    missing: "never",
    takesBlankTimes: true,
    textRules: () => [],
  },
  {
    name: PLACE_MISSING,
    kind: "scalar",
    category: "comparison",
    displayName: "Missing as the database holds it",
    description: "Whether the database holds no time.",
    params: [{ name: "time", type: "temporal" }],
    returns: "boolean",
    missing: "never",
    takesBlankTimes: true,
  },
  {
    name: PLACE_BYTES,
    kind: "scalar",
    category: "text",
    displayName: "By its bytes",
    description: "Text as a value that sorts by its bytes, whatever its collation.",
    params: [{ name: "text", type: "string" }],
    returns: "string",
    missing: "any",
    textRules: () => [],
  },
  {
    name: PLACE_BYTES_TEXT,
    kind: "scalar",
    category: "text",
    displayName: "As compared by its bytes",
    description: "The text a value is compared by its bytes as.",
    params: [{ name: "text", type: "string" }],
    returns: "string",
    missing: "any",
    textRules: () => [],
  },
  {
    name: PLACE_BYTES_COMPARE,
    kind: "scalar",
    category: "comparison",
    displayName: "Compared by its bytes",
    description: "Whether text compares so with other text, by their bytes.",
    params: [
      { name: "text", type: "string" },
      { name: "other", type: "string", literal: true },
    ],
    options: z.strictObject({ operator: z.enum(["<", "<=", "=", ">=", ">"]) }),
    returns: "boolean",
    missing: "never",
    textRules: () => [],
  },
];

/**
 * Resolve options for a window's query: `options` with the place
 * functions (`PLACE_FUNCTIONS`) added, ahead of any of the same name.
 */
export function windowResolveOptions(options: ResolveOptions = {}): ResolveOptions {
  const base = options.functions ?? builtinFunctions();
  const own = new Map(PLACE_FUNCTIONS.map((def) => [def.name, def]));
  const functions: FunctionRegistry = {
    get: (name) => own.get(name) ?? base.get(name),
    list: () => [...base.list().filter((def) => !own.has(def.name)), ...own.values()],
    register: (def) => base.register(def),
  };
  const given = options.supports;
  if (given === undefined) return { ...options, functions };
  const supports: FunctionSupport = {
    has: (name, type) => own.has(name) || given.has(name, type),
  };
  return { ...options, functions, supports };
}

/**
 * A place in a list of a reading: after the rows (or groups) read so far.
 * `values` are the values of the order's keys, `types` their base types,
 * and `equal` how many rows read so far have those values, all at the end
 * of what was read. The next window reads from the first row whose keys
 * are at or after `values`, past `equal` rows. The server seals it, and
 * the page never reads it.
 *
 * Where it is `exact`, its times and dates are as the engine wrote them
 * (`PLACE_TEXT`), at the engine's own precision, and it holds every key,
 * so `equal` counts only rows alike in every key. Otherwise its times are
 * as shown, to the millisecond, which the engine may store finer, so it
 * holds the keys up to the first time and counts the rows that share them.
 */
export interface Place {
  values: (string | number | boolean | null)[];
  types: BaseType[];
  equal: number;
  exact?: true | undefined;
}

/**
 * How many of the keys a place holds values of: every one where its times
 * are exact, else up to and including the first time.
 */
export function placeLength(types: readonly BaseType[], exact = false): number {
  const time = types.indexOf("datetime");
  return exact || time === -1 ? types.length : time + 1;
}

/**
 * The place after a window: its last row's values of the first keys
 * (`placeLength`), and how many rows read so far have them. `rows` are the
 * window's rows' values of the order's keys, in order, its times as the
 * engine wrote them where `exact` (`WindowQuery.placeColumns`); `before`
 * the place it was read from and `skip` the rows it skipped past it. Null
 * where the window is empty, or where it was read past rows it skipped and
 * every one of its rows has the same values, so how many before it did is
 * not known (a later window then reads from an earlier place).
 */
export function placeAfter(
  rows: readonly (readonly (string | number | boolean | null)[])[],
  types: readonly BaseType[],
  before: Place | null,
  skip: number,
  exact = false,
): Place | null {
  const lastRow = rows.at(-1);
  if (lastRow === undefined) return null;
  const length = placeLength(types, exact);
  const values = lastRow.slice(0, length);
  const same = (row: readonly (string | number | boolean | null)[]) =>
    values.every((value, index) => row[index] === value);
  let run = 0;
  for (let index = rows.length - 1; index >= 0 && same(rows[index] ?? []); index--) run++;
  let equal = run;
  if (run === rows.length) {
    if (
      before !== null &&
      (before.exact === true) === exact &&
      before.values.length === length &&
      same(before.values)
    )
      equal = before.equal + skip + run;
    else if (skip > 0) return null;
  }
  return { values, types: types.slice(0, length), equal, ...(exact ? { exact: true } : {}) };
}

/**
 * Whether a window read from `before` ends at it, as no order of rows can:
 * its last row has the values `before` holds, but a row before it in the
 * window does not, where every row between two alike in the keys a place
 * holds is alike too. The database then finds rows tied that Novi does
 * not, and a place after the window would read the same rows again.
 * `rows` and `types` are as `placeAfter` takes them.
 */
export function placeStands(
  rows: readonly (readonly (string | number | boolean | null)[])[],
  types: readonly BaseType[],
  before: Place | null,
  exact = false,
): boolean {
  const last = rows.at(-1);
  if (before === null || last === undefined) return false;
  if ((before.exact === true) !== exact || before.values.length !== placeLength(types, exact))
    return false;
  const same = (row: readonly (string | number | boolean | null)[]) =>
    before.values.every((value, index) => row[index] === value);
  return same(last) && !rows.every(same);
}

/**
 * The condition of the rows at or after a place's values, in the order of
 * `keys` (missing values last in either direction): at each key before the
 * last held, after it, or equal and on to the next; at the last, at or
 * after it. A time of an exact place is compared with the text the engine
 * wrote of it (`PLACE_COMPARE`), and is missing only where the engine holds
 * none (`PLACE_MISSING`), as the order sorts it: one that shows blank would
 * else be read again after every place. Text is compared by its bytes where
 * its key says so (`PLACE_BYTES_COMPARE`). Undefined where a value is not
 * one of its type.
 */
export function placeCondition(
  keys: readonly ReadingKey[],
  place: Place,
  engine: Pick<ViewEngine, "exactDecimals"> = {},
): Expr | undefined {
  // Built from the last key held outwards.
  let condition: Expr | undefined;
  for (let index = place.values.length - 1; index >= 0; index--) {
    const key = keys[index];
    const value = place.values[index];
    const type = place.types[index];
    if (key === undefined || value === undefined || type === undefined) return undefined;
    const column = col(key.column);
    const exactly = WRITTEN_PLACES.has(type) && place.exact === true;
    const missing: Expr = call(exactly ? PLACE_MISSING : "is-null", [column]);
    if (value === null) {
      // Missing values come last: at or after a missing value is missing, and none is after it.
      condition = condition === undefined ? missing : call("and", [missing, condition]);
      continue;
    }
    const ascending = key.direction === "asc";
    const orMissing = (compared: Expr): Expr =>
      key.present === true ? compared : call("or", [compared, missing]);
    if (exactly || key.bytes === true) {
      if (typeof value !== "string") return undefined;
      const compare = (operator: PlaceOperator): Expr =>
        call(exactly ? PLACE_COMPARE : PLACE_BYTES_COMPARE, [column, lit(value)], { operator });
      const at = orMissing(compare(ascending ? ">=" : "<="));
      const after = orMissing(compare(ascending ? ">" : "<"));
      condition =
        condition === undefined ? at : call("or", [after, call("and", [compare("="), condition])]);
      continue;
    }
    const constant = placeConstant(value, type, engine.exactDecimals !== false);
    if (constant === undefined) return undefined;
    let at: Expr;
    let after: Expr;
    if (type === "boolean") {
      // True and false are not ordered by a comparison: false comes first ascending, true descending.
      if (typeof value !== "boolean") return undefined;
      const equal = call("=", [column, constant]);
      const later = value !== ascending;
      after = later ? orMissing(call("=", [column, lit(!value)])) : missing;
      at = later
        ? orMissing(call("or", [equal, call("=", [column, lit(!value)])]))
        : orMissing(equal);
    } else {
      at = orMissing(call(ascending ? ">=" : "<=", [column, constant]));
      after = orMissing(call(ascending ? ">" : "<", [column, constant]));
    }
    condition =
      condition === undefined
        ? at
        : call("or", [after, call("and", [call("=", [column, constant]), condition])]);
  }
  return condition;
}

/**
 * A place's value as the constant its condition compares with, as the
 * engine held it: a decimal of an engine whose decimals are exact as its
 * digits, bound exactly, since an engine compares a decimal with a double
 * as two doubles, which would find a decimal a double does not hold equal
 * to the place and leave it unread between two windows (such a place holds
 * no decimal a double does not, since such a window stops: `windowAnswer`
 * of the server, so its digits are the double's); a decimal of an engine
 * that holds them as doubles (`exactDecimals`), and any other value, as a
 * value of its type (`valueConstant`), which a number is the double of.
 */
function placeConstant(
  value: string | number | boolean,
  type: BaseType,
  exactDecimals: boolean,
): Expr | undefined {
  if (type !== "decimal" || typeof value !== "number" || !Number.isFinite(value) || !exactDecimals)
    return valueConstant(value, type);
  const exact = lit(decimalDigits(value), "number");
  return literalProblem(exact) === undefined ? exact : valueConstant(value, type);
}

/** A double's shortest digits, without an exponent (`1e-7` is `0.0000001`). */
function decimalDigits(value: number): string {
  const text = String(value);
  const scientific = /^(-?)(\d+)(?:\.(\d+))?e([+-]\d+)$/.exec(text);
  if (scientific === null) return text;
  const [, sign = "", whole = "", fraction = "", exponent = "0"] = scientific;
  const digits = whole + fraction;
  const point = whole.length + Number(exponent);
  if (point <= 0) return `${sign}0.${"0".repeat(-point)}${digits}`;
  if (point >= digits.length) return `${sign}${digits}${"0".repeat(point - digits.length)}`;
  return `${sign}${digits.slice(0, point)}.${digits.slice(point)}`;
}

/** The condition of the rows of the group at `path`: each level's column equal to its value. */
export function groupCondition(
  columns: readonly QueryColumn[],
  by: readonly string[],
  path: readonly ViewGroupValue[],
): Expr[] | undefined {
  const conditions: Expr[] = [];
  for (const [index, value] of path.entries()) {
    const name = by[index];
    const column = columns.find((candidate) => candidate.name === name);
    if (name === undefined || column === undefined) return undefined;
    if (value === null) {
      conditions.push(call("is-null", [col(name)]));
      continue;
    }
    const constant = valueConstant(value, column.baseType);
    if (constant === undefined) return undefined;
    conditions.push(call("=", [col(name), constant]));
  }
  return conditions;
}

/** Names of a window of groups' own columns. */
export const GROUP_VALUE = "__group";
export const GROUP_ROWS = "__rows";
export const GROUP_CHILDREN = "__children";
const NEXT_VALUE = "__next";

/** What a window reads, as a stage over the question, with what the compiler is told besides. */
export interface WindowQuery {
  query: StructuredQuery;
  /** The order of the list the window is part of: what a place is in. */
  keys: ReadingKey[];
  /**
   * For each key, the column of the window's statement the place after it
   * is made from: the key's own, or for a time held exactly, the column
   * with the engine's text of it (`PLACE_TEXT`), and for text compared by
   * its bytes where the engine reads the text it compares beside the
   * value (`TextBytesSupport` `read`), that text (`PLACE_BYTES_TEXT`).
   */
  placeColumns: string[];
  /** Whether its places hold times exactly (`Place.exact`). */
  exact: boolean;
  /** The columns of the statement that are the place's alone, which the page is never sent. */
  hidden: string[];
  /** Exact decimal projections, by the name carrying their text to their original name. */
  decimals?: ReadonlyMap<string, string>;
  /** Rows the statement skips (`OFFSET`): the place's equal rows and the window's skip. */
  offset: number;
}

/** What a window's query is built from. */
export interface WindowSubject {
  datasourceId: string;
  /** The answer's columns. */
  columns: readonly QueryColumn[];
  view: TableView;
  /** The reading's order of rows; unused for totals. */
  order: ReadingOrder;
  window: ViewWindow;
  /** The place the window reads after, as the server unsealed it. */
  place: Place | null;
  /**
   * What the window needs of the engine: whether it writes a time as text
   * it reads back as the same time, so places hold times exactly and go on
   * past them, and how it compares text by its bytes.
   */
  engine: Pick<ViewEngine, "textBytes" | "exactTimes" | "exactDecimals" | "groupedText">;
}

/** The prefix of the columns a window's statement holds a key's place value in, beside its own. */
const PLACE_COLUMN = "__place";

/**
 * The order's keys as a place reads them: for each key that is a time
 * (`isTime`), where the engine gives times back exactly, a column of the
 * statement's last stage with the engine's text of it; and for each key of
 * text compared by its bytes, where the engine compares other text than
 * the value it reads (`read`), a column with that text; added to `stage`.
 */
function placeColumnsOf(
  subject: WindowSubject,
  stage: Stage,
  keys: readonly ReadingKey[],
  isTime: (key: ReadingKey) => boolean,
  taken: readonly string[],
): Pick<WindowQuery, "placeColumns" | "exact" | "hidden"> {
  const placeColumns = keys.map((key) => key.column);
  const exact = subject.engine.exactTimes;
  const readText = subject.engine.textBytes === "read";
  const hidden: string[] = [];
  const custom: NamedExpr[] = [];
  keys.forEach((key, index) => {
    const column = col(key.column);
    const expr =
      exact && isTime(key)
        ? call(PLACE_TEXT, [column])
        : readText && key.bytes === true
          ? call(PLACE_BYTES_TEXT, [column])
          : undefined;
    if (expr === undefined) return;
    let name = `${PLACE_COLUMN}${index}`;
    while (taken.includes(name)) name = `_${name}`;
    custom.push({ name, expr });
    placeColumns[index] = name;
    hidden.push(name);
  });
  if (custom.length > 0) {
    stage.custom = [...(stage.custom ?? []), ...custom];
    stage.fields = [
      ...(stage.fields ?? []),
      ...custom.map((each) => ({ type: "custom" as const, name: each.name })),
    ];
  }
  return { placeColumns, exact, hidden };
}

/** A key as a statement orders by it: its column, or its text by its bytes. */
const orderOf = (key: ReadingKey): OrderBy => ({
  by: key.bytes === true ? call(PLACE_BYTES, [col(key.column)]) : col(key.column),
  direction: key.direction,
});

const sourceOf = (
  subject: Pick<WindowSubject, "datasourceId">,
  stages: Stage[],
): StructuredQuery => ({
  type: "structured",
  version: QUERY_VERSION,
  datasourceId: subject.datasourceId,
  source: { type: "question", questionId: VIEW_SOURCE },
  stages,
});

/**
 * Every row of the question in a reading's order (`readingOrder`), as a
 * stage over it (`VIEW_SOURCE`, which the caller supplies): a download of
 * a table in the order its windows list it, the question's columns and
 * nothing else. The caller compiles it with the download's row limit.
 */
export function orderedRowsQuery(subject: {
  datasourceId: string;
  columns: readonly QueryColumn[];
  order: ReadingOrder;
}): StructuredQuery {
  return sourceOf(subject, [
    {
      fields: subject.columns.map((column) => col(column.name)),
      orderBy: subject.order.keys.map(orderOf),
    },
  ]);
}

/** An aggregate of a view as the query's expression over a stage's rows. */
function aggregateExpr(aggregate: ViewAggregate): Expr {
  if (aggregate.of.kind === "rows") return call("count", []);
  return call(aggregate.of.function, [col(aggregate.of.column)]);
}

/**
 * The query a window is: the view as a stage over the question (`VIEW_SOURCE`,
 * which the caller supplies), its order, the group it is in, and the place it
 * reads after. The caller compiles it with the window's limit (and one row
 * more) and `offset`. Null where the place's values are not of their types;
 * why not, where the groups' order cannot be read on in the engine
 * (`tiedText`).
 */
export function windowQuery(subject: WindowSubject): WindowQuery | ViewRefusal | null {
  const { view, window, columns } = subject;
  if (view.pivot) return pivotQuery(subject, view.pivot);
  if (ofPivot(window)) return null;
  if (window.part === "totals") {
    const aggregations: NamedExpr[] = [
      { name: GROUP_ROWS, expr: call("count", []) },
      ...(view.totals ?? []).map((aggregate) => ({
        name: aggregate.name,
        expr: aggregateExpr(aggregate),
      })),
    ];
    return {
      query: sourceOf(subject, [{ aggregations }]),
      keys: [],
      placeColumns: [],
      exact: false,
      hidden: [],
      offset: 0,
    };
  }
  // A reading's places are all of one kind: one made otherwise does not go on here.
  if (subject.place !== null && (subject.place.exact === true) !== subject.engine.exactTimes)
    return null;
  const by = (view.groups?.by ?? []).map((grouping) => grouping.column);
  const filters = groupCondition(columns, by, window.parent);
  if (filters === undefined) return null;
  const offset = (subject.place?.equal ?? 0) + window.skip;
  const names = columns.map((column) => column.name);

  if (window.part === "rows") {
    const keys = subject.order.keys;
    const stage: Stage = {
      fields: columns.map((column) => col(column.name)),
      orderBy: keys.map(orderOf),
    };
    const where = [...filters];
    if (subject.place) {
      const condition = placeCondition(keys, subject.place, subject.engine);
      if (condition === undefined) return null;
      where.push(condition);
    }
    if (where.length > 0) stage.filters = where;
    const typeOf = new Map(columns.map((column) => [column.name, column.baseType]));
    const places = placeColumnsOf(
      subject,
      stage,
      keys,
      (key) => WRITTEN_PLACES.has(typeOf.get(key.column) ?? "unknown"),
      names,
    );
    return { query: sourceOf(subject, [stage]), keys, offset, ...places };
  }

  // A level of groups: its value, how many rows each holds and lists, and the view's aggregates.
  const groups = view.groups;
  const level = window.parent.length;
  const column = by[level];
  if (groups === undefined || column === undefined) return null;
  const leaf = level === by.length - 1;
  const stages: Stage[] = [];
  const aggregates = groups.aggregates;
  if (leaf) {
    stages.push({
      ...(filters.length > 0 ? { filters } : {}),
      breakouts: [{ name: GROUP_VALUE, expr: col(column) }],
      aggregations: [
        { name: GROUP_ROWS, expr: call("count", []) },
        ...aggregates.map((aggregate) => ({
          name: aggregate.name,
          expr: aggregateExpr(aggregate),
        })),
      ],
    });
  } else {
    // Its subgroups first, then the level over them: how many rows, how many subgroups.
    const next = by[level + 1] as string;
    const partial: NamedExpr[] = [{ name: GROUP_ROWS, expr: call("count", []) }];
    const merged: NamedExpr[] = [
      { name: GROUP_ROWS, expr: call("sum", [col(GROUP_ROWS)]) },
      { name: GROUP_CHILDREN, expr: call("count", []) },
    ];
    for (const aggregate of aggregates) {
      const name = aggregate.name;
      if (aggregate.of.kind === "rows") {
        partial.push({ name, expr: call("count", []) });
        merged.push({ name, expr: call("sum", [col(name)]) });
        continue;
      }
      const of = col(aggregate.of.column);
      switch (aggregate.of.function) {
        case "count":
        case "sum":
          partial.push({ name, expr: call(aggregate.of.function, [of]) });
          merged.push({ name, expr: call("sum", [col(name)]) });
          break;
        case "min":
        case "max":
          partial.push({ name, expr: call(aggregate.of.function, [of]) });
          merged.push({ name, expr: call(aggregate.of.function, [col(name)]) });
          break;
        case "avg":
          partial.push({ name: `${name}__sum`, expr: call("sum", [of]) });
          partial.push({ name: `${name}__count`, expr: call("count", [of]) });
          merged.push({
            name,
            expr: call("/", [
              call("sum", [col(`${name}__sum`)]),
              call("sum", [col(`${name}__count`)]),
            ]),
          });
          break;
      }
    }
    stages.push({
      ...(filters.length > 0 ? { filters } : {}),
      breakouts: [
        { name: GROUP_VALUE, expr: col(column) },
        { name: NEXT_VALUE, expr: col(next) },
      ],
      aggregations: partial,
    });
    stages.push({
      breakouts: [{ name: GROUP_VALUE, expr: col(GROUP_VALUE) }],
      aggregations: merged,
    });
  }
  // The order of the level's groups: the view's keys that order it, then the groups' own value.
  let keys: ReadingKey[] = [];
  for (const sort of groups.sort) {
    const name =
      sort.by.kind === "aggregate"
        ? sort.by.name
        : sort.by.column === column
          ? GROUP_VALUE
          : undefined;
    if (name !== undefined && !keys.some((key) => key.column === name))
      keys.push({ column: name, direction: sort.direction });
  }
  if (!keys.some((key) => key.column === GROUP_VALUE))
    keys.push({ column: GROUP_VALUE, direction: "asc" });
  // A group's value is one as the database groups it: no two tie on it, whatever its type.
  const grouping = columns.find((each) => each.name === column)?.baseType;
  const typeOf = (key: ReadingKey): BaseType | undefined => {
    if (key.column === GROUP_VALUE) return grouping === "string" ? undefined : grouping;
    const of = aggregates.find((aggregate) => aggregate.name === key.column)?.of;
    if (of?.kind !== "column" || (of.function !== "min" && of.function !== "max")) return undefined;
    return columns.find((each) => each.name === of.column)?.baseType;
  };
  const told = tiedText(keys, typeOf, subject.engine);
  if (isViewRefusal(told)) return told;
  keys = told;
  const outputs = [
    GROUP_VALUE,
    GROUP_ROWS,
    ...(leaf ? [] : [GROUP_CHILDREN]),
    ...aggregates.map((aggregate) => aggregate.name),
  ];
  const ordered: Stage = {
    fields: outputs.map((name) => col(name)),
    orderBy: keys.map(orderOf),
  };
  if (subject.place) {
    const condition = placeCondition(keys, subject.place, subject.engine);
    if (condition === undefined) return null;
    ordered.filters = [condition];
  }
  // A group's time or date is its value's, or an aggregate's: the earliest or latest of such a
  // column.
  const times = new Set<string>();
  if (WRITTEN_PLACES.has(columns.find((each) => each.name === column)?.baseType ?? "unknown"))
    times.add(GROUP_VALUE);
  for (const aggregate of aggregates) {
    const of = aggregate.of;
    if (of.kind !== "column" || (of.function !== "min" && of.function !== "max")) continue;
    if (WRITTEN_PLACES.has(columns.find((each) => each.name === of.column)?.baseType ?? "unknown"))
      times.add(aggregate.name);
  }
  const places = placeColumnsOf(subject, ordered, keys, (key) => times.has(key.column), outputs);
  stages.push(ordered);
  return { query: sourceOf(subject, stages), keys, offset, ...places };
}

/**
 * A pivot's keys across, its totals (including the two lengths), and a
 * block of its cells. The keys across are one grouping, so each comes with
 * its records and its totals at no statement of their own, however many
 * there are. A block is one grouping down, with conditional inputs to the
 * aggregates. Counts distinguish a missing value from no records. An
 * unconditioned aggregate totals even the keys beyond the bound.
 *
 * A page of rows (`pivot`) groups and orders the whole input. The cells of
 * rows read before (`cells`) group those rows alone and order nothing, so
 * a block across beside another costs no sort and holds the same rows. A
 * block also counts the records its keys have to account for
 * (`pivotColumns.within`), and a page that groups the whole input those of
 * its keys in all of it (`pivotColumns.shown`), so its reader finds a
 * heading that came or went without every heading in its statement.
 */
function pivotQuery(subject: WindowSubject, pivot: ViewPivot): WindowQuery | ViewRefusal | null {
  const { window, columns, engine, place } = subject;
  if ("parent" in window) return null;
  const block = window.part === "pivot" || window.part === "cells" ? window : null;
  if (block && block.keys.length > pivot.maxKeys) return null;
  const down = columns.find((c) => c.name === pivot.by[0]?.column);
  const across = columns.find((c) => c.name === pivot.across.column);
  if (!down || !across) return null;
  const names = namesOfPivot;
  const bytes = (column: QueryColumn) => column.baseType === "string" && engine.textBytes !== "own";
  const compared = [down, across].concat(
    pivot.aggregates.flatMap(({ of }) =>
      of.kind === "column" && of.function === "only"
        ? columns.filter((column) => column.name === of.column)
        : [],
    ),
  );
  if (engine.textBytes === null && !engine.groupedText && compared.some(bytes))
    return refuse(
      "unsortable",
      "This database cannot tell these text values apart. Choose other columns.",
    );
  const pivotValue = (column: QueryColumn) =>
    WRITTEN_PLACES.has(column.baseType)
      ? call(VIEW_MILLISECOND, [col(column.name)])
      : col(column.name);
  const exact = (column: QueryColumn) =>
    bytes(column) ? call(PLACE_BYTES, [pivotValue(column)]) : pivotValue(column);
  const constantOf = (column: QueryColumn, key: string | number | boolean) =>
    placeConstant(
      key,
      WRITTEN_PLACES.has(column.baseType) ? "integer" : column.baseType,
      engine.exactDecimals !== false,
    );
  /** The key across compared with one that is there. */
  const comparedWith = (
    operator: PlaceOperator,
    key: string | number | boolean,
  ): Expr | undefined => {
    const value = pivotValue(across);
    if (bytes(across))
      return typeof key === "string"
        ? call(PLACE_BYTES_COMPARE, [value, lit(key)], { operator })
        : undefined;
    const constant = constantOf(across, key);
    return constant && call(operator, [value, constant]);
  };
  const matches = (key: ViewGroupValue): Expr | undefined =>
    key === null ? call("is-null", [pivotValue(across)]) : comparedWith("=", key);
  /**
   * The records whose key across is past the key before the block and up to
   * its last. The missing key comes last in either direction. Yes and no
   * have no order to compare by, and are never more than a block.
   */
  const within = ({ keys, past, last }: ViewPivotBlock): Expr | undefined => {
    if (across.baseType === "boolean") return undefined;
    const ascending = pivot.acrossOrder === "asc";
    const end = keys.at(-1);
    const upTo =
      last || end === null || end === undefined
        ? undefined
        : comparedWith(ascending ? "<=" : ">=", end);
    if (past === undefined || past === null) return upTo;
    const after = comparedWith(ascending ? ">" : "<", past);
    if (!after) return undefined;
    return upTo
      ? call("and", [after, upTo])
      : call("or", [after, call("is-null", [pivotValue(across)])]);
  };
  /** The records of the rows named. */
  const among = (rows: readonly ViewGroupValue[]): Expr | undefined => {
    const values: Expr[] = [];
    for (const key of rows) {
      const value =
        key === null
          ? lit(null)
          : !bytes(down)
            ? constantOf(down, key)
            : typeof key === "string"
              ? call(PLACE_BYTES, [lit(key)])
              : undefined;
      if (!value) return undefined;
      values.push(value);
    }
    return call("in", [exact(down), ...values]);
  };
  const countKeys = (column: QueryColumn) =>
    call("+", [
      call("count-distinct", [exact(column)]),
      call("case", [
        call("<", [call("count", [pivotValue(column)]), call("count", [])]),
        lit(1),
        lit(0),
      ]),
    ]);
  const aggregations: NamedExpr[] = [];
  const decimals = new Set<string>();
  const hidden: string[] = [];
  // Project each conditional input once. The next stage compares the
  // two endpoints in their own type, including exact decimals.
  const inputs: NamedExpr[] = [];
  const keptInputs = new Set([down.name, across.name]);
  for (const { of } of pivot.aggregates)
    if (of.kind === "column" && of.function !== "only") keptInputs.add(of.column);
  // Not every engine has a least yes or no. They are compared as 1 and 0,
  // written once for a column and read by name under every heading.
  const flags = new Map<string, NamedExpr>();
  const flagOf = (column: QueryColumn): Expr => {
    let flag = flags.get(column.name);
    if (!flag) {
      let name = `__flag${flags.size}`;
      while (columns.some((each) => each.name === name)) name += "_";
      const value = col(column.name);
      flag = {
        name,
        expr: call("case", [
          call("=", [value, lit(true)]),
          lit(1),
          call("=", [value, lit(false)]),
          lit(0),
        ]),
      };
      flags.set(column.name, flag);
    }
    return col(flag.name);
  };
  const computed: NamedExpr[] = [];
  const endpoints = new Map<string, { low: Expr; high: Expr; bytes?: true }>();
  const outputNames: string[] = [];
  const add = (name: string, expr: Expr) => {
    aggregations.push({ name, expr });
    outputNames.push(name);
  };
  const measure = (name: string, aggregate: ViewAggregate, condition?: Expr, several?: string) => {
    const of = aggregate.of;
    if (of.kind === "rows") {
      add(name, condition ? call("count-if", [condition]) : call("count", []));
      return;
    }
    const column = columns.find((each) => each.name === of.column);
    if (!column) return;
    const value = pivotValue(column);
    const input = (each: Expr) => (condition ? call("case", [condition, each]) : each);
    if (of.function === "only") {
      const flag = column.baseType === "boolean";
      const text = bytes(column);
      const i = inputs.length;
      let field = `__v${i}`;
      while (keptInputs.has(field)) field += "_";
      inputs.push({ name: field, expr: input(flag ? flagOf(column) : value) });
      const lo = `__lo${i}`,
        hi = `__hi${i}`;
      // A collation can find different texts equal. Their bytes tell them
      // apart, and where those agree every text of the cell is the one.
      const each = text ? call(PLACE_BYTES, [col(field)]) : col(field);
      aggregations.push(
        { name: lo, expr: call("min", [each]) },
        { name: hi, expr: call("max", [each]) },
      );
      const low = col(lo),
        high = col(hi);
      let sole: Expr = low;
      if (flag) sole = call("=", [low, lit(1)]);
      if (text) {
        const one = `__one${i}`;
        // A place holds this text, so it is the text the bytes are of.
        const written =
          engine.textBytes === "read" ? call(PLACE_BYTES_TEXT, [col(field)]) : col(field);
        aggregations.push({ name: one, expr: call("min", [written]) });
        sole = col(one);
      }
      endpoints.set(name, { low, high, ...(text ? { bytes: true } : {}) });
      computed.push({ name, expr: call("case", [call("=", [low, high]), sole]) });
      outputNames.push(name);
      if (several) {
        computed.push({
          name: several,
          expr: call("<", [low, high]),
        });
        outputNames.push(several);
      }
    } else add(name, call(of.function, [input(value)]));
    if (
      column.baseType === "decimal" &&
      engine.exactDecimals !== false &&
      of.function !== "count" &&
      of.function !== "avg"
    )
      decimals.add(name);
  };
  const summary = window.part === "totals";
  const readingKeys = window.part === "across";
  const count = (of: "members" | "records" | "groups", value: Expr[] = []) =>
    call(PIVOT_COUNT, value, { of });
  if (summary) {
    add(names.rows, countKeys(down));
    add(names.across, countKeys(across));
    add(names.records, count("members"));
  } else {
    add(names.members, count("members"));
    // A place by the grouping's own key can narrow the input before
    // grouping, and rows named do. Never expand that read just to recount
    // the answer.
    if (window.part === "pivot" && pivotGroupsAll(pivot, place !== null)) {
      add(names.rows, count("groups"));
      add(names.records, count("records"));
      if (window.keys.length) {
        const [first, ...others] = window.keys.map(matches);
        if (!first || others.includes(undefined)) return null;
        const any = others.length ? call("or", [first, ...(others as Expr[])]) : first;
        add(names.shown, count("records", [call("case", [any, lit(1)])]));
      }
    }
  }
  if (block) {
    const accounted = pivotCountsWithin(block) ? within(block) : undefined;
    if (accounted) add(names.within, call("count-if", [accounted]));
    for (const [index, key] of block.keys.entries()) {
      const condition = matches(key);
      if (!condition) return null;
      add(names.count(index), call("count-if", [condition]));
      for (const [i, each] of pivot.aggregates.entries())
        measure(names.cell(index, i), each, condition, names.several(index, i));
    }
  }
  // A row's totals over every key, a key's over every row, and of everything.
  const totalled = summary
    ? pivot.totals.row && pivot.totals.columns
    : readingKeys
      ? pivot.totals.row
      : pivot.totals.columns;
  if (totalled) for (const [i, each] of pivot.aggregates.entries()) measure(names.total(i), each);
  const keys: ReadingKey[] = [];
  const grouping = readingKeys ? across : down;
  const grouped: Stage = { aggregations };
  if (!summary) {
    grouped.breakouts = [{ name: names.key, expr: pivotValue(grouping) }];
    if (bytes(grouping)) grouped.breakouts.push({ name: "__bytes", expr: exact(grouping) });
    if (grouping.baseType === "decimal" && engine.exactDecimals !== false) decimals.add(names.key);
    if (window.part === "pivot") {
      for (const { by, direction } of pivot.sort) {
        if (by.kind === "grouping") {
          keys.push({ column: names.key, direction, ...(bytes(grouping) ? { bytes: true } : {}) });
          break;
        }
        const at = pivot.aggregates.findIndex((each) => each.name === by.name);
        const aggregate = pivot.aggregates[at];
        if (!aggregate) return null;
        const index = by.kind === "cell" ? window.keys.indexOf(by.across) : -1;
        let name = by.kind === "total" ? names.total(at) : names.cell(index, at);
        // A sort may name a key past the columns shown, or a hidden total.
        let members = by.kind === "cell" ? names.count(index) : undefined;
        if (!outputNames.includes(name)) {
          name = `__sort${keys.length}`;
          const condition = by.kind === "cell" ? matches(by.across) : undefined;
          if (by.kind === "cell" && !condition) return null;
          if (condition) {
            members = `__members${keys.length}`;
            add(members, call("count-if", [condition]));
            hidden.push(members);
          }
          measure(name, aggregate, condition);
          hidden.push(name);
        }
        // Values first in either direction, then several, missing, absent.
        // The rank is a key of the continuation, including a hidden sort.
        const ends = endpoints.get(name);
        if (members || ends) {
          const rank = `__rank${keys.length}`;
          const args: Expr[] = [];
          if (members) args.push(call("=", [col(members), lit(0)]), lit(3));
          if (ends) args.push(call("<", [ends.low, ends.high]), lit(1));
          args.push(call("is-null", [ends?.low ?? col(name)]), lit(2), lit(0));
          computed.push({ name: rank, expr: call("case", args) });
          outputNames.push(rank);
          hidden.push(rank);
          keys.push({ column: rank, direction: "asc", present: true });
        }
        keys.push({ column: name, direction, ...(ends?.bytes ? { bytes: true } : {}) });
      }
    }
    if (window.part !== "cells" && !keys.some((key) => key.column === names.key))
      keys.push({
        column: names.key,
        direction: readingKeys ? pivot.acrossOrder : "asc",
        ...(bytes(grouping) ? { bytes: true } : {}),
      });
  }

  const outputs = [...(summary ? [] : [names.key]), ...outputNames];
  const stages = [grouped];
  if (inputs.length)
    stages.unshift({
      custom: inputs,
      fields: [
        ...[...keptInputs].map((name) => col(name)),
        ...inputs.map(({ name }) => custom(name)),
      ],
    });
  if (flags.size) {
    // What the stage above reads besides: the axes, and every value that is no flag.
    const beside = new Set(keptInputs);
    for (const { of } of pivot.aggregates)
      if (of.kind === "column" && !flags.has(of.column)) beside.add(of.column);
    stages.unshift({
      custom: [...flags.values()],
      fields: [
        ...[...beside].map((name) => col(name)),
        ...[...flags.values()].map(({ name }) => custom(name)),
      ],
    });
  }
  if (computed.length) {
    const derived = new Set(computed.map(({ name }) => name));
    stages.push({
      custom: computed,
      fields: outputs.map((name) => (derived.has(name) ? custom(name) : col(name))),
    });
  }
  if (window.part === "cells") {
    const condition = among(window.rows);
    const first = stages[0];
    if (!condition || !first) return null;
    first.filters = [condition];
  }
  const ordered: Stage = { fields: outputs.map((name) => col(name)) };
  if (keys.length) ordered.orderBy = keys.map(orderOf);
  if (place) {
    const condition = placeCondition(keys, place, engine);
    if (!condition) return null;
    ordered.filters = [condition];
  }
  // Send exact digits after grouping and sorting. A place compares them as
  // numbers in the stage above the grouping, before this projection.
  const projected = new Map<string, string>();
  if (decimals.size) {
    ordered.custom = [...decimals].map((name, i) => {
      const output = `__digits${i}`;
      projected.set(name, output);
      return { name: output, expr: call("to-text", [col(name)]) };
    });
    ordered.fields = outputs.map((name) => {
      const output = projected.get(name);
      return output ? { type: "custom", name: output } : col(name);
    });
  }
  return {
    query: sourceOf(subject, [...stages, ordered]),
    keys,
    hidden,
    placeColumns: keys.map((key) => projected.get(key.column) ?? key.column),
    decimals: new Map([...projected].map(([name, output]) => [output, name])),
    exact: false,
    offset: "skip" in window ? (place?.equal ?? 0) + window.skip : 0,
  };
}
