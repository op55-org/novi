import type {
  ColumnExpr,
  CustomExpr,
  Expr,
  Join,
  JoinSource,
  NamedExpr,
  OrderBy,
  Query,
  QuestionInfo,
  Stage,
  StructuredQuery,
  TextDeparture,
} from "@novi/core";
import { mapExpr, TEXT_DEPARTURES } from "@novi/core";
import { joinedName } from "./names.ts";
import {
  type ResolvedCall,
  type ResolvedExpr,
  type ResolvedJoin,
  type ResolvedQuery,
  type ResolvedRelation,
  type ResolvedStage,
  type ScopeColumn,
  walkResolved,
} from "./resolved.ts";
import type { FunctionSupport } from "./support.ts";

/**
 * Planning: how a question runs. A question whose every table and every
 * saved question, at any depth, is of one data source runs as it is: one
 * statement at that source ("one source"). Any other is *combined*: a list
 * of inputs, each an ordinary structured query on its own data source, and
 * the rest of the question, which reads each input as a saved question
 * (`input:1`, `input:2`, …) and runs where data sources are combined.
 *
 * | Input | Its query |
 * | --- | --- |
 * | The first | The question's source, the stages before the first join of another data source, and in that stage the joins before it |
 * | Each other join of the rest | Its table or saved question |
 * | A saved question that is combined | None of its own: its inputs are inputs, and its rest is part of the rest (`QueryPlan.questions`) |
 *
 * An input returns only the columns the rest reads of it, and the filters
 * of the question that may move into it without changing the answer:
 *
 * | A filter that reads | Moves into | Only where |
 * | --- | --- | --- |
 * | Columns of the first input alone | The first input | Every join of the stage from the first join of another data source on is `inner` or `left` |
 * | Columns of one joined input alone | That input | Its join is `inner` or `right`, and every join after it in the stage is `inner` or `left` |
 * | Anything else | Nowhere | — |
 *
 * and only where the input's engine runs each of its functions and judges
 * the text it reads as the combining engine would (`TextDeparture`). The
 * rest keeps every name of the question: a column of the first input that
 * the question reads through a join or foreign keys is read by the name it
 * has in the input's answer (`alias__name`, `key__name`), which is the name
 * it has in the question's own answer, so every output of the rest is
 * named as the question's.
 *
 * Planning reads the question as prepared (relative times made ranges)
 * and never fails: what cannot run is a diagnostic of its resolution.
 */

/** A saved question the question reads, at any depth, as planning needs it. */
export interface PlanQuestion {
  datasourceId: string;
  /** As people read it. */
  name: string;
  /** Its resolved form; null for a question written in SQL, which is of one data source. */
  resolved: ResolvedQuery | null;
}

/** A question with every saved question it is built on. */
export interface PlanGraph {
  /** The question's own data source. */
  datasourceId: string;
  root: ResolvedQuery;
  /** Every saved question read anywhere, by id. */
  questions: ReadonlyMap<string, PlanQuestion>;
}

export interface PlanOptions {
  /** Where each data source's engine departs from the shared rules for text. */
  departures(datasourceId: string): ReadonlySet<TextDeparture>;
  /** Where the combining engine does. */
  combining: ReadonlySet<TextDeparture>;
  /** The functions each data source's engine runs, and of which types; every one where absent. */
  supports?: ((datasourceId: string) => FunctionSupport | undefined) | undefined;
}

/**
 * How the rest uses a column of an input, the most demanding use kept:
 *
 * | Use | The rest |
 * | --- | --- |
 * | `passed` | Only passes it on to the answer, unchanged, or asks whether it is missing |
 * | `floored` | Also reads it where a time floored to a microsecond answers alike: a bucket, a part, a comparison with a constant, its least or greatest value |
 * | `exact` | Also reads it where every digit counts: grouping or sorting by it as it is, counting its distinct values, comparing it with another column, or anything else |
 *
 * A server reads it to decide what an input's values need: times finer
 * than a microsecond are refused only where a column is used `exact`, and
 * times stored without a zone, from sources whose zones differ, only where
 * one is used other than `passed`.
 */
export type ColumnUse = "passed" | "floored" | "exact";

/** One input of a combined question. */
export interface PlannedInput {
  /** How the rest reads it, as a saved question: `input:1`, `input:2`, … */
  id: string;
  datasourceId: string;
  /** An ordinary structured query on its data source. */
  query: StructuredQuery;
  /** As people read it: its table's or saved question's name. */
  name: string;
  /**
   * The name the rest reads the position of each of its rows by, in the
   * order they arrive: set only where the question keeps that order (a
   * step that neither groups nor sorts after a sorted one); the rest then
   * sorts by it. Null otherwise.
   */
  position: string | null;
  /** How the rest uses each column of the input's answer, by name. */
  uses: ReadonlyMap<string, ColumnUse>;
  /** Unchanged columns compared as stored keys after the transfer. */
  keys: ReadonlySet<string>;
}

