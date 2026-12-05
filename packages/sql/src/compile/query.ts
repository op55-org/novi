import type {
  BaseType,
  Expr,
  Join,
  NativeQuery,
  ParameterValues,
  QueryColumn,
  RelationInfo,
  TableSource,
} from "@novi/core";
import { isTemporal } from "@novi/core";
import {
  hasErrors,
  type ResolvedQuery,
  type ResolvedRelation,
  type ResolvedStage,
  resolveTableExpression,
  type ScopeColumn,
} from "@novi/query";
import type { Compiled, TimeRep } from "../dialect.ts";
import { nativeFragment } from "../native/render.ts";
import { empty, ident, isEmpty, join, raw, type Sql, sql, word } from "../sql.ts";
import { ExprCompiler, type Statement } from "./expr.ts";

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
}

/** What is known of each column a subquery returns, by position. */
interface SubqueryColumn {
  /** Its generated alias in the subquery (`c3`). */
  alias: string;
  type: BaseType;
  time?: TimeRep | undefined;
}

/** Something a stage reads from: a table, a subquery, or a common table expression. */
interface FromItem {
  /** The `FROM` item with its alias. */
  sql: Sql;
  alias: string;
  /** For subqueries: their columns by position. */
  columns?: SubqueryColumn[] | undefined;
}

/** A compiled query or stage: its `SELECT`, and what each output column holds. */
export interface CompiledSelect {
  sql: Sql;
  columns: SubqueryColumn[];
}

const MAX_DEPTH = 8;

const STRATEGY: Record<Join["strategy"], string> = {
  left: "LEFT JOIN",
  inner: "INNER JOIN",
  right: "RIGHT JOIN",
  full: "FULL JOIN",
};

/** Compiles every stage of a query; `final` adds the row cap and the output forms the driver reads. */
export class QueryCompiler {
  private readonly statement: Statement;
  private readonly options: StatementOptions;
  /** Common table expressions for native questions, written before the statement. */
  readonly ctes: Sql[] = [];

  constructor(statement: Statement, options: StatementOptions) {
    this.statement = statement;
    this.options = options;
  }

  query(
    resolved: ResolvedQuery,
    final: boolean,
    maxRows: number | undefined,
    depth = 0,
  ): CompiledSelect {
    let input = this.relation(resolved.source, "source", depth);
    let result: CompiledSelect = { sql: empty, columns: [] };
    resolved.stages.forEach((stage, index) => {
      const last = index === resolved.stages.length - 1;
      result = this.stage(stage, input, final && last, last ? maxRows : undefined, depth);
      if (!last) {
        const alias = this.statement.alias();
        input = { sql: sql`(${result.sql}) AS ${raw(alias)}`, alias, columns: result.columns };
      }
    });
    return result;
  }

  /** The `FROM` item for what a stage or join reads. */
  private relation(relation: ResolvedRelation, path: string, depth: number): FromItem {
    switch (relation.type) {
      case "table":
        return this.table(relation.table, relation.relation, path);
      case "question":
        return this.question(relation.questionId, relation.columns, path, depth);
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
    const condition = compiler.compile(resolved.expr);
    return {
      sql: sql`(SELECT * FROM ${name} AS ${raw(inner)} WHERE ${condition.sql}) AS ${raw(alias)}`,
      alias,
    };
  }

  /** A saved question as a subquery (structured) or a common table expression (native). */
  private question(id: string, columns: QueryColumn[], path: string, depth: number): FromItem {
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
    const alias = this.statement.alias();
    if (nested.type === "structured") {
      if (hasErrors(nested.resolved.diagnostics)) {
        this.statement.report(path, "invalid-clause", "A saved question this reads is not valid.");
      }
      const compiled = this.query(nested.resolved, false, undefined, depth + 1);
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
    });
    this.ctes.push(sql`${raw(cte)} (${join(names, ", ")}) AS (\n${text}\n)`);
    return {
      sql: sql`${raw(cte)} AS ${raw(alias)}`,
      alias,
      columns: columns.map((column, index) => ({
        alias: `c${index}`,
        type: column.baseType,
        time: nativeTime(column),
      })),
    };
  }

