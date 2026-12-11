import {
  type BaseType,
  baseTypeSchema,
  call,
  col,
  type DataLevel,
  type Expr,
  type FilterValue,
  type FilterValues,
  type Fingerprint,
  isNoviError,
  lit,
  NoviError,
  type Parameter,
  type ParameterTarget,
  type ParameterValues,
  type ResultSet,
  type Stage,
  type StructuredQuery,
  type TableAccess,
  typeFamily,
  valueAt,
} from "@novi/core";
import {
  type ListedFrom,
  listedFrom,
  type ParameterWiring,
  parameterFilter,
  type QuestionPlace,
  requiredMetadata,
} from "@novi/query";
import { and, eq, isNull } from "drizzle-orm";
import { dataAllows } from "../access/checker.ts";
import type { QuestionRow } from "../content/items.ts";
import { dashboardCards, fields, tables } from "../db/schema.ts";
import { inTurns, visibleDashboard } from "./operations.ts";
import { inTurn, type RunEnvironment, type RunSpec, runQuery } from "./run.ts";
import { resolveSources, type SourceGraph } from "./sources.ts";

/**
 * Value lists for filter widgets: a field's values while building
 * (`fieldValues`), and a dashboard filter's (`parameterValues`).
 *
 * - **A statement the engine can stop early.** The distinct values of one
 *   column, missing ones left out, narrowed by a search (a substring,
 *   ignoring case), in a step with a limit and no sort, which takes some
 *   rows: runs ask for one more than they keep, so they know whether there
 *   are more. A list that is complete is sorted afterwards on the server;
 *   one that is not (`truncated`) stays in the order found.
 * - **Their own limits.** At most `valuesMaxRows` values, within
 *   `valuesTimeoutMs` for the whole request, waiting for a place at the data
 *   source included. A list out of time is not an error: it is incomplete
 *   (`timedOut`), and the widget becomes a search box.
 * - **From the profile, when it holds the whole list.** A field whose
 *   fingerprint lists every value of the whole table (`complete`, see
 *   `profile.ts`) is answered from that list, searched on the server, with
 *   no run, for someone who sees every row of the table. Anyone a row
 *   policy limits gets a run, so their policy applies.
 * - **A dashboard filter** lists what it says it lists, and nothing else: its
 *   own list (`list`), nothing for a free-form input (no `values`), and for
 *   `targets` the columns it is wired to on the cards the person may see,
 *   each as a run of what the card already reads, with the
 *   other filters' current values applied through that card's wiring (its
 *   own value is left out). Filters wired to a later step of a card's
 *   question than the listed column do not narrow it. A filter wired to a
 *   SQL question's field filter lists that field's values; the other
 *   filters do not narrow those. A card that could not be listed while
 *   others were sets `someFailed`; cards the person may not see add nothing
 *   and say nothing.
 * - **A card over several data sources** lists from one input read alone at
 *   its source, never by running the combination (`listedFrom`): a column
 *   of the first input from the question cut to what that input reads,
 *   narrowed by the other filters wired to what it still reads; a column of
 *   a join of another data source from its table or saved question alone,
 *   which the other filters do not narrow; a column computed where data
 *   sources are combined, nothing. A run of a value list that would combine
 *   is refused (`planCombined`).
 */

/** How many values a widget is given when it does not ask for a number. */
const DEFAULT_VALUES = 100;

/** What one list came to. */
interface Listed {
  values: FilterValue[];
  /** Whether it holds every value: not cut at the limit, not stopped by time. */
  complete: boolean;
  timedOut: boolean;
}

const OUT_OF_TIME: Listed = { values: [], complete: false, timedOut: true };

/**
 * The time a request's value lists share. Past it, what still runs is
 * cancelled and its list is incomplete; waiting for a place at the data
 * source counts, so a busy source never holds a widget up longer.
 */
interface ListingTime {
  /** The request's environment, whose signal also fires when the time is up. */
  env: RunEnvironment;
  until: number;
  /** Whether the time is up (rather than the client gone). */
  over(): boolean;
}

