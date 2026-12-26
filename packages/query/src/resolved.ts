import type {
  BaseType,
  Binning,
  ColumnExpr,
  ColumnInfo,
  Expr,
  FieldDisplay,
  FieldOrigin,
  FieldVisibility,
  Join,
  Json,
  KeyTypes,
  OutputRef,
  QueryColumn,
  RelationInfo,
  StructuredQuery,
  TableSource,
} from "@novi/core";
import type { Diagnostic } from "./diagnostics.ts";
import type { FunctionDef, FunctionRegistry } from "./functions/registry.ts";
import type { JoinColumn } from "./keys.ts";

/**
 * The resolved form of a structured query: every reference bound to the
 * column it means, every expression typed, every stage given its input and
 * output. `describe`, the compiler, and every other function are built on
 * it, so scoping and typing are decided in one place.
 */

/** Where a column of a stage's scope is read from. */
export type From =
  /** The stage's input: the query's source in the first stage, the stage before after. */
  | { kind: "source" }
  /** An explicit join of the stage, by alias. */
  | { kind: "join"; alias: string }
  /** A table reached through foreign keys from the source. */
  | { kind: "via"; path: readonly string[] };

/** A column that may be used at some point of a stage. */
export interface ScopeColumn {
  /** How an expression refers to it. */
  ref: ColumnExpr;
  /** Its own name: as the database reports it, or a previous stage's or question's output name. */
  name: string;
  /** Its name in an unaggregated stage's output: `name`, `alias__name`, or `fk__name`. */
  outputName: string;
  displayName: string;
  /** The label with its position in a list of choices with repeated labels. */
  choiceLabel?: string;
  /**
   * The words before its display name when it comes from a join or through
   * foreign keys ("Product" in "Product → Category"); absent otherwise.
   */
  prefix?: string | undefined;
  baseType: BaseType;
  semanticType: string | null;
  visibility: FieldVisibility;
  from: From;
  /**
   * How it is read: a table's column by its real name, or a column of a
   * subquery (a previous stage, a saved question) by position.
   */
  read:
    | { type: "table"; info: ColumnInfo }
    | { type: "position"; index: number; description: QueryColumn };
  /** The field its values come from, when they come from one unchanged, truncated, or binned. */
  field?: FieldOrigin | undefined;
  display?: FieldDisplay | undefined;
}

/** Another data source a relation is of: its id, and its name as people read it. */
export interface OtherSource {
  id: string;
  name: string;
}

/** What a stage, a join, or the query reads. */
export type ResolvedRelation =
  | {
      type: "table";
      table: TableSource;
      relation: RelationInfo;
      /** The data source it is of, where not the query's own (a join's table only). */
      datasource?: OtherSource | undefined;
    }
  | {
      type: "question";
      questionId: string;
      name: string;
      columns: QueryColumn[];
      /** The data source it is of, where not the query's own. */
      datasource?: OtherSource | undefined;
      /** Whether it reads more than one data source (`QuestionInfo.combined`). */
      combined?: boolean | undefined;
    }
  /** The output of the stage before (for stages after the first). */
  | { type: "stage"; index: number }
  /** A table or question the metadata does not have; a diagnostic says so. */
  | { type: "missing" };

interface Typed {
  type: BaseType;
  /** Where the expression is in the query document. */
  path: string;
}

export interface ResolvedColumn extends Typed {
  kind: "column";
  expr: ColumnExpr;
  column: ScopeColumn;
}

/** A reference to a custom column, carrying its resolved definition. */
export interface ResolvedCustom extends Typed {
  kind: "custom";
  name: string;
  displayName?: string | undefined;
  index: number;
  definition: ResolvedExpr;
}

export interface ResolvedLiteral extends Typed {
  kind: "literal";
  value: string | number | boolean | null;
  as?: "date" | "datetime" | "number" | undefined;
}

/** How a `bin` call puts numbers in bins: each value becomes its bin's lower edge (`binStart`). */
export type { Binning };

export interface ResolvedCall extends Typed {
  kind: "call";
  fn: FunctionDef;
  /** Equality of two stored columns inside a join. Filters retain expression semantics. */
  keyPair?: [JoinColumn, JoinColumn];
  args: ResolvedExpr[];
  options: Record<string, Json>;
  /** Whether an aggregate call is inside (or is) this expression. */
  aggregate: boolean;
  /** For `bin`: the width and origin, worked out from the range the bins divide when given a count. */
  binning?: Binning | undefined;
  /**
   * For `time-bucket`: set where the query leaves the unit to Novi
   * (`AUTOMATIC_UNIT`). `options.unit` is then the unit it takes, as for
   * any other; only the words for it say it was not asked for (`exprText`).
   * `certain` is false where the unit is a guess (`isCertain`): nothing
   * says it to a person then.
   */
  automatic?: { certain: boolean } | undefined;
}

