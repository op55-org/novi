import { z } from "zod";
import {
  type ColumnExpr,
  type CustomExpr,
  columnExprSchema,
  customExprSchema,
  type Expr,
  exprSchema,
  identifierSchema,
  type NamedExpr,
  namedExprSchema,
  nameSchema,
} from "./expr.ts";
import { idSchema } from "./ids.ts";
import { textUse } from "./storable.ts";
import { sortDirectionSchema, timeUnitSchema, timeZoneSchema, weekStartSchema } from "./types.ts";

/** The version of the query documents this release writes. Other versions are refused. */
export const QUERY_VERSION = 1;

// ---------------------------------------------------------------------------
// Structured queries
// ---------------------------------------------------------------------------

/** A table of the query's data source. `schema` is null where the engine has none. */
export const tableSourceSchema = z.strictObject({
  type: z.literal("table"),
  schema: identifierSchema.nullable(),
  table: identifierSchema,
});
export type TableSource = z.infer<typeof tableSourceSchema>;

/**
 * A saved question, read as if it were a table. A question names no data
 * source: it is of its own, which the server reads from the question. As a
 * query's `source` it is of the query's data source; joined, it may be of
 * another.
 */
export const questionSourceSchema = z.strictObject({
  type: z.literal("question"),
  questionId: idSchema,
});
export type QuestionSource = z.infer<typeof questionSourceSchema>;

/**
 * What a query reads first: a table of the query's data source, or a saved
 * question of it. A query's data source is always that of its source.
 */
export const sourceSchema = z.discriminatedUnion("type", [tableSourceSchema, questionSourceSchema]);
export type Source = z.infer<typeof sourceSchema>;

/**
 * A table a join reads. It names its data source when that is not the
 * query's, and only then (`structuredQuerySchema` refuses naming the
 * query's own), so a query of one data source is written one way. A query
 * whose joins read another data source is combined on the server
 * (`docs/architecture.md`, "Questions over several data sources").
 *
 * The query's version does not step for it: the schema is strict, so a
 * release that does not know `datasourceId` refuses a query that has it,
 * as one saved by a newer version, and every query written before reads
 * as it did.
 */
export const joinTableSourceSchema = tableSourceSchema.extend({
  datasourceId: idSchema.optional(),
});
export type JoinTableSource = z.infer<typeof joinTableSourceSchema>;

/** What a join reads: a table of any data source, or a saved question. */
export const joinSourceSchema = z.discriminatedUnion("type", [
  joinTableSourceSchema,
  questionSourceSchema,
]);
export type JoinSource = z.infer<typeof joinSourceSchema>;

export const JOIN_STRATEGIES = ["left", "inner", "right", "full"] as const;

/**
 * An explicit join of the stage's input with another table or question.
 * (Following a foreign key needs none: see `ColumnExpr.via`.)
 *
 * Everywhere in the stage, the joined columns are
 * `{ type: "column", name, join: alias }`. `on` may read the input and the
 * joins before this one. In an unaggregated stage's output the joined columns
 * are named `alias__name`.
 */
export const joinSchema = z.strictObject({
  alias: nameSchema,
  source: joinSourceSchema,
  strategy: z.enum(JOIN_STRATEGIES),
  on: exprSchema,
});
export interface Join {
  alias: string;
  source: JoinSource;
  strategy: (typeof JOIN_STRATEGIES)[number];
  on: Expr;
}

/** One of the stage's own groupings or aggregations, by name. Valid in `orderBy` only. */
export const outputRefSchema = z.strictObject({ type: z.literal("output"), name: nameSchema });
export type OutputRef = z.infer<typeof outputRefSchema>;

/**
 * A sort key. A stage that groups sorts by its outputs (`{ type: "output" }`);
 * a stage that does not sorts by any expression over its input. Missing
 * values sort last in both directions, on every engine.
 */
export interface OrderBy {
  by: OutputRef | Expr;
  direction: "asc" | "desc";
}
export const orderBySchema: z.ZodType<OrderBy> = z.strictObject({
  by: z.union([outputRefSchema, exprSchema]),
  direction: sortDirectionSchema,
});

