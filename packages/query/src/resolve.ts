import type {
  ColumnExpr,
  ColumnInfo,
  Expr,
  FieldOrigin,
  JoinSource,
  Json,
  MetadataProvider,
  NamedExpr,
  OrderBy,
  QueryColumn,
  RelationInfo,
  Source,
  Stage,
  StructuredQuery,
  TimeUnit,
  WeekStart,
} from "@novi/core";
import { AUTOMATIC_UNIT, nameSchema } from "@novi/core";
import type { z } from "zod";
import { fittingRange, fittingUnit, isCertain, knownTimes, profileOf } from "./automatic.ts";
import {
  describeAggregation,
  describeBreakout,
  describedColumn,
  describeField,
  foreignKeyOf,
  tableColumn,
} from "./columns.ts";
import type { Calendar } from "./conditions.ts";
import {
  type Diagnostic,
  type DiagnosticCode,
  formatPath,
  type PathSegment,
} from "./diagnostics.ts";
import {
  columnLabel,
  distinguishChoices,
  foreignKeyLabel,
  humanize,
  missingChoice,
  optionText,
} from "./display.ts";
import { builtinFunctions } from "./functions/index.ts";
import {
  arity,
  type CallInfo,
  type ExpansionBuilder,
  type FunctionDef,
  type FunctionRegistry,
  paramAt,
} from "./functions/registry.ts";
import { heldPeriod, heldRange, isAutomatic, NOT_HELD } from "./held.ts";
import { joinColumn, joinFits, joinRefusal, keyField, keyMatch, LINK_UNAVAILABLE } from "./keys.ts";
import { generatedName, joinedName, missingLabel } from "./names.ts";
import { combinesWith } from "./plan.ts";
import { repeatedRows } from "./repeats.ts";
import type {
  Binning,
  ResolvedCall,
  ResolvedExpr,
  ResolvedJoin,
  ResolvedNamed,
  ResolvedOrder,
  ResolvedQuery,
  ResolvedRelation,
  ResolvedStage,
  ScopeColumn,
  StageOutput,
  ViaJoin,
} from "./resolved.ts";
import type { FunctionSupport } from "./support.ts";
import { mixedTypes, typeRefusal } from "./type-words.ts";
import {
  commonType,
  familyOf,
  literalProblem,
  literalType,
  ordered,
  valuesOfType,
} from "./types.ts";

export interface ResolveOptions {
  /** The source dialect’s stored types when supplied separately from its tables. */
  keyTypes?: MetadataProvider["keyTypes"];
  /** The functions expressions may call; the built-in set when absent. */
  functions?: FunctionRegistry | undefined;
  /**
   * The functions the data source's dialect can run (as the server lists
   * them for a data source). A call of any other is a diagnostic, and so
   * is one of a type it is not computed of. Every function is assumed to
   * run when absent.
   */
  supports?: FunctionSupport | undefined;
  /**
   * The functions the engine that combines data sources can run, for a
   * question that reads more than one: what runs in the combining step
   * (`plan`) is checked against these instead of `supports`, from the
   * first join of another data source on. Absent, `supports` is checked
   * throughout.
   */
  combines?: FunctionSupport | undefined;
  /**
   * Whether to offer and accept only what the person may build on: scopes
   * leave out the columns of tables whose metadata says they are not
   * `buildable`, and an edit that would make a query read such a table it
   * did not read before is refused. Resolving itself never depends on it.
   */
  buildableOnly?: boolean | undefined;
  /**
   * The report's time zone, whose clock an automatic grouping's points are
   * counted on. Absent, the one the query names, else UTC.
   */
  timeZone?: string | undefined;
  /** The day the report's weeks start on, for the same. Absent, the query's, else Monday. */
  weekStart?: WeekStart | undefined;
  /**
   * Leaves out what Novi would choose (`leavesChoices`): an automatic
   * grouping says no unit, and a number of bins no width. What is chosen
   * follows what its reader may know, so what is kept of a question for
   * everyone who reads it is described this way. Such a query is described,
   * never compiled.
   */
  unchosen?: boolean | undefined;
  /**
   * Whether another question reads this one, as its source or a join. What
   * its last step returns is then read, and not only shown: a number of
   * bins divides the column's own range, whatever the question is filtered
   * to, so what is built on it selects the same rows.
   */
  asSource?: boolean | undefined;
}

/** What `resolve` chooses by, and for whom. */
type Choosing = Pick<ResolveOptions, "timeZone" | "weekStart" | "unchosen" | "asSource">;

/**
 * Binds every reference of a structured query to the column it means, types
 * every expression, and works out each stage's input and output. Problems
 * are diagnostics with paths into the query; it never throws for a query
 * that matches the schema.
 */
export function resolve(
  query: StructuredQuery,
  metadata: MetadataProvider,
  options: ResolveOptions = {},
): ResolvedQuery {
  const resolver = new Resolver(
    options.keyTypes ? { ...metadata, keyTypes: options.keyTypes } : metadata,
    options.functions ?? builtinFunctions(),
    options.supports,
    options.combines,
    options,
  );
  return resolver.query(query);
}

/**
 * Resolves one expression against a table's columns, hidden ones included:
 * a row policy, or a native query's field filter. The table's columns are
 * the expression's whole scope.
 */
export function resolveTableExpression(
  expr: Expr,
  relation: RelationInfo,
  options: ResolveOptions = {},
): { expr: ResolvedExpr; diagnostics: Diagnostic[] } {
  const resolver = new Resolver(
    { table: () => undefined, question: () => undefined },
    options.functions ?? builtinFunctions(),
    options.supports,
  );
  const input = relation.columns.map((info) =>
    tableColumn(info, relation, { kind: "source" }, { type: "column", name: info.name }, info.name),
  );
  const scope = resolver.scope(0, input, false);
  const resolved = resolver.expr(expr, [], scope, "forbidden");
  return { expr: resolved, diagnostics: resolver.diagnostics };
}

/**
 * Why an expression over a table's columns, such as a row policy, cannot be
 * computed there, in words that name the function: one the engine lacks
 * (`supports`), or that there is none of. Undefined when it calls none.
 */