export type QueryPlan =
  | { kind: "one-source" }
  | {
      kind: "combined";
      /** In the order the question reads them, each once. */
      inputs: PlannedInput[];
      /**
       * The rest of the question: it reads each input, and each combined
       * saved question it is built on, as a saved question by id. Its
       * `datasourceId` is the question's own, and names nothing.
       */
      rest: StructuredQuery;
      /**
       * The rest of each combined saved question the rest reads, by its id,
       * each with the question's own `datasourceId`, as `rest`.
       */
      questions: ReadonlyMap<string, StructuredQuery>;
    };

/** How the input ids are written; nothing else the rest reads is named so. */
export const INPUT_PREFIX = "input:";

/**
 * The most inputs one question over several data sources may have: each
 * is a statement at its source, run as the person, and one place of theirs
 * while it runs. A question planned with more is refused, when it is
 * checked, in `tooManyInputs`'s words.
 */
export const MAX_INPUTS = 16;

/** The refusal of a question planned with `count` inputs, more than `MAX_INPUTS`. */
export function tooManyInputs(count: number): string {
  return `This question combines ${count} reads of its data sources, more than the ${MAX_INPUTS} Novi combines in one question. Join the tables of one data source together in a question of that source first, then join that question here.`;
}

/**
 * Plans a question; see the module comment. With `listing`, the rest ends
 * with the question's last step made to list its values (`listingQuery`),
 * and the inputs are those the question itself reads, each with the listed
 * column where it holds it and the question does not read it: so a filter's
 * choices read the statements its card ran, which the cache answers.
 * The listing's filters stay in the rest, never moved into an input.
 */
export function plan(graph: PlanGraph, options: PlanOptions, listing?: PlanListing): QueryPlan {
  const planner = new Planner(graph, options);
  if (!planner.combined(graph.root, graph.datasourceId)) return { kind: "one-source" };
  const { query } = planner.question(graph.root, graph.datasourceId, listing);
  return {
    kind: "combined",
    inputs: planner.inputs.map((input) => ({ ...input, uses: input.uses })),
    rest: query,
    // Every rest is computed where the question is combined: none names its own source.
    questions: new Map(
      [...planner.rests].map(([id, rest]) => [id, { ...rest, datasourceId: graph.datasourceId }]),
    ),
  };
}

/** Whether a question reads more than one data source, at any depth. */
export function isCombined(graph: PlanGraph): boolean {
  return new Planner(graph, { departures: () => new Set(), combining: new Set() }).combined(
    graph.root,
    graph.datasourceId,
  );
}

/**
 * Whether reading a saved question makes a question of `own` combined: one
 * of another data source, or one that is combined itself.
 */
export function combinesWith(
  read: Pick<QuestionInfo, "datasourceId" | "combined">,
  own: string,
): boolean {
  return read.combined === true || (read.datasourceId !== undefined && read.datasourceId !== own);
}

/**
 * Which of `saved`, by id, read more than one data source at any depth: as
 * `isCombined` answers of each once resolved, told from the questions as
 * they are saved. It is what a metadata provider says of a question
 * (`QuestionInfo.combined`) where the tables under it are not at hand. A
 * question is told by those of its own questions that are in `saved`, so
 * the caller gives every one it is built on, at any depth.
 */
export function combinedQuestions(saved: ReadonlyMap<string, Query>): ReadonlySet<string> {
  const told = new Map<string, boolean>();
  const isTold = (id: string): boolean => {
    const known = told.get(id);
    if (known !== undefined) return known;
    // A question that reads itself is refused before it runs; false stops the loop here.
    told.set(id, false);
    const query = saved.get(id);
    const combined =
      query?.type === "structured" &&
      sourcesOf(query).some((source) => {
        if (source.type === "table") return source.datasourceId !== undefined;
        const read = saved.get(source.questionId);
        return (
          read !== undefined &&
          combinesWith(
            { datasourceId: read.datasourceId, combined: isTold(source.questionId) },
            query.datasourceId,
          )
        );
      });
    told.set(id, combined);
    return combined;
  };
  return new Set([...saved.keys()].filter(isTold));
}

/** What a question reads directly: its source, and what each join does. */
function sourcesOf(query: StructuredQuery): JoinSource[] {
  return [
    query.source,
    ...query.stages.flatMap((stage) => (stage.joins ?? []).map((join) => join.source)),
  ];
}

