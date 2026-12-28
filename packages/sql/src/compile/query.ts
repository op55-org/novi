import type {
  ColumnInfo,
  Expr,
  FieldOrigin,
  Join,
  NativeQuery,
  ParameterValues,
  QueryColumn,
  RelationInfo,
  TableSource,
  TemplateTag,
} from "@novi/core";
import { formulasTooDeep, isTemporal, NoviError, SQL_LANGUAGE, storedName } from "@novi/core";
import {
  hasErrors,
  type JoinColumn,
  PLACE_BYTES,
  type ResolvedExpr,
  type ResolvedNamed,
  type ResolvedQuery,
  type ResolvedRelation,
  type ResolvedStage,
  resolveTableExpression,
  type ScopeColumn,
  schemaPath,
  underlyingColumn,
} from "@novi/query";
import type { Compiled, Dialect, Presence, StoredRead, TimeRep } from "../dialect.ts";
import type { NativeSource } from "../native/columns.ts";
import { nativeFragment } from "../native/render.ts";
import { chunkSize, empty, ident, join, mayFail, raw, type Sql, sql, word } from "../sql.ts";
import { type Applied, AppliedValues, NAMED_SIZE } from "./applied.ts";
import {
  bounded,
  type ColumnReader,
  ExprCompiler,
  Statement,
  storedColumn,
  storedPresence,
} from "./expr.ts";
import { listedBy } from "./functions.ts";
import { splitGroups } from "./groups.ts";
import { intoQuestion, withFiltersMoved } from "./move.ts";
import { passedOn, presence, presentAt, readable } from "./presence.ts";
import {
  GROUP_SHARED_SIZE,
  instantReads,
  pairwise,
  SHARED_SIZE,
  shareFinder,
  withShared,
} from "./share.ts";
import { limited } from "./window.ts";

/**
 * Statements: stages as nested `SELECT`s over the source, explicit and
 * foreign-key joins, row policies where tables are read, and saved questions
 * inlined as subqueries.
 */

/** A table, as row policies name it. */
export interface TableRef {
  schema: string | null;
  table: string;
}

/**
 * A saved question used as a source or joined, supplied by the caller: a
 * structured one already resolved, or a native one with its tag values.
 */
export type NestedQuestion =
  | { type: "structured"; resolved: ResolvedQuery }
  | {
      type: "native";
      query: NativeQuery;
      values: ParameterValues;
      /** A view of a SQL table depends on every column sealed for the reading. */
      whole?: boolean;
    }
  /**
   * An input of a question over several data sources, loaded where they
   * are combined into the table `table` (`i1`, `i2`, …: a name the
   * compiler checks, never one a database or a person wrote), whose
   * columns are `c0`, `c1`, … in the order of the question's columns.
   */
  | { type: "input"; table: string; columns: readonly InputColumn[] };

/** A column of an input as it was loaded: its type there, and how it reads as a time. */
export interface InputColumn {
  databaseType: string;
  /** For a date or a date and time: an instant, a reading on a zone's clock, or a day. */
  time?: TimeRep | undefined;
}

/** The tables inputs are loaded into: `i` and a number. */
const INPUT_TABLE = /^i[1-9][0-9]{0,3}$/;

/** What statements need beyond the dialect and times. */
export interface StatementOptions {
  /** Checks of the final outputs used as stored keys in a combined question. */
  transferChecks?: readonly (string | undefined)[] | undefined;
  /**
   * Set where the answer is loaded into columns of one kind each, as an input
   * of a combined question is: an output of no one kind is then refused.
   */
  transferred?: true | undefined;
  /** The row policy of a table, with user attributes already replaced by constants. */
  rowPolicy?: ((table: TableRef) => Expr | undefined) | undefined;
  /** Saved questions the query reads, by id. */
  questions?: Readonly<Record<string, NestedQuestion>> | undefined;
  /** The current time, for native queries' relative dates. Epoch milliseconds. */
  now?: number | undefined;
  /**
   * Rows the statement skips before its first, after its order and before
   * its limit: a window of its rows (`Dialect.offset`). Only the last
   * stage's rows are skipped, and only where it has a limit.
   */
  offset?: number | undefined;
  /**
   * What the metadata says of a native question's field-filter column, so a
   * native question nested here reads its fields as it does when run alone.
   */
  field?: ((field: NonNullable<TemplateTag["field"]>) => ColumnInfo | undefined) | undefined;
  /**
   * Set where the last step lists its grouping's values to filter by: bytes
   * are none of them (`ofChoices`), and they are any values up to the limit,
   * which may be found sooner than by reading the table (`Dialect.valuesLook`).
   */
  choices?: true | undefined;
}

/** How many saved question bodies one statement may hold, repeats counted. */
export const MAX_QUESTION_READS = 64;
/** How many times one statement may read a table, repeats counted. */
export const MAX_TABLE_READS = 256;

/**
 * The most a statement may come to where the dialect's planner may merge
 * each select of parts computed once (`layers`) back into the selects that
 * read it, copying each part into each of its uses, and no fence stops it
 * (`Dialect.mergesSubqueries`): the size of the statement so copied. A larger one is refused before it
 * runs, rather than left to exhaust the planner's memory.
 */
export const MAX_MERGED_SIZE = 1_000_000;

/** How many times the rows looked at a table holds before a look is worth its cost where it finds too little. */
const WORTH_A_LOOK = 2;

/** How each output of a step after its groupings is merged so; undefined where one of them is not. */
function mergesOf(stage: ResolvedStage): string[] | undefined {
  const merges: string[] = [];
  for (const { expr } of stage.outputs.slice(stage.breakouts.length)) {
    const merge = expr.kind === "call" ? expr.fn.mergedBy : undefined;
    if (merge === undefined) return undefined;
    merges.push(merge.toUpperCase());
  }
  return merges;
}

/** What is known of each column a subquery returns, by position. */
interface SubqueryColumn extends Carried {
  /** In a step compiled `AsKept`: whether its groupings alone decide the value, so no aggregate does. */
  steady?: boolean | undefined;
  /** A stored value carried beside its projection for an outer join. */
  keyAlias?: string | undefined;
  /** Its generated alias in the subquery (`c3`). */
  alias: string;
  /**
   * Whether the value is as the database stores it, the dialect's
   * treatment of its type (`Dialect.storedText`) not yet applied: a native
   * question's column. A column a stage computed holds what it computed.
   */
  stored?: boolean | undefined;
  /**
   * The date-and-time type of a native question's column that its dialect
   * does not classify (`Dialect.nativeTimes`): the column is refused where
   * it is read.
   */
  unclassified?: string | undefined;
  /** For what an earlier step computed: whether it may fail for some row (`Sql.mayFail`). */
  mayFail?: boolean | undefined;
}

/**
 * What a value keeps when it is selected as a column and read from there in
 * the select or stage after: its type, how it reads as a time, and what a
 * dialect knows of its width.
 */
type Carried = Pick<
  Compiled,
  | "type"
  | "time"
  | "reading"
  | "databaseType"
  | "digits"
  | "widthUnknown"
  | "bucket"
  | "nonFinite"
  | "present"
  | "mixed"
>;

/**
 * The facts of `value` that a column holding it keeps (`Carried`). A
 * bucket keeps its unit, not the time it truncated, which is not read
 * where the column is. A test that the value reads is still of the column
 * it was kept in: what reads the value from another points it there
 * (`readFrom`).
 */
const carried = (value: Carried): Carried => ({
  type: value.type,
  time: value.time,
  reading: value.reading,
  databaseType: value.databaseType,
  digits: value.digits,
  widthUnknown: value.widthUnknown,
  bucket: value.bucket === undefined ? undefined : { unit: value.bucket.unit },
  nonFinite: value.nonFinite,
  present: value.present,
  mixed: value.mixed,
});

/** A value a select passed on (`passedOn`), read from `column` of that select. */
const readFrom = (
  column: Sql,
  value: Carried & { sql?: Sql; mayFail?: boolean | undefined },
): Compiled => ({
  sql: (value.mayFail ?? value.sql?.mayFail) ? mayFail(column) : column,
  ...carried(value),
  present: presentAt(value.present, column),
});

/**
 * `value` as a step groups by it. Values that read as blank (a time no
 * result shows, a blank kept in a column of numbers) are one group with the
 * missing ones, and the column behind them, handed on for a later join
 * (`Compiled.keyValue`), would tell them apart again: it is handed on only
 * where the value reads, as only such a value is ever matched. Text is there
 * wherever its column is.
 */
function groupedBy(value: Compiled): Compiled {
  const read = readable(value);
  if (read.keyValue === undefined || read.type === "string") return read;
  return { ...read, keyValue: sql`CASE WHEN ${read.sql} IS NOT NULL THEN ${read.keyValue} END` };
}

/** Whether an output is an aggregate itself, and not something made of one. */
const isAggregate = (expr: ResolvedExpr | undefined): boolean =>
  expr?.kind === "call" && expr.fn.kind === "aggregate";

/** Whether a value of `type` is a number whose width a dialect may need to know. */
const exactNumber = (type: Compiled["type"]): boolean => type === "integer" || type === "decimal";

/** The first groups of a step in the order of its groupings, and how many of them (`firstGroups`). */
interface FirstGroups {
  /** Every grouping, by its place among the step's outputs, in the order the step sorts by them. */
  order: { index: number; direction: "asc" | "desc" }[];
  count: number;
}

/** The groups a step keeps at `count`, where its groupings alone order them; undefined for another step. */
function firstOf(stage: ResolvedStage, count: number | undefined): FirstGroups | undefined {
  const groupings = stage.breakouts.length;
  if (count === undefined || !stage.grouped || stage.someRows) return undefined;
  const directions = new Map<number, "asc" | "desc">();
  for (const { expr, direction } of stage.orderBy) {
    // Groups told apart already are in no order an output after that could change.
    if (directions.size === groupings) break;
    if (expr.kind !== "output" || expr.index >= groupings) return undefined;
    if (!directions.has(expr.index)) directions.set(expr.index, direction);
  }
  for (let index = 0; index < groupings; index++) {
    if (!directions.has(index)) directions.set(index, "asc");
  }
  return { order: [...directions].map(([index, direction]) => ({ index, direction })), count };
}

/**
 * Whether a step of a question, or of the saved questions it begins from,
 * groups by a time with no limit of its own, and the steps after it join
 * nothing: the last one's limit can then end the read early where the
 * times are grouped as they are kept.
 */
function groupsBeforeLast(
  query: ResolvedQuery,
  questions: Readonly<Record<string, NestedQuestion>>,
): boolean {
  let last: ResolvedStage | undefined;
  let from: ResolvedQuery | undefined = query;
  for (let depth = 0; from !== undefined && depth <= MAX_DEPTH; depth++) {
    for (const stage of [...from.stages].reverse()) {
      if (last !== undefined) {
        if (last.joins.length > 0 || last.via.length > 0 || stage.limit !== undefined) return false;
        const { grouped, breakouts } = stage;
        if (grouped && breakouts.some(({ expr }) => expr.kind !== "call" && isTemporal(expr.type)))
          return true;
      }
      last = stage;
    }
    const nested: NestedQuestion | undefined =
      from.source.type === "question" ? questions[from.source.questionId] : undefined;
    from = nested?.type === "structured" ? nested.resolved : undefined;
  }
  return false;
}

/** Something a stage reads from: a table, a subquery, or a common table expression. */
interface FromItem {
  /** The `FROM` item with its alias. */
  sql: Sql;
  alias: string;
  /** For subqueries: their columns by position. */
  columns?: SubqueryColumn[] | undefined;
  /** Which of a SQL question's columns this statement actually references. */
  used?: Set<number>;
  /** Which SQL question a run-time type check belongs to. */
  nativeIndex?: number;
  /** Its column that marks the rows made from a blank or a missing time (`AsKept`). */
  mark?: string | undefined;
  /** For a table read as it is, with no row policy: its name. */
  table?: Sql;
}

/**
 * How the steps of a question are compiled whose times are grouped as they
 * are kept in every step, a blank one apart from the missing
 * (`QueryCompiler.eitherWay`). Each row says in a column of its own, its
 * mark, whether such a time went into it: `BLANK` for one that is there
 * and does not read, `MISSING` for one that is not there. No filter of a
 * later step drops a row marked `BLANK`.
 *
 * A later step takes such a time as it is: a grouping, a sort key, a column
 * it passes on, or what a filter compares (`takesAsIs`). A value made of one
 * is not what it is made of a missing time: it may sort elsewhere, and
 * making it may fail. So may any other computed for a row that a filter
 * would have dropped.
 */
interface AsKept {
  /** Set where a step is in no form whose first rows can be told to be right. */
  refused: boolean;
  /** How many groupings are times as they are kept. */
  times: number;
  /** Whether a filter has let marked rows through that it would have dropped. */
  loosened: boolean;
}

const BLANK = 2;
const MISSING = 1;

/** A sort key a stage's rows keep for the stage after it: a column of its select and a direction. */
interface OrderKey {
  alias: string;
  direction: "asc" | "desc";
}

/** A compiled query or stage: its `SELECT`, and what each output column holds. */
export interface CompiledSelect {
  sql: Sql;
  columns: SubqueryColumn[];
  /** The order its rows keep for the stage after it, as columns of its select; empty when none. */
  order: OrderKey[];
  /** The column that marks its rows (`AsKept`). */
  mark?: string | undefined;
  /** Where asked for (`stage`'s `sorted`): what its rows are sorted by, as columns of its select. */
  sorted?:
    | {
        by: OrderKey[];
        /** Whether no two rows tie, its groupings being among what it is sorted by. */
        total: boolean;
        /** Whether the first of them is the only time as it is kept (`AsKept`). */
        timeFirst: boolean;
      }
    | undefined;
}

