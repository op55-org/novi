import type {
  BaseType,
  ColumnInfo,
  Expr,
  Join,
  NativeQuery,
  ParameterValues,
  QueryColumn,
  RelationInfo,
  TableSource,
  TemplateTag,
} from "@novi/core";
import { isTemporal } from "@novi/core";
import {
  hasErrors,
  type ResolvedExpr,
  type ResolvedNamed,
  type ResolvedQuery,
  type ResolvedRelation,
  type ResolvedStage,
  resolveTableExpression,
  type ScopeColumn,
} from "@novi/query";
import type { Compiled, Dialect, TimeRep } from "../dialect.ts";
import { nativeFragment } from "../native/render.ts";
import { empty, ident, isEmpty, join, raw, type Sql, sql, word } from "../sql.ts";
import { type ColumnReader, ExprCompiler, Statement } from "./expr.ts";
import { intoQuestion, withFiltersMoved } from "./move.ts";
import { pairwise, shareFinder, withShared } from "./share.ts";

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
  | { type: "native"; query: NativeQuery; values: ParameterValues };

/** What statements need beyond the dialect and times. */
export interface StatementOptions {
  /** The row policy of a table, with user attributes already replaced by constants. */
  rowPolicy?: ((table: TableRef) => Expr | undefined) | undefined;
  /** Saved questions the query reads, by id. */
  questions?: Readonly<Record<string, NestedQuestion>> | undefined;
  /** The current time, for native queries' relative dates. Epoch milliseconds. */
  now?: number | undefined;
  /**
   * What the metadata says of a native question's field-filter column, so a
   * native question nested here reads its fields as it does when run alone.
   */
  field?: ((field: NonNullable<TemplateTag["field"]>) => ColumnInfo | undefined) | undefined;
  /**
   * Leave the rows that leave the statement in the engine's order: no sort
   * is written for the last step, its own or a complete order, so a limit
   * can stop the engine early. For lists of a column's values, sorted
   * afterwards when complete, where which come first does not matter.
   */
  unordered?: boolean | undefined;
}

/** How many saved question bodies one statement may hold, repeats counted. */
export const MAX_QUESTION_READS = 64;
/** How many times one statement may read a table, repeats counted. */
export const MAX_TABLE_READS = 256;

/** What is known of each column a subquery returns, by position. */
interface SubqueryColumn extends Carried {
  /** Its generated alias in the subquery (`c3`). */
  alias: string;
  /**
   * Whether the value is as the database stores it, the dialect's
   * treatment of its type (`Dialect.storedText`) not yet applied: a native
   * question's column. A column a stage computed holds what it computed.
   */
  stored?: boolean | undefined;
}

/**
 * What a value keeps when it is selected as a column and read from there in
 * the select or stage after: its type, how it reads as a time, and what a
 * dialect knows of its width.
 */
type Carried = Pick<
  Compiled,
  "type" | "time" | "reading" | "databaseType" | "digits" | "widthUnknown" | "bucket"
>;

/**
 * The facts of `value` that a column holding it keeps (`Carried`). A
 * bucket keeps its unit, not the time it truncated, which is not read
 * where the column is.
 */
const carried = (value: Carried): Carried => ({
  type: value.type,
  time: value.time,
  reading: value.reading,
  databaseType: value.databaseType,
  digits: value.digits,
  widthUnknown: value.widthUnknown,
  bucket: value.bucket === undefined ? undefined : { unit: value.bucket.unit },
});

/** Whether a value of `type` is a number whose width a dialect may need to know. */
const exactNumber = (type: Compiled["type"]): boolean => type === "integer" || type === "decimal";

/** Something a stage reads from: a table, a subquery, or a common table expression. */
interface FromItem {
  /** The `FROM` item with its alias. */
  sql: Sql;
  alias: string;
  /** For subqueries: their columns by position. */
  columns?: SubqueryColumn[] | undefined;
}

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