export function uncomputable(
  expr: Expr,
  relation: RelationInfo,
  options: ResolveOptions,
): string | undefined {
  return resolveTableExpression(expr, relation, options).diagnostics.find(
    ({ code }) => code === "unsupported-function" || code === "unknown-function",
  )?.message;
}

/** The engine a step of a question runs on, by what it can compute (`stepEngine`). */
export interface StepEngine {
  /** The functions it can run; undefined where that is not known, and every function is taken to run. */
  supports: FunctionSupport | undefined;
  /** Whether it is the engine that combines data sources, rather than the question's own source's. */
  combined: boolean;
}

/**
 * The engine that computes what a step of `query` adds to its rows (its
 * columns, filters, groupings, and summaries), as `resolve` checks calls
 * there: the data source's, or once the question has joined another data
 * source's rows, the one that combines them.
 */
export function stepEngine(
  query: StructuredQuery,
  stage: number,
  metadata: MetadataProvider,
  options: ResolveOptions = {},
): StepEngine {
  const resolver = new Resolver(
    metadata,
    options.functions ?? builtinFunctions(),
    options.supports,
    options.combines,
  );
  resolver.own = query.datasourceId;
  const split = resolver.combinedFrom(query, resolver.relation(query.source, ["source"]));
  const combined = isCombined(split, stage, Number.POSITIVE_INFINITY);
  return { supports: resolver.supported(combined), combined };
}

/** Where the combined part of a question begins (`combinedFrom`). */
type Split = { stage: number; join: number } | undefined;

/** Whether join `join` of a stage is in the combined part, as is what follows the join; the last with infinity. */
const isCombined = (split: Split, stage: number, join: number): boolean =>
  split !== undefined && (stage > split.stage || (stage === split.stage && join >= split.join));

/** Where aggregates may appear while resolving an expression. */
type AggregateContext = "forbidden" | "allowed" | "inside";

interface ExprScope {
  stage: number;
  questionId?: string;
  input: Map<string, ScopeColumn>;
  /** Set when the input could not be read: references to it are not reported again. */
  inputMissing: boolean;
  joining?: boolean;
  combined?: boolean;
  joins: ResolvedJoin[];
  custom: ResolvedNamed[];
  via: ViaResolver | undefined;
}

const ERROR = "error" as const;

class Resolver {
  readonly diagnostics: Diagnostic[] = [];
  readonly refusedTargets = new Set<RelationInfo>();
  readonly metadata: MetadataProvider;
  readonly functions: FunctionRegistry;
  readonly supports: FunctionSupport | undefined;
  readonly combines: FunctionSupport | undefined;
  /** The functions calls are checked against where the resolver is: `supports`, or `combines` in the combined part. */
  checking: FunctionSupport | undefined;
  /** The query's own data source; empty for an expression resolved alone. */
  own = "";
  /** The query, and its steps resolved so far; none for an expression resolved alone. */
  asked: StructuredQuery | undefined;
  stages: ResolvedStage[] = [];
  readonly choosing: Choosing;

  constructor(
    metadata: MetadataProvider,
    functions: FunctionRegistry,
    supports: FunctionSupport | undefined,
    combines?: FunctionSupport | undefined,
    choosing: Choosing = {},
  ) {
    this.metadata = metadata;
    this.functions = functions;
    this.supports = supports;
    this.combines = combines;
    this.checking = supports;
    this.choosing = choosing;
  }

  report(path: readonly PathSegment[], code: DiagnosticCode, message: string): void {
    this.diagnostics.push({ path: formatPath(path), code, message, severity: ERROR });
  }

  query(query: StructuredQuery): ResolvedQuery {
    this.own = query.datasourceId;
    this.asked = query;
    const source = this.relation(query.source, ["source"]);
    if (source.type === "question" && source.datasource !== undefined) {
      this.report(
        ["source"],
        "invalid-clause",
        "A question starts from a table or saved question of its own data source. Join this one instead.",
      );
    }
    const split = this.combinedFrom(query, source);
    const stages = this.stages;
    query.stages.forEach((stage, index) => {
      const previous = stages[index - 1];
      const input: ResolvedRelation = previous ? { type: "stage", index: index - 1 } : source;
      const columns = previous
        ? previous.outputs.map((output, position) =>
            describedColumn(
              output.column,
              position,
              { kind: "source" },
              { type: "column", name: output.name },
              output.name,
            ),
          )
        : this.relationColumns(source, { kind: "source" });
      const resolved = this.stage(stage, index, input, columns, previous === undefined, split);
      // A step that neither groups nor sorts keeps the order of the step before it.
      if (resolved.someRows && !resolved.grouped && previous !== undefined && !previous.someRows) {
        resolved.someRows = false;
      }
      this.diagnostics.push(...repeatedRows(resolved, source));
      stages.push(resolved);
    });
    return {
      query,
      source,
      stages,
      keyTypes: this.metadata.keyTypes,
      refusedTargets: [...this.refusedTargets],
      diagnostics: this.diagnostics,
      functions: this.functions,
    };
  }

  /**
   * Where the combined part of a question begins, as `plan` splits it: the
   * stage and the join of its first join of another data source (or of a
   * question that is combined), or the start of the first stage when the
   * question starts from a combined question. Undefined for a question of
   * one data source. Only `combines` depends on it.
   */
  combinedFrom(query: StructuredQuery, source: ResolvedRelation): Split {
    if (source.type === "question" && source.combined === true) return { stage: 0, join: 0 };
    for (const [index, stage] of query.stages.entries()) {
      const join = (stage.joins ?? []).findIndex((each) => this.elsewhere(each.source));
      if (join >= 0) return { stage: index, join };
    }
    return undefined;
  }

  /** The functions calls are checked against: the data source's, or in the combined part the combining engine's. */
  supported(combined: boolean): FunctionSupport | undefined {
    return combined && this.combines !== undefined ? this.combines : this.supports;
  }

  /** Whether a join's source makes its stage combined: another data source's, or a combined question. */
  elsewhere(source: JoinSource): boolean {
    if (source.type === "table") return source.datasourceId !== undefined;
    const question = this.metadata.question(source.questionId);
    if (question === undefined) return false;
    return combinesWith(question, this.own);
  }