/**
 * One step of a structured query. The first stage reads the query's source;
 * each later stage reads the output of the one before. Clauses apply in this
 * order: joins, custom columns, filters, then groupings and aggregations or a
 * selection of columns, then sorting and the limit.
 *
 * **Scopes.** Joins, custom columns, filters, groupings, and aggregations
 * read the stage's input: its columns, its joins' columns, columns reached
 * through foreign keys, and custom columns defined earlier in `custom`.
 * `orderBy` reads the stage's outputs when it groups and its input otherwise.
 *
 * **Output.** A stage with groupings or aggregations returns exactly those,
 * groupings first, under their names. A stage with neither returns `fields`,
 * then its custom columns; without `fields`, every visible input column, then
 * every visible column of each join. Input columns keep their names; joined
 * ones are `alias__name`; ones reached through foreign keys are the path and
 * the name joined by `__` (`product_id__category`). Names in an output are
 * unique; a query whose output would repeat one is invalid.
 *
 * **Order and limit.** A stage's rows come in the order of its sort; a
 * stage that groups and has no sort is sorted by its groupings, unless it
 * is groupings alone (no aggregate) with a limit of its own; one that
 * neither groups nor sorts keeps the order of the stage before. Any other
 * stage, or a first stage that neither groups nor sorts, gives its rows in
 * no particular order, and a limit on it (its own, or the most a result
 * holds) takes some rows: whichever the engine gives first, which may
 * differ from one run to the next ("any 10 rows"). A question that needs
 * the same rows each time sorts them.
 */
export interface Stage {
  joins?: Join[] | undefined;
  /** Custom columns, each of which may read those before it. */
  custom?: NamedExpr[] | undefined;
  /** Conditions every row must meet (joined with "and"). No aggregates. */
  filters?: Expr[] | undefined;
  /** Groupings ("by month", "by category"). */
  breakouts?: NamedExpr[] | undefined;
  /** Aggregations ("sum of total", "count"): expressions over aggregate calls. */
  aggregations?: NamedExpr[] | undefined;
  /** The columns an unaggregated stage returns, in order. */
  fields?: (ColumnExpr | CustomExpr)[] | undefined;
  orderBy?: OrderBy[] | undefined;
  /** At most this many rows: the first in the stage's order, or some rows where it has none. */
  limit?: number | undefined;
}

export const stageSchema: z.ZodType<Stage> = z.strictObject({
  joins: z.array(joinSchema).max(32).optional(),
  custom: z.array(namedExprSchema).max(200).optional(),
  filters: z.array(exprSchema).max(200).optional(),
  breakouts: z.array(namedExprSchema).max(32).optional(),
  aggregations: z.array(namedExprSchema).max(100).optional(),
  fields: z
    .array(z.union([columnExprSchema, customExprSchema]))
    .max(2000)
    .optional(),
  orderBy: z.array(orderBySchema).max(32).optional(),
  limit: z.number().int().min(1).max(1_000_000).optional(),
});

/**
 * What the question builder edits: stages over a table or a saved question.
 * `datasourceId` is the data source of `source`; a join names another one
 * only for a table of it (`joinTableSourceSchema`).
 */
export const structuredQuerySchema = z
  .strictObject({
    type: z.literal("structured"),
    version: z.literal(QUERY_VERSION),
    datasourceId: idSchema,
    source: sourceSchema,
    stages: z.array(stageSchema).min(1).max(16),
    /** Overrides of the data source's and the instance's settings, for this query. */
    options: z
      .strictObject({ timeZone: timeZoneSchema.optional(), weekStart: weekStartSchema.optional() })
      .optional(),
  })
  .superRefine((query, context) => {
    query.stages.forEach((stage, index) => {
      stage.joins?.forEach((join, position) => {
        if (join.source.type === "table" && join.source.datasourceId === query.datasourceId) {
          context.addIssue({
            code: "custom",
            path: ["stages", index, "joins", position, "source", "datasourceId"],
            message: "A join names its table's data source only when it is not the question's own.",
          });
        }
      });
    });
  });
export type StructuredQuery = z.infer<typeof structuredQuerySchema>;

// ---------------------------------------------------------------------------
// Parameters and their values
// ---------------------------------------------------------------------------

export const PARAMETER_TYPES = ["text", "number", "boolean", "date", "date-range"] as const;
export const parameterTypeSchema = z.enum(PARAMETER_TYPES);
export type ParameterType = z.infer<typeof parameterTypeSchema>;