/**
 * A filter's choices: the distinct values of one column in the rows of a
 * question's last step, before that step summarizes.
 */
export interface Listing {
  /** The name of the answer's one column. */
  name: string;
  /** The column listed, as the last step reads it. */
  column: ColumnExpr | CustomExpr;
  /** Conditions on the rows listed, as the last step reads them: that the column holds a value, a search. */
  filters: readonly Expr[];
  /** At most this many values; any ones, in no particular order. */
  limit?: number | undefined;
}

/**
 * A question made to list `listing`'s values: its last step keeps its
 * joins, custom columns, and filters, adds the listing's filters, and is
 * grouped by the listed column; the steps before it are kept as they are.
 * A question of one data source runs it as it is; a combined one is
 * planned with the listing (`plan`).
 */
export function listingQuery(query: StructuredQuery, listing: Listing): StructuredQuery {
  const last = query.stages.at(-1) ?? {};
  return { ...query, stages: [...query.stages.slice(0, -1), listingStage(last, listing)] };
}

function listingStage(stage: Stage, listing: Listing): Stage {
  return {
    ...(stage.joins !== undefined ? { joins: stage.joins } : {}),
    ...(stage.custom !== undefined ? { custom: stage.custom } : {}),
    filters: [...(stage.filters ?? []), ...listing.filters],
    breakouts: [{ name: listing.name, expr: listing.column }],
    ...(listing.limit !== undefined ? { limit: listing.limit } : {}),
  };
}

/** A listing as planning needs it: with the listed column resolved in the question's last step. */
export interface PlanListing extends Listing {
  resolved: ResolvedExpr;
}

/** An input column a value of the rest is, unchanged (or its least or greatest). */
interface Traced {
  input: string;
  column: string;
}

/** Where the scope's columns of a stage of the rest come from. */
interface StageReads {
  /** The input of the first input's columns, with the joins it holds; absent when there is none. */
  first?: { id: string; aliases: ReadonlySet<string> } | undefined;
  /** Each join of the rest by alias: its input, or the combined question it reads. */
  joins: Map<string, { id: string; traces?: ReadonlyMap<string, readonly Traced[]> }>;
  /** What each output of the stage before is, by position. */
  before?: readonly (readonly Traced[])[] | undefined;
  /** What each column of a combined question read as the stage's source is, by name. */
  source?: ReadonlyMap<string, readonly Traced[]> | undefined;
}

interface InputDraft {
  id: string;
  datasourceId: string;
  query: StructuredQuery;
  name: string;
  position: string | null;
  uses: Map<string, ColumnUse>;
  keys: Set<string>;
}

const RANK: Readonly<Record<ColumnUse, number>> = { passed: 0, floored: 1, exact: 2 };

/** How a call uses the columns it reads, as its function declares (`FunctionDef.timeDetail`). */
function columnUseOf(call: ResolvedCall): ColumnUse {
  switch (call.fn.timeDetail) {
    case "presence":
      return "passed";
    case "microsecond":
      return "floored";
    case "constants":
      // Constants are whole milliseconds, so a floored time compares with them alike.
      return call.args.filter((arg) => arg.kind !== "literal").length <= 1 ? "floored" : "exact";
    default:
      return "exact";
  }
}

class Planner {
  readonly graph: PlanGraph;
  readonly options: PlanOptions;
  readonly inputs: InputDraft[] = [];
  readonly rests = new Map<string, StructuredQuery>();
  /** What each output of a combined question planned already is, by name. */
  readonly #traces = new Map<string, ReadonlyMap<string, readonly Traced[]>>();
  readonly #combined = new Map<string, boolean>();
  readonly #byKey = new Map<string, InputDraft>();

  constructor(graph: PlanGraph, options: PlanOptions) {
    this.graph = graph;
    this.options = options;
  }

  /** Whether a resolved question of `own` reads another data source, at any depth. */
  combined(resolved: ResolvedQuery, own: string): boolean {
    const relations: ResolvedRelation[] = [resolved.source];
    for (const stage of resolved.stages)
      for (const join of stage.joins) relations.push(join.source);
    return relations.some((relation) => this.elsewhere(relation, own));
  }

  /** Whether a relation must be combined with a question of `own`. */
  elsewhere(relation: ResolvedRelation, own: string): boolean {
    if (relation.type === "table") return relation.datasource !== undefined;
    if (relation.type !== "question") return false;
    const question = this.graph.questions.get(relation.questionId);
    if (question === undefined) return relation.datasource !== undefined;
    const { datasourceId } = question;
    return combinesWith(
      { datasourceId, combined: this.questionCombined(relation.questionId) },
      own,
    );
  }