  /**
   * A field a question of `datasourceId` (absent: the query's own) says a
   * column comes from, as this query reads it: a field of its own data
   * source names none, and one of any other names its own.
   */
  fieldFrom(
    field: FieldOrigin | undefined,
    datasourceId: string | undefined,
  ): FieldOrigin | undefined {
    if (field === undefined || datasourceId === undefined) return field;
    const of = this.otherSource(field.datasourceId ?? datasourceId);
    const rebased: FieldOrigin = { ...field };
    if (of === undefined) delete rebased.datasourceId;
    else rebased.datasourceId = of;
    return rebased;
  }

  /** A data source id when it is not the query's own. */
  otherSource(datasourceId: string | undefined): string | undefined {
    return datasourceId === undefined || datasourceId === this.own ? undefined : datasourceId;
  }

  /** Looks up a table or question. */
  relation(source: Source | JoinSource, path: readonly PathSegment[]): ResolvedRelation {
    if (source.type === "table") {
      const name = source.schema ? `${source.schema}.${source.table}` : source.table;
      const other = "datasourceId" in source ? source.datasourceId : undefined;
      if (other !== undefined) {
        // Another data source's table: one the person may not use reads as one that is not there.
        const found = this.metadata.source?.(other);
        const relation = found?.table({ schema: source.schema, table: source.table });
        if (found && relation) {
          return {
            type: "table",
            table: { type: "table", schema: source.schema, table: source.table },
            relation,
            datasource: { id: other, name: found.name },
          };
        }
      } else {
        const relation = this.metadata.table({ schema: source.schema, table: source.table });
        if (relation) return { type: "table", table: source, relation };
      }
      this.report(path, "unknown-table", `The table ${name} does not exist or you cannot see it.`);
      return { type: "missing" };
    }
    const question = this.metadata.question(source.questionId);
    const other = this.otherSource(question?.datasourceId);
    // A question of another data source reads as one that is not there to a
    // provider that knows no other data source.
    const found = other === undefined ? undefined : this.metadata.source?.(other);
    if (question && (other === undefined || found !== undefined)) {
      return {
        type: "question",
        questionId: source.questionId,
        name: question.name,
        columns: question.columns,
        ...(other !== undefined && found !== undefined
          ? { datasource: { id: other, name: found.name } }
          : {}),
        ...(question.combined === true ? { combined: true } : {}),
      };
    }
    this.report(
      path,
      "unknown-question",
      "The saved question this reads no longer exists or you cannot see it.",
    );
    return { type: "missing" };
  }

  /** The columns of a table or question, read from `from`. */
  relationColumns(
    relation: ResolvedRelation,
    from: ScopeColumn["from"],
    prefix?: string,
  ): ScopeColumn[] {
    const outputName = (name: string) =>
      from.kind === "join" ? joinedName(from.alias, name) : name;
    const ref = (name: string): ColumnExpr =>
      from.kind === "join" ? { type: "column", name, join: from.alias } : { type: "column", name };
    if (relation.type === "table") {
      return relation.relation.columns.map((info) =>
        tableColumn(
          info,
          relation.relation,
          from,
          ref(info.name),
          outputName(info.name),
          prefix,
          relation.datasource?.id,
        ),
      );
    }
    if (relation.type === "question") {
      const columns = relation.columns.map((column, index) =>
        describedColumn(
          column,
          index,
          from,
          ref(column.name),
          outputName(column.name),
          prefix,
          this.fieldFrom(column.field, relation.datasource?.id),
        ),
      );
      distinguishChoices(columns);
      return columns;
    }
    return [];
  }

  scope(stage: number, input: ScopeColumn[], inputMissing: boolean, via?: ViaResolver): ExprScope {
    return {
      stage,
      input: new Map(input.map((column) => [column.name, column])),
      inputMissing,
      joins: [],
      custom: [],
      via,
    };
  }