function listingTime(env: RunEnvironment): ListingTime {
  const ms = env.services.pipeline.limits.valuesTimeoutMs;
  const until = Date.now() + ms;
  const timer = AbortSignal.timeout(ms);
  return {
    env: { ...env, signal: AbortSignal.any([env.signal, timer]) },
    until,
    over: () => !env.signal.aborted && (timer.aborted || Date.now() >= until),
  };
}

/** How many values to give: what the widget asked for, within the server's limit. */
function wantedOf(env: RunEnvironment, limit: number | undefined): number {
  return Math.max(1, Math.min(limit ?? DEFAULT_VALUES, env.services.pipeline.limits.valuesMaxRows));
}

/** The family a search matches as text in, or null for types a search does not narrow. */
function searchable(type: BaseType | null): "string" | "number" | null {
  const family = type === null ? "string" : typeFamily(type);
  return family === "string" || family === "number" ? family : null;
}

/**
 * The condition that a column's values hold `search` (a substring, ignoring
 * case), for types that can be searched; null otherwise.
 */
export function searchFilter(
  column: Expr,
  type: BaseType | null,
  search: string | null | undefined,
): Expr | null {
  if (search === undefined || search === null || search === "") return null;
  const family = searchable(type);
  if (family === "string") return call("contains", [column, lit(search)]);
  if (family === "number") return call("contains", [call("to-text", [column]), lit(search)]);
  return null;
}

/** The distinct values of one column of a table, without missing ones, narrowed by `searched`. */
export function distinctValuesQuery(
  datasourceId: string,
  table: { schema: string | null; name: string },
  column: Expr,
  searched: Expr | null,
): StructuredQuery {
  return {
    type: "structured",
    version: 1,
    datasourceId,
    source: { type: "table", schema: table.schema, table: table.name },
    stages: [
      {
        filters: [call("not-null", [column]), ...(searched ? [searched] : [])],
        breakouts: [{ name: "value", expr: column }],
      },
    ],
  };
}

/** The values in a result's first column, without missing ones, in the result's order. */
export function valuesOf(result: ResultSet): FilterValue[] {
  const data = result.data[0];
  if (data === undefined) return [];
  const out: FilterValue[] = [];
  for (let row = 0; row < result.rowCount; row++) {
    const value = valueAt(data, row);
    if (value !== null) out.push({ value });
  }
  return out;
}

/** Orders filter values: booleans, then numbers, then text, each in its own order. */
export function compareValues(a: FilterValue["value"], b: FilterValue["value"]): number {
  const rank = (value: FilterValue["value"]) =>
    typeof value === "boolean" ? 0 : typeof value === "number" ? 1 : 2;
  if (rank(a) !== rank(b)) return rank(a) - rank(b);
  if (typeof a === "string" && typeof b === "string") return a.localeCompare(b);
  return Number(a) - Number(b);
}

const typeOf = (baseType: string): BaseType | null => {
  const parsed = baseTypeSchema.safeParse(baseType);
  return parsed.success ? parsed.data : null;
};

/**
 * A field's values from its stored profile, when the profile holds every
 * value of the whole table and the person sees every row of it; null
 * otherwise. A search keeps what the statement's condition would.
 */
function fromProfile(
  fingerprint: Fingerprint | null,
  access: TableAccess,
  type: BaseType | null,
  search: string | undefined,
): Listed | null {
  if (access.rows !== "all" || fingerprint?.complete !== true) return null;
  if (fingerprint.values === undefined) return null;
  const needle = search?.toLowerCase() ?? "";
  const narrows = needle !== "" && searchable(type) !== null;
  const values = fingerprint.values.filter(
    (value) => !narrows || String(value).toLowerCase().includes(needle),
  );
  return { values: values.map((value) => ({ value })), complete: true, timedOut: false };
}

/**
 * A field named by its table and column, from its profile when that may
 * answer for the person at `needed`; null otherwise, and the list is run
 * (which decides, and refuses, as any run does).
 */