  questionCombined(id: string): boolean {
    const known = this.#combined.get(id);
    if (known !== undefined) return known;
    // A question that reads itself is refused before planning; false stops a loop here.
    this.#combined.set(id, false);
    const question = this.graph.questions.get(id);
    const combined =
      question?.resolved != null && this.combined(question.resolved, question.datasourceId);
    this.#combined.set(id, combined);
    return combined;
  }

  /**
   * The rest of a combined question of `own`, adding its inputs, and what
   * each of its outputs is, by name.
   */
  question(
    resolved: ResolvedQuery,
    own: string,
    listing?: PlanListing,
  ): { query: StructuredQuery; traces: ReadonlyMap<string, readonly Traced[]> } {
    const doc = resolved.query;
    const split = this.split(resolved, own);
    const lastIndex = resolved.stages.length - 1;
    // The listed column, which the last step's inputs hand over even where the question does not read it.
    const listed: ScopeColumn[] = [];
    if (listing !== undefined) {
      walkResolved(listing.resolved, (node) => {
        if (node.kind === "column") listed.push(node.column);
      });
    }
    const stages: Stage[] = [];
    let reads: StageReads = { joins: new Map() };
    let before: (readonly Traced[])[] = [];
    let source: StructuredQuery["source"];
    let firstMoved: ReadonlySet<number> = new Set();
    let position: string | null = null;

    if (split.first) {
      const first = this.firstInput(
        resolved,
        own,
        split.stage,
        split.join,
        split.stage === lastIndex ? listed : [],
      );
      source = { type: "question", questionId: first.input.id };
      reads = { first: { id: first.input.id, aliases: first.aliases }, joins: new Map() };
      firstMoved = first.moved;
      position = first.input.position;
    } else {
      // The question starts from a combined question: it is read whole in the rest.
      const relation = resolved.source;
      const id = relation.type === "question" ? relation.questionId : "";
      source = { type: "question", questionId: id };
      reads = { joins: new Map(), source: this.nested(id) };
    }

    resolved.stages.forEach((stage, index) => {
      if (index < split.stage) return;
      const docStage = doc.stages[index] ?? {};
      if (index > split.stage) reads = { joins: new Map(), before };
      const from = index === split.stage ? split.join : 0;
      const atSplit = index === split.stage && split.first;
      const lastOfListing = listing !== undefined && index === lastIndex;
      const { stage: rest, outputs } = this.restStage(stage, docStage, from, reads, own, {
        position: atSplit ? position : null,
        firstInput: atSplit,
        moved: atSplit ? firstMoved : new Set(),
        listed: lastOfListing ? listed : [],
      });
      before = outputs;
      if (!lastOfListing) {
        stages.push(rest);
        return;
      }
      const rewrite = (expr: Expr) => this.rewrite(expr, reads);
      stages.push(
        listingStage(rest, {
          name: listing.name,
          column:
            listing.column.type === "column"
              ? this.rewriteColumn(listing.column, reads)
              : listing.column,
          filters: listing.filters.map(rewrite),
          limit: listing.limit,
        }),
      );
    });

    const traces = new Map<string, readonly Traced[]>();
    const last = resolved.stages.at(-1);
    for (const [index, output] of (last?.outputs ?? []).entries()) {
      traces.set(output.name, before[index] ?? []);
    }
    return { query: { ...doc, source, stages }, traces };
  }

  /** Where a combined question splits: the stage and join of the first that must be combined. */
  split(resolved: ResolvedQuery, own: string): { stage: number; join: number; first: boolean } {
    if (this.elsewhere(resolved.source, own)) return { stage: 0, join: 0, first: false };
    for (const stage of resolved.stages) {
      const join = stage.joins.findIndex((each) => this.elsewhere(each.source, own));
      if (join >= 0) return { stage: stage.index, join, first: true };
    }
    // Not combined; `question` is called only for combined questions.
    return { stage: resolved.stages.length, join: 0, first: true };
  }

  /** The rest of a combined saved question, planned once, and what its outputs are. */
  nested(id: string): ReadonlyMap<string, readonly Traced[]> {
    const known = this.#traces.get(id);
    if (known !== undefined) return known;
    const question = this.graph.questions.get(id);
    if (question?.resolved == null) return new Map();
    const { query, traces } = this.question(question.resolved, question.datasourceId);
    this.rests.set(id, query);
    this.#traces.set(id, traces);
    return traces;
  }