  stage(
    stage: Stage,
    index: number,
    input: ResolvedRelation,
    inputColumns: ScopeColumn[],
    first: boolean,
    split?: Split,
  ): ResolvedStage {
    const at = (...segments: PathSegment[]): PathSegment[] => ["stages", index, ...segments];
    /** Checks calls from join `j` on against what runs there: the data source, or the combining step. */
    const checkFrom = (j: number) => {
      const combined = isCombined(split, index, j);
      this.checking = this.supported(combined);
      return combined;
    };
    if (input.type === "stage") distinguishChoices(inputColumns);
    const via = first ? new ViaResolver(this, inputColumns) : undefined;
    const scope = this.scope(index, inputColumns, input.type === "missing", via);
    if (input.type === "question") scope.questionId = input.questionId;

    // Joins: each `on` reads the input and the joins up to and including itself.
    const joins: ResolvedJoin[] = [];
    const aliases = new Set<string>();
    (stage.joins ?? []).forEach((join, j) => {
      if (aliases.has(join.alias)) {
        this.report(
          at("joins", j, "alias"),
          "duplicate-name",
          `Two joins are named ${join.alias}.`,
        );
      }
      aliases.add(join.alias);
      const combined = checkFrom(j);
      const source = this.relation(join.source, at("joins", j, "source"));
      const prefix =
        source.type === "table"
          ? source.relation.displayName
          : source.type === "question"
            ? source.name
            : join.alias;
      const resolvedJoin: ResolvedJoin = {
        ...(combined ? { combined } : {}),
        alias: join.alias,
        strategy: join.strategy,
        source,
        columns: this.relationColumns(source, { kind: "join", alias: join.alias }, prefix),
        on: {
          kind: "invalid",
          type: "unknown",
          path: formatPath(at("joins", j, "on")),
          expr: join.on,
        },
        path: formatPath(at("joins", j)),
      };
      scope.joins = [...joins, resolvedJoin];
      resolvedJoin.on = this.condition(
        join.on,
        at("joins", j, "on"),
        { ...scope, joining: true, combined },
        "A join condition",
      );
      joins.push(resolvedJoin);
    });
    scope.joins = joins;
    checkFrom(Number.POSITIVE_INFINITY);

    // Custom columns, each reading those before it.
    const custom: ResolvedNamed[] = [];
    (stage.custom ?? []).forEach((named, c) => {
      this.checkName(named.name, at("custom", c, "name"));
      if (custom.some((other) => other.name === named.name)) {
        this.report(
          at("custom", c, "name"),
          "duplicate-name",
          `Two custom columns are named ${named.name}.`,
        );
      }
      scope.custom = custom.slice();
      const expr = this.expr(named.expr, at("custom", c, "expr"), scope, "forbidden");
      custom.push({
        name: named.name,
        displayName: named.displayName,
        expr,
        path: formatPath(at("custom", c)),
      });
    });
    scope.custom = custom;

    const filters = (stage.filters ?? []).map((filter, f) =>
      this.condition(filter, at("filters", f), scope, "A filter"),
    );

    const breakouts = (stage.breakouts ?? []).map((named, b) => ({
      name: named.name,
      displayName: named.displayName,
      expr: this.expr(named.expr, at("breakouts", b, "expr"), scope, "forbidden"),
      path: formatPath(at("breakouts", b)),
    }));

    const aggregations = (stage.aggregations ?? []).map((named, a) => {
      const exprPath = at("aggregations", a, "expr");
      const expr = this.expr(named.expr, exprPath, scope, "allowed");
      if (expr.kind !== "invalid" && !(expr.kind === "call" && expr.aggregate)) {
        this.report(
          exprPath,
          "aggregate-required",
          "A summary needs an aggregate such as Count or Sum.",
        );
      }
      return {
        name: named.name,
        displayName: named.displayName,
        expr,
        path: formatPath(at("aggregations", a)),
      };
    });

    const grouped = breakouts.length > 0 || aggregations.length > 0;
    if (grouped) {
      (stage.fields ?? []).forEach((_, f) => {
        this.report(
          at("fields", f),
          "invalid-clause",
          "A summarized step returns its groupings and summaries, not a list of columns.",
        );
      });
    }
    const outputs = grouped
      ? this.groupedOutputs(breakouts, aggregations, at)
      : this.fieldOutputs(stage, scope, inputColumns, joins, custom, at);
    // A later stage that passes its input through repeats a name only when the
    // stage before did, which was reported there.
    this.checkUniqueOutputs(
      first || grouped || stage.fields !== undefined
        ? outputs
        : outputs.filter((output) => output.path !== formatPath(at())),
      at,
    );

    const limit = stage.limit;
    // A summary is sorted by its groupings: it reads every row anyway, and the
    // sort is of its groups. Groupings alone under a limit (some values of a
    // column, as a value list asks) are any groups, which an engine may stop
    // reading at.
    const orderBy = this.orderBy(
      stage.orderBy ?? [],
      grouped && (limit === undefined || aggregations.length > 0),
      grouped,
      outputs,
      breakouts,
      scope,
      at,
    );
    return {
      index,
      input,
      inputColumns,
      joins,
      via: via?.joins ?? [],
      custom,
      filters,
      breakouts,
      aggregations,
      grouped,
      outputs,
      orderBy,
      limit,
      // A summary with no groupings is one row, in no order to speak of.
      someRows: orderBy.length === 0 && !(grouped && breakouts.length === 0),
    };
  }

  checkName(name: string, path: readonly PathSegment[]): void {
    if (!nameSchema.safeParse(name).success) {
      this.report(
        path,
        "invalid-name",
        `"${name}" is not a valid name: use letters, digits, and _.`,
      );
    }
  }

  groupedOutputs(
    breakouts: ResolvedNamed[],
    aggregations: ResolvedNamed[],
    at: (...segments: PathSegment[]) => PathSegment[],
  ): StageOutput[] {
    const outputs: StageOutput[] = [];
    breakouts.forEach((named, b) => {
      this.checkName(named.name, at("breakouts", b, "name"));
      outputs.push({
        name: named.name,
        expr: named.expr,
        column: describeBreakout(named),
        path: named.path,
      });
    });
    aggregations.forEach((named, a) => {
      this.checkName(named.name, at("aggregations", a, "name"));
      outputs.push({
        name: named.name,
        expr: named.expr,
        column: describeAggregation(named),
        path: named.path,
      });
    });
    return outputs;
  }

  fieldOutputs(
    stage: Stage,
    scope: ExprScope,
    inputColumns: ScopeColumn[],
    joins: ResolvedJoin[],
    custom: ResolvedNamed[],
    at: (...segments: PathSegment[]) => PathSegment[],
  ): StageOutput[] {
    const outputs: StageOutput[] = [];
    const listed = new Set<string>();
    if (stage.fields !== undefined) {
      stage.fields.forEach((field, f) => {
        const path = at("fields", f);
        const expr = this.expr(field, path, scope, "forbidden");
        let name: string;
        if (expr.kind === "column") name = expr.column.outputName;
        else if (expr.kind === "custom") {
          name = expr.name;
          listed.add(expr.name);
        } else name = field.name;
        outputs.push({
          name,
          expr,
          column: describeField(name, expr, undefined),
          path: formatPath(path),
        });
      });
    } else {
      const visible = [
        ...inputColumns.filter((column) => column.visibility === "visible"),
        ...joins.flatMap((join) =>
          join.columns.filter((column) => column.visibility === "visible"),
        ),
      ];
      for (const column of visible) {
        const expr: ResolvedExpr = {
          kind: "column",
          type: column.baseType,
          path: formatPath(at()),
          expr: column.ref,
          column,
        };
        outputs.push({
          name: column.outputName,
          expr,
          column: describeField(column.outputName, expr, undefined),
          path: formatPath(at()),
        });
      }
    }
    custom.forEach((named, index) => {
      if (listed.has(named.name)) return;
      const expr: ResolvedExpr = {
        kind: "custom",
        type: named.expr.type,
        path: named.path,
        name: named.name,
        displayName: named.displayName,
        index,
        definition: named.expr,
      };
      outputs.push({
        name: named.name,
        expr,
        column: describeField(named.name, expr, named.displayName),
        path: named.path,
      });
    });
    return outputs;
  }

  checkUniqueOutputs(
    outputs: StageOutput[],
    at: (...segments: PathSegment[]) => PathSegment[],
  ): void {
    const seen = new Set<string>();
    for (const output of outputs) {
      if (seen.has(output.name)) {
        this.diagnostics.push({
          path: output.path || formatPath(at()),
          code: "duplicate-name",
          message: `This step would return two columns named ${generatedName(output.name) ? output.column.displayName : output.name}.`,
          severity: ERROR,
        });
      }
      seen.add(output.name);
    }
  }