async function fromProfileOf(
  env: RunEnvironment,
  datasourceId: string,
  table: { schema: string | null; name: string },
  column: string,
  needed: DataLevel,
  search: string | undefined,
): Promise<Listed | null> {
  const [field] = await env.services.db
    .select({
      tableId: tables.id,
      schema: tables.schema,
      baseType: fields.baseType,
      fingerprint: fields.fingerprint,
    })
    .from(fields)
    .innerJoin(tables, eq(tables.id, fields.tableId))
    .where(
      and(
        eq(tables.datasourceId, datasourceId),
        table.schema === null ? isNull(tables.schema) : eq(tables.schema, table.schema),
        eq(tables.name, table.name),
        eq(tables.active, true),
        eq(fields.name, column),
        eq(fields.active, true),
      ),
    );
  if (!field) return null;
  const access = await env.scope.checker.tableAccess(datasourceId, {
    tableId: field.tableId,
    schema: field.schema,
  });
  if (!dataAllows(access.level, needed)) return null;
  return fromProfile(field.fingerprint, access, typeOf(field.baseType), search);
}

/**
 * Runs a list's query, whose last step lists the values: at most `wanted`
 * of them, any ones, within the listing's time. The step takes one more
 * than kept and no sort, so it takes some rows (`ResolvedStage.someRows`),
 * which the engine may stop at, and a list cut short is known to be.
 */
async function listByRunning(
  time: ListingTime,
  spec: Omit<RunSpec, "rowLimit" | "timeoutMs" | "source">,
  query: StructuredQuery,
  wanted: number,
): Promise<Listed> {
  if (time.over()) return OUT_OF_TIME;
  const last = query.stages.length - 1;
  const some: StructuredQuery = {
    ...query,
    stages: query.stages.map((stage, index) =>
      index === last ? { ...stage, limit: wanted + 1 } : stage,
    ),
  };
  try {
    const result = await runQuery(time.env, {
      ...spec,
      source: { type: "query", query: some },
      rowLimit: wanted,
      timeoutMs: Math.max(1, time.until - Date.now()),
    });
    return { values: valuesOf(result), complete: !result.truncated, timedOut: false };
  } catch (error) {
    if (time.over() || (isNoviError(error) && error.code === "query-timeout")) return OUT_OF_TIME;
    throw error;
  }
}

/**
 * One answer from several lists: each value once, sorted when every list
 * was complete and in the order found otherwise. When nothing could be
 * listed at all, the first failure is the answer.
 */
function answer(lists: readonly Listed[], failures: readonly unknown[], wanted: number) {
  if (lists.length === 0 && failures.length > 0) throw failures[0];
  const found = new Map<string, FilterValue>();
  for (const list of lists) {
    for (const value of list.values) {
      const key = JSON.stringify(value.value);
      if (!found.has(key)) found.set(key, value);
    }
  }
  const complete = lists.every((list) => list.complete);
  const values = [...found.values()];
  if (complete) values.sort((a, b) => compareValues(a.value, b.value));
  return {
    values: values.slice(0, wanted),
    truncated: !complete || values.length > wanted,
    timedOut: lists.some((list) => list.timedOut),
    someFailed: failures.length > 0,
  } satisfies FilterValues;
}

/**
 * A field's distinct values, for filter widgets while building: a run the
 * client composed (it chose the field), so it needs `query` on the field's
 * table, and the person's row policies apply.
 */
export async function fieldValues(
  env: RunEnvironment,
  fieldId: string,
  search: string | undefined,
  limit: number | undefined,
): Promise<FilterValues> {
  const [row] = await env.services.db
    .select({
      name: fields.name,
      baseType: fields.baseType,
      fingerprint: fields.fingerprint,
      tableId: tables.id,
      schema: tables.schema,
      table: tables.name,
      datasourceId: tables.datasourceId,
    })
    .from(fields)
    .innerJoin(tables, eq(tables.id, fields.tableId))
    .where(and(eq(fields.id, fieldId), eq(fields.active, true), eq(tables.active, true)));
  // A field of a source the person may not use answers as one that does not exist.
  if (!row || !(await env.scope.checker.hasAnyDataAccess(row.datasourceId))) {
    throw new NoviError("not-found", "There is no such field.");
  }
  // Decided before anything else, so a field of a table the person may not see says no more than this.
  const access = await env.scope.checker.tableAccess(row.datasourceId, {
    tableId: row.tableId,
    schema: row.schema,
  });
  if (!dataAllows(access.level, "query")) {
    throw new NoviError("forbidden", "You do not have access to this field's values.");
  }
  const type = typeOf(row.baseType);
  const wanted = wantedOf(env, limit);
  const listed =
    fromProfile(row.fingerprint, access, type, search) ??
    (await listByRunning(
      listingTime(env),
      { kind: "field-values", origin: "composed" },
      distinctValuesQuery(
        row.datasourceId,
        { schema: row.schema, name: row.table },
        col(row.name),
        searchFilter(col(row.name), type, search),
      ),
      wanted,
    ));
  return answer([listed], [], wanted);
}