  /** The first input: everything before the split, with the filters of the split stage that may move. */
  firstInput(
    resolved: ResolvedQuery,
    own: string,
    splitStage: number,
    splitJoin: number,
    listed: readonly ScopeColumn[],
  ): { input: InputDraft; aliases: ReadonlySet<string>; moved: ReadonlySet<number> } {
    const doc = resolved.query;
    const stage = resolved.stages[splitStage];
    const docStage = doc.stages[splitStage] ?? {};
    const aliases = new Set((docStage.joins ?? []).slice(0, splitJoin).map((join) => join.alias));
    const ownColumn = (column: ScopeColumn) =>
      column.from.kind !== "join" || aliases.has(column.from.alias);

    // Under only inner and left joins from the split on, a filter of its
    // columns alone answers alike before them.
    const movedAt = new Set<number>();
    const moved: Expr[] = [];
    if (stage !== undefined) {
      const later = stage.joins.slice(splitJoin);
      const free = later.every((join) => join.strategy === "inner" || join.strategy === "left");
      stage.filters.forEach((filter, f) => {
        const docFilter = docStage.filters?.[f];
        if (docFilter === undefined || !free) return;
        const columns = filterColumns(filter);
        if (columns === undefined || columns.length === 0 || !columns.every(ownColumn)) return;
        if (!this.movable(filter, own)) return;
        movedAt.add(f);
        moved.push(docFilter);
      });
    }

    // Columns the rest reads of it, in the order of the stage's scope.
    const read = new Map<string, ColumnExpr>();
    if (stage !== undefined) {
      for (const column of columnsRead(stage, splitJoin, movedAt, listed)) {
        if (ownColumn(column)) read.set(column.outputName, column.ref);
      }
    }

    const fields = [...read.values()];
    const position =
      splitStage > 0 &&
      stage !== undefined &&
      !stage.grouped &&
      stage.orderBy.length === 0 &&
      resolved.stages[splitStage - 1]?.someRows === false
        ? unusedName("position", read.keys())
        : null;
    const inputStage: Stage = {
      ...(aliases.size > 0 ? { joins: (docStage.joins ?? []).slice(0, splitJoin) } : {}),
      ...(moved.length > 0 ? { filters: moved } : {}),
      fields: fields.length > 0 ? fields : firstVisible(stage),
    };
    const query: StructuredQuery = {
      type: "structured",
      version: doc.version,
      datasourceId: own,
      source: doc.source,
      stages: [...doc.stages.slice(0, splitStage), inputStage],
    };
    const input = this.add({
      datasourceId: own,
      query,
      name: relationName(resolved.source),
      position,
    });
    return { input, aliases, moved: movedAt };
  }

  /** Adds an input, or finds the same one added before. */
  add(draft: Omit<InputDraft, "id" | "uses" | "keys">): InputDraft {
    const key = JSON.stringify([draft.datasourceId, draft.query, draft.position]);
    const found = this.#byKey.get(key);
    if (found !== undefined) return found;
    const input: InputDraft = {
      ...draft,
      id: `${INPUT_PREFIX}${this.inputs.length + 1}`,
      uses: new Map(),
      keys: new Set(),
    };
    this.inputs.push(input);
    this.#byKey.set(key, input);
    return input;
  }

  /**
   * Whether a filter may run at an input of `datasourceId`: its engine runs
   * every function of it, and neither it nor the combining engine judges
   * the text the filter reads otherwise than the shared rules.
   */
  movable(filter: ResolvedExpr, datasourceId: string): boolean {
    const supports = this.options.supports?.(datasourceId);
    const departs = new Set([...this.options.departures(datasourceId), ...this.options.combining]);
    let movable = true;
    walkResolved(filter, (expr) => {
      if (expr.kind !== "call") return;
      if (supports !== undefined && !supports.has(expr.fn.name, expr.args[0]?.type)) {
        movable = false;
      }
      for (const departure of dependsOn(expr)) if (departs.has(departure)) movable = false;
    });
    return movable;
  }