  /** A table's column, read as it stores times. */
  private tableColumn(alias: string, column: ScopeColumn): Compiled {
    if (column.read.type !== "table") return { sql: raw("NULL"), type: column.baseType };
    const info = column.read.info;
    const reference = sql`${raw(alias)}.${ident(info.name)}`;
    if (!isTemporal(column.baseType)) return { sql: reference, type: column.baseType };
    const storage =
      info.temporalStorage ??
      (column.baseType === "date" ? "date" : this.statement.dialect.defaultTemporalStorage);
    const read = this.statement.dialect.time.read(reference, storage);
    return {
      sql: read.sql,
      type: column.baseType,
      time: read.time,
      stored: { storage, column: reference },
    };
  }

  private stage(
    stage: ResolvedStage,
    input: FromItem,
    final: boolean,
    maxRows: number | undefined,
    depth: number,
  ): CompiledSelect {
    const { dialect } = this.statement;
    const items = new Map<string, FromItem>([["source", input]]);
    const joins: Sql[] = [];

    const read = (column: ScopeColumn): Compiled => {
      const key =
        column.from.kind === "source"
          ? "source"
          : column.from.kind === "join"
            ? `join:${column.from.alias}`
            : `via:${column.from.path.join("\u0000")}`;
      const item = items.get(key);
      if (!item) return { sql: raw("NULL"), type: column.baseType };
      if (column.read.type === "table") return this.tableColumn(item.alias, column);
      const found = item.columns?.[column.read.index];
      if (!found) return { sql: raw("NULL"), type: column.baseType };
      return {
        sql: sql`${raw(item.alias)}.${raw(found.alias)}`,
        type: found.type,
        time: found.time,
      };
    };

    const outputAliases = stage.outputs.map((_, index) => `c${index}`);
    const compiled: Compiled[] = [];
    const compiler = new ExprCompiler(this.statement, {
      column: read,
      output: (index) => ({
        sql: raw(outputAliases[index] ?? "NULL"),
        type: compiled[index]?.type ?? "unknown",
        time: compiled[index]?.time,
      }),
    });

    // Tables reached through foreign keys: one left join per distinct path.
    for (const via of stage.via) {
      const item = this.table(via.table, via.relation, `stages[${stage.index}]`);
      items.set(`via:${via.path.join("\u0000")}`, item);
      const key = read(via.key);
      const keyColumn = key.stored?.column ?? key.sql;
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
      const on = compiler.compile(join.on);
      joins.push(sql`${word(STRATEGY, join.strategy)} ${item.sql} ON ${on.sql}`);
    }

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

    const clauses: Sql[] = [sql`SELECT ${join(select, ", ")}`, sql`FROM ${input.sql}`, ...joins];
    const filters = stage.filters.map((filter) => compiler.compile(filter).sql);
    if (filters.length > 0) clauses.push(sql`WHERE ${join(filters, " AND ")}`);
    if (stage.breakouts.length > 0) {
      clauses.push(
        sql`GROUP BY ${raw(stage.breakouts.map((_, index) => String(index + 1)).join(", "))}`,
      );
    }

    const limit =
      final && maxRows !== undefined ? Math.min(stage.limit ?? maxRows, maxRows) : stage.limit;
    // Order matters only where rows leave the statement or a limit picks them.
    if (final || limit !== undefined) {
      const keys = stage.orderBy.map((order) =>
        dialect.orderKey(compiler.compile(order.expr).sql, order.direction),
      );
      if (keys.length > 0) clauses.push(sql`ORDER BY ${join(keys, ", ")}`);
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
        type: stage.outputs[index]?.column.baseType ?? value.type,
        time: value.time,
      })),
    };
  }
}

/** How a native question's time column reads, from the type its driver reported. */
function nativeTime(column: QueryColumn): TimeRep | undefined {
  if (column.baseType === "date") return "date";
  if (column.baseType !== "datetime") return undefined;
  return /time zone|tz/i.test(column.databaseType ?? "") ? "instant" : "source-local";
}