/**
 * A range of dates, as a dashboard's time picker gives it: relative to now
 * ("the last 30 days", "this quarter") or between two days. The server turns
 * it into two instants in the query's time zone when the query runs.
 */
export const dateRangeSchema = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal("relative"),
    /** `last` and `next` count `amount` units back or forward; `current` is the unit now is in. */
    direction: z.enum(["last", "next", "current"]),
    amount: z.number().int().min(1).max(10_000),
    unit: timeUnitSchema,
    /** Whether `last` and `next` also take in the unit now is in. */
    includeCurrent: z.boolean(),
  }),
  z.strictObject({
    type: z.literal("absolute"),
    /** The first day or instant included; open when null. */
    from: z.string().max(40).nullable(),
    /** The last day included, or the instant the range ends before; open when null. */
    to: z.string().max(40).nullable(),
  }),
]);
export type DateRange = z.infer<typeof dateRangeSchema>;

/** A parameter's value. An array is several values of a `text` or `number` parameter. */
export const parameterValueSchema = textUse(
  "source",
  z.union([
    z.string().max(10_000),
    z.number(),
    z.boolean(),
    z.null(),
    z.array(z.union([z.string().max(10_000), z.number()])).max(1000),
    dateRangeSchema,
  ]),
);
export type ParameterValue = z.infer<typeof parameterValueSchema>;

/** Values by parameter id (dashboards) or by tag name (a native question run alone). */
export const parameterValuesSchema = z.record(z.string().max(64), parameterValueSchema);
export type ParameterValues = z.infer<typeof parameterValuesSchema>;

/** How a column is compared with a parameter's value. */
export const PARAMETER_OPERATORS = [
  "equals",
  "not-equals",
  "contains",
  "starts-with",
  "greater-than",
  "less-than",
  "between",
] as const;
export const parameterOperatorSchema = z.enum(PARAMETER_OPERATORS);

// ---------------------------------------------------------------------------
// Native queries
// ---------------------------------------------------------------------------

/**
 * A template tag of a native query: `{{name}}` in its text.
 *
 * - A **value** tag is replaced by a placeholder and its value is bound as a
 *   parameter of the statement. With `multiple`, by a list of placeholders.
 * - A **field filter** stands for a whole condition on a field of the data
 *   source (`WHERE {{created}}`): Novi writes the comparison for the
 *   parameter's value and operator, or a condition that is always true when
 *   the parameter has no value. That lets a dashboard's date range or
 *   category filter apply to SQL without the author writing each case.
 *
 * A tag's value is never written into the statement's text.
 */
export const templateTagSchema = z.strictObject({
  name: z
    .string()
    .regex(/^[A-Za-z_][A-Za-z0-9_]*$/)
    .max(64),
  displayName: z.string().max(255).optional(),
  kind: z.enum(["value", "field-filter"]),
  type: parameterTypeSchema,
  operator: parameterOperatorSchema.optional(),
  multiple: z.boolean().optional(),
  required: z.boolean().optional(),
  default: parameterValueSchema.optional(),
  /** A field filter's field, and the alias its table has in the statement, if any. */
  field: z
    .strictObject({
      schema: identifierSchema.nullable(),
      table: identifierSchema,
      column: identifierSchema,
      alias: identifierSchema.optional(),
    })
    .optional(),
});
export type TemplateTag = z.infer<typeof templateTagSchema>;

/**
 * The id of a language a data source's engine takes questions written by
 * hand in (`sql`, `influxql`): lowercase letters, digits, and `-`.
 */
export const languageIdSchema = z
  .string()
  .regex(/^[a-z][a-z0-9-]{0,31}$/, "A language's id is lowercase letters, digits, and -.");

/** The id of an engine's SQL as a language questions are written in (`NativeQuery.language`). */
export const SQL_LANGUAGE = "sql";

/**
 * A query in the data source's own language. `{{name}}` is a template tag;
 * `[[ ... ]]` is a clause kept only when every tag inside it has a value
 * (`0` and `false` are values; null and an empty list are not).
 */