  /**
   * The stage's sort: the person's, or, for a stage that groups with no
   * sort (`byGroupings`: one with aggregates, or with no limit of its own),
   * its groupings.
   */
  orderBy(
    orderBy: OrderBy[],
    byGroupings: boolean,
    grouped: boolean,
    outputs: StageOutput[],
    breakouts: ResolvedNamed[],
    scope: ExprScope,
    at: (...segments: PathSegment[]) => PathSegment[],
  ): ResolvedOrder[] {
    if (byGroupings && orderBy.length === 0) {
      return breakouts.map((named, index) => ({
        expr: {
          kind: "output",
          type: named.expr.type,
          path: named.path,
          name: named.name,
          displayName: outputs[index]?.column.displayName ?? named.name,
          index,
        },
        direction: "asc",
        implied: true,
      }));
    }
    return orderBy.map((order, o) => {
      const path = at("orderBy", o, "by");
      const by = order.by;
      let expr: ResolvedExpr;
      if (grouped) {
        const index =
          by.type === "output" ? outputs.findIndex((output) => output.name === by.name) : -1;
        const output = outputs[index];
        if (by.type === "output" && output) {
          expr = {
            kind: "output",
            type: output.expr.type,
            path: formatPath(path),
            name: by.name,
            displayName: output.column.displayName,
            index,
          };
        } else {
          this.report(
            path,
            "unknown-output",
            by.type === "output"
              ? `This step has no grouping or summary named ${by.name}.`
              : "A summarized step is sorted by one of its groupings or summaries.",
          );
          expr = { kind: "invalid", type: "unknown", path: formatPath(path), expr: by };
        }
      } else if (by.type === "output") {
        this.report(
          path,
          "unknown-output",
          "This step does not summarize: sort by one of its columns.",
        );
        expr = { kind: "invalid", type: "unknown", path: formatPath(path), expr: by };
      } else {
        expr = this.expr(by, path, scope, "forbidden");
      }
      return { expr, direction: order.direction, implied: false };
    });
  }

  condition(
    expr: Expr,
    path: readonly PathSegment[],
    scope: ExprScope,
    what: string,
  ): ResolvedExpr {
    const resolved = this.expr(expr, path, scope, "forbidden");
    if (resolved.type !== "boolean" && resolved.type !== "unknown") {
      this.report(path, "type-mismatch", `${what} must be a condition (true or false).`);
    }
    return resolved;
  }

  /** Resolves an expression. `aggregates` says whether aggregate calls may appear here. */
  expr(
    expr: Expr,
    path: readonly PathSegment[],
    scope: ExprScope,
    aggregates: AggregateContext,
  ): ResolvedExpr {
    const at = formatPath(path);
    switch (expr.type) {
      case "column": {
        const column = this.column(expr, path, scope);
        if (!column) {
          const saved =
            expr.join === undefined
              ? scope.questionId !== undefined
              : scope.joins.some((j) => j.alias === expr.join && j.source.type === "question");
          return {
            kind: "invalid",
            type: "unknown",
            path: at,
            expr,
            ...(saved ? { displayName: missingLabel(expr.name) } : {}),
          };
        }
        if (aggregates === "allowed") {
          this.report(
            path,
            "aggregate-required",
            `${columnLabel(column)} must be inside a summary such as Sum or Count.`,
          );
        }
        return { kind: "column", type: column.baseType, path: at, expr, column };
      }
      case "custom": {
        const index = scope.custom.findIndex((named) => named.name === expr.name);
        const named = scope.custom[index];
        if (!named) {
          this.report(
            path,
            "unknown-custom",
            `There is no custom column named ${expr.name} before this point.`,
          );
          return { kind: "invalid", type: "unknown", path: at, expr };
        }
        if (aggregates === "allowed") {
          this.report(
            path,
            "aggregate-required",
            "A custom column must be inside a summary such as Sum or Count.",
          );
        }
        return {
          kind: "custom",
          type: named.expr.type,
          path: at,
          name: named.name,
          displayName: named.displayName,
          index,
          definition: named.expr,
        };
      }
      case "literal": {
        const problem = literalProblem(expr);
        if (problem) this.report(path, "invalid-literal", problem);
        return {
          kind: "literal",
          type: problem ? "unknown" : literalType(expr),
          path: at,
          value: expr.value,
          as: expr.as,
        };
      }
      case "attribute":
        this.report(
          path,
          "attribute-not-allowed",
          "User attributes can be used in row policies only.",
        );
        return { kind: "attribute", type: "unknown", path: at, name: expr.name };
      case "call":
        return this.call(expr, path, scope, aggregates);
    }
  }

  column(
    expr: ColumnExpr,
    path: readonly PathSegment[],
    scope: ExprScope,
  ): ScopeColumn | undefined {
    const missing = (message: string, questionId?: string) => {
      this.diagnostics.push({
        path: formatPath(path),
        code: "unknown-column",
        message,
        severity: ERROR,
        ...(questionId ? { missingColumn: { questionId, name: expr.name } } : {}),
      });
    };
    if (expr.join !== undefined && expr.via !== undefined) {
      this.report(
        path,
        "via-not-allowed",
        "A column is read through a join or through foreign keys, not both.",
      );
      return undefined;
    }
    if (expr.join !== undefined) {
      const join = scope.joins.find((candidate) => candidate.alias === expr.join);
      if (!join) {
        this.report(path, "unknown-join", `There is no join named ${expr.join} before this point.`);
        return undefined;
      }
      const column = join.columns.find((candidate) => candidate.name === expr.name);
      if (!column && join.source.type !== "missing") {
        missing(
          join.source.type === "question" || generatedName(expr.name)
            ? missingChoice(expr.name, join.columns)
            : `${expr.name} is not a column of ${join.alias}.`,
          join.source.type === "question" ? join.source.questionId : undefined,
        );
      }
      return column;
    }
    if (expr.via !== undefined) {
      if (!scope.via) {
        this.report(
          path,
          "via-not-allowed",
          "Columns reached through foreign keys can be used in the first step only.",
        );
        return undefined;
      }
      return scope.via.resolve(expr.via, expr.name, path);
    }
    const column = scope.input.get(expr.name);
    if (!column && !scope.inputMissing) {
      missing(
        scope.questionId || generatedName(expr.name)
          ? missingChoice(expr.name, scope.input.values())
          : `There is no column named ${expr.name} here.`,
        scope.questionId,
      );
    }
    return column;
  }