/** The type a search of a filter's values matches them as. */
function searchedAs(parameter: Parameter): BaseType {
  return parameter.type === "text" ? "string" : parameter.type === "number" ? "float" : "boolean";
}

/**
 * A listing query (`listedFrom`, whose last step holds only joins, custom
 * columns, and filters) made to return the distinct values of `column`
 * in its last step, without missing ones.
 */
function valuesQuery(
  query: StructuredQuery,
  column: Extract<ParameterTarget, { type: "column" }>["column"],
  parameter: Parameter,
  search: string | undefined,
): StructuredQuery {
  const last = query.stages.at(-1) ?? {};
  const searched = searchFilter(column, searchedAs(parameter), search);
  const values: Stage = {
    ...last,
    filters: [...(last.filters ?? []), call("not-null", [column]), ...(searched ? [searched] : [])],
    breakouts: [{ name: "value", expr: column }],
  };
  return { ...query, stages: [...query.stages.slice(0, -1), values] };
}

/**
 * Where each saved question a card's question reads is (`QuestionPlace`),
 * with its data source, by id: what `listedFrom` needs of a question that
 * may read several data sources. Empty for one that names no other data
 * source and no saved question, and when what it reads cannot be
 * resolved: then its lists run as for one data source, and a run that
 * would combine is refused (`planCombined`).
 */
async function placesOf(env: RunEnvironment, question: QuestionRow): Promise<Places> {
  const query = question.query;
  if (query.type !== "structured") return new Map();
  const named = requiredMetadata(query);
  if (named.sources.length === 0 && named.questions.length === 0) return new Map();
  let graph: SourceGraph;
  try {
    graph = await resolveSources(env.scope, query, {
      rootQuestionId: question.id,
      rootScope: "all",
      resolve: () => ({}),
      trash: "read",
    });
  } catch (error) {
    if (isNoviError(error)) return new Map();
    throw error;
  }
  const places = new Map<string, { place: QuestionPlace; datasourceId: string }>();
  for (const [id, node] of graph.questions) {
    const datasourceId = node.row.query.datasourceId;
    const place: QuestionPlace = node.combined
      ? "combined"
      : datasourceId === query.datasourceId
        ? "own"
        : "other";
    places.set(id, { place, datasourceId });
  }
  return places;
}

type Places = ReadonlyMap<string, { place: QuestionPlace; datasourceId: string }>;

/** What listing one wire of one card needs. */
interface CardWire {
  dashboardId: string;
  question: QuestionRow;
  parameter: Parameter;
  target: ParameterTarget;
  /** The card's wiring of the other filters, and their values. */
  others: readonly ParameterWiring[];
  values: ParameterValues;
  search: string | undefined;
  wanted: number;
  /** Where each saved question the card's question reads is (`placesOf`). */
  places: Places;
}

/** One list to make: identical lists of several cards are made once. */
interface ListPlan {
  key: string;
  list(time: ListingTime): Promise<Listed>;
}