/** In `orderBy` of a stage that groups: one of its outputs. */
export interface ResolvedOutput extends Typed {
  kind: "output";
  name: string;
  displayName: string;
  index: number;
}

/** A user attribute, valid only where the server replaces it (row policies). */
export interface ResolvedAttribute extends Typed {
  kind: "attribute";
  name: string;
}

/** A part that did not resolve: a diagnostic says why. Its type is `unknown`. */
export interface ResolvedInvalid extends Typed {
  kind: "invalid";
  expr: Expr | OutputRef;
  /** The last label of a missing saved column, where known. */
  displayName?: string;
}

export type ResolvedExpr =
  | ResolvedColumn
  | ResolvedCustom
  | ResolvedLiteral
  | ResolvedCall
  | ResolvedOutput
  | ResolvedAttribute
  | ResolvedInvalid;

/** A named part: a custom column, a grouping, or an aggregation. */
export interface ResolvedNamed {
  name: string;
  displayName?: string | undefined;
  expr: ResolvedExpr;
  path: string;
}

export interface ResolvedJoin {
  /** This join runs over transferred values. */
  combined?: boolean;
  alias: string;
  strategy: Join["strategy"];
  source: ResolvedRelation;
  /** The joined table's or question's columns. */
  columns: ScopeColumn[];
  on: ResolvedExpr;
  path: string;
}

/** A left join the compiler adds for columns read through foreign keys. */
export interface ViaJoin {
  /** The foreign keys followed from the source, in order. */
  path: readonly string[];
  /** The column holding the key, in the source or the table one step closer. */
  key: ScopeColumn;
  /** Stored field behind the key, including a saved question's field. */
  field: ColumnInfo;
  /** The table reached. */
  table: TableSource;
  relation: RelationInfo;
  /** The column of `relation` the key refers to. */
  target: ColumnInfo;
}

/** A column a stage returns. */
export interface StageOutput {
  name: string;
  expr: ResolvedExpr;
  /** Its description, as `describe()` gives it. */
  column: QueryColumn;
  /** Where in the stage it is defined. */
  path: string;
}

export interface ResolvedOrder {
  expr: ResolvedExpr;
  direction: "asc" | "desc";
  /**
   * Set for the sort a stage that groups gets by default: by its
   * groupings, where it has no sort, unless it is groupings alone (no
   * aggregate) with a limit of its own, which takes any groups.
   */
  implied: boolean;
}

export interface ResolvedStage {
  index: number;
  input: ResolvedRelation;
  /** The columns of the input, hidden ones included. */
  inputColumns: ScopeColumn[];
  joins: ResolvedJoin[];
  via: ViaJoin[];
  custom: ResolvedNamed[];
  filters: ResolvedExpr[];
  breakouts: ResolvedNamed[];
  aggregations: ResolvedNamed[];
  /** Whether the stage has groupings or aggregations. */
  grouped: boolean;
  outputs: StageOutput[];
  orderBy: ResolvedOrder[];
  limit?: number | undefined;
  /**
   * Whether the stage's rows come in no particular order: it has no sort,
   * by a person or by its groupings (`ResolvedOrder.implied`), keeps no
   * order from the stage before, and is not one row of aggregates. A limit
   * on such a stage, its own or the most a result holds, takes some rows:
   * whichever the engine gives first, which may differ from one run to the
   * next. A stage that groups is such a stage only where it is groupings
   * alone with a limit of its own: any groups.
   */
  someRows: boolean;
}

export interface ResolvedQuery {
  keyTypes?: KeyTypes | undefined;
  /** A diagnostic names these tables even though no join can run. Check access to them too. */
  refusedTargets?: RelationInfo[];
  query: StructuredQuery;
  source: ResolvedRelation;
  stages: ResolvedStage[];
  diagnostics: Diagnostic[];
  /** The functions the query was checked against. */
  functions: FunctionRegistry;
}

/** Calls `visit` for `expr` and every expression inside it, outermost first; custom columns are not opened. */
export function walkResolved(expr: ResolvedExpr, visit: (expr: ResolvedExpr) => void): void {
  visit(expr);
  if (expr.kind === "call") for (const arg of expr.args) walkResolved(arg, visit);
}