  /**
   * A stage of the rest: the joins from `from` on read as inputs, the
   * filters that move into one taken out, every column of the first input
   * read by its name in the input's answer, and the outputs listed where
   * joins read only some columns.
   */
  restStage(
    stage: ResolvedStage,
    doc: Stage,
    from: number,
    reads: StageReads,
    own: string,
    at: {
      position: string | null;
      firstInput: boolean;
      moved: ReadonlySet<number>;
      /** Columns of a listing (`plan`) its inputs hand over beside what the stage reads. */
      listed: readonly ScopeColumn[];
    },
  ): { stage: Stage; outputs: (readonly Traced[])[] } {
    const joins: Join[] = [];
    const docJoins = doc.joins ?? [];
    const movedFilters = new Set<number>(at.moved);

    // Each join of the rest, an input of its own or a combined question read whole.
    stage.joins.forEach((join, j) => {
      if (j < from) return;
      const docJoin = docJoins[j];
      if (docJoin === undefined) return;
      const nestedId =
        join.source.type === "question" && this.questionCombined(join.source.questionId)
          ? join.source.questionId
          : undefined;
      if (nestedId !== undefined) {
        reads.joins.set(join.alias, { id: nestedId, traces: this.nested(nestedId) });
        joins.push({ ...docJoin, on: this.rewrite(docJoin.on, reads) });
        return;
      }
      const input = this.joinInput(stage, j, join, doc, own, movedFilters, at.listed);
      reads.joins.set(join.alias, { id: input.id });
      joins.push({
        ...docJoin,
        source: { type: "question", questionId: input.id },
        on: this.rewrite(docJoin.on, reads),
      });
    });

    const rewrite = (expr: Expr) => this.rewrite(expr, reads);
    const named = (part: NamedExpr): NamedExpr => ({ ...part, expr: rewrite(part.expr) });
    const filters = (doc.filters ?? [])
      .filter((_, f) => !movedFilters.has(f))
      .map((filter) => rewrite(filter));
    const orderBy: OrderBy[] = (doc.orderBy ?? []).map((order) =>
      order.by.type === "output" ? order : { ...order, by: rewrite(order.by) },
    );
    if (at.position !== null) {
      orderBy.push({ by: { type: "column", name: at.position }, direction: "asc" });
    }
    // An unsummarized stage lists its outputs where its joins read only some
    // columns, or its input's columns are named otherwise: so its answer is
    // the question's, column for column.
    const listed =
      !stage.grouped && (stage.joins.length > from || at.firstInput) && doc.fields === undefined;
    const column = (ref: ColumnExpr | CustomExpr): ColumnExpr | CustomExpr =>
      ref.type === "custom" ? ref : this.rewriteColumn(ref, reads);
    const fields: (ColumnExpr | CustomExpr)[] | undefined = listed
      ? stage.outputs.map((output): ColumnExpr | CustomExpr =>
          output.expr.kind === "column"
            ? column(output.expr.column.ref)
            : {
                type: "custom",
                name: output.expr.kind === "custom" ? output.expr.name : output.name,
              },
        )
      : doc.fields?.map(column);

    const rest: Stage = {
      ...(joins.length > 0 ? { joins } : {}),
      ...(doc.custom !== undefined ? { custom: doc.custom.map(named) } : {}),
      ...(filters.length > 0 ? { filters } : {}),
      ...(doc.breakouts !== undefined ? { breakouts: doc.breakouts.map(named) } : {}),
      ...(doc.aggregations !== undefined ? { aggregations: doc.aggregations.map(named) } : {}),
      ...(fields !== undefined ? { fields } : {}),
      ...(orderBy.length > 0 ? { orderBy } : {}),
      ...(doc.limit !== undefined ? { limit: doc.limit } : {}),
    };
    return { stage: rest, outputs: this.uses(stage, from, reads, movedFilters, at.listed) };
  }

  /** A join of the rest as an input: its table or question, the columns read, the filters that move. */
  joinInput(
    stage: ResolvedStage,
    j: number,
    join: ResolvedJoin,
    doc: Stage,
    own: string,
    moved: Set<number>,
    listed: readonly ScopeColumn[],
  ): InputDraft {
    const relation = join.source;
    const datasourceId =
      relation.type === "table" || relation.type === "question"
        ? (relation.datasource?.id ??
          (relation.type === "question"
            ? (this.graph.questions.get(relation.questionId)?.datasourceId ?? own)
            : own))
        : own;
    const docJoin = doc.joins?.[j];
    const source: StructuredQuery["source"] =
      docJoin?.source.type === "table"
        ? { type: "table", schema: docJoin.source.schema, table: docJoin.source.table }
        : docJoin?.source.type === "question"
          ? docJoin.source
          : { type: "table", schema: null, table: join.alias };
    const mine = (column: ScopeColumn) =>
      column.from.kind === "join" && column.from.alias === join.alias;

    // Under an inner or right join, with only inner or left joins after it,
    // a filter of its columns alone answers alike before the join.
    const after = stage.joins.slice(j + 1);
    const free =
      (join.strategy === "inner" || join.strategy === "right") &&
      after.every((each) => each.strategy === "inner" || each.strategy === "left");
    const filters: Expr[] = [];
    stage.filters.forEach((filter, f) => {
      const docFilter = doc.filters?.[f];
      if (!free || docFilter === undefined) return;
      const columns = filterColumns(filter);
      if (columns === undefined || columns.length === 0 || !columns.every(mine)) return;
      if (!this.movable(filter, datasourceId)) return;
      moved.add(f);
      filters.push(unjoined(docFilter, join.alias));
    });
    const read = new Map<string, ColumnExpr>();
    for (const column of columnsRead(stage, j, moved, listed)) {
      if (mine(column)) read.set(column.name, { type: "column", name: column.name });
    }
    const fields = [...read.values()];
    const query: StructuredQuery = {
      type: "structured",
      version: 1,
      datasourceId,
      source,
      stages: [
        {
          ...(filters.length > 0 ? { filters } : {}),
          fields:
            fields.length > 0
              ? fields
              : join.columns
                  .filter((column) => column.visibility !== "hidden")
                  .slice(0, 1)
                  .map((column): ColumnExpr => ({ type: "column", name: column.name })),
        },
      ],
    };
    return this.add({ datasourceId, query, name: relationName(relation), position: null });
  }