  call(
    expr: Extract<Expr, { type: "call" }>,
    path: readonly PathSegment[],
    scope: ExprScope,
    aggregates: AggregateContext,
  ): ResolvedExpr {
    const at = formatPath(path);
    const fn = this.functions.get(expr.fn);
    const isAggregate = fn?.kind === "aggregate";
    const inner: AggregateContext = isAggregate ? "inside" : aggregates;
    const args = expr.args.map((arg, index) =>
      this.expr(arg, [...path, "args", index], scope, inner),
    );
    if (!fn) {
      this.report(path, "unknown-function", `There is no function named ${expr.fn}.`);
      return { kind: "invalid", type: "unknown", path: at, expr };
    }
    if (isAggregate && aggregates === "forbidden") {
      this.report(
        path,
        "aggregate-not-allowed",
        `${fn.displayName} is a summary: use it in the summarize step.`,
      );
    } else if (isAggregate && aggregates === "inside") {
      this.report(path, "aggregate-not-allowed", "A summary cannot contain another summary.");
    }
    const type = args[0]?.type;
    if (this.checking && !this.checking.has(fn.name, type)) {
      const withheld = type !== undefined && this.checking.has(fn.name);
      const what = withheld ? `${fn.displayName} of ${valuesOfType(type)}` : fn.displayName;
      this.diagnostics.push({
        path: at,
        code: "unsupported-function",
        message:
          this.checking === this.combines && this.combines !== this.supports
            ? `${what} cannot be computed where data sources are combined.`
            : `This data source cannot compute ${what}.`,
        severity: ERROR,
        ...(withheld ? { withheldType: type } : {}),
      });
    }
    const taken = isAutomatic(expr)
      ? this.automaticUnit(expr, args[0], path, scope.stage)
      : undefined;
    const options = this.options(
      fn,
      taken === undefined ? expr.options : { ...expr.options, unit: taken.unit },
      path,
    );
    // A join compares two stored columns in their original types. A conversion
    // chosen in a formula is an expression, with the ordinary typing rules.
    const [a, b] = args;
    let keyPair: ResolvedCall["keyPair"];
    if (
      scope.joining &&
      fn.name === "=" &&
      args.length === 2 &&
      a?.kind === "column" &&
      b?.kind === "column"
    ) {
      const left = joinColumn(a.column, this.metadata, !!scope.combined);
      const right = joinColumn(b.column, this.metadata, !!scope.combined);
      if (left !== "calculation" && right !== "calculation") {
        if (
          !joinFits(
            { baseType: a.type, stored: left },
            { baseType: b.type, stored: right },
            scope.combined ? undefined : this.metadata.keyTypes,
          )
        ) {
          this.report(
            path,
            "type-mismatch",
            joinRefusal(left, right, columnLabel(a.column), columnLabel(b.column)),
          );
        }
        keyPair = [left, right];
      }
    }
    if (!keyPair) this.checkArguments(fn, args, path, options);
    const binning =
      fn.name === "bin" ? this.binning(expr, args[0], options, path, scope.stage) : undefined;
    const info: CallInfo = {
      args,
      options: binning ? { ...options, width: binning.width, origin: binning.origin } : options,
    };
    const resolved: ResolvedCall = {
      kind: "call",
      ...(keyPair ? { keyPair } : {}),
      type: returnType(fn, info),
      path: at,
      fn,
      args,
      options,
      aggregate: isAggregate || args.some((arg) => arg.kind === "call" && arg.aggregate),
    };
    if (binning) resolved.binning = binning;
    if (taken !== undefined) resolved.automatic = { certain: taken.certain };
    return resolved;
  }

  /**
   * The unit a grouping set to `auto` takes (`fittingUnit`), and whether all
   * that decides it was at hand (`isCertain`). Undefined for
   * a call that is not a step's grouping itself: a unit that follows the
   * period shown belongs to a chart's axis, never to a condition or to a
   * column computed from it, so `auto` is no unit there.
   */
  automaticUnit(
    call: Extract<Expr, { type: "call" }>,
    time: ResolvedExpr | undefined,
    path: readonly PathSegment[],
    stage: number,
  ): { unit: TimeUnit; certain: boolean } | undefined {
    const query = this.asked;
    const [expr] = call.args;
    const grouping = this.groupingAt(path);
    if (!query || !expr || !time || !grouping) return undefined;
    const { timeZone, weekStart, unchosen } = this.choosing;
    const calendar: Calendar = {
      timeZone: timeZone ?? query.options?.timeZone ?? "UTC",
      weekStart: weekStart ?? (query.options?.weekStart as WeekStart | undefined) ?? 1,
    };
    const of = time.type === "date" ? "date" : "datetime";
    const held = heldPeriod({ query, stage, expr }, of, grouping.name, this.metadata, calendar);
    const known = knownTimes(time, this.stages, this.metadata);
    return {
      unit: fittingUnit(held, known, calendar),
      certain: unchosen !== true && isCertain(held, known),
    };
  }

  options(
    fn: FunctionDef,
    given: Record<string, Json> | undefined,
    path: readonly PathSegment[],
  ): Record<string, Json> {
    if (!fn.options) {
      if (given && Object.keys(given).length > 0) {
        this.report([...path, "options"], "invalid-option", `${fn.displayName} takes no options.`);
      }
      return {};
    }
    const parsed = fn.options.safeParse(given ?? {});
    if (parsed.success) return parsed.data;
    this.report(
      [...path, "options"],
      "invalid-option",
      optionProblem(fn, given ?? {}, parsed.error),
    );
    return given ?? {};
  }