const MAX_DEPTH = 8;

const STRATEGY: Record<Join["strategy"], string> = {
  left: "LEFT JOIN",
  inner: "INNER JOIN",
  right: "RIGHT JOIN",
  full: "FULL JOIN",
};

/** The custom columns an expression refers to, by index; it does not look inside their definitions. */
function customsUsed(expr: ResolvedExpr, into: Set<number>): Set<number> {
  const stack: ResolvedExpr[] = [expr];
  while (stack.length > 0) {
    const next = stack.pop() as ResolvedExpr;
    if (next.kind === "custom") into.add(next.index);
    else if (next.kind === "call") stack.push(...next.args);
  }
  return into;
}

/** The columns of the stage's scope an expression reads itself, not through custom columns. */
function columnsRead(expr: ResolvedExpr, into: Map<string, ScopeColumn>): void {
  const stack: ResolvedExpr[] = [expr];
  while (stack.length > 0) {
    const next = stack.pop() as ResolvedExpr;
    if (next.kind === "column") into.set(columnKey(next.column), next.column);
    else if (next.kind === "call") stack.push(...next.args);
  }
}

/** The columns of the stage's scope an expression reads, custom columns' definitions included. */
function columnsUsed(expr: ResolvedExpr, into: Map<string, ScopeColumn>): void {
  const stack: ResolvedExpr[] = [expr];
  const seen = new Set<ResolvedExpr>();
  while (stack.length > 0) {
    const next = stack.pop() as ResolvedExpr;
    if (seen.has(next)) continue;
    seen.add(next);
    if (next.kind === "column") into.set(columnKey(next.column), next.column);
    else if (next.kind === "custom") stack.push(next.definition);
    else if (next.kind === "call") stack.push(...next.args);
  }
}

/** Whether an expression reads a column, or one that `test` holds for. */
function readsColumn(expr: ResolvedExpr, test: (column: ScopeColumn) => boolean = () => true) {
  const used = new Map<string, ScopeColumn>();
  columnsUsed(expr, used);
  return [...used.values()].some(test);
}

const isTimeColumn = (column: ScopeColumn): boolean => isTemporal(column.baseType);

/**
 * Whether an expression takes what it reads as it is: a column, an
 * aggregate that never fails (`FunctionDef.neverFails`: the count, the
 * least or the greatest) of one that is no time, or, in a filter, conditions
 * that each compare one column with constants. Anything else computes with
 * it, and can fail on a value.
 */
function takesAsIs(expr: ResolvedExpr, filter = false): boolean {
  if (expr.kind === "custom") return takesAsIs(expr.definition, filter);
  if (expr.kind !== "call" || !readsColumn(expr)) return true;
  const { kind, neverFails, conditionArguments } = expr.fn;
  if (!neverFails) return false;
  if (kind === "aggregate") return !readsColumn(expr, isTimeColumn) && expr.args.every(isColumn);
  if (!filter) return false;
  if (conditionArguments === "all") return expr.args.every((arg) => takesAsIs(arg, true));
  const reading = expr.args.filter((arg) => readsColumn(arg));
  return reading.length === 1 && reading.every(isColumn);
}

/** Whether an expression is a column itself, named or not. */
const isColumn = (expr: ResolvedExpr): boolean =>
  expr.kind === "custom" ? isColumn(expr.definition) : expr.kind === "column";

/** The registry names of the aggregates in an expression. */
function aggregatesIn(expr: ResolvedExpr): Set<string> {
  const names = new Set<string>();
  const stack: ResolvedExpr[] = [expr];
  while (stack.length > 0) {
    const next = stack.pop() as ResolvedExpr;
    if (next.kind !== "call") continue;
    if (next.fn.kind === "aggregate") names.add(next.fn.name);
    stack.push(...next.args);
  }
  return names;
}

const fromKey = (column: ScopeColumn): string =>
  column.from.kind === "source"
    ? "source"
    : column.from.kind === "join"
      ? `join:${column.from.alias}`
      : `via:${column.from.path.join("\u0000")}`;

/**
 * A column of a free order as a sort key: the column as stored, sorted
 * ascending in the engine's own way (`ASC`, written where the key is), as
 * its key or index is read. Where its missing values come does not
 * matter: the order only picks which rows.
 */
function freeKey(value: Compiled): Sql {
  return storedColumn(value);
}

/**
 * The columns of a stage's table in the order its engine reads the table in
 * at no cost (`Dialect.freeOrder`), as the stage reads them; none where the
 * dialect declares none or the stage cannot read one of them.
 */
function freeColumns(stage: ResolvedStage, table: RelationInfo, dialect: Dialect): ScopeColumn[] {
  const names = dialect.freeOrder?.(table) ?? [];
  const columns: ScopeColumn[] = [];
  for (const name of names) {
    const column = stage.inputColumns.find(
      (candidate) =>
        candidate.from.kind === "source" &&
        candidate.read.type === "table" &&
        candidate.read.info.name === name,
    );
    if (column === undefined) return [];
    columns.push(column);
  }
  return columns;
}

/** A projected field can reach the outer question under a different output name. */
const storedField = (field: FieldOrigin) =>
  JSON.stringify([field.datasourceId, field.schema, field.table, field.column]);

// Native outputs have no field origin. Keeping the representation of
// other projected columns of the same reported type is harmless.
const projection = (column: QueryColumn) =>
  column.field ? storedField(column.field) : column.databaseType;

const columnKey = (column: ScopeColumn): string =>
  `${fromKey(column)}\u0001${column.read.type === "table" ? column.read.info.name : column.read.index}`;

/** The comparisons with a constant that a missing value never passes. */
const PASSED_BY_VALUES = new Set(["=", "<", "<=", ">", ">=", "time-range"]);

/**
 * The columns of times that each row `filters` keep holds a value in that
 * reads, by `columnKey`: those compared with a constant, or asked not to be
 * missing. The filter has made the test (`presence.ts`), or its bounds
 * prove it, so a grouping or a count of the column in the same step need
 * not make it again.
 */
function readByFilters(filters: readonly ResolvedExpr[]): Set<string> {
  const constant = (expr: ResolvedExpr) =>
    expr.kind === "literal" &&
    typeof expr.value === "string" &&
    (expr.as === "date" || expr.as === "datetime");
  const keys = new Set<string>();
  for (const filter of filters) {
    if (filter.kind !== "call") continue;
    const compares = PASSED_BY_VALUES.has(filter.fn.name) && filter.args.some(constant);
    if (!compares && filter.fn.name !== "not-null") continue;
    for (const arg of filter.args) {
      if (arg.kind === "column") keys.add(columnKey(arg.column));
    }
  }
  return keys;
}

/**
 * The dependency level of each custom column: 0 when it reads no other
 * custom column, else one more than the deepest it reads.
 */
function customLevels(custom: readonly ResolvedNamed[]): number[] {
  const levels: number[] = [];
  // A part shared out of an earlier custom column (`share.ts`) comes after it.
  const level = (index: number): number => {
    const known = levels[index];
    if (known !== undefined) return known;
    let found = 0;
    const named = custom[index];
    if (named !== undefined) {
      for (const used of customsUsed(named.expr, new Set())) {
        found = Math.max(found, level(used) + 1);
      }
    }
    levels[index] = found;
    return found;
  };
  for (let index = 0; index < custom.length; index++) level(index);
  return levels;
}

/** Compiles every stage of a query; `final` adds the row cap and the output forms the driver reads. */
export class QueryCompiler {
  private readonly statement: Statement;
  private readonly options: StatementOptions;
  /** The select determines which names each native question must supply. */
  readonly native: NativeSource[] = [];
  /** A CTE also takes precedence over an unqualified table read by the outer query. */
  readonly tables = new Set<string>();
  private questionReads = 0;
  /** What each part computed once in a select of its own stands for, copied out, in characters. */
  private readonly merged = new Map<Sql, number>();
  private readonly mergedSizes = new WeakMap<Sql, number>();
  private tableReads = 0;
  /** How many steps with a limit have been written; a step over one takes its rows as they are (`firstGroups`). */
  private limited = 0;
  /** Projected keys may lose their type (UUID to text) or precision (time
   * to milliseconds). Keep the stored column beside its displayed value
   * only where a later stage or an outer question needs it for a join. */
  private readonly projectedKeys = new Set<string>();
  private readonly groupedKeys = new Set<string>();
  /** The source must still have the collation used to permit each grouped key. */
  readonly groupingRevisions = new Set<string>();

  private projectKey(column: QueryColumn) {
    const key = projection(column);
    if (!key) return;
    this.projectedKeys.add(key);
    if (column.kind === "breakout") this.groupedKeys.add(key);
  }

  constructor(statement: Statement, options: StatementOptions) {
    this.statement = statement;
    this.options = options;
  }

  /**
   * `extra`: filters the query reading this one moved into its last stage
   * (`withFiltersMoved`).
   */
  query(
    resolved: ResolvedQuery,
    final: boolean,
    maxRows: number | undefined,
    depth = 0,
    extra: readonly ResolvedExpr[] = [],
  ): CompiledSelect {
    return (
      (final ? this.eitherWay(resolved, maxRows) : undefined) ??
      this.steps(resolved, final, maxRows, depth, extra)
    );
  }

  /**
   * The first rows of a question a step of which groups by a time with no
   * limit, and a later one filters or groups again with one: one select
   * that holds the question twice and runs the second only where the first
   * is not the answer. Undefined for another question.
   *
   * The first groups times as they are kept (`AsKept`, `Dialect.keyAbsent`),
   * so an index in the order of the groupings ends its read at the limit.
   * A time that reads as blank is a group of its own there. Read as missing
   * it belongs to a group that sorts later, since missing values sort last;
   * so the rows it changes are the one it is in, which is marked, and one
   * after that. Where no marked row was reached, what was reached is right.
   * This needs an order by groupings alone, and each later grouping to be
   * of earlier ones: what an aggregate comes to can move a row either way.
   * Where no rows tie, only as many are reached as are asked for, so a time
   * that reads as blank just after them changes nothing.
   *
   * The second is the question as it is compiled elsewhere, which may read
   * every row. An answer is of one of the two, so of one reading of a
   * question in SQL.
   */
  private eitherWay(
    resolved: ResolvedQuery,
    maxRows: number | undefined,
  ): CompiledSelect | undefined {
    const { statement } = this;
    const { dialect } = statement;
    const last = resolved.stages.at(-1);
    const limit = maxRows === undefined ? last?.limit : Math.min(last?.limit ?? maxRows, maxRows);
    if (
      dialect.keyAbsent === undefined ||
      dialect.applies === true ||
      limit === undefined ||
      !groupsBeforeLast(resolved, this.options.questions ?? {})
    ) {
      return undefined;
    }
    const start = statement.written();
    const counts = [this.native.length, this.tableReads, this.questionReads] as const;
    const kept: AsKept = { refused: false, times: 0, loosened: false };
    const early = this.steps(resolved, true, maxRows, 0, [], { kept, sorted: true });
    const failed = statement.written().diagnostics > start.diagnostics;
    if (failed || kept.refused || early.mark === undefined || early.sorted === undefined) {
      statement.rewind(start);
      [this.native.length, this.tableReads, this.questionReads] = counts;
      return undefined;
    }
    // The reads of the first are not held against the question.
    [, this.tableReads, this.questionReads] = counts;
    const whole = this.steps(resolved, true, maxRows, 0, [], { sorted: true });

    const alias = () => raw(statement.alias("g"));
    const [reached, enough, second, all] = [alias(), alias(), alias(), alias()];
    const offset = this.options.offset ?? 0;
    const count = raw(String(limit + offset));
    const mark = raw(early.mark);
    const unblemished = sql`COALESCE(MAX(${mark}), 0) < ${raw(String(BLANK))}`;
    const { by, total, timeFirst } = early.sorted;
    // Where rows tie, one of missing times can come before one of blank times that belongs to
    // it, so it is known to be whole only once every row is reached.
    const ways = total
      ? [unblemished]
      : [sql`COUNT(${mark}) = 0`, sql`${unblemished} AND COUNT(*) <= ${count}`];
    // Missing in the one time that sorts first, a row is after every one that is not marked.
    if (timeFirst) ways.push(sql`COUNT(*) - COUNT(${mark}) >= ${count}`);
    const names = [...new Set([...early.columns, ...by].map((column) => column.alias))].map(raw);
    const columns = join(names, ", ");
    const answered = sql`(SELECT whole FROM ${enough})`;
    const body = join(
      [
        sql`WITH ${reached} AS (${early.sql}),`,
        sql`${enough} AS (SELECT ${join(ways, " OR ")} AS whole FROM ${reached})`,
        sql`SELECT ${columns} FROM ${reached} WHERE ${answered} AND COALESCE(${mark}, 0) < ${raw(String(BLANK))}`,
        raw("UNION ALL"),
        sql`SELECT ${columns} FROM (${whole.sql}) AS ${second} WHERE NOT ${answered}`,
      ],
      "\n",
    );
    const outputs = whole.columns.map(
      (column) => sql`${all}.${raw(column.alias)} AS ${raw(column.alias)}`,
    );
    const sorted = by.map((key) => dialect.orderKey(sql`${all}.${raw(key.alias)}`, key.direction));
    return {
      sql: limited(
        dialect,
        {
          columns: join(outputs, ", "),
          clauses: [sql`FROM (${body}) AS ${all}`],
          order: sorted,
        },
        limit,
        offset,
      ),
      columns: whole.columns,
      order: [],
    };
  }