/** Base types every engine sorts, which a complete order may sort by. */
const ORDERABLE: ReadonlySet<BaseType> = new Set<BaseType>([
  "string",
  "integer",
  "float",
  "decimal",
  "boolean",
  "date",
  "datetime",
  "time",
]);

const columnKey = (column: ScopeColumn): string =>
  `${fromKey(column)}\u0001${column.read.type === "table" ? column.read.info.name : column.read.index}`;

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
  /** Common table expressions for native questions, written before the statement. */
  readonly ctes: Sql[] = [];
  private questionReads = 0;
  private tableReads = 0;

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
    const questions = this.options.questions ?? {};
    const stages = withFiltersMoved(resolved, extra, questions);
    // Filters of the first stage that move into the saved question it reads.
    let intoSource: ResolvedExpr[] = [];
    const first = stages[0];
    if (first !== undefined) {
      const { stage, moved } = intoQuestion(resolved, first, questions);
      stages[0] = stage;
      intoSource = moved;
    }
    const source = resolved.source;
    let input = this.relation(source, "source", depth, intoSource);
    let inherited: OrderKey[] = [];
    let result: CompiledSelect = { sql: empty, columns: [], order: [] };
    stages.forEach((stage, index) => {
      const last = index === stages.length - 1;
      result = this.stage(stage, input, {
        final: final && last,
        maxRows: last ? maxRows : undefined,
        depth,
        inherited,
        keepOrder: !last,
      });
      if (!last) {
        const alias = this.statement.alias();
        input = { sql: sql`(${result.sql}) AS ${raw(alias)}`, alias, columns: result.columns };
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
  ): FromItem {
    switch (relation.type) {
      case "table":
        return this.table(relation.table, relation.relation, path);
      case "question":
        return this.question(relation.questionId, relation.columns, path, depth, extra);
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
    this.tableReads += 1;
    if (this.tableReads === MAX_TABLE_READS + 1) {
      this.statement.report(
        path,
        "too-large",
        "This question reads its tables too many times over. Build it on fewer saved questions, or join each once.",
      );
    }
    const alias = this.statement.alias();
    const name =
      table.schema === null
        ? ident(table.table)
        : sql`${ident(table.schema)}.${ident(table.table)}`;
    const policy = this.options.rowPolicy?.({ schema: table.schema, table: table.table });
    if (policy === undefined) return { sql: sql`${name} AS ${raw(alias)}`, alias };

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
    if (nested.type === "structured") {
      if (hasErrors(nested.resolved.diagnostics)) {
        this.statement.report(path, "invalid-clause", "A saved question this reads is not valid.");
      }
      const compiled = this.query(nested.resolved, false, undefined, depth + 1, extra);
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
      return { sql: sql`(${compiled.sql}) AS ${raw(alias)}`, alias, columns: mapped };
    }
    // A native question's own column names are renamed by position, so the
    // statement never refers to a name its author wrote.
    const cte = this.statement.alias("n");
    const names = columns.map((_, index) => raw(`c${index}`));
    const text = nativeFragment(nested.query, nested.values, this.statement.dialect, {
      reportTimeZone: this.statement.settings.reportTimeZone,
      sourceTimeZone: this.statement.settings.sourceTimeZone,
      weekStart: this.statement.settings.weekStart,
      now: this.options.now ?? Date.now(),
      field: this.options.field,
      functions: this.statement.functions,
      nested: true,
    });
    this.ctes.push(sql`${raw(cte)} (${join(names, ", ")}) AS (\n${text}\n)`);
    // What the driver said of each column travels with it, so the dialect
    // treats it as it treats a table's column of that type.
    return {
      sql: sql`${raw(cte)} AS ${raw(alias)}`,
      alias,
      columns: columns.map((column, index) => ({
        alias: `c${index}`,
        type: column.baseType,
        time: nativeTime(column, this.statement.dialect),
        databaseType: column.databaseType,
        widthUnknown: exactNumber(column.baseType) && column.databaseType === undefined,
        stored: true,
      })),
    };
  }

  /** A column of a table (or of a select passing a table's column through), read as it stores times. */
  private storedColumn(reference: Sql, column: ScopeColumn): Compiled {
    if (column.read.type !== "table") return { sql: raw("NULL"), type: column.baseType };
    const info = column.read.info;
    const databaseType = info.databaseType ?? undefined;
    if (column.baseType === "string" && databaseType !== undefined) {
      const text = this.storedText(reference, databaseType);
      if (text !== undefined) return text;
    }
    if (!isTemporal(column.baseType)) {
      const widthUnknown = exactNumber(column.baseType) && databaseType === undefined;
      const value: Compiled = { sql: reference, type: column.baseType, databaseType, widthUnknown };
      return this.storedRead(reference, value) ?? value;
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
    });
    return {
      sql: read.sql,
      type: column.baseType,
      time: read.time,
      stored: { storage, column: reference },
      databaseType,
      storedRead: through,
    };
  }

  /**
   * A subquery's column: as it holds it, or, for a value as the database
   * stores it (a native question's), read as the dialect reads a table's
   * column of that type.
   */
  private subqueryColumn(reference: Sql, found: SubqueryColumn): Compiled {
    if (found.stored && found.type === "string" && found.databaseType !== undefined) {
      const text = this.storedText(reference, found.databaseType);
      if (text !== undefined) return text;
    }
    const value: Compiled = { sql: reference, ...carried(found) };
    return (found.stored && this.storedRead(reference, value)) || value;
  }

  /**
   * A stored column read as the dialect reads it (`Dialect.storedRead`), or
   * undefined where it is read as it is. What is known of the value stays
   * with it, so a select that passes the stored column on can read it again.
   */
  private storedRead(reference: Sql, value: Compiled): Compiled | undefined {
    const read = this.statement.dialect.storedRead?.(reference, {
      baseType: value.type,
      databaseType: value.databaseType,
    });
    return read === undefined ? undefined : { ...value, sql: read.sql, storedRead: read };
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
  private repeated(stage: ResolvedStage, reader: ColumnReader): Set<ResolvedExpr> {
    const { observe, shared } = shareFinder();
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
      observe,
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
    if (dialect.aggregateConflict === undefined) return;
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

  /** A table's column, read as it stores times. */
  private tableColumn(alias: string, column: ScopeColumn): Compiled {
    if (column.read.type !== "table") return { sql: raw("NULL"), type: column.baseType };
    return this.storedColumn(sql`${raw(alias)}.${ident(column.read.info.name)}`, column);
  }

  private stage(
    given: ResolvedStage,
    input: FromItem,
    how: {
      final: boolean;
      maxRows: number | undefined;
      depth: number;
      /** The order the rows of `input` keep. */
      inherited: OrderKey[];
      /** Whether a stage follows that keeps this stage's order. */
      keepOrder: boolean;
    },
  ): CompiledSelect {
    const { final, maxRows, depth } = how;
    const { dialect } = this.statement;
    let stage = given;
    this.checkAggregates(stage);
    const items = new Map<string, FromItem>([["source", input]]);
    const joins: Sql[] = [];

    /** A column of the stage's scope, read where its table, join, or subquery is. */
    const read = (column: ScopeColumn): Compiled => {
      const item = items.get(fromKey(column));
      if (!item) return { sql: raw("NULL"), type: column.baseType };
      if (column.read.type === "table") return this.tableColumn(item.alias, column);
      const found = item.columns?.[column.read.index];
      if (!found) return { sql: raw("NULL"), type: column.baseType };
      return this.subqueryColumn(sql`${raw(item.alias)}.${raw(found.alias)}`, found);
    };

    const inputReader: ColumnReader = {
      column: read,
      output: () => ({ sql: raw("NULL"), type: "unknown" }),
    };
    const inputCompiler = new ExprCompiler(this.statement, inputReader);

    // Tables reached through foreign keys: one left join per distinct path.
    for (const via of stage.via) {
      const item = this.table(via.table, via.relation, `stages[${stage.index}]`);
      items.set(`via:${via.path.join("\u0000")}`, item);
      const key = read(via.key);
      const keyColumn =
        key.stored?.column ?? key.storedText?.column ?? key.storedRead?.column ?? key.sql;
      joins.push(
        sql`LEFT JOIN ${item.sql} ON ${keyColumn} = ${raw(item.alias)}.${ident(via.target.name)}`,
      );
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
    stage = pairwise(stage);
    const sharing = withShared(stage, this.repeated(stage, inputReader));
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
    // by its primary key, which completes their order (`completeOrder`).
    const tableKey =
      !stage.grouped && stage.input.type === "table" && stage.joins.length === 0
        ? stage.inputColumns.filter(
            (column) =>
              column.from.kind === "source" &&
              column.read.type === "table" &&
              column.read.info.primaryKey,
          )
        : [];
    // Where the order the input keeps is read: the input, or the last of the layers.
    let carrier = input.alias;
    if (layered) {
      const layers = this.layers(stage, levels, deepest, {
        reader: inputReader,
        from,
        filters: remaining,
        carry: how.inherited.map((key) => key.alias),
        columns: tableKey,
        input: input.alias,
      });
      from = layers.from;
      reader = layers.reader;
      carrier = layers.alias;
    }

    const outputAliases = stage.outputs.map((_, index) => `c${index}`);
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
    const compiler = new ExprCompiler(this.statement, {
      ...reader,
      output: (index) => {
        const value = compiled[index];
        const name = outputRef(index);
        return value === undefined
          ? { sql: name, type: "unknown" }
          : { sql: name, ...carried(value) };
      },
    });

    for (const output of stage.outputs) compiled.push(compiler.compile(output.expr));
    if (compiled.length === 0) {
      this.statement.report(
        `stages[${stage.index}]`,
        "invalid-clause",
        "This step returns no columns.",
      );
    }
    const select = compiled.map((value, index) => {
      const shown = final ? dialect.output(value) : value.sql;
      return sql`${shown} AS ${raw(outputAliases[index] as string)}`;
    });
    /** The alias of each column of `select`, in its order. */
    const selected = [...outputAliases];

    // The order: the stage's own when it groups or sorts, else the one its input keeps.
    // Each key, with the output it is when it sorts as that output does, or
    // whether it is computed from outputs alone (`derived`).
    type Key = { value: Sql; direction: "asc" | "desc"; output?: number; derived?: boolean };
    const outputKey = (index: number, direction: "asc" | "desc"): Key => {
      const written = compiled[index] as Compiled;
      const sorted = this.statement.time.sortable(written);
      if (sorted === written) return { value: outputRef(index), direction, output: index };
      // Times sort in time order, which readings near a skipped hour are not in;
      // an output sorted another way is sorted by its expression, not its alias.
      // Of a grouping, that expression is the same for the whole group, and is
      // taken as an aggregate (`MIN`), which every engine accepts after grouping.
      const grouping = stage.grouped && index < stage.breakouts.length;
      return {
        value: grouping ? sql`MIN(${sorted.sql})` : sorted.sql,
        direction,
        derived: true,
      };
    };
    const keys: Key[] =
      stage.grouped || stage.orderBy.length > 0
        ? stage.orderBy.map(
            (order): Key =>
              order.expr.kind === "output" && compiled[order.expr.index] !== undefined
                ? outputKey(order.expr.index, order.direction)
                : {
                    value: this.statement.time.sortable(compiler.compile(order.expr)).sql,
                    direction: order.direction,
                  },
          )
        : how.inherited.map((key) => ({
            value: sql`${raw(carrier)}.${raw(key.alias)}`,
            direction: key.direction,
          }));
    // Kept for the stage after this one: outputs by their aliases, other keys as extra columns.
    const order: OrderKey[] = [];
    if (how.keepOrder) {
      keys.forEach((key, index) => {
        if (key.output !== undefined) {
          order.push({ alias: outputAliases[key.output] as string, direction: key.direction });
        } else if (!stage.grouped || key.derived) {
          const alias = `s${index}`;
          select.push(sql`${key.value} AS ${raw(alias)}`);
          selected.push(alias);
          order.push({ alias, direction: key.direction });
        }
      });
    }

    // What the select reads, filters, and groups by.
    const body: Sql[] = [sql`FROM ${from}`];
    const filters = remaining
      .filter((filter) => !layered || filter.level === deepest)
      .map((filter) => compiler.compile(filter.expr, "condition").sql);
    if (filters.length > 0) body.push(sql`WHERE ${join(filters, " AND ")}`);
    if (stage.breakouts.length > 0) {
      body.push(
        sql`GROUP BY ${raw(stage.breakouts.map((_, index) => String(index + 1)).join(", "))}`,
      );
    }
    let clauses: Sql[] = [sql`SELECT ${join(select, ", ")}`, ...body];

    const limit =
      final && maxRows !== undefined ? Math.min(stage.limit ?? maxRows, maxRows) : stage.limit;
    // Order matters only where rows leave the statement or a limit picks them,
    // and there it is complete: rows that tie on what the person sorted by
    // are told apart by the groupings, the table's key, or every column.
    const unordered = final && this.options.unordered === true;
    if (!unordered && (final || limit !== undefined)) {
      const covered = new Set(
        keys.flatMap((key) => (key.output === undefined ? [] : [key.output])),
      );
      const complete = [...keys];
      if (stage.grouped) {
        stage.breakouts.forEach((_, index) => {
          if (!covered.has(index)) complete.push(outputKey(index, "asc"));
        });
      } else if (tableKey.length > 0) {
        for (const column of tableKey) {
          complete.push({ value: reader.column(column).sql, direction: "asc" });
        }
      } else {
        stage.outputs.forEach((output, index) => {
          if (!covered.has(index) && ORDERABLE.has(output.column.baseType)) {
            complete.push(outputKey(index, "asc"));
          }
        });
      }
      if (
        dialect.orderByInputs === "subquery" &&
        complete.some((key) => key.output === undefined)
      ) {
        // Sort keys that are not outputs become columns of a select of their
        // own, which this one reads and sorts by (`Dialect.orderByInputs`).
        const alias = this.statement.alias();
        const inner = [...select];
        const sorted = complete.map((key, index) => {
          let name = key.output === undefined ? undefined : outputAliases[key.output];
          if (name === undefined) {
            name = `o${index}`;
            inner.push(sql`${key.value} AS ${raw(name)}`);
          }
          return dialect.orderKey(sql`${raw(alias)}.${raw(name)}`, key.direction);
        });
        const columns = selected.map((name) => sql`${raw(alias)}.${raw(name)} AS ${raw(name)}`);
        clauses = [
          sql`SELECT ${join(columns, ", ")}`,
          sql`FROM (${join([sql`SELECT ${join(inner, ", ")}`, ...body], "\n")}) AS ${raw(alias)}`,
          sql`ORDER BY ${join(sorted, ", ")}`,
        ];
      } else {
        const sorted = complete.map((key) => dialect.orderKey(key.value, key.direction));
        if (sorted.length > 0) clauses.push(sql`ORDER BY ${join(sorted, ", ")}`);
      }
    }
    if (limit !== undefined) {
      if (!Number.isSafeInteger(limit) || limit < 0)
        throw new Error(`A row limit must be a whole number, not ${limit}.`);
      clauses.push(dialect.limit(limit));
    }
    return {
      sql: join(
        clauses.filter((clause) => !isEmpty(clause)),
        "\n",
      ),
      columns: compiled.map((value, index) => ({
        alias: outputAliases[index] as string,
        ...carried(value),
        type: stage.outputs[index]?.column.baseType ?? value.type,
      })),
      order,
    };
  }

  /**
   * The selects that compute a stage's custom columns level by level: the
   * first reads the stage's input and joins and computes the custom columns
   * that read no others; each next one reads the one before and computes the
   * next level. Every column the stage reads is passed through, a table's
   * column as it is stored, so filters on it in later selects still compare
   * the column, and so are the input's sort columns (`carry`). A filter goes
   * into the first select where everything it reads exists; those reading
   * the deepest level stay for the stage's own select.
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
      input: string;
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
    const columnAlias = new Map(columns.map((column, index) => [columnKey(column), `a${index}`]));
    const customAlias = (index: number) => `k${index}`;

    let reader = inputReader;
    let from = start.from;
    let carrier = start.input;
    /** How each custom column computed so far reads where it was computed. */
    const known = new Map<number, Compiled>();
    for (let level = 0; level <= deepest; level++) {
      const compiler = new ExprCompiler(this.statement, {
        ...reader,
        custom: (index) => known.get(index),
      });
      const select: Sql[] = [];
      // Columns pass through as stored, so a later select reads them as a table's.
      for (const column of columns) {
        const alias = columnAlias.get(columnKey(column)) as string;
        const value = reader.column(column);
        const stored =
          value.storedText?.column ?? value.storedRead?.column ?? value.stored?.column ?? value.sql;
        select.push(sql`${stored} AS ${raw(alias)}`);
      }
      for (const index of known.keys()) {
        const value = known.get(index) as Compiled;
        select.push(sql`${value.sql} AS ${raw(customAlias(index))}`);
      }
      for (const name of carry) select.push(sql`${raw(carrier)}.${raw(name)} AS ${raw(name)}`);
      const computed = new Map<number, Compiled>();
      stage.custom.forEach((named, index) => {
        if (levels[index] !== level) return;
        const value = compiler.compile(named.expr);
        computed.set(index, value);
        select.push(sql`${value.sql} AS ${raw(customAlias(index))}`);
      });
      const where = filters
        .filter((filter) => filter.level === level - 1)
        .map((filter) => compiler.compile(filter.expr, "condition").sql);
      const alias = this.statement.alias("l");
      const body = [sql`SELECT ${join(select, ", ")}`, sql`FROM ${from}`];
      if (where.length > 0) body.push(sql`WHERE ${join(where, " AND ")}`);
      const fence = this.statement.dialect.fence;
      if (fence !== undefined) body.push(raw(fence));
      from = sql`(${join(body, "\n")}) AS ${raw(alias)}`;
      carrier = alias;
      for (const [index, value] of computed) known.set(index, value);
      // What the next select (or the stage's own) reads: this one's columns.
      const kinds = new Map<number, Compiled>(known);
      known.clear();
      for (const [index, value] of kinds) {
        known.set(index, { sql: sql`${raw(alias)}.${raw(customAlias(index))}`, ...carried(value) });
      }
      reader = {
        column: (column) => {
          const passed = columnAlias.get(columnKey(column));
          if (passed === undefined) return { sql: raw("NULL"), type: column.baseType };
          const reference = sql`${raw(alias)}.${raw(passed)}`;
          if (column.read.type === "table") return this.storedColumn(reference, column);
          const original = inputReader.column(column);
          if (original.storedText !== undefined && original.databaseType !== undefined) {
            return this.storedText(reference, original.databaseType) ?? original;
          }
          const kept: Compiled = { sql: reference, ...carried(original) };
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

/** How a native question's time column reads, from the type its driver reported (`Dialect.nativeTime`). */
function nativeTime(column: QueryColumn, dialect: Dialect): TimeRep | undefined {
  if (column.baseType === "date") return "date";
  if (column.baseType !== "datetime") return undefined;
  const type = column.databaseType ?? "";
  if (dialect.nativeTime !== undefined) return dialect.nativeTime(type);
  return /time zone|tz/i.test(type) ? "instant" : "source-local";
}