  checkArguments(
    fn: FunctionDef,
    args: ResolvedExpr[],
    path: readonly PathSegment[],
    options: Record<string, Json>,
  ): void {
    const { min, max } = arity(fn);
    if (args.length < min || args.length > max) {
      const expected =
        min === max
          ? `${min}`
          : max === Number.POSITIVE_INFINITY
            ? `at least ${min}`
            : `${min} to ${max}`;
      this.report(
        [...path, "args"],
        "wrong-arguments",
        `${fn.displayName} takes ${expected} argument${expected === "1" ? "" : "s"}, not ${args.length}.`,
      );
      return;
    }
    // The first argument and those of `same` parameters must have one type: the first known.
    let same: ResolvedExpr["type"] = args[0]?.type ?? "unknown";
    let first = args[0];
    args.forEach((arg, index) => {
      const param = paramAt(fn, index);
      if (!param) return;
      const argPath = [...path, "args", index];
      if (param.literal && arg.kind !== "literal") {
        this.report(
          argPath,
          "wrong-arguments",
          `The ${param.name} of ${fn.displayName} must be a constant.`,
        );
      }
      if (param.type === "same") {
        const common = commonType(same, arg.type);
        if (common === undefined) {
          this.report(argPath, "type-mismatch", mixedTypes(fn.displayName, first ?? arg, arg));
          return;
        }
        if (same === "unknown") first = arg;
        same = common;
        return;
      }
      const need = unmetNeed(param.type, arg);
      if (need) {
        this.report(argPath, "type-mismatch", typeRefusal(fn.displayName, need, arg));
      }
    });
    const problem = fn.check?.({ args, options });
    if (problem) this.report(path, "wrong-arguments", problem);
  }

  /**
   * A `bin` call's width and origin, worked out from a range when it gives
   * a count. A grouping of what a question shows, its last step's where no
   * other question reads it (`asSource`), divides the range the question
   * holds the column to. Anywhere else the bins are read, by a condition, a
   * formula, a later step, or another question, and divide the column's own
   * range alone: what is selected by them stays the same rows whatever the
   * question is filtered to.
   */
  binning(
    call: Extract<Expr, { type: "call" }>,
    arg: ResolvedExpr | undefined,
    options: Record<string, Json>,
    path: readonly PathSegment[],
    stage: number,
  ): Binning | undefined {
    const width = options.width;
    const origin = typeof options.origin === "number" ? options.origin : 0;
    if (typeof width === "number" && width > 0) return { width, origin };
    const count = options.count;
    if (typeof count !== "number" || this.choosing.unchosen) return undefined;
    const query = this.asked;
    const [expr] = call.args;
    const shown =
      query !== undefined &&
      expr !== undefined &&
      stage === query.stages.length - 1 &&
      this.choosing.asSource !== true &&
      this.groupingAt(path) !== undefined;
    const held = shown ? heldRange({ query, stage, expr }, this.metadata) : NOT_HELD;
    const profile = arg ? profileOf(arg, this.stages, this.metadata) : null;
    const range = fittingRange(held, profile);
    // What says the range is not all at hand here; where the question runs it is, and is judged.
    const unread = held.unread === true || profile === undefined;
    if (range === null && unread) return undefined;
    if (range === null) {
      this.report(
        [...path, "options"],
        "unknown-range",
        shown
          ? "The range of this column is not known: filter it to a range, or give a bin width."
          : "The range of this column is not known: give a bin width.",
      );
      return undefined;
    }
    if (!range.known && !unread && shown) {
      this.diagnostics.push({
        path: formatPath(path),
        code: "bins-may-not-fit",
        message: `There may be many more than ${count} bins: Novi has seen only some of this column's values. Filter it to a range for about ${count}.`,
        severity: "warning",
      });
    }
    return binsFor(range.min, range.max, count);
  }

  /** The grouping whose whole expression is at `path`, `stages[s].breakouts[b].expr`; undefined anywhere else. */
  groupingAt(path: readonly PathSegment[]): NamedExpr | undefined {
    const [, stage, clause, index, ...within] = path;
    if (clause !== "breakouts" || within.length !== 1) return undefined;
    if (typeof stage !== "number" || typeof index !== "number") return undefined;
    return this.asked?.stages[stage]?.breakouts?.[index];
  }
}

/**
 * Builds the resolved expressions of a function's expansion, typed through
 * `functions`. The compiler uses it to write a function a dialect has no SQL
 * for in terms of others. Every name must be registered: a missing one is a
 * programming error in the expansion.
 */
export function expansionBuilder(functions: FunctionRegistry, path: string): ExpansionBuilder {
  return {
    call(name, args, options = {}) {
      const fn = functions.get(name);
      if (!fn) throw new Error(`An expansion calls "${name}", which is not registered.`);
      return {
        kind: "call",
        type: returnType(fn, { args, options }),
        path,
        fn,
        args,
        options,
        aggregate:
          fn.kind === "aggregate" || args.some((arg) => arg.kind === "call" && arg.aggregate),
      };
    },
    literal(value) {
      return { kind: "literal", type: literalType({ type: "literal", value }), path, value };
    },
  };
}

/** A call written in other functions, if its definition has an expansion. */
export function expandCall(
  call: ResolvedCall,
  functions: FunctionRegistry,
): ResolvedExpr | undefined {
  return call.fn.expand?.(call, expansionBuilder(functions, call.path));
}

/** What to choose instead of an option a function does not take, in words for the person. */
function optionProblem(
  fn: FunctionDef,
  given: Record<string, Json>,
  { issues: [issue] }: Pick<z.ZodError, "issues">,
): string {
  const key = String(issue?.path[0] ?? "");
  const value = given[key];
  const name = humanize(key).toLowerCase();
  if (fn.name === "time-bucket" && value === AUTOMATIC_UNIT)
    return "Automatic is for grouping by a time. Choose a unit here, such as Day or Month.";
  if (issue?.code === "invalid_value")
    return `Choose the ${name} of ${fn.displayName}: ${issue.values.join(", ")}.`;
  // A rule over several options says what it wants itself.
  if (issue?.code === "custom") return issue.message;
  if (key === "" || issue?.code === "unrecognized_keys")
    return `${fn.displayName} does not take these options. Choose it again.`;
  return `The ${name} of ${fn.displayName} cannot be ${optionText(value) || "missing"}. Choose another.`;
}