  /** The steps of a question, one select in another. */
  private steps(
    resolved: ResolvedQuery,
    final: boolean,
    maxRows: number | undefined,
    depth: number,
    extra: readonly ResolvedExpr[],
    how: { kept?: AsKept | undefined; sorted?: boolean | undefined } = {},
  ): CompiledSelect {
    const questions = this.options.questions ?? {};
    const stages = withFiltersMoved(resolved, extra, questions);
    if (final && this.options.transferChecks) {
      stages.at(-1)?.outputs.forEach(({ column }, index) => {
        const name = this.options.transferChecks?.[index];
        if (name && this.statement.dialect.transferChecks?.[name]?.project) this.projectKey(column);
      });
    }
    for (const stage of stages) {
      const references = new Map<string, ScopeColumn>();
      for (const join of stage.joins) columnsRead(join.on, references);
      for (const via of stage.via) references.set(columnKey(via.key), via.key);
      for (const column of references.values()) {
        if (column.read.type !== "position") continue;
        this.projectKey(column.read.description);
      }
    }
    // Filters of the first stage that move into the saved question it reads.
    let intoSource: ResolvedExpr[] = [];
    const first = stages[0];
    if (first !== undefined) {
      const { stage, moved } = intoQuestion(resolved, first, questions);
      stages[0] = stage;
      intoSource = moved;
    }
    const source = resolved.source;
    const outside = { limited: this.limited, native: this.native.length };
    let input = this.relation(source, "source", depth, intoSource, how.kept);
    let inherited: OrderKey[] = [];
    let result: CompiledSelect = { sql: empty, columns: [], order: [] };
    stages.forEach((stage, index) => {
      const last = index === stages.length - 1;
      const before = stages[index - 1];
      result = this.stage(stage, input, {
        final: final && last,
        maxRows: last ? maxRows : undefined,
        depth,
        before: outside,
        inherited,
        keepOrder: !last,
        kept: how.kept,
        sorted: last && how.sorted,
        inputKey: before?.grouped === true ? before.breakouts.length : undefined,
      });
      if (!last) {
        const alias = this.statement.alias();
        input = {
          sql: sql`(${result.sql}) AS ${raw(alias)}`,
          alias,
          columns: result.columns,
          mark: result.mark,
        };
        inherited = result.order;
      }
    });
    return result;
  }

  /** The `FROM` item for what a stage or join reads; `extra` filters move into a saved question's last stage. */
  private relation(
    relation: ResolvedRelation,
    path: string,
    depth: number,
    extra: readonly ResolvedExpr[] = [],
    kept?: AsKept | undefined,
  ): FromItem {
    switch (relation.type) {
      case "table":
        return this.table(relation.table, relation.relation, path);
      case "question":
        return this.question(relation.questionId, relation.columns, path, depth, extra, kept);
      default:
        this.statement.report(
          path,
          "unknown-table",
          "The query reads something that could not be found.",
        );
        return { sql: raw("(SELECT 1) AS missing"), alias: "missing" };
    }
  }

  /** A table, or its rows the row policy allows: `(SELECT * FROM table WHERE policy)`. */
  private table(table: TableSource, relation: RelationInfo, path: string): FromItem {
    if (table.schema === null) this.tables.add(table.table);
    this.tableReads += 1;
    if (this.tableReads === MAX_TABLE_READS + 1) {
      this.statement.report(
        path,
        "too-large",
        "This question reads its tables too many times over. Build it on fewer saved questions, or join each once.",
      );
    }
    const alias = this.statement.alias();
    const schema =
      table.schema === null ? [] : schemaPath(table.schema, this.statement.dialect.syntax);
    const name = join([...schema, table.table].map(ident), ".");
    const policy = this.options.rowPolicy?.({ schema: table.schema, table: table.table });
    if (policy === undefined) return { sql: sql`${name} AS ${raw(alias)}`, alias, table: name };

    const inner = this.statement.alias("p");
    const resolved = resolveTableExpression(policy, relation, {
      functions: this.statement.functions,
    });
    for (const diagnostic of resolved.diagnostics) {
      this.statement.report(
        path,
        diagnostic.code,
        `The row policy of ${relation.displayName} is not valid: ${diagnostic.message}`,
      );
    }
    const compiler = new ExprCompiler(this.statement, {
      column: (column) => this.tableColumn(inner, column),
      output: () => ({ sql: raw("NULL"), type: "unknown" }),
    });
    const condition = compiler.compile(resolved.expr, "condition");
    return {
      sql: sql`(SELECT * FROM ${name} AS ${raw(inner)} WHERE ${condition.sql}) AS ${raw(alias)}`,
      alias,
    };
  }

  /** A saved question as a subquery (structured) or a common table expression (native). */
  private question(
    id: string,
    columns: QueryColumn[],
    path: string,
    depth: number,
    extra: readonly ResolvedExpr[] = [],
    kept?: AsKept | undefined,
  ): FromItem {
    const nested = this.options.questions?.[id];
    if (!nested) {
      this.statement.report(
        path,
        "unknown-question",
        "A saved question this reads was not supplied.",
      );
      return { sql: raw("(SELECT 1) AS missing"), alias: "missing" };
    }
    if (depth >= MAX_DEPTH) {
      this.statement.report(
        path,
        "invalid-clause",
        "Questions are built on each other too deeply.",
      );
      return { sql: raw("(SELECT 1) AS missing"), alias: "missing" };
    }
    // Each read of a question repeats its body: count them, so questions
    // joined several times at each level stop well before the work is costly.
    this.questionReads += 1;
    if (this.questionReads > MAX_QUESTION_READS) {
      if (this.questionReads === MAX_QUESTION_READS + 1) {
        this.statement.report(
          path,
          "too-large",
          "This question reads its saved questions too many times over. Build it on fewer questions, or join each once.",
        );
      }
      return { sql: raw("(SELECT 1) AS missing"), alias: "missing" };
    }
    const alias = this.statement.alias();
    if (nested.type === "input") return this.input(nested, columns, alias);
    if (nested.type === "structured") {
      if (hasErrors(nested.resolved.diagnostics)) {
        this.statement.report(path, "invalid-clause", "A saved question this reads is not valid.");
      }
      const compiled = this.steps(nested.resolved, false, undefined, depth + 1, extra, { kept });
      const outputs = nested.resolved.stages[nested.resolved.stages.length - 1]?.outputs ?? [];
      const byName = new Map(outputs.map((output, index) => [output.name, index]));
      const mapped = columns.map((column) => {
        const index = byName.get(column.name);
        const found = index === undefined ? undefined : compiled.columns[index];
        if (!found) {
          this.statement.report(
            path,
            "unknown-column",
            `The saved question no longer returns ${column.displayName}.`,
          );
          return { alias: "NULL", type: column.baseType };
        }
        return found;
      });
      const { mark } = compiled;
      return { sql: sql`(${compiled.sql}) AS ${raw(alias)}`, alias, columns: mapped, mark };
    }
    // Only SQL is embedded in SQL (a question that names no language is in it).
    if (nested.query.language !== SQL_LANGUAGE) {
      throw new NoviError(
        "unsupported",
        "A question can be built only on questions written in SQL. Write this one in SQL, or build it from the tables themselves.",
      );
    }
    const cte = this.statement.alias("n");
    const used = new Set<number>();
    if (nested.whole) for (const index of columns.keys()) used.add(index);
    const text = nativeFragment(nested.query, nested.values, this.statement.dialect, {
      reportTimeZone: this.statement.settings.reportTimeZone,
      sourceTimeZone: this.statement.settings.sourceTimeZone,
      weekStart: this.statement.settings.weekStart,
      now: this.options.now ?? Date.now(),
      field: this.options.field,
      functions: this.statement.functions,
      nested: true,
    });
    const nativeIndex = this.native.length;
    const { checkValue } = this.statement.dialect.nativeColumns;
    this.native.push({ id, cte, text, columns, used, prefix: this.statement.prefix });
    // What the driver said of each column travels with it, so the dialect
    // treats it as it treats a table's column of that type.
    return {
      sql: sql`${raw(cte)} AS ${raw(alias)}`,
      alias,
      used,
      nativeIndex,
      columns: columns.map((column, index) => ({
        alias: this.statement.name("c", index),
        type: column.baseType,
        ...nativeTime(column, this.statement.dialect),
        databaseType: column.databaseType,
        widthUnknown: exactNumber(column.baseType) && column.databaseType === undefined,
        stored: true,
        // A time is one kind, and may not read; values of no known kind have no test of reading.
        present: isTemporal(column.baseType)
          ? this.presentIn(raw("NULL"), { ...column, databaseType: column.databaseType ?? null })
          : undefined,
        mixed:
          checkValue && column.baseType === "unknown" && !column.databaseType
            ? { source: nativeIndex, index }
            : undefined,
      })),
    };
  }

  /**
   * An input read from the table it was loaded into, its columns by
   * position, each as the type it was loaded as, as a question in SQL's
   * columns are read.
   */
  private input(
    nested: Extract<NestedQuestion, { type: "input" }>,
    columns: readonly QueryColumn[],
    alias: string,
  ): FromItem {
    if (!INPUT_TABLE.test(nested.table) || nested.columns.length !== columns.length) {
      throw new NoviError(
        "internal",
        "An input of a question over several data sources was not loaded as its statement reads it.",
      );
    }
    return {
      sql: sql`${ident(nested.table)} AS ${raw(alias)}`,
      alias,
      columns: columns.map((column, index): SubqueryColumn => {
        const loaded = nested.columns[index];
        return {
          alias: `c${index}`,
          type: column.baseType,
          ...(loaded?.time !== undefined ? { time: loaded.time } : {}),
          databaseType: loaded?.databaseType,
          stored: true,
        };
      }),
    };
  }

  /** A column of a table (or of a select passing a table's column through), read as it stores times. */
  private storedColumn(reference: Sql, column: ScopeColumn): Compiled {
    if (column.read.type !== "table") return { sql: raw("NULL"), type: column.baseType };
    const info = column.read.info;
    if (
      typeof info.exactGrouping === "string" &&
      column.field &&
      this.groupedKeys.has(storedField(column.field))
    )
      this.groupingRevisions.add(info.exactGrouping);
    const databaseType = info.databaseType ?? undefined;
    if (column.baseType === "string" && databaseType !== undefined) {
      const text = this.storedText(reference, databaseType);
      if (text !== undefined) return text;
    }
    if (!isTemporal(column.baseType)) {
      const widthUnknown = exactNumber(column.baseType) && databaseType === undefined;
      const value: Compiled = { sql: reference, type: column.baseType, databaseType, widthUnknown };
      return this.storedRead(reference, value, info.primaryKey) ?? value;
    }
    const storage =
      info.temporalStorage ??
      (column.baseType === "date" ? "date" : this.statement.dialect.defaultTemporalStorage);
    // A time the dialect reads through an expression (a date that names no day) is read so first.
    const through = this.statement.dialect.storedRead?.(reference, {
      baseType: column.baseType,
      databaseType,
    });
    const read = this.statement.dialect.time.read(through?.sql ?? reference, storage, {
      sourceZone: this.statement.settings.sourceTimeZone,
      type: column.baseType === "date" ? "date" : "datetime",
      databaseType,
    });
    return {
      sql: read.sql,
      type: column.baseType,
      time: read.time,
      stored: { storage, column: reference },
      present: this.statement.dialect.time.ordered.has(storage)
        ? this.presentIn(reference, info)
        : undefined,
      databaseType,
      storedRead: through,
    };
  }

  /** How to tell a time kept in `column` as `kept` says that reads from one that does not. */
  private presentIn(column: Sql, kept: JoinColumn): Presence {
    const { dialect, settings } = this.statement;
    return {
      column,
      test: (held) => storedPresence(dialect, settings, held, kept, "reference"),
      absent: (held) => dialect.keyAbsent?.(held, kept, settings),
    };
  }

  /**
   * A subquery's column: as it holds it, or, for a value as the database
   * stores it (a native question's), read as the dialect reads a table's
   * column of that type. `checked`: `reference` checks the value as it
   * reads it (`NativeColumns.checkValue`).
   */
  private subqueryColumn(reference: Sql, found: SubqueryColumn, checked: boolean): Compiled {
    if (found.unclassified !== undefined) {
      throw new NoviError(
        "unsupported",
        `A column of the question this is built on holds dates and times of the type ${found.unclassified === "" ? "its database did not name" : found.unclassified}, and Novi does not know whether ${this.statement.dialect.displayName} keeps instants or wall-clock times in it. Cast the column in that question's SQL to a type of dates and times Novi reads, or leave it out.`,
      );
    }
    if (found.stored && found.type === "string" && found.databaseType !== undefined) {
      const text = this.storedText(reference, found.databaseType);
      if (text !== undefined) return text;
    }
    const value = readFrom(reference, found);
    return (found.stored && this.storedRead(reference, value, checked)) || value;
  }

  /**
   * A stored column read as the dialect reads it (`Dialect.storedRead`), or
   * undefined where it is read as it is. What is known of the value stays
   * with it, so a select that passes the stored column on can read it again.
   * `complete`: no value of it stands for a missing one (`StoredFacts`).
   */
  private storedRead(reference: Sql, value: Compiled, complete = false): Compiled | undefined {
    const read = this.statement.dialect.storedRead?.(reference, {
      baseType: value.type,
      databaseType: value.databaseType,
      complete,
    });
    return read === undefined
      ? undefined
      : { ...value, sql: read.sql, storedRead: read, nonFinite: read.nonFinite };
  }