export const nativeQuerySchema = z.strictObject({
  type: z.literal("native"),
  version: z.literal(QUERY_VERSION),
  datasourceId: idSchema,
  /**
   * Which of the engine's languages the text is in, by its id. A query
   * without it is in the engine's SQL (`sql`), as every query saved before
   * languages is: it is read so, and so every query is written with it. An
   * engine whose languages hold no SQL takes no query without it, since
   * none is in `sql`. Which language an engine lists first decides only
   * what a new question starts in. A release that does not know the member
   * refuses a query that has it, as one saved by a newer version.
   */
  language: languageIdSchema.default(SQL_LANGUAGE),
  text: textUse("source", z.string().max(200_000)),
  tags: z.array(templateTagSchema).max(100),
});
export type NativeQuery = z.infer<typeof nativeQuerySchema>;

/**
 * How a language an engine takes writes the parts that can hide a
 * template tag: strings, quoted names, comments, and regular expressions;
 * what the engine itself reads as a placeholder, which native text may not
 * hold; and what of a template its text may hold (optional clauses, and
 * which kinds of tags). It is data, declared by each language, so the
 * server's renderer, the app's editor, and the agents' tools read a
 * template with the same rules (`templateTags` in `@novi/query`).
 */
export const nativeSyntaxSchema = z.strictObject({
  /**
   * Whether `[[ … ]]` around a tag is an optional clause, kept only when
   * every tag in it has a value. `[[ … ]]` with no tag in it is always the
   * language's own text (a nested array), and in a language without
   * optional clauses so is every `[[`.
   */
  optionalClauses: z.boolean(),
  /**
   * The kinds of template tags its text may hold: `value`, bound apart from
   * the text; `field-filter`, a condition the engine's dialect writes, which
   * only an engine's SQL takes. Empty for a language whose engine binds
   * nothing: its text holds no tags.
   */
  tagKinds: z.array(templateTagSchema.shape.kind).max(2),
  /**
   * String quotes; `backslash` when a backslash escapes the next character,
   * `triple` when three of the quote also open a string, which only three
   * more end (GoogleSQL's `'''it's'''`).
   */
  strings: z
    .array(
      z.strictObject({
        quote: z.enum(["'", '"']),
        backslash: z.boolean(),
        triple: z.boolean().optional(),
      }),
    )
    .max(2),
  /** `E'…'` strings, where a backslash escapes. */
  escapeStrings: z.boolean(),
  /**
   * `r'…'` and `r"…"` strings (either case), for each quote `strings` lists:
   * nothing escapes in them, so a backslash is itself and the string ends at
   * the first quote. Absent where the engine has none.
   */
  rawStrings: z.boolean().optional(),
  /** `$tag$ … $tag$` strings. */
  dollarQuotes: z.boolean(),
  /** Identifier quotes, the one names are written with first: `"…"`, `` `…` ``, `[…]`. */
  identifiers: z
    .array(z.enum(['"', "`", "["]))
    .min(1)
    .max(3),
  /**
   * Catalog names are exact unless bare names fold to lower case or to upper case, or all names
   * ignore ASCII case.
   */
  identifierCase: z.enum(["exact", "lower", "upper", "insensitive"]).optional(),
  /**
   * A schema's name is its catalog's and its own joined by a dot
   * (`main.sales`), which neither may hold, and each is a name of its own in
   * the text (`main.sales.orders`). Absent where a schema has one name.
   */
  catalogs: z.boolean().optional(),
  /** A backslash escapes the next character inside `"…"` and `` `…` `` names. */
  identifierBackslash: z.boolean().optional(),
  /**
   * Set where a dot in a schema's, table's, or column's name parts it: the
   * name is a path (GoogleSQL's dataset of another project, or a field in a
   * record: `device.category`), each part of which is quoted by itself.
   * `first` is a regular expression of a first part that holds dots of its
   * own. Absent, a dot is a letter of a name like any other.
   */
  identifierPaths: z.strictObject({ first: z.string().max(200).optional() }).optional(),
  /**
   * `]]` inside a `[…]` name stands for one `]` and does not end it, as
   * T-SQL reads it. Absent where the first `]` ends the name.
   */
  identifierBracketDoubled: z.boolean().optional(),
  /** `--` starts a comment only before a space. */
  dashCommentNeedsSpace: z.boolean(),
  /** `#` starts a comment. */
  hashComments: z.boolean(),
  /** `/* … *\/` comments nest. */
  nestedBlockComments: z.boolean(),
  /**
   * `/*! … *\/` and `/*M! … *\/` are not comments: the server runs the SQL
   * in them. A driver refuses them, since what they run is not read.
   */
  executableComments: z.boolean(),
  /**
   * Where `/…/` is a regular expression, with a backslash escaping the next
   * character (InfluxQL): at the start of the text, after one of
   * `afterWords` (compared ignoring case), and after a run of signs that
   * ends with one of `afterSigns`; that is, where the language's grammar
   * lets an operand begin. Anywhere else, after an operand (a name, a
   * string, a number, a tag, a closing bracket), `/` divides. Absent where
   * `/` always divides.
   */
  regexes: z
    .strictObject({
      afterWords: z.array(z.string().regex(/^[A-Za-z_]+$/)).max(64),
      afterSigns: z.array(z.string().regex(/^[^\sA-Za-z0-9_$]+$/)).max(64),
    })
    .optional(),
  /** What the engine reads as a placeholder. */
  placeholders: z.strictObject({
    question: z.boolean(),
    /** `$1` */
    dollarNumber: z.boolean(),
    /** `:name`, `@name`, `$name` */
    named: z.array(z.enum([":", "@", "$"])).max(3),
    /**
     * What Novi's own statements number their values with, where it is a
     * `:name`: `:p`, for `:p1` and `:p2`. Any other `:name`, and every one
     * where this is absent, is a variable's name whatever digits it holds
     * (`:year2024`).
     */
    numbered: z
      .string()
      .regex(/^:[A-Za-z_]+$/)
      .max(16)
      .optional(),
    /**
     * A `:` straight after a value or a quoted name reads a part of it
     * (`parse_json(text):owner`, `"doc":owner`), so it begins no
     * placeholder there. Absent where such a `:name` is a placeholder too.
     */
    paths: z.boolean().optional(),
    /** `{name:Type}` */
    braces: z.boolean().optional(),
    /**
     * `@@name` is a value the server keeps (T-SQL's `@@VERSION`), and no
     * placeholder. Absent where the engine has none, so `@name` after an
     * `@` is one like any other.
     */
    serverValues: z.boolean().optional(),
  }),
});
export type NativeSyntax = z.infer<typeof nativeSyntaxSchema>;