  /** An expression of the rest: the first input's columns named as its answer names them. */
  rewrite(expr: Expr, reads: StageReads): Expr {
    return mapExpr(expr, (node) =>
      node.type === "column" ? this.rewriteColumn(node, reads) : node,
    );
  }

  /**
   * A column of the rest: one the first input reads through a join or
   * foreign keys by its name in the input's answer, as the resolver names
   * it (`alias__name`, `key__name`); any other as it is.
   */
  rewriteColumn(node: ColumnExpr, reads: StageReads): ColumnExpr {
    const first = reads.first;
    if (first === undefined) return node;
    if (node.join !== undefined && first.aliases.has(node.join)) {
      return { type: "column", name: joinedName(node.join, node.name) };
    }
    if (node.via !== undefined) return { type: "column", name: joinedName(...node.via, node.name) };
    return node;
  }

  /**
   * Records how a stage of the rest uses the columns of its inputs, and
   * returns what each of its outputs is.
   */
  uses(
    stage: ResolvedStage,
    from: number,
    reads: StageReads,
    moved: ReadonlySet<number>,
    listed: readonly ScopeColumn[],
  ): (readonly Traced[])[] {
    const traceOf = (column: ScopeColumn): readonly Traced[] => {
      const fromKind = column.from;
      if (fromKind.kind === "join") {
        if (reads.first?.aliases.has(fromKind.alias)) {
          return [{ input: reads.first.id, column: column.outputName }];
        }
        const join = reads.joins.get(fromKind.alias);
        if (join === undefined) return [];
        if (join.traces !== undefined) return join.traces.get(column.name) ?? [];
        return [{ input: join.id, column: column.name }];
      }
      if (fromKind.kind === "via") {
        return reads.first ? [{ input: reads.first.id, column: column.outputName }] : [];
      }
      if (reads.first) return [{ input: reads.first.id, column: column.outputName }];
      if (reads.source) return reads.source.get(column.name) ?? [];
      if (reads.before && column.read.type === "position") {
        return reads.before[column.read.index] ?? [];
      }
      return [];
    };
    const mark = (traces: readonly Traced[], use: ColumnUse, key = false) => {
      for (const trace of traces) {
        const input = this.inputs.find((each) => each.id === trace.input);
        if (input === undefined) continue;
        if (key) input.keys.add(trace.column);
        const known = input.uses.get(trace.column) ?? "passed";
        if (RANK[use] >= RANK[known]) input.uses.set(trace.column, use);
      }
    };
    const visit = (expr: ResolvedExpr): void => {
      switch (expr.kind) {
        case "column":
          mark(traceOf(expr.column), "exact");
          return;
        case "call": {
          const columnUse = columnUseOf(expr);
          for (const arg of expr.args) {
            if (arg.kind === "column") mark(traceOf(arg.column), columnUse, !!expr.keyPair);
            else visit(arg);
          }
          return;
        }
        default:
          return;
      }
    };
    const top = (expr: ResolvedExpr, bare: ColumnUse) => {
      if (expr.kind === "column") mark(traceOf(expr.column), bare);
      else visit(expr);
    };

    stage.joins.forEach((join, j) => {
      if (j >= from) visit(join.on);
    });
    for (const custom of stage.custom) top(custom.expr, "exact");
    stage.filters.forEach((filter, f) => {
      if (!moved.has(f)) visit(filter);
    });
    for (const breakout of stage.breakouts) top(breakout.expr, "exact");
    for (const aggregation of stage.aggregations) visit(aggregation.expr);
    // A listing groups by its column.
    for (const column of listed) mark(traceOf(column), "exact");
    for (const order of stage.orderBy) {
      if (order.implied) continue;
      if (order.expr.kind === "output") continue;
      top(order.expr, "exact");
    }

    // What each output is: a column passed on, or one of its values (the least or greatest of it),
    // which an aggregate may give where a floored time is all it asks for.
    const outputs = stage.outputs.map((output): readonly Traced[] => {
      // An identity custom column can name another identity. It still
      // compares the original input and needs that column's proof.
      let expr = output.expr;
      while (expr.kind === "custom") expr = expr.definition;
      if (expr.kind === "column") return traceOf(expr.column);
      if (
        expr.kind === "call" &&
        expr.fn.kind === "aggregate" &&
        expr.fn.timeDetail === "microsecond" &&
        expr.args[0]?.kind === "column"
      ) {
        return traceOf(expr.args[0].column);
      }
      return [];
    });
    // A sort by an output (a summary's) reads its values in order.
    for (const order of stage.orderBy) {
      if (order.expr.kind === "output") mark(outputs[order.expr.index] ?? [], "exact");
      else if (order.implied && order.expr.kind === "column")
        mark(traceOf(order.expr.column), "exact");
    }
    return outputs;
  }
}