  /**
   * A column stored as `databaseType` read as text (`Dialect.storedText`),
   * or undefined where the type behaves as text. The type stays with the
   * value, so a select that passes the stored column on can read it again.
   */
  private storedText(reference: Sql, databaseType: string): Compiled | undefined {
    const text = this.statement.dialect.storedText?.(reference, databaseType);
    if (text === undefined) return undefined;
    return { sql: text.sql, type: "string", storedText: text, databaseType };
  }

  /**
   * The parts of a step a dialect's writers would write more than once, at
   * a size worth computing once (`share.ts`): found by compiling the step on
   * trial, apart from the statement.
   */
  private repeated(
    stage: ResolvedStage,
    reader: ColumnReader,
    perGroup: boolean,
  ): Set<ResolvedExpr> {
    const { observe, shared } = shareFinder(perGroup ? GROUP_SHARED_SIZE : SHARED_SIZE);
    const trial = new Statement(
      this.statement.dialect,
      this.statement.settings,
      this.statement.functions,
    );
    const customs: Compiled[] = [];
    let outputs: Compiled[] = [];
    const standIn = (value: Compiled | undefined): Compiled =>
      value === undefined
        ? { sql: raw("NULL"), type: "unknown" }
        : { ...value, sql: sql`${raw("?")}` };
    const compiler = new ExprCompiler(
      trial,
      {
        ...reader,
        custom: (index) => standIn(customs[index]),
        output: (index) => standIn(outputs[index]),
      },
      { observe, perGroup, inGroups: stage.breakouts.length > 0 },
    );
    for (const named of stage.custom) customs.push(compiler.compile(named.expr));
    outputs = stage.outputs.map((output) => compiler.compile(output.expr));
    for (const filter of stage.filters) compiler.compile(filter, "condition");
    for (const order of stage.orderBy) compiler.compile(order.expr);
    return shared;
  }

  /** Refuses a step whose aggregates the dialect cannot compute together (`Dialect.aggregateConflict`). */
  private checkAggregates(stage: ResolvedStage): void {
    const { dialect } = this.statement;
    if (dialect.aggregateConflict === null) return;
    // Each aggregate function, with the first measure that uses it.
    const measures = new Map<string, string>();
    for (const output of stage.outputs) {
      for (const name of aggregatesIn(output.expr)) {
        if (!measures.has(name)) measures.set(name, output.column.displayName);
      }
    }
    const conflict = dialect.aggregateConflict(new Set(measures.keys()));
    if (conflict === undefined) return;
    const [first, second] = conflict.map((name) => measures.get(name) ?? name);
    this.statement.report(
      `stages[${stage.index}].aggregations`,
      "unsupported-function",
      `${dialect.displayName} cannot compute “${first}” and “${second}” together. Ask for them in two questions.`,
    );
  }

  /**
   * The size of `fragment` with each part computed once in a select of its
   * own (`merged`) copied in where it is read, as a planner that merges the
   * selects would copy it.
   */
  private mergedSize(fragment: Sql): number {
    const known = this.merged.get(fragment) ?? this.mergedSizes.get(fragment);
    if (known !== undefined) return known;
    let size = 0;
    for (const part of fragment.parts) {
      if (!("kind" in part)) size += this.mergedSize(part);
      else if (part.kind !== "once") size += chunkSize(part);
      else {
        // One that is held is copied by its name.
        const own = this.mergedSize(part.of);
        size += this.writtenAs(part.of) === "held" ? chunkSize(part) : own;
      }
    }
    this.mergedSizes.set(fragment, size);
    return size;
  }

  /**
   * How a value a writer repeats (`once`) is written: in place where even
   * its copies are as short as a name; else named, and `held` unless it may
   * fail (`Dialect.heldValue`).
   */
  private writtenAs(value: Sql): Applied {
    if (this.mergedSize(value) <= NAMED_SIZE) return "in place";
    return this.statement.dialect.heldValue === undefined || value.mayFail ? "plain" : "held";
  }

  /**
   * A select from what it reads (`from`), limited to `rows` rows where
   * given. On an engine that names values beside its input
   * (`Dialect.applies`), the values its parts repeat are computed there
   * once, and then its groupings (`applied`), which may read them.
   */
  private select(
    parts: {
      columns: Sql;
      distinct?: boolean | undefined;
      from: Sql;
      applied?: { alias: string; columns: readonly Sql[] } | undefined;
      clauses: readonly Sql[];
      order?: readonly Sql[] | undefined;
    },
    rows?: number | undefined,
    skip = 0,
  ): Sql {
    const { dialect } = this.statement;
    const { distinct, from, applied, order = [] } = parts;
    if (dialect.applies !== true) {
      const clauses = [sql`FROM ${from}`, ...parts.clauses];
      return limited(dialect, { columns: parts.columns, distinct, clauses, order }, rows, skip);
    }
    const values = new AppliedValues(
      () => this.statement.alias("x"),
      (index) => this.statement.name("v", index),
      (value) => this.writtenAs(value),
      (reference, value) => this.merged.set(reference, this.mergedSize(value)),
      dialect.heldValue,
    );
    // The groupings and what they read first: the rest may read a grouping by its name.
    const beside: Sql[] = [];
    if (applied !== undefined) {
      const groupings = applied.columns.map((column) => values.lift(column));
      beside.push(
        ...values.take(),
        sql`CROSS APPLY (SELECT ${join(groupings, ", ")}) AS ${raw(applied.alias)}`,
      );
    }
    const columns = values.lift(parts.columns);
    const clauses = parts.clauses.map((clause) => values.lift(clause));
    const sorted = order.map((key) => values.lift(key));
    const input = join([sql`FROM ${from}`, ...beside, ...values.take()], "\n");
    return limited(
      dialect,
      { columns, distinct, clauses: [input, ...clauses], order: sorted },
      rows,
      skip,
    );
  }

  /** A table's column, read as it stores times. */
  private tableColumn(alias: string, column: ScopeColumn): Compiled {
    if (column.read.type !== "table") return { sql: raw("NULL"), type: column.baseType };
    return this.storedColumn(sql`${raw(alias)}.${ident(storedName(column.read.info))}`, column);
  }