export const querySchema = z.discriminatedUnion("type", [structuredQuerySchema, nativeQuerySchema]);
export type Query = z.infer<typeof querySchema>;

// ---------------------------------------------------------------------------
// Dashboard parameters
// ---------------------------------------------------------------------------

/** The most choices a filter's own list holds. */
export const PARAMETER_LIST_LIMIT = 1000;

/**
 * A value people choose on a dashboard: a filter in its bar. It is wired to
 * each card through a target.
 */
export const parameterSchema = z.strictObject({
  id: z.string().min(1).max(64),
  /** The label in the filter bar. */
  name: z.string().min(1).max(255),
  /** Its name in the page's URL. */
  slug: z
    .string()
    .regex(/^[a-z0-9_-]+$/)
    .max(64),
  type: parameterTypeSchema,
  /** `equals` (or `between` for a date range) when absent; which its type takes: `PARAMETER_COMPARISONS`. */
  operator: parameterOperatorSchema.optional(),
  multiple: z.boolean().optional(),
  required: z.boolean().optional(),
  default: parameterValueSchema.optional(),
  /**
   * Where the widget's choices come from: the distinct values of the columns
   * it is wired to (`targets`), a list of its own (`list`), or, when absent,
   * none (a free-form input). Only `targets` asks a column for its values.
   */
  values: z
    .discriminatedUnion("source", [
      /** The distinct values of the columns the parameter is wired to. */
      z.strictObject({ source: z.literal("targets") }),
      z.strictObject({
        source: z.literal("list"),
        options: z
          .array(
            z.strictObject({
              value: textUse("source", z.union([z.string(), z.number()])),
              label: z.string().optional(),
            }),
          )
          .max(PARAMETER_LIST_LIMIT),
      }),
    ])
    .optional(),
});
export type Parameter = z.infer<typeof parameterSchema>;

/** How a parameter compares a column with its value: its operator, or its type's default. */
export function parameterOperator(
  parameter: Pick<Parameter, "type" | "operator">,
): (typeof PARAMETER_OPERATORS)[number] {
  return parameter.operator ?? (parameter.type === "date-range" ? "between" : "equals");
}