/** How one wire of a card is listed, or null when it lists nothing. */
function planList(env: RunEnvironment, wire: CardWire): ListPlan | null {
  const { question, parameter, target, search, wanted } = wire;
  const query = question.query;
  if (target.type === "tag") {
    if (query.type !== "native") return null;
    const tag = query.tags.find((candidate) => candidate.name === target.name);
    if (tag?.kind !== "field-filter" || tag.field === undefined) return null;
    const table = { schema: tag.field.schema, name: tag.field.table };
    const column = tag.field.column;
    const values = distinctValuesQuery(
      query.datasourceId,
      table,
      col(column),
      searchFilter(col(column), null, search),
    );
    return {
      key: JSON.stringify(values),
      list: async (time) =>
        (await fromProfileOf(env, query.datasourceId, table, column, "view", search)) ??
        listByRunning(
          time,
          { kind: "parameter-values", origin: "saved", dashboardId: wire.dashboardId },
          values,
          wanted,
        ),
    };
  }
  if (query.type !== "structured") return null;
  if (query.stages[target.stage] === undefined) {
    return {
      key: JSON.stringify([question.id, parameter.id, target.stage]),
      list: async () => {
        throw new NoviError(
          "invalid-query",
          `${parameter.name} is wired to a step the question does not have.`,
          { details: { parameterId: parameter.id } },
        );
      },
    };
  }
  const listed = listedFrom(query, target, (id) => wire.places.get(id)?.place ?? "own");
  // A column computed where data sources are combined lists nothing: a list never runs a combination.
  if (listed === null) return null;
  const spec = {
    kind: "parameter-values",
    origin: "saved",
    dashboardId: wire.dashboardId,
  } as const;
  if (listed.kind === "join") return planJoinList(env, wire, listed);

  // The other filters on the steps up to the listed column's that the
  // listing query still reads; later steps are cut off.
  const others = wire.others.filter(
    (other) =>
      other.target.type === "column" &&
      (other.target.stage < target.stage ||
        (other.target.stage === target.stage && listed.keeps(other.target.column))),
  );
  const applied = Object.fromEntries(
    others.flatMap((other) => {
      const value = wire.values[other.parameter.id];
      return value === undefined ? [] : [[other.parameter.id, value]];
    }),
  );
  const values = valuesQuery(listed.query, target.column, parameter, search);
  const first = listed.query.stages[0];
  // A plain column of the table, with nothing narrowing its rows: the field's profile may answer.
  const plain =
    target.stage === 0 &&
    query.source.type === "table" &&
    target.column.type === "column" &&
    target.column.join === undefined &&
    target.column.via === undefined &&
    (first?.filters ?? []).length === 0 &&
    (first?.joins ?? []).length === 0 &&
    others.every(
      (other) =>
        other.target.type === "column" &&
        parameterFilter(
          other.parameter,
          other.target.column,
          applied[other.parameter.id] ?? other.parameter.default,
        ) === null,
    );
  const source = query.source;
  const name = target.column.name;
  return {
    key: JSON.stringify([
      values,
      others.map((other) => [other.parameter.id, other.target]),
      applied,
    ]),
    list: async (time) =>
      (plain && source.type === "table"
        ? await fromProfileOf(
            env,
            query.datasourceId,
            { schema: source.schema, name: source.table },
            name,
            "view",
            search,
          )
        : null) ??
      listByRunning(time, { ...spec, wiring: others, values: applied }, values, wanted),
  };
}

/**
 * A column of a join of another data source, listed from its table or
 * saved question alone, at that data source; the other filters do not
 * narrow it.
 */
function planJoinList(
  env: RunEnvironment,
  wire: CardWire,
  listed: Extract<ListedFrom, { kind: "join" }>,
): ListPlan | null {
  const { parameter, search, wanted } = wire;
  const relation = listed.source;
  const datasourceId =
    relation.type === "table"
      ? relation.datasourceId
      : wire.places.get(relation.questionId)?.datasourceId;
  if (datasourceId === undefined) return null;
  const source: StructuredQuery["source"] =
    relation.type === "table"
      ? { type: "table", schema: relation.schema, table: relation.table }
      : relation;
  const query: StructuredQuery = {
    type: "structured",
    version: 1,
    datasourceId,
    source,
    stages: [{}],
  };
  const values = valuesQuery(query, listed.column, parameter, search);
  return {
    key: JSON.stringify(values),
    list: async (time) =>
      (source.type === "table"
        ? await fromProfileOf(
            env,
            datasourceId,
            { schema: source.schema, name: source.table },
            listed.column.name,
            "view",
            search,
          )
        : null) ??
      listByRunning(
        time,
        { kind: "parameter-values", origin: "saved", dashboardId: wire.dashboardId },
        values,
        wanted,
      ),
  };
}