  private stage(
    given: ResolvedStage,
    input: FromItem,
    how: {
      final: boolean;
      maxRows: number | undefined;
      depth: number;
      /** The steps with a limit and the SQL questions the statement held before this query's own (`firstGroups`). */
      before: { limited: number; native: number };
      /** The order the rows of `input` keep. */
      inherited: OrderKey[];
      /** Whether a stage follows that keeps this stage's order. */
      keepOrder: boolean;
      /**
       * Where the stage reads a stage that groups: how many of its input's
       * first columns are those groupings, which tell its rows apart.
       */
      inputKey?: number | undefined;
      /** Whether its values are computed once for each group (`splitGroups`'s outer step). */
      perGroup?: boolean | undefined;
      /** Set where `input` is already narrowed to the rows of the stage's first groups (`storedGroups`). */
      narrowed?: boolean | undefined;
      /**
       * For the outer step of `splitGroups`: how many of its first outputs
       * are the groupings, which complete its order. For the inner step:
       * set to -1, so its aggregates leave it as they are, to be made
       * missing where the outer step uses them.
       */
      groupKeys?: number | undefined;
      /** For the inner step of `splitGroups`: the groups the step around it keeps, where they are its first. */
      first?: FirstGroups | undefined;
      /** Set where times are grouped as they are kept, and rows marked. */
      kept?: AsKept | undefined;
      /**
       * Whether its select also returns what its rows are sorted by, and as
       * many as a select around it needs to find its limit's (`eitherWay`).
       */
      sorted?: boolean | undefined;
    },
  ): CompiledSelect {
    const { final, maxRows, depth, before, kept } = how;
    const { dialect } = this.statement;
    let stage = given;
    // A window of the statement's rows skips some first (`StatementOptions.offset`): what
    // finds its first rows finds as many more.
    const offset = final ? (this.options.offset ?? 0) : 0;
    const limit =
      final && maxRows !== undefined ? Math.min(given.limit ?? maxRows, maxRows) : given.limit;
    const found = limit === undefined ? undefined : limit + offset;
    if (how.groupKeys === undefined && how.narrowed !== true) {
      const narrowed = this.storedGroups(given, found);
      if (narrowed !== undefined) return this.stage(given, narrowed, { ...how, narrowed: true });
    }
    if (how.groupKeys === undefined) {
      this.checkAggregates(stage);
      // Where arithmetic over the groups is guarded (`Dialect.double`), each
      // guard repeats the aggregates it reads, so each is computed once, in
      // a select of its own (`groups.ts`). Elsewhere the step is one select,
      // whose engine computes each distinct aggregate in it once by itself.
      // An output the last step does not sort by leaves it as computed.
      const sorted = new Set(
        stage.orderBy.flatMap((order) => (order.expr.kind === "output" ? [order.expr.index] : [])),
      );
      const groups =
        dialect.double === undefined
          ? undefined
          : splitGroups(
              stage,
              dialect,
              this.statement.functions,
              (output) => !final || sorted.has(output),
            );
      if (groups !== undefined) {
        const inner = this.stage(groups.inner, input, {
          final: false,
          maxRows: undefined,
          depth,
          before,
          inherited: [],
          keepOrder: false,
          groupKeys: -1,
          first: firstOf(stage, found),
          kept,
        });
        const alias = this.statement.alias();
        let grouped: FromItem = {
          sql: sql`(${inner.sql}) AS ${raw(alias)}`,
          alias,
          columns: inner.columns,
          mark: inner.mark,
        };
        // Where arithmetic over the groups is guarded (`Dialect.double`),
        // each aggregate that may not be finite is made missing once, in a
        // select over the groups, so the guards around it repeat a name.
        if (
          groups.computes &&
          dialect.double !== undefined &&
          inner.columns.some((column) => column.nonFinite === true)
        ) {
          const outer = this.statement.alias();
          const select = inner.columns.flatMap((column) => {
            const reference = sql`${raw(alias)}.${raw(column.alias)}`;
            const value = column.nonFinite === true ? dialect.finite(reference) : reference;
            const parts = [sql`${value} AS ${raw(column.alias)}`];
            // The aggregate guard passes each grouping's stored key on too.
            if (column.keyAlias) parts.push(sql`${raw(alias)}.${raw(column.keyAlias)}`);
            return parts;
          });
          if (inner.mark !== undefined) select.push(sql`${raw(alias)}.${raw(inner.mark)}`);
          grouped = {
            mark: inner.mark,
            sql: sql`(SELECT ${join(select, ", ")} FROM ${grouped.sql}) AS ${raw(outer)}`,
            alias: outer,
            columns: inner.columns.map((column) => ({ ...column, nonFinite: false })),
          };
        }
        return this.stage(groups.outer, grouped, {
          ...how,
          inputKey: undefined,
          inherited: [],
          perGroup: true,
          groupKeys: stage.breakouts.length,
        });
      }
    }
    const perGroup = how.perGroup === true;
    /** Whether an output leaves this step as it is: an aggregate of the inner step of `splitGroups`. */
    const asComputed = (index: number) => how.groupKeys === -1 && index >= stage.breakouts.length;
    const items = new Map<string, FromItem>([["source", input]]);
    const joins: Sql[] = [];

    /** A column of the stage's scope, read where its table, join, or subquery is. */
    const read = (column: ScopeColumn): Compiled => {
      const item = items.get(fromKey(column));
      if (!item) return { sql: raw("NULL"), type: column.baseType };
      if (column.read.type === "table") return this.tableColumn(item.alias, column);
      const found = item.columns?.[column.read.index];
      if (!found) return { sql: raw("NULL"), type: column.baseType };
      item.used?.add(column.read.index);
      let reference = sql`${raw(item.alias)}.${raw(found.alias)}`;
      const { checkValue } = dialect.nativeColumns;
      const checked = item.nativeIndex !== undefined && !found.mixed && checkValue !== undefined;
      if (checked)
        reference = checkValue(
          reference,
          found.type,
          item.nativeIndex as number,
          column.read.index,
          found.databaseType,
        );
      const value = this.subqueryColumn(reference, found, checked);
      if (found.keyAlias) value.keyValue = sql`${raw(item.alias)}.${raw(found.keyAlias)}`;
      return value;
    };

    const inputReader: ColumnReader = {
      column: read,
      output: () => ({ sql: raw("NULL"), type: "unknown" }),
    };
    const inputCompiler = new ExprCompiler(this.statement, inputReader, { perGroup });

    // Tables reached through foreign keys: one left join per distinct path.
    for (const via of stage.via) {
      const item = this.table(via.table, via.relation, `stages[${stage.index}]`);
      items.set(`via:${via.path.join("\u0000")}`, item);
      const key = read(via.key);
      const target = sql`${raw(item.alias)}.${ident(storedName(via.target))}`;
      const on = this.statement.match(
        via.field,
        via.target,
        key.keyValue ?? storedColumn(key),
        target,
        `stages[${stage.index}]`,
        via.key.field,
      );
      joins.push(sql`LEFT JOIN ${item.sql} ON ${on}`);
    }
    for (const join of stage.joins) {
      if (!dialect.joinStrategies.has(join.strategy) || !Object.hasOwn(STRATEGY, join.strategy)) {
        this.statement.report(
          join.path,
          "unsupported-function",
          `${dialect.displayName} cannot do a ${join.strategy} join.`,
        );
        continue;
      }
      const item = this.relation(join.source, `${join.path}.source`, depth);
      items.set(`join:${join.alias}`, item);
      const on = inputCompiler.compile(join.on, "condition");
      joins.push(sql`${word(STRATEGY, join.strategy)} ${item.sql} ON ${on.sql}`);
    }

    // Parts a dialect writes more than once are computed once (`share.ts`).
    stage = pairwise(instantReads(stage));
    const sharing = withShared(stage, this.repeated(stage, inputReader, perGroup));
    stage = sharing.stage;
    // Custom columns that read other custom columns are computed once each,
    // a select per level of dependency, so the statement grows with the
    // question rather than doubling at each level.
    const levels = customLevels(stage.custom);
    const deepest = Math.max(-1, ...levels);
    let from: Sql = sql`${input.sql}${join(
      joins.map((clause) => sql`\n${clause}`),
      "",
    )}`;
    let reader: ColumnReader = inputReader;
    const layered = deepest > 0 || sharing.added > 0;
    // Each filter with the deepest level of custom column it reads (-1 for none).
    const remaining: { expr: ResolvedExpr; level: number }[] = stage.filters.map((filter) => {
      let level = -1;
      for (const index of customsUsed(filter, new Set())) {
        level = Math.max(level, levels[index] ?? 0);
      }
      return { expr: filter, level };
    });
    // The rows of one table, joined only through foreign keys, are told apart
    // by its primary key, and the rows of a stage that groups by its
    // groupings; either completes their order.
    const alone = !stage.grouped && stage.joins.length === 0;
    const oneTable = alone && stage.input.type === "table" ? stage.input.relation : undefined;
    const inputKey = how.inputKey;
    // A key column the stage's sort already names is not added again.
    const named = new Set(
      stage.orderBy.flatMap((order) =>
        order.expr.kind === "column" ? [columnKey(order.expr.column)] : [],
      ),
    );
    const tableKey = !alone
      ? []
      : stage.inputColumns.filter(
          (column) =>
            column.from.kind === "source" &&
            !named.has(columnKey(column)) &&
            (oneTable !== undefined
              ? column.read.type === "table" && column.read.info.primaryKey
              : inputKey !== undefined &&
                column.read.type === "position" &&
                column.read.index < inputKey),
        );
    // Some rows of such a table are taken in the order its engine reads it
    // in at no cost, where it has one (`Dialect.freeOrder`), else in none.
    const free =
      stage.someRows && oneTable !== undefined ? freeColumns(stage, oneTable, dialect) : [];
    // A table sorted first by a stored double the engine keeps in order is
    // read in two branches, which this select sorts together (`storedOrder`).
    if (
      !layered &&
      oneTable !== undefined &&
      stage.via.length === 0 &&
      !stage.someRows &&
      limit !== undefined
    ) {
      const branches = this.storedOrder(stage, oneTable, limit + offset, remaining, tableKey);
      if (branches !== undefined) {
        items.set("source", branches);
        from = branches.sql;
        remaining.length = 0;
      }
    }
    // Where the order the input keeps is read: the input, or the last of the layers.
    let carrier = items.get("source")?.alias ?? input.alias;
    if (layered) {
      // Rows pass one for one from the first layer to the stage's select
      // when it neither groups nor filters on a custom column; then the
      // limit picks its rows in the first layer, in the table's key order
      // that completes the stage's own, and the layers after compute their
      // columns for those rows only.
      const firstRows =
        limit !== undefined &&
        !stage.grouped &&
        !perGroup &&
        (how.groupKeys === undefined || how.groupKeys < 0) &&
        remaining.every((filter) => filter.level < 0) &&
        stage.orderBy.length === 0 &&
        how.inherited.length === 0 &&
        (stage.someRows || tableKey.length > 0)
          ? {
              rows: limit,
              order: stage.someRows
                ? free.map((column) => sql`${freeKey(inputReader.column(column))} ASC`)
                : tableKey.map((column) =>
                    dialect.orderKey(
                      bounded(inputReader.column(column), dialect).sql,
                      "asc",
                      column.read.type === "table",
                    ),
                  ),
            }
          : undefined;
      const layers = this.layers(stage, levels, deepest, {
        reader: inputReader,
        from,
        limit: firstRows,
        filters: remaining,
        carry: how.inherited.map((key) => key.alias),
        columns: stage.someRows ? free : tableKey,
        input: input.alias,
        perGroup,
      });
      from = layers.from;
      reader = layers.reader;
      carrier = layers.alias;
    }

    const outputAliases = stage.outputs.map((_, index) => this.statement.name("c", index));
    const compiled: Compiled[] = [];
    /**
     * An output as the order refers to it: its alias, or its expression
     * where the dialect says (`Dialect.orderByOutputs`). A grouping's
     * expression is the one the statement groups by, which is computed
     * once a group; an aggregate around it would be computed once a row.
     */
    const outputRef = (index: number): Sql => {
      const value = compiled[index];
      if (value === undefined || dialect.orderByOutputs !== "expression") {
        return raw(outputAliases[index] ?? "NULL");
      }
      return value.sql;
    };
    const compiler = new ExprCompiler(
      this.statement,
      {
        ...reader,
        output: (index) => {
          const value = compiled[index];
          const name = outputRef(index);
          return value === undefined
            ? { sql: name, type: "unknown" }
            : { sql: name, ...carried(value) };
        },
      },
      { perGroup, inGroups: stage.breakouts.length > 0 },
    );

    // A value that may not be finite is made missing where the step groups
    // by it, sorts by it, or passes it to the step after, and a time that
    // reads as blank where the step groups by it (`presence.ts`). Where one
    // leaves the statement, the result's reader makes it missing (as it does
    // a hand-written question's), so the last step writes nothing more for it.
    // The inner step's aggregates leave it as they are, for the step around.
    const tested = readByFilters(stage.filters);
    const rows = new ExprCompiler(
      this.statement,
      {
        ...reader,
        column: (column) => {
          const value = reader.column(column);
          return tested.has(columnKey(column)) ? { ...value, present: undefined } : value;
        },
      },
      { perGroup, inGroups: stage.breakouts.length > 0 },
    );
    /** The input's mark (`AsKept`), and whether an expression reads none of its aggregates. */
    const marked =
      input.mark === undefined ? undefined : sql`${raw(input.alias)}.${raw(input.mark)}`;
    const steady = (expr: ResolvedExpr): boolean => {
      const used = new Map<string, ScopeColumn>();
      columnsUsed(expr, used);
      return [...used.values()].every(
        ({ read }) => read.type === "position" && input.columns?.[read.index]?.steady === true,
      );
    };
    if (kept !== undefined) {
      const sorts = stage.orderBy.map(({ expr }) =>
        expr.kind === "output" ? stage.outputs[expr.index]?.expr : expr,
      );
      const told = stage.grouped
        ? stage.breakouts.length > 0 &&
          firstOf({ ...stage, someRows: false }, 0) !== undefined &&
          (!marked || stage.breakouts.every(({ expr }) => steady(expr)))
        : !marked || sorts.every((expr) => expr !== undefined && steady(expr));
      /** Whether an expression is right, and does not fail, for every row that reaches it. */
      const safe = (expr: ResolvedExpr | undefined, filter: boolean, loosened: boolean) =>
        expr === undefined ||
        takesAsIs(expr, filter) ||
        (!loosened && !readsColumn(expr, isTimeColumn));
      const { filters, outputs } = stage;
      const passing = kept.loosened || filters.length > 0;
      const taken =
        filters.every((expr) => safe(expr, true, kept.loosened || filters.length > 1)) &&
        [...outputs.map(({ expr }) => expr), ...sorts].every((expr) => safe(expr, false, passing));
      const joined = stage.joins.length + stage.via.length > 0;
      if (layered || !told || (marked && (joined || !taken))) kept.refused = true;
      if (marked) kept.loosened = passing;
    }
    const values = stage.outputs.map((output) => {
      const value = rows.compile(output.expr);
      return final && this.options.transferred ? rows.ofOneKind(value) : value;
    });
    /** The transfer check that writes output `index` with the column it was read from, where one does. */
    const checked = (index: number) => {
      const check = final ? this.options.transferChecks?.[index] : undefined;
      return check ? dialect.transferChecks?.[check]?.project : undefined;
    };
    /**
     * Whether a later join reads output `index`, whose value is `value`, by
     * the column it came from. A grouped value can hand on only a
     * representation with the same equality, such as a UUID behind its
     * canonical text.
     */
    const joinedLater = (index: number, value: Compiled): boolean => {
      const column = stage.outputs[index]?.column;
      const key = column && projection(column);
      return (
        !final &&
        !!key &&
        this.projectedKeys.has(key) &&
        !column.calculated &&
        !column.unit &&
        !column.binning &&
        (!stage.grouped || value.storedText?.key !== undefined || value.keyValue !== undefined)
      );
    };
    const readByColumn = (index: number, value: Compiled) =>
      checked(index) !== undefined || joinedLater(index, value);
    // Sorted by its groupings, with a limit, a step can stop reading where
    // the limit is reached.
    const first = how.first ?? firstOf(stage, found);
    const whole =
      layered || first === undefined || kept !== undefined
        ? undefined
        : this.firstGroups(stage, values, from, remaining, compiler, readByColumn, first, before);
    const merged =
      layered || kept !== undefined
        ? undefined
        : (whole ?? this.groupedAsStored(stage, values, from, remaining, compiler, readByColumn));
    if (merged !== undefined) {
      from = merged.from;
      remaining.length = 0;
      values.splice(0, values.length, ...merged.values);
    }
    const grouped = merged === undefined ? groupedBy : readable;
    /** The times grouped as they are kept, each with the condition that it is missing. */
    const times: { column: Sql; absent: Sql }[] = [];
    const missingAt = (value: Compiled): Sql | undefined =>
      kept !== undefined && value.present?.column === value.sql && value.keyValue === undefined
        ? value.present.absent?.(value.sql)
        : undefined;
    // Grouped by its bytes beside, a text is the only one of its group.
    const byBytes = stage.breakouts.some(
      ({ expr }) => expr.kind === "call" && expr.fn.name === PLACE_BYTES,
    );
    stage.outputs.forEach((_, index) => {
      const value = values[index] as Compiled;
      const grouping = stage.grouped && index < stage.breakouts.length;
      const asIs = asComputed(index) || (final && !grouping);
      const shown = asIs ? value : bounded(value, dialect);
      const named = grouping && shown.type === "string" && shown.storedText === undefined;
      const name = named && !byBytes ? dialect.groupName?.(shown.sql) : undefined;
      const made = name === undefined ? shown : { ...shown, sql: name };
      const absent = grouping ? missingAt(value) : undefined;
      if (absent !== undefined) times.push({ column: value.sql, absent });
      compiled.push(
        asIs || absent !== undefined ? made : grouping ? grouped(made) : passedOn(made),
      );
    });
    // A time grouped before is marked already.
    const mark = marked
      ? stage.grouped
        ? sql`MAX(${marked})`
        : marked
      : times.length > 0 && kept !== undefined
        ? sql`CASE WHEN ${join(
            times.map(({ column, absent }) => sql`(${column} IS NOT NULL AND ${absent})`),
            " OR ",
          )} THEN ${raw(String(BLANK))} WHEN ${join(
            times.map(({ column }) => sql`${column} IS NULL`),
            " OR ",
          )} THEN ${raw(String(MISSING))} END`
        : undefined;
    if (!marked && kept !== undefined) kept.times += times.length;
    /** An output the step sorts by, made missing where it is not finite. */
    const sortedOutput = (index: number): Compiled | undefined => {
      const value = compiled[index];
      if (value === undefined || asComputed(index)) return value;
      const made = bounded(value, dialect);
      compiled[index] = made;
      return made;
    };
    if (compiled.length === 0) {
      this.statement.report(
        `stages[${stage.index}]`,
        "invalid-clause",
        "This step returns no columns.",
      );
    }
    // Some of the values of groupings alone are written `DISTINCT`: the same
    // groups, of the same select list, which an engine may stop reading at
    // once it has as many as the limit, as MySQL, MariaDB, and ClickHouse
    // do, where it reads every row to group them.
    const distinct =
      stage.someRows &&
      stage.grouped &&
      stage.aggregations.length === 0 &&
      stage.breakouts.length > 0 &&
      limit !== undefined &&
      merged === undefined;
    // What each output reads, before a grouping is read by its applied name.
    const written = [...compiled];
    /** The groupings computed beside the input, for an engine that groups by them so. */
    const applied =
      dialect.applies === true && stage.breakouts.length > 0 && !distinct && whole === undefined
        ? { alias: this.statement.alias("g"), columns: [] as Sql[], names: [] as Sql[] }
        : undefined;
    /** `value` computed beside the input, and the name it is grouped by. */
    const apply = (value: Sql): Sql => {
      if (applied === undefined) return value;
      const name = raw(this.statement.name("v", applied.columns.length));
      applied.columns.push(sql`${value} AS ${name}`);
      const reference = sql`${raw(applied.alias)}.${name}`;
      applied.names.push(reference);
      return reference;
    };
    if (applied !== undefined) {
      for (let index = 0; index < stage.breakouts.length; index++) {
        const value = compiled[index] as Compiled;
        compiled[index] = { sql: apply(value.sql), ...carried(value) };
      }
    }
    // The order: the stage's own when it groups or sorts, else the one its input keeps.
    // Each key, with the output it is when it sorts as that output does, or
    // whether it is computed from outputs alone (`derived`).
    type Key = {
      value: Sql;
      direction: "asc" | "desc";
      output?: number;
      derived?: boolean;
      /** Written as it is (`freeKey`), not through `Dialect.orderKey`. */
      written?: boolean;
      /** The output's name, where it is a grouping of this select (`Dialect.groupingKey`). */
      grouping?: Sql;
      /** Never missing (`Dialect.orderKey`). */
      present?: boolean;
      /** Whether it is a time as it is kept (`AsKept`). */
      time?: boolean;
    };
    const isTime = (value: Compiled) => missingAt(value) !== undefined;
    const outputKey = (index: number, direction: "asc" | "desc"): Key => {
      const shown = sortedOutput(index) as Compiled;
      const sorted = this.statement.time.sortable(shown);
      const grouping = stage.grouped && index < stage.breakouts.length;
      if (sorted === shown) {
        const key = { value: outputRef(index), direction, output: index, time: isTime(shown) };
        return grouping ? { ...key, grouping: raw(outputAliases[index] as string) } : key;
      }
      // Times sort in time order, which readings near a skipped hour are not in;
      // an output sorted another way is sorted by its expression, not its alias.
      // Of a grouping, that expression is the same for the whole group, and is
      // taken as an aggregate (`MIN`), which every engine accepts after grouping.
      return {
        value: grouping ? sql`MIN(${sorted.sql})` : sorted.sql,
        direction,
        derived: true,
      };
    };
    const keys: Key[] =
      stage.grouped || stage.orderBy.length > 0
        ? stage.orderBy.map((order): Key => {
            if (order.expr.kind === "output" && compiled[order.expr.index] !== undefined)
              return outputKey(order.expr.index, order.direction);
            const read = compiler.compile(order.expr);
            const { sql: value } = this.statement.time.sortable(bounded(read, dialect));
            return { value, direction: order.direction, time: isTime(read) };
          })
        : how.inherited.map((key) => ({
            value: sql`${raw(carrier)}.${raw(key.alias)}`,
            direction: key.direction,
            time: input.columns?.some(
              ({ alias, present }) => alias === key.alias && present !== undefined,
            ),
          }));
    // Kept for the stage after this one: outputs by their aliases, other keys as extra columns.
    const order: OrderKey[] = [];
    // The select is written once the order has made what it sorts by missing where not finite.
    const select: Sql[] = [];
    /** The aliases of the select's columns besides its outputs, in order. */
    const extras: string[] = [];
    const keyAliases = new Map<number, string>();
    if (!final && this.projectedKeys.size) {
      stage.outputs.forEach(({ expr }, i) => {
        const identity =
          expr.kind === "custom" && merged === undefined ? underlyingColumn(expr) : undefined;
        const behind = identity && reader.column(identity);
        const value = behind ? (stage.grouped ? groupedBy(behind) : behind) : written[i];
        if (!value || !joinedLater(i, value)) return;
        const original = value.keyValue ?? storedColumn(value);
        if (original === value.sql) return;
        const alias = this.statement.name("k", i);
        select.push(sql`${apply(original)} AS ${raw(alias)}`);
        extras.push(alias);
        keyAliases.set(i, alias);
      });
    }
    if (how.keepOrder) {
      keys.forEach((key, index) => {
        if (key.output !== undefined) {
          order.push({ alias: outputAliases[key.output] as string, direction: key.direction });
        } else if (!stage.grouped || key.derived) {
          const alias = this.statement.name("s", index);
          select.push(sql`${key.value} AS ${raw(alias)}`);
          extras.push(alias);
          order.push({ alias, direction: key.direction });
        }
      });
    }

    const markAlias = this.statement.name("m", 0);
    if (mark !== undefined) {
      select.push(sql`${mark} AS ${raw(markAlias)}`);
      extras.push(markAlias);
    }

    const clauses: Sql[] = [];
    /** The columns of the select, written once its order has added its own. */
    const columns = () =>
      join(
        [
          ...compiled.map((value, index) => {
            const shown = final ? dialect.output(value) : value.sql;
            const project = checked(index);
            const output = project ? project(shown, value.keyValue ?? storedColumn(value)) : shown;
            return sql`${output} AS ${raw(outputAliases[index] as string)}`;
          }),
          ...select,
        ],
        ", ",
      );
    const filters = remaining
      .filter((filter) => !layered || filter.level === deepest)
      .map((filter) => {
        const condition = compiler.compile(filter.expr, "condition").sql;
        return marked ? sql`(${condition} OR ${marked} = ${raw(String(BLANK))})` : condition;
      });
    if (filters.length > 0) clauses.push(sql`WHERE ${join(filters, " AND ")}`);
    if (applied !== undefined) clauses.push(sql`GROUP BY ${join(applied.names, ", ")}`);
    else if (stage.breakouts.length > 0 && !distinct && whole === undefined) {
      const positions = stage.breakouts.map((_, index) => index + 1);
      for (let i = 0; i < keyAliases.size; i++) positions.push(compiled.length + i + 1);
      clauses.push(sql`GROUP BY ${raw(positions.join(", "))}`);
    }

    // Order matters only where rows leave the statement or a limit picks them.
    // Rows that tie on what the stage is sorted by are told apart by its
    // groupings or by its table's key, where it has either. Some rows are
    // taken in the table's free order, where it has one, or in none.
    const complete: Key[] = [];
    if (stage.someRows) {
      if (limit !== undefined) {
        for (const column of free) {
          complete.push({ value: freeKey(reader.column(column)), direction: "asc", written: true });
        }
      }
    } else if (final || limit !== undefined) {
      const covered = new Set(
        keys.flatMap((key) => (key.output === undefined ? [] : [key.output])),
      );
      complete.push(...keys);
      const groupings = stage.grouped
        ? stage.breakouts.length
        : how.groupKeys !== undefined && how.groupKeys >= 0
          ? how.groupKeys
          : undefined;
      if (groupings !== undefined) {
        for (let index = 0; index < groupings; index++) {
          if (!covered.has(index)) complete.push(outputKey(index, "asc"));
        }
      } else {
        for (const column of tableKey) {
          const read = reader.column(column);
          complete.push({
            value: bounded(read, dialect).sql,
            direction: "asc",
            present: column.read.type === "table",
            time: isTime(read),
          });
        }
      }
    }
    // Extra columns of this select, returned with its own.
    const sortedBy = how.sorted
      ? complete.map((key, index): OrderKey => {
          const name = key.output === undefined ? undefined : outputAliases[key.output];
          if (name !== undefined) return { alias: name, direction: key.direction };
          const alias = this.statement.name("o", index);
          select.push(sql`${key.value} AS ${raw(alias)}`);
          extras.push(alias);
          return { alias, direction: key.direction };
        })
      : undefined;
    if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 0)) {
      throw new Error(`A row limit must be a whole number, not ${limit}.`);
    }
    const total = stage.grouped || how.groupKeys !== undefined || (alone && inputKey !== undefined);
    const timeFirst = complete[0]?.time === true && kept?.times === 1;
    // One more than asked for, where one blank time before the rest leaves enough, or where
    // rows tie and only the last of them says that all are reached.
    const spare = kept !== undefined && (timeFirst || !total) ? 1 : 0;
    // A select around this one skips the rows itself.
    const [most, skip] =
      limit !== undefined && how.sorted ? [limit + offset + spare, 0] : [limit, offset];
    if (limit !== undefined) this.limited += 1;
    let statement: Sql;
    if (
      dialect.orderByInputs === "always"
        ? complete.length > 0
        : dialect.orderByInputs === "subquery" && complete.some((key) => key.output === undefined)
    ) {
      // Sorted in a select around this one: sort keys that are not outputs
      // become extra columns of this one, which that select leaves out.
      const alias = this.statement.alias();
      const sorted = new Map<string, Sql>();
      complete.forEach((key, index) => {
        let name = key.output === undefined ? sortedBy?.[index]?.alias : outputAliases[key.output];
        if (name === undefined) {
          name = this.statement.name("o", index);
          select.push(sql`${key.value} AS ${raw(name)}`);
        }
        // A name sorted by already decides nothing more.
        if (sorted.has(name)) return;
        const value = sql`${raw(alias)}.${raw(name)}`;
        sorted.set(
          name,
          key.written ? sql`${value} ASC` : dialect.orderKey(value, key.direction, key.present),
        );
      });
      const inner = this.select({ columns: columns(), distinct, from, applied, clauses });
      statement = limited(
        dialect,
        {
          columns: join(
            [...outputAliases, ...extras].map(
              (name) => sql`${raw(alias)}.${raw(name)} AS ${raw(name)}`,
            ),
            ", ",
          ),
          clauses: [sql`FROM (${inner}) AS ${raw(alias)}`],
          order: [...sorted.values()],
        },
        most,
        skip,
      );
    } else {
      const order = complete.map((key) => {
        if (key.written) return sql`${key.value} ASC`;
        if (key.grouping !== undefined && dialect.groupingKey) {
          return dialect.groupingKey(key.value, key.grouping, key.direction);
        }
        return dialect.orderKey(key.value, key.direction, key.present);
      });
      statement = this.select(
        { columns: columns(), distinct, from, applied, clauses, order },
        most,
        skip,
      );
      if (
        final &&
        this.options.choices &&
        distinct &&
        stage.outputs.length === 1 &&
        joins.length === 0 &&
        !layered &&
        kept === undefined &&
        select.length + keyAliases.size + skip === 0
      ) {
        const first = this.firstRows(stage, input);
        if (first !== undefined) {
          const look = this.select({ columns: columns(), distinct, from: first, clauses }, limit);
          statement = this.lookedFor(look, statement, limit);
        }
      }
    }
    if (dialect.mergesSubqueries && this.mergedSize(statement) > MAX_MERGED_SIZE) {
      this.statement.report(
        `stages[${stage.index}]`,
        "too-large",
        formulasTooDeep(dialect.displayName),
      );
    }
    return {
      sql: statement,
      columns: compiled.map((value, index) => ({
        alias: outputAliases[index] as string,
        keyAlias: keyAliases.get(index),
        ...carried(value),
        // Every group has its groupings and its aggregates computed, whatever reads them after.
        mayFail:
          value.sql.mayFail &&
          !(
            stage.grouped &&
            (index < stage.breakouts.length || isAggregate(stage.outputs[index]?.expr))
          ),
        type: stage.outputs[index]?.column.baseType ?? value.type,
        steady: stage.grouped
          ? index < stage.breakouts.length
          : marked !== undefined &&
            steady((stage.outputs[index] as ResolvedStage["outputs"][number]).expr),
      })),
      order,
      mark: mark === undefined ? undefined : markAlias,
      sorted: sortedBy && {
        by: sortedBy,
        total,
        timeFirst,
      },
    };
  }

  /**
   * The first rows the engine comes to of the table a stage lists a column's
   * values of, where they are worth looking at before all of it
   * (`Dialect.valuesLook`): a table known to hold twice as many. Nothing is
   * known of a view, whose rows may cost much to come to.
   *
   * Only for a list asked of that column alone: whole, or searched. Any
   * other condition, a row policy's among them, is one the engine may use to
   * leave rows, whole partitions among them, unread, which it cannot once
   * the condition is asked of rows already taken.
   */
  private firstRows(stage: ResolvedStage, input: FromItem): Sql | undefined {
    const { dialect } = this.statement;
    const listed = stage.breakouts[0]?.expr;
    if (
      dialect.valuesLook === undefined ||
      input.table === undefined ||
      stage.input.type !== "table" ||
      (stage.input.relation.rowEstimate ?? 0) < dialect.valuesLook * WORTH_A_LOOK ||
      listed?.kind !== "column" ||
      listed.column.read.type !== "table"
    ) {
      return undefined;
    }
    const key = columnKey(listed.column);
    for (const filter of stage.filters) {
      const asked = listedBy(filter);
      if (asked?.kind !== "column" || columnKey(asked.column) !== key) return undefined;
    }
    const read = {
      columns: ident(storedName(listed.column.read.info)),
      clauses: [sql`FROM ${input.table}`],
      order: [],
    };
    return sql`(${limited(dialect, read, dialect.valuesLook)}) AS ${raw(input.alias)}`;
  }

  /**
   * A list of any `limit` values: those a look at some of the rows found
   * where they are enough, else the list as `whole` writes it. The two are
   * never mixed: a list shorter than the limit is `whole`'s own, every value
   * of the column. The look is read more than once and computed once.
   */
  private lookedFor(look: Sql, whole: Sql, limit: number): Sql {
    const found = raw(this.statement.alias("g"));
    const value = raw(this.statement.name("c", 0));
    const count = sql`(SELECT COUNT(*) FROM ${found})`;
    const enough = raw(String(limit));
    return join(
      [
        sql`WITH ${found} AS (${look})`,
        sql`SELECT ${value} FROM ${found} WHERE ${count} >= ${enough}`,
        sql`UNION ALL`,
        sql`SELECT ${value} FROM (${whole}) AS ${raw(this.statement.alias())} WHERE ${count} < ${enough}`,
      ],
      "\n",
    );
  }

  /**
   * The first groups of a step grouped by times that are kept in order
   * (`Dialect.keyAbsent`), alone or beside other values, as rows the select
   * around them only sorts and limits.
   *
   * The step is grouped by those columns as stored, in its own order, and
   * limited to the groups asked for, so an index lets it stop there. A
   * time that is there and reads as blank (`-infinity`) comes after where
   * it was once it is read as missing, since missing values sort last. So
   * those groups are the step's own first ones, each whole, where
   * - none of them holds such a time, or
   * - they are fewer than asked for, so every group is among them, those
   *   that are one once read merged where the aggregates merge, and none
   *   being so where one does not, or
   * - the one such column sorts first and enough of them read in it: one
   *   more is taken there, for the one that may come before the rest.
   *
   * Elsewhere they are left and the rows are read again, in two parts: the
   * first groups of the rows whose every such time reads, which an index
   * lets stop again, and the groups of the rows where one is missing, found
   * by ranges of the column. Where the input has a SQL question, whose text
   * may take other rows each time it is read (`LIMIT` without `ORDER BY`),
   * the rows are read again once, all of them, so an answer is always of
   * one reading.
   *
   * Not over an input a limit has narrowed: an index does not serve its
   * rows, and it may take other rows each time too.
   */
  private firstGroups(
    stage: ResolvedStage,
    values: readonly Compiled[],
    from: Sql,
    filters: readonly { expr: ResolvedExpr; level: number }[],
    compiler: ExprCompiler,
    readByColumn: (index: number, value: Compiled) => boolean,
    { order, count }: FirstGroups,
    before: { limited: number; native: number },
  ): { from: Sql; values: Compiled[] } | undefined {
    const { dialect, time } = this.statement;
    const groupings = stage.breakouts.length;
    if (dialect.applies === true) return undefined;
    if (stage.outputs.length !== values.length || this.limited > before.limited) return undefined;
    /** The groupings by a time as it is kept in a column, and the condition that it is missing. */
    const kept = new Map<number, { column: Sql; absent: Sql }>();
    const keys = values.slice(0, groupings).map((value, index) => {
      const column = value.stored?.column ?? value.sql;
      if (value.present?.column === column && value.keyValue === undefined) {
        const absent = value.present.absent?.(column);
        if (absent !== undefined) kept.set(index, { column, absent });
      }
      return groupedBy(bounded(value, dialect));
    });
    if (kept.size === 0 || keys.some((key) => time.sortable(key) !== key)) return undefined;

    const name = (letter: string, index: number) => raw(this.statement.name(letter, index));
    const outputs = values.map((_, index) => name("k", index));
    // The column behind a grouping, for a later join (`joinedLater`), goes with it.
    const handedOn = keys.map((key, index) => {
      if (kept.has(index) || !readByColumn(index, values[index] as Compiled)) return undefined;
      const column = key.keyValue ?? storedColumn(values[index] as Compiled);
      return column === key.sql ? undefined : column;
    });
    const hidden = handedOn.flatMap((column, index) =>
      column === undefined ? [] : [{ column, name: name("h", index) }],
    );
    const passed = [...outputs, ...hidden.map((each) => each.name)];
    const where = filters.map((filter) => compiler.compile(filter.expr, "condition").sql);
    /** The step's groups of the rows `conditions` keep, by its times as stored or as read. */
    const groups = (as: "stored" | "read", conditions: readonly Sql[]) => {
      const select = [
        ...keys.map((key, index) => (as === "stored" && kept.get(index)?.column) || key.sql),
        ...values.slice(groupings).map((value) => readable(value).sql),
        ...hidden.map((each) => each.column),
      ].map((value, index) => sql`${value} AS ${passed[index] as Sql}`);
      const by = [...keys.keys(), ...hidden.map((_, index) => values.length + index)];
      const filtered = [...where, ...conditions];
      return {
        columns: join(select, ", "),
        clauses: [
          sql`FROM ${from}`,
          ...(filtered.length === 0 ? [] : [sql`WHERE ${join(filtered, " AND ")}`]),
          raw(`GROUP BY ${by.map((index) => index + 1).join(", ")}`),
        ],
      };
    };
    const sorted = order.map(({ index, direction }) =>
      dialect.orderKey(outputs[index] as Sql, direction),
    );
    const firstOfThem = (body: ReturnType<typeof groups>, rows: number): Sql =>
      limited(dialect, { ...body, order: sorted }, rows);
    const allOfThem = (body: ReturnType<typeof groups>): Sql =>
      limited(dialect, { ...body, order: [] }, undefined);

    const alias = () => raw(this.statement.alias("g"));
    const [stored, reached, enough, again, all] = [alias(), alias(), alias(), alias(), alias()];
    const read = passed.map((column, index) => {
      const value = values[index];
      if (value === undefined || !kept.has(index)) return column;
      const again =
        value.stored === undefined ? readFrom(column, value) : this.storedAgain(value, column);
      return sql`${readable(again).sql} AS ${column}`;
    });
    const times = [...kept.keys()];
    for (const index of times) read.push(sql`${outputs[index] as Sql} AS ${name("s", index)}`);
    const most = raw(String(count));
    const merges = mergesOf(stage);
    const by = join([...outputs.slice(0, groupings), ...passed.slice(outputs.length)], ", ");
    // Missing in the one time that sorts first, a group is after every one that reads.
    const last = times.length === 1 && times[0] === order[0]?.index;
    const taken = last ? count + 1 : count;
    const every = sql`COUNT(*) < ${raw(String(taken))}`;
    const ways = [
      join(
        times.map((index) => sql`COUNT(${name("s", index)}) = COUNT(${outputs[index] as Sql})`),
        " AND ",
      ),
      merges === undefined
        ? sql`${every} AND NOT EXISTS (SELECT 1 FROM ${reached} GROUP BY ${by} HAVING COUNT(*) > 1)`
        : every,
    ];
    if (last) ways.push(sql`COUNT(${outputs[times[0] as number] as Sql}) >= ${most}`);
    const whole = sql`(SELECT whole FROM ${enough})`;
    const columns = join(passed, ", ");
    const natives = this.native.slice(before.native);
    for (const source of natives) source.again = true;
    const parts = [sql`SELECT ${columns} FROM ${reached} WHERE ${whole}`];
    if (merges !== undefined) {
      const merged = passed.map((column, index) => {
        const merge = merges[index - groupings];
        return merge === undefined ? column : sql`${raw(merge)}(${column}) AS ${column}`;
      });
      parts[0] = sql`SELECT ${join(merged, ", ")} FROM ${reached} WHERE ${whole} GROUP BY ${by}`;
    }
    const common = [
      sql`${reached} AS (SELECT ${join(read, ", ")}\nFROM (${firstOfThem(groups("stored", []), taken)}) AS ${stored})`,
      sql`${enough} AS (SELECT ${join(ways, " OR ")} AS whole FROM ${reached})`,
    ];
    if (natives.length > 0) parts.push(sql`(${allOfThem(groups("read", [sql`NOT ${whole}`]))})`);
    else {
      const absent = [...kept.values()].map((each) => each.absent);
      const reads = [...absent.map((each) => sql`NOT ${each}`), sql`NOT ${whole}`];
      const missing = [sql`(${join(absent, " OR ")})`, sql`NOT ${whole}`];
      if (last) missing.push(sql`(SELECT COUNT(*) FROM ${again}) < ${most}`);
      common.push(sql`${again} AS (${firstOfThem(groups("stored", reads), count)})`);
      parts.push(
        sql`SELECT ${columns} FROM ${again}`,
        sql`(${allOfThem(groups("read", missing))})`,
      );
    }
    const body = sql`WITH ${join(common, ",\n")}\n${join(parts, "\nUNION ALL\n")}`;
    return {
      from: sql`(${body}) AS ${all}`,
      values: values.map((value, index) => ({
        ...readFrom(sql`${all}.${outputs[index] as Sql}`, keys[index] ?? value),
        present: undefined,
        keyValue: handedOn[index] === undefined ? undefined : sql`${all}.${name("h", index)}`,
      })),
    };
  }

  /** The time a select passed on as it was stored in `column`, read as the column it came from is. */
  private storedAgain(value: Compiled, column: Sql): Compiled {
    const { dialect, settings } = this.statement;
    const read = dialect.storedRead?.(column, {
      baseType: value.type,
      databaseType: value.databaseType,
    });
    const storage = (value.stored as NonNullable<Compiled["stored"]>).storage;
    const time = dialect.time.read(read?.sql ?? column, storage, {
      sourceZone: settings.sourceTimeZone,
      type: value.type === "date" ? "date" : "datetime",
      databaseType: value.databaseType,
    });
    return {
      ...value,
      sql: time.sql,
      stored: { storage, column },
      present: presentAt(value.present, column),
      storedRead: read,
    };
  }

  /**
   * A step that groups by a column read as stored or missing
   * (`StoredRead.present`: MySQL's dates that name no day; and
   * `Compiled.present`: a time no result shows), grouped first by
   * the stored column, which an index or a sort key serves, and then by the
   * column as read in a select around it, which checks each group once and
   * merges those that are missing. Only where each other output is an
   * aggregate that merges (`FunctionDef.mergedBy`: a count, a sum, a
   * smallest, or a largest), and where the engine groups by position;
   * undefined otherwise. The filters go into the inner select. A grouping
   * that is read once more by the column it came from (`readByColumn`: a
   * later join's key) hands that column on through both selects.
   */
  private groupedAsStored(
    stage: ResolvedStage,
    values: readonly Compiled[],
    from: Sql,
    filters: readonly { expr: ResolvedExpr; level: number }[],
    compiler: ExprCompiler,
    readByColumn: (index: number, value: Compiled) => boolean,
  ): { from: Sql; values: Compiled[] } | undefined {
    const groupings = stage.breakouts.length;
    if (this.statement.dialect.applies === true) return undefined;
    if (!stage.grouped || groupings === 0 || stage.outputs.length !== values.length)
      return undefined;
    const keys = values.slice(0, groupings);
    const stored = (value: Compiled) =>
      value.stored !== undefined &&
      (value.storedRead?.present !== undefined || presence(value) !== undefined);
    if (!keys.some(stored)) return undefined;
    const merges = mergesOf(stage);
    if (merges === undefined) return undefined;
    const alias = this.statement.alias("g");
    const written = values.map((value, index) =>
      index < groupings && stored(value) ? (value.stored?.column as Sql) : readable(value).sql,
    );
    const handedOn = keys.map((value, index) => {
      if (stored(value) || !readByColumn(index, value)) return undefined;
      const column = groupedBy(value).keyValue ?? storedColumn(value);
      return column === written[index] ? undefined : column;
    });
    const inner = written.map(
      (value, index) => sql`${value} AS ${raw(this.statement.name("k", index))}`,
    );
    const groupedAt = keys.map((_, index) => index + 1);
    handedOn.forEach((column, index) => {
      if (column === undefined) return;
      inner.push(sql`${column} AS ${raw(this.statement.name("h", index))}`);
      groupedAt.push(inner.length);
    });
    const where = filters.map((filter) => compiler.compile(filter.expr, "condition").sql);
    const body = [sql`SELECT ${join(inner, ", ")}`, sql`FROM ${from}`];
    if (where.length > 0) body.push(sql`WHERE ${join(where, " AND ")}`);
    body.push(sql`GROUP BY ${raw(groupedAt.join(", "))}`);
    const reference = (index: number, letter = "k") =>
      sql`${raw(alias)}.${raw(this.statement.name(letter, index))}`;
    const outer = values.map((value, index): Compiled => {
      if (index >= groupings) {
        return {
          ...value,
          sql: sql`${raw(merges[index - groupings] as string)}(${reference(index)})`,
        };
      }
      // What else was known of a grouping made in the inner select is of the
      // columns there (`stored`, `storedText`), which are not read out here.
      if (!stored(value)) {
        const keyValue = handedOn[index] === undefined ? undefined : reference(index, "h");
        return { ...readFrom(reference(index), value), present: undefined, keyValue };
      }
      return this.storedAgain(value, reference(index));
    });
    return { from: sql`(${join(body, "\n")}) AS ${raw(alias)}`, values: outer };
  }

  /**
   * A stage of one table sorted first by a stored double, with a limit,
   * where the engine reads the table in that column's order for nothing
   * (the first column of `Dialect.freeOrder`): its rows read in two
   * branches, each limited, as the stage's input. The finite values are
   * read in stored order, a range of the column its key or sort key
   * serves; the rows where the column is missing (null, an infinity, not a
   * number), which tie and sort last in either direction, are read apart.
   * Each branch is in the stage's whole order, so its first `limit` rows
   * hold the stage's; the stage's own select sorts the two together as the
   * rule says, over at most twice the limit. Undefined for another stage.
   */
  private storedOrder(
    stage: ResolvedStage,
    table: RelationInfo,
    limit: number,
    filters: readonly { expr: ResolvedExpr }[],
    tableKey: readonly ScopeColumn[],
  ): FromItem | undefined {
    const { dialect } = this.statement;
    const first = stage.orderBy[0];
    if (first === undefined || first.expr.kind !== "column" || stage.input.type !== "table") {
      return undefined;
    }
    const column = first.expr.column;
    if (column.from.kind !== "source" || column.read.type !== "table") return undefined;
    if ((dialect.freeOrder?.(table) ?? [])[0] !== column.read.info.name) return undefined;
    if (this.tableColumn("t", column).storedRead?.present === undefined) return undefined;
    const source = stage.input.table;
    const branch = (finite: boolean): Sql => {
      const item = this.table(source, table, `stages[${stage.index}]`);
      const reader: ColumnReader = {
        column: (each) => this.tableColumn(item.alias, each),
        output: () => ({ sql: raw("NULL"), type: "unknown" }),
      };
      const compiler = new ExprCompiler(this.statement, reader);
      const read = reader.column(column).storedRead as StoredRead;
      const present = read.present as Sql;
      const where = filters.map((filter) => compiler.compile(filter.expr, "condition").sql);
      where.push(
        finite ? present : (read.absent ?? sql`(${read.column} IS NULL OR NOT ${present})`),
      );
      const rest = [
        ...stage.orderBy
          .slice(1)
          .map((order) =>
            dialect.orderKey(
              this.statement.time.sortable(bounded(compiler.compile(order.expr), dialect)).sql,
              order.direction,
            ),
          ),
        ...tableKey.map((key) =>
          dialect.orderKey(bounded(reader.column(key), dialect).sql, "asc", true),
        ),
      ];
      const direction = raw(first.direction === "asc" ? "ASC" : "DESC");
      const order = finite ? [sql`${read.column} ${direction}`, ...rest] : rest;
      const body = limited(
        dialect,
        {
          columns: sql`* FROM ${item.sql}`,
          clauses: [sql`WHERE ${join(where, " AND ")}`],
          order,
        },
        limit,
      );
      return sql`SELECT * FROM (${body}) AS ${raw(this.statement.alias("b"))}`;
    };
    const alias = this.statement.alias();
    return {
      sql: sql`(${branch(true)}\nUNION ALL\n${branch(false)}) AS ${raw(alias)}`,
      alias,
    };
  }

  /**
   * A stage that groups first by a stored double and is sorted first by
   * that grouping, under a limit, where the double is the table's key of
   * one column and the engine reads the table in its order for nothing
   * (the first column of `Dialect.freeOrder`): its input narrowed to the
   * rows of its first `limit` groups, as two branches. One holds the rows
   * whose value lies between the least and the greatest of the first
   * `limit` finite values in the sort's order, found by reading the key in
   * order and stopping there (a key's values are distinct, so its first
   * `limit` rows are the first `limit` groups); the other the rows where the double is missing, which
   * group together and sort last (`StoredRead.absent`). The key serves
   * each read, and the stage groups, sorts, and limits the rows as it
   * would the table's. Where the order is a sort key whose values repeat
   * (ClickHouse's), finding the `limit`th distinct value reads the whole
   * table, so such a stage is left as it is. Undefined for another stage.
   */
  private storedGroups(stage: ResolvedStage, limit: number | undefined): FromItem | undefined {
    const { dialect } = this.statement;
    const first = stage.orderBy[0];
    const grouping = stage.breakouts[0]?.expr;
    if (
      limit === undefined ||
      !stage.grouped ||
      stage.joins.length > 0 ||
      stage.via.length > 0 ||
      stage.custom.length > 0 ||
      stage.input.type !== "table" ||
      first === undefined ||
      first.expr.kind !== "output" ||
      first.expr.index !== 0 ||
      grouping?.kind !== "column"
    ) {
      return undefined;
    }
    const column = grouping.column;
    if (column.from.kind !== "source" || column.read.type !== "table") return undefined;
    const table = stage.input.relation;
    if ((dialect.freeOrder?.(table) ?? [])[0] !== column.read.info.name) return undefined;
    const key = table.columns.filter((each) => each.primaryKey);
    if (key.length !== 1 || key[0]?.name !== column.read.info.name) return undefined;
    const probe = this.tableColumn("t", column).storedRead;
    if (probe?.present === undefined || probe.absent === undefined) return undefined;
    const source = stage.input.table;
    /** A read of the table, its policy applied, with the double as stored there. */
    const reading = () => {
      const item = this.table(source, table, `stages[${stage.index}]`);
      const reader: ColumnReader = {
        column: (each) => this.tableColumn(item.alias, each),
        output: () => ({ sql: raw("NULL"), type: "unknown" }),
      };
      const read = reader.column(column).storedRead as StoredRead;
      return { item, compiler: new ExprCompiler(this.statement, reader), read };
    };
    const ascending = first.direction === "asc";
    /** The least or greatest of the first `limit` finite values, among the rows the stage's filters keep. */
    const end = (aggregate: "MIN" | "MAX") => {
      const values = reading();
      const where = [
        ...stage.filters.map((filter) => values.compiler.compile(filter, "condition").sql),
        values.read.present as Sql,
      ];
      const leading = limited(
        dialect,
        {
          columns: sql`${values.read.column} AS v FROM ${values.item.sql}`,
          clauses: [sql`WHERE ${join(where, " AND ")}`],
          order: [sql`${values.read.column} ${raw(ascending ? "ASC" : "DESC")}`],
        },
        limit,
      );
      const listed = this.statement.alias("d");
      return sql`(SELECT ${raw(aggregate)}(${raw(listed)}.v) FROM (${leading}) AS ${raw(listed)})`;
    };
    const finite = reading();
    const missing = reading();
    const branch = (body: Sql) => sql`SELECT * FROM (${body}) AS ${raw(this.statement.alias("b"))}`;
    const alias = this.statement.alias();
    // Both ends are finite (missing where no value is), so the range holds
    // no value that is missing, and is the one range an index is read by.
    const within = sql`${finite.read.column} >= ${end("MIN")} AND ${finite.read.column} <= ${end("MAX")}`;
    return {
      sql: sql`(${branch(sql`SELECT * FROM ${finite.item.sql}\nWHERE ${within}`)}\nUNION ALL\n${branch(
        sql`SELECT * FROM ${missing.item.sql}\nWHERE ${missing.read.absent as Sql}`,
      )}) AS ${raw(alias)}`,
      alias,
    };
  }

  /**
   * The selects that compute a stage's custom columns level by level: the
   * first reads the stage's input and joins and computes the custom columns
   * that read no others; each next one reads the one before and computes the
   * next level. A column the stage reads is passed through, a table's
   * column as it is stored, so filters on it in later selects still compare
   * the column, and so are the input's sort columns (`carry`); each select
   * passes on only the columns and custom columns a select after it reads,
   * so a chain of custom columns carries one value from select to select,
   * not every one before it. A filter goes into the first select where
   * everything it reads exists; those reading the deepest level stay for
   * the stage's own select. Where `limit` is given, the first select keeps
   * only those rows, and the stage's own select orders and limits again.
   */
  private layers(
    stage: ResolvedStage,
    levels: readonly number[],
    deepest: number,
    start: {
      reader: ColumnReader;
      from: Sql;
      filters: { expr: ResolvedExpr; level: number }[];
      carry: readonly string[];
      /** Columns the stage reads beyond its expressions (the table's key). */
      columns: readonly ScopeColumn[];
      /** The rows the first select keeps, in this order, where the stage's limit picks them there. */
      limit?: { rows: number; order: readonly Sql[] } | undefined;
      input: string;
      perGroup: boolean;
    },
  ): { from: Sql; reader: ColumnReader; alias: string } {
    const { reader: inputReader, filters, carry } = start;
    const used = new Map<string, ScopeColumn>();
    for (const column of start.columns) used.set(columnKey(column), column);
    const exprs: ResolvedExpr[] = [
      ...stage.custom.map((named) => named.expr),
      ...stage.filters,
      ...stage.breakouts.map((named) => named.expr),
      ...stage.aggregations.map((named) => named.expr),
      ...stage.outputs.map((output) => output.expr),
      ...stage.orderBy.map((order) => order.expr),
    ];
    for (const expr of exprs) columnsUsed(expr, used);
    const columns = [...used.values()];
    const columnAlias = new Map(
      columns.map((column, index) => [columnKey(column), this.statement.name("a", index)]),
    );
    const customAlias = (index: number) => this.statement.name("k", index);

    // The last select that reads each column and custom column; the stage's
    // own select, after the layers, is `own`.
    const own = deepest + 1;
    const lastColumn = new Map<string, number>();
    const lastCustom = new Map<number, number>();
    const readAt = (expr: ResolvedExpr, level: number) => {
      const read = new Map<string, ScopeColumn>();
      columnsRead(expr, read);
      for (const key of read.keys())
        lastColumn.set(key, Math.max(lastColumn.get(key) ?? -1, level));
      for (const index of customsUsed(expr, new Set())) {
        lastCustom.set(index, Math.max(lastCustom.get(index) ?? -1, level));
      }
    };
    stage.custom.forEach((named, index) => {
      readAt(named.expr, levels[index] ?? 0);
    });
    for (const filter of filters) readAt(filter.expr, filter.level + 1);
    for (const expr of [
      ...stage.breakouts.map((named) => named.expr),
      ...stage.aggregations.map((named) => named.expr),
      ...stage.outputs.map((output) => output.expr),
      ...stage.orderBy.map((order) => order.expr),
    ]) {
      readAt(expr, own);
    }
    // An identity alias can be computed several selects below its output.
    for (const { column, expr } of stage.outputs) {
      const key = projection(column);
      if (expr.kind === "custom" && key && this.projectedKeys.has(key)) {
        const source = underlyingColumn(expr);
        if (source) lastColumn.set(columnKey(source), own);
      }
    }
    for (const column of start.columns) lastColumn.set(columnKey(column), own);
    /** Whether the select at `level` passes `key` on: a select after it reads it. */
    const passesColumn = (key: string, level: number) => (lastColumn.get(key) ?? -1) > level;

    let reader = inputReader;
    let from = start.from;
    let carrier = start.input;
    /** How each custom column computed so far reads where it was computed. */
    const known = new Map<number, Compiled>();
    for (let level = 0; level <= deepest; level++) {
      const compiler = new ExprCompiler(
        this.statement,
        { ...reader, custom: (index) => known.get(index) },
        { perGroup: start.perGroup },
      );
      const select: Sql[] = [];
      // Columns pass through as stored, so a later select reads them as a table's.
      for (const column of columns) {
        if (!passesColumn(columnKey(column), level)) continue;
        const alias = columnAlias.get(columnKey(column)) as string;
        const value = reader.column(column);
        const stored = storedColumn(value);
        select.push(sql`${stored} AS ${raw(alias)}`);
        if (value.keyValue) select.push(sql`${value.keyValue} AS ${raw(`k${alias}`)}`);
      }
      for (const index of known.keys()) {
        if ((lastCustom.get(index) ?? -1) <= level) continue;
        const value = known.get(index) as Compiled;
        select.push(sql`${value.sql} AS ${raw(customAlias(index))}`);
      }
      for (const name of carry) select.push(sql`${raw(carrier)}.${raw(name)} AS ${raw(name)}`);
      const computed = new Map<number, Compiled>();
      stage.custom.forEach((named, index) => {
        if (levels[index] !== level || (lastCustom.get(index) ?? -1) <= level) return;
        const value = passedOn(compiler.compile(named.expr));
        computed.set(index, value);
        select.push(sql`${value.sql} AS ${raw(customAlias(index))}`);
      });
      const where = filters
        .filter((filter) => filter.level === level - 1)
        .map((filter) => compiler.compile(filter.expr, "condition").sql);
      const alias = this.statement.alias("l");
      // Its rows alone are counted: most engines take no empty select list.
      if (select.length === 0) select.push(sql`1 AS ${raw(this.statement.name("a", 0))}`);
      const clauses: Sql[] = [];
      if (where.length > 0) clauses.push(sql`WHERE ${join(where, " AND ")}`);
      // A limit keeps the planner from merging the select as a fence does.
      const rows = level === 0 ? start.limit : undefined;
      const { fence } = this.statement.dialect;
      if (rows === undefined && fence !== null) clauses.push(raw(fence));
      const body = this.select(
        { columns: join(select, ", "), from, clauses, order: rows?.order },
        rows?.rows,
      );
      from = sql`(${body}) AS ${raw(alias)}`;
      carrier = alias;
      for (const [index, value] of computed) known.set(index, value);
      // What the next select (or the stage's own) reads: this one's columns.
      const kinds = new Map<number, Compiled>(known);
      known.clear();
      for (const [index, value] of kinds) {
        if ((lastCustom.get(index) ?? -1) <= level) continue;
        const read = readFrom(sql`${raw(alias)}.${raw(customAlias(index))}`, value);
        this.merged.set(read.sql, this.mergedSize(value.sql));
        known.set(index, read);
      }
      const passedAt = level;
      reader = {
        column: (column) => {
          const passed = columnAlias.get(columnKey(column));
          if (passed === undefined) return { sql: raw("NULL"), type: column.baseType };
          if (!passesColumn(columnKey(column), passedAt)) {
            throw new Error(
              `The column ${column.name} is read after the select that passed it on last.`,
            );
          }
          const reference = sql`${raw(alias)}.${raw(passed)}`;
          if (column.read.type === "table") return this.storedColumn(reference, column);
          const original = inputReader.column(column);
          if (original.storedText !== undefined && original.databaseType !== undefined) {
            return this.storedText(reference, original.databaseType) ?? original;
          }
          const kept = readFrom(reference, original);
          if (original.keyValue) kept.keyValue = sql`${raw(alias)}.${raw(`k${passed}`)}`;
          if (original.storedRead !== undefined) return this.storedRead(reference, kept) ?? kept;
          return kept;
        },
        output: () => ({ sql: raw("NULL"), type: "unknown" }),
      };
    }
    const done = new Map(known);
    return {
      from,
      reader: { ...reader, custom: (index) => done.get(index) },
      alias: carrier,
    };
  }
}

/**
 * How a native question's time column reads, from the type its driver
 * reported (`Dialect.nativeTimes`); for a date and time of a type the
 * dialect does not classify, that type, refused where the column is read.
 */
function nativeTime(
  column: QueryColumn,
  dialect: Dialect,
): { time?: TimeRep; unclassified?: string } {
  if (column.baseType === "date") return { time: "date" };
  if (column.baseType !== "datetime") return {};
  const type = column.databaseType ?? "";
  const found = dialect.nativeTimes.find((each) => each.pattern.test(type));
  return found === undefined ? { unclassified: type } : { time: found.time };
}