/**
 * The columns a stage reads from its scope at or after join `from`: in
 * join conditions, custom columns, the filters not in `moved`, groupings,
 * summaries, sorts, its outputs, and `listed`, each once, in the order of
 * the stage's scope.
 */
function columnsRead(
  stage: ResolvedStage,
  from: number,
  moved: ReadonlySet<number>,
  listed: readonly ScopeColumn[],
): ScopeColumn[] {
  const found = new Map<string, ScopeColumn>();
  for (const column of listed) found.set(column.outputName, column);
  const add = (expr: ResolvedExpr) =>
    walkResolved(expr, (node) => {
      if (node.kind === "column") found.set(node.column.outputName, node.column);
    });
  stage.joins.forEach((join, j) => {
    if (j >= from) add(join.on);
  });
  for (const custom of stage.custom) add(custom.expr);
  stage.filters.forEach((filter, f) => {
    if (!moved.has(f)) add(filter);
  });
  for (const breakout of stage.breakouts) add(breakout.expr);
  for (const aggregation of stage.aggregations) add(aggregation.expr);
  for (const order of stage.orderBy) add(order.expr);
  for (const output of stage.outputs) add(output.expr);
  const order = [...stage.inputColumns, ...stage.joins.flatMap((join) => join.columns)].map(
    (column) => column.outputName,
  );
  const rank = new Map(order.map((name, index) => [name, index]));
  return [...found.values()].sort(
    (a, b) =>
      (rank.get(a.outputName) ?? Number.MAX_SAFE_INTEGER) -
        (rank.get(b.outputName) ?? Number.MAX_SAFE_INTEGER) ||
      (a.outputName < b.outputName ? -1 : a.outputName > b.outputName ? 1 : 0),
  );
}

/** The first visible column of a stage's input, for an input the rest reads nothing of but its rows. */
function firstVisible(stage: ResolvedStage | undefined): ColumnExpr[] {
  const column = stage?.inputColumns.find((each) => each.visibility !== "hidden");
  return column === undefined ? [] : [column.ref];
}

/** Every column a filter reads; undefined where it reads a custom column, which stays in the rest. */
function filterColumns(filter: ResolvedExpr): ScopeColumn[] | undefined {
  const columns: ScopeColumn[] = [];
  let movable = true;
  walkResolved(filter, (node) => {
    if (node.kind === "column") columns.push(node.column);
    if (node.kind === "custom" || node.kind === "attribute" || node.kind === "invalid") {
      movable = false;
    }
  });
  return movable ? columns : undefined;
}

/** The shared rules for text a call's answer depends on: all of them where it reads text and does not say. */
function dependsOn(call: ResolvedCall): readonly TextDeparture[] {
  if (call.fn.textRules !== undefined) return call.fn.textRules(call);
  return call.args.some((arg) => arg.type === "string") ? TEXT_DEPARTURES : [];
}

/** A filter of a joined input as its own query reads it: its columns without the join. */
function unjoined(expr: Expr, alias: string): Expr {
  return mapExpr(expr, (node) =>
    node.type === "column" && node.join === alias ? { type: "column", name: node.name } : node,
  );
}

/** As people read a relation: a table's display name, or a saved question's name. */
function relationName(relation: ResolvedRelation): string {
  if (relation.type === "table") return relation.relation.displayName;
  if (relation.type === "question") return relation.name;
  return "";
}

/** `base`, or `base_2`, `base_3`, … where taken. */
function unusedName(base: string, taken: Iterable<string>): string {
  const names = new Set(taken);
  if (!names.has(base)) return base;
  for (let n = 2; ; n++) if (!names.has(`${base}_${n}`)) return `${base}_${n}`;
}