/** A readable bin width (1, 2, 2.5, or 5 times a power of ten) giving about `count` bins. */
export function binsFor(min: number, max: number, count: number): Binning {
  const span = max - min;
  if (!(span > 0) || count < 1) return { width: 1, origin: Math.floor(min) };
  const raw = span / count;
  const power = 10 ** Math.floor(Math.log10(raw));
  const width =
    [1, 2, 2.5, 5, 10].map((step) => step * power).find((step) => step >= raw * (1 - 1e-9)) ??
    10 * power;
  const origin = Math.floor(min / width) * width;
  return { width: roundTiny(width), origin: roundTiny(origin) };
}

const roundTiny = (value: number): number => Number(value.toPrecision(12));

function returnType(fn: FunctionDef, call: CallInfo): ResolvedExpr["type"] {
  const rule = fn.returns;
  if (typeof rule === "function") return rule(call);
  if (rule === "same") return call.args[0]?.type ?? "unknown";
  if (rule === "common") {
    let type: ResolvedExpr["type"] = "unknown";
    for (const arg of call.args) type = commonType(type, arg.type) ?? "unknown";
    return type;
  }
  return rule;
}

/** What a parameter of the given type needs that the argument is not, or undefined when it fits. */
function unmetNeed(type: string, arg: ResolvedExpr): string | undefined {
  const family = familyOf(arg.type);
  if (family === "any") return undefined;
  switch (type) {
    case "number":
      return family === "number" ? undefined : "a number";
    case "string":
      return family === "string" ? undefined : "text";
    case "boolean":
      return family === "boolean" ? undefined : "a condition (true or false)";
    case "temporal":
      return family === "temporal" ? undefined : "a date or time";
    case "ordered":
      return ordered(arg.type) ? undefined : "a number, text, or a time";
    default:
      return undefined;
  }
}

/**
 * Columns reached through foreign keys, for the first stage. It adds a join
 * for each distinct path the first time a column needs it, so a query that
 * reads two columns of the same product joins products once.
 */
class ViaResolver {
  readonly joins: ViaJoin[] = [];
  private readonly byPath = new Map<string, ViaJoin>();
  private readonly input: Map<string, ScopeColumn>;
  private readonly resolver: Resolver;

  constructor(resolver: Resolver, input: ScopeColumn[]) {
    this.resolver = resolver;
    this.input = new Map(input.map((column) => [column.name, column]));
  }

  resolve(
    path: readonly string[],
    name: string,
    at: readonly PathSegment[],
  ): ScopeColumn | undefined {
    let key = this.input.get(path[0] ?? "");
    if (!key) {
      this.resolver.report(
        at,
        "unknown-foreign-key",
        `There is no column named ${path[0]} to follow.`,
      );
      return undefined;
    }
    let join: ViaJoin | undefined;
    for (let step = 0; step < path.length; step++) {
      const prefix = path.slice(0, step + 1);
      join = this.join(prefix, key, at);
      if (!join) return undefined;
      if (step + 1 < path.length) {
        const next = path[step + 1] ?? "";
        const info = join.relation.columns.find((column) => column.name === next);
        if (!info) {
          this.resolver.report(
            at,
            "unknown-foreign-key",
            `${join.relation.displayName} has no column named ${next}.`,
          );
          return undefined;
        }
        key = this.column(info, join, prefix);
      }
    }
    if (!join) return undefined;
    const info = join.relation.columns.find((column) => column.name === name);
    if (!info) {
      this.resolver.report(
        at,
        "unknown-column",
        `${join.relation.displayName} has no column named ${name}.`,
      );
      return undefined;
    }
    return this.column(info, join, path);
  }

  private column(info: ColumnInfo, join: ViaJoin, path: readonly string[]): ScopeColumn {
    const ref: ColumnExpr = { type: "column", name: info.name, via: [...path] };
    return tableColumn(
      info,
      join.relation,
      { kind: "via", path },
      ref,
      joinedName(...path, info.name),
      foreignKeyLabel(join.key.displayName),
    );
  }

  private join(
    path: readonly string[],
    key: ScopeColumn,
    at: readonly PathSegment[],
  ): ViaJoin | undefined {
    const id = path.join("\u0000");
    const known = this.byPath.get(id);
    if (known) return known;
    const target = foreignKeyOf(key, this.resolver.metadata);
    if (!target) {
      this.resolver.report(at, "unknown-foreign-key", LINK_UNAVAILABLE);
      return undefined;
    }
    const relation = this.resolver.metadata.table({ schema: target.schema, table: target.table });
    if (!relation) {
      this.resolver.report(
        at,
        "unknown-table",
        `${key.displayName} points to ${target.table} → ${target.column}. The table is missing. Ask an administrator to fix the link in the data model.`,
      );
      return undefined;
    }
    const targetColumn = relation.columns.find((column) => column.name === target.column);
    if (!targetColumn) {
      this.resolver.refusedTargets.add(relation);
      this.resolver.report(
        at,
        "unknown-foreign-key",
        `${key.displayName} points to ${relation.displayName} → ${target.column}. The column is missing. Ask an administrator to fix the link in the data model.`,
      );
      return undefined;
    }
    const field = keyField(key, this.resolver.metadata);
    if (!field || !keyMatch(field, targetColumn, this.resolver.metadata.keyTypes)) {
      this.resolver.refusedTargets.add(relation);
      this.resolver.report(
        at,
        "type-mismatch",
        !field && key.read.type === "position" && key.read.description.kind === "breakout"
          ? `Grouping ${key.displayName} can combine different keys. To match them exactly, look up the column from ${relation.displayName} before grouping.`
          : `${key.displayName} points to ${relation.displayName} → ${targetColumn.displayName}. Their stored values cannot be matched exactly. Ask an administrator to fix the link in the data model.`,
      );
      return undefined;
    }
    const join: ViaJoin = {
      path: [...path],
      key,
      field,
      table: { type: "table", schema: target.schema, table: target.table },
      relation,
      target: targetColumn,
    };
    this.byPath.set(id, join);
    this.joins.push(join);
    return join;
  }
}

/** The description of each column the query returns. */
export function outputColumns(resolved: ResolvedQuery): QueryColumn[] {
  return resolved.stages[resolved.stages.length - 1]?.outputs.map((output) => output.column) ?? [];
}