/**
 * The properties of a parameter that decide what it asks of a column it is
 * wired to: the condition its value writes (its type, its operator, whether
 * it takes several values), and whether the column is asked for its
 * distinct values (only `values: { source: "targets" }` asks; a list of its
 * own and a free-form input ask nothing of it).
 */
export const PARAMETER_ASKS = ["type", "operator", "multiple", "values"] as const;

/**
 * The properties of a parameter that ask nothing of a column: what it is
 * called, where it is in the address, whether it needs a value, and the
 * value it starts with. Every property of `parameterSchema` is in this list
 * or in `PARAMETER_ASKS`, so one added later is decided, not forgotten.
 */
export const PARAMETER_ASKS_NOTHING = ["id", "name", "slug", "required", "default"] as const;

/**
 * What a parameter asks of the columns it is wired to, as one value: two
 * parameters ask alike exactly when theirs are equal (`PARAMETER_ASKS`; an
 * absent operator is its type's default, an absent `multiple` one value).
 * A wire is the one it was when it was judged only while its parameter
 * asks what it asked then: the save of a dashboard and the run of its
 * draft judge it anew otherwise.
 */
export function parameterAsks(parameter: Parameter): string {
  const asks: Record<(typeof PARAMETER_ASKS)[number], unknown> = {
    type: parameter.type,
    operator: parameterOperator(parameter),
    multiple: parameter.multiple === true,
    values: parameter.values?.source === "targets" ? "columns" : "nothing",
  };
  return JSON.stringify(PARAMETER_ASKS.map((key) => asks[key]));
}

/**
 * What a parameter does to one query: adds a filter on a column to a stage of
 * a structured query (the column is read in that stage's input scope, so a
 * date filter on an aggregated question goes to the stage that still has the
 * date), or gives a template tag of a native query its value.
 */
export const parameterTargetSchema = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal("column"),
    stage: z.number().int().min(0).max(15),
    column: z.union([columnExprSchema, customExprSchema]),
  }),
  z.strictObject({ type: z.literal("tag"), name: z.string().min(1).max(64) }),
]);
export type ParameterTarget = z.infer<typeof parameterTargetSchema>;

/** A target as one string: the same for the same tag, or the same column at the same step. */
export function targetKey(target: ParameterTarget): string {
  if (target.type === "tag") return JSON.stringify(["tag", target.name]);
  const column = target.column;
  return JSON.stringify(
    column.type === "custom"
      ? ["custom", target.stage, column.name]
      : ["column", target.stage, column.name, column.join ?? null, column.via ?? null],
  );
}

/** "order_status" as a person reads it: "Order status". */
export function humanName(name: string): string {
  const words = name.replace(/_+/g, " ").trim();
  return words === "" ? name : words.charAt(0).toUpperCase() + words.slice(1);
}

/** What a tag is called on screen: its label, or its name in words. */
export function tagLabel(tag: TemplateTag): string {
  return tag.displayName?.trim() || humanName(tag.name);
}

/**
 * A tag as the filter bar shows it: a parameter whose id is the tag's
 * name, so the bar's values are the run's values by tag name. A value tag
 * written outside an optional clause cannot run without a value, so the
 * bar asks for one as it does for a required filter (`needed`).
 */
export function tagParameter(tag: TemplateTag, needed = false): Parameter {
  const required = tag.required === true || needed;
  return {
    id: tag.name,
    name: tagLabel(tag),
    slug: tag.name.toLowerCase(),
    type: tag.type,
    ...(tag.operator === undefined ? {} : { operator: tag.operator }),
    ...(tag.multiple === undefined ? {} : { multiple: tag.multiple }),
    ...(required ? { required } : {}),
    ...(tag.default === undefined ? {} : { default: tag.default }),
  };
}

/** The value tags written outside every optional clause: they cannot run without a value. */
export function neededTags(
  tags: readonly TemplateTag[],
  uses: readonly { name: string; optional: boolean }[],
): Set<string> {
  const values = new Set(tags.filter((tag) => tag.kind === "value").map((tag) => tag.name));
  return new Set(
    uses.filter((use) => !use.optional && values.has(use.name)).map((use) => use.name),
  );
}