/**
 * The values a saved dashboard's filter offers, as its `values` says: its
 * own list; nothing for a free-form input; or, for `targets`, the distinct
 * values of the columns it is wired to on the cards the person may see,
 * within the other filters' values (`others`, by parameter id). Each of
 * those is a run as saved of what the card already reads, so it needs what
 * seeing the card needs, and the person's row policies apply. What a filter
 * lists is what `parameterAsks` says it asks of its columns, so a wire
 * judged for a filter that lists nothing lists nothing.
 */
export async function parameterValues(
  env: RunEnvironment,
  dashboardId: string,
  parameterId: string,
  search: string | undefined,
  limit: number | undefined,
  others: ParameterValues = {},
): Promise<FilterValues> {
  // What to list is the request's own preparing: done in a turn of the person's, as a run's is.
  const planned = await inTurn(env, () =>
    planValues(env, dashboardId, parameterId, search, limit, others),
  );
  if (!("plans" in planned)) return planned;
  const time = listingTime(env);
  const lists: Listed[] = [];
  const failures: unknown[] = [];
  await inTurns(planned.plans, env.services.pipeline.limits.perUser, async (plan) => {
    try {
      lists.push(await plan.list(time));
    } catch (error) {
      if (env.signal.aborted) throw error;
      failures.push(error);
    }
  });
  return answer(lists, failures, planned.wanted);
}

/**
 * What `parameterValues` answers without running anything (a filter's own
 * list, or nothing), or the lists to run for it, each once.
 */
async function planValues(
  env: RunEnvironment,
  dashboardId: string,
  parameterId: string,
  search: string | undefined,
  limit: number | undefined,
  others: ParameterValues,
): Promise<FilterValues | { plans: ListPlan[]; wanted: number }> {
  const dashboard = await visibleDashboard(env, dashboardId);
  const parameters = new Map(dashboard.parameters.map((parameter) => [parameter.id, parameter]));
  const parameter = parameters.get(parameterId);
  if (!parameter) throw new NoviError("not-found", "This dashboard has no such filter.");
  const unknown = Object.keys(others).find((id) => !parameters.has(id));
  if (unknown !== undefined) {
    throw new NoviError("invalid-request", `This dashboard has no filter "${unknown}".`);
  }
  const wanted = wantedOf(env, limit);
  const nothing = { values: [], truncated: false, timedOut: false, someFailed: false };

  if (parameter.values?.source === "list") {
    const needle = search?.toLowerCase() ?? "";
    const matching = parameter.values.options.filter(
      (option) =>
        needle === "" ||
        String(option.value).toLowerCase().includes(needle) ||
        (option.label ?? "").toLowerCase().includes(needle),
    );
    return {
      ...nothing,
      values: matching
        .slice(0, wanted)
        .map((option) =>
          option.label === undefined
            ? { value: option.value }
            : { value: option.value, label: option.label },
        ),
      truncated: matching.length > wanted,
    };
  }
  if (parameter.values?.source !== "targets") return nothing;
  if (parameter.type === "date" || parameter.type === "date-range") return nothing;

  // Its own value does not narrow its choices.
  const values = Object.fromEntries(Object.entries(others).filter(([id]) => id !== parameterId));
  const cards = await env.services.db
    .select()
    .from(dashboardCards)
    .where(and(eq(dashboardCards.dashboardId, dashboardId), eq(dashboardCards.kind, "question")));
  const plans = new Map<string, ListPlan>();
  for (const card of cards) {
    if (card.questionId === null) continue;
    const wires = card.wiring.filter((wire) => wire.parameterId === parameterId);
    if (wires.length === 0) continue;
    const question = await env.scope.question(card.questionId);
    // A card the person may not see adds nothing and says nothing.
    if (!question || !(await env.scope.canViewQuestion(question))) continue;
    const wiring = card.wiring.flatMap((wire) => {
      const other = parameters.get(wire.parameterId);
      return other && other.id !== parameterId ? [{ parameter: other, target: wire.target }] : [];
    });
    const places = await placesOf(env, question);
    for (const wire of wires) {
      const plan = planList(env, {
        dashboardId,
        question,
        parameter,
        target: wire.target,
        others: wiring,
        values,
        search,
        wanted,
        places,
      });
      if (plan && !plans.has(plan.key)) plans.set(plan.key, plan);
    }
  }
  return { plans: [...plans.values()], wanted };
}
