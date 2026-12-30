import {
  type BaseType,
  baseTypeSchema,
  type CardWiring,
  call,
  col,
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
  type StructuredQuery,
  type TableAccess,
  typeFamily,
  valueAt,
} from "@novi/core";
import {
  choiceSource,
  type Listing,
  listsTargets,
  type ParameterWiring,
  parameterFilter,
  parameterValue,
} from "@novi/query";
import { and, eq, isNull } from "drizzle-orm";
import { dataAllows } from "../access/checker.ts";
import type { QuestionRow } from "../content/items.ts";
import { dashboardCards, fields, tables } from "../db/schema.ts";
import { givingWay } from "../services/give-way.ts";
import { inTurns, visibleDashboard } from "./operations.ts";
import {
  authorizeOnly,
  inTurn,
  type RunEnvironment,
  type RunSpec,
  runQuery,
  startingRun,
} from "./run.ts";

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
 * - **Only values a filter finds.** Bytes, which a result shows by their
 *   size, are not among them, in a column of text either (`choices`).
 * - **Their own limits.** At most `valuesMaxRows` values, within
 *   `valuesTimeoutMs` for the whole request, waiting for a place at the data
 *   source included. A list out of time is not an error: it is incomplete
 *   (`timedOut`), and the widget becomes a search box.
 * - **From the profile, when it holds the whole list.** A field whose
 *   fingerprint lists every value of the whole table (`complete`, see
 *   `profile.ts`) is answered from that list, searched on the server, with
 *   no run, for someone who sees every row of the table. Anyone a row
 *   policy limits gets a run, so their policy applies.
 * - **It says when it was read** (`readAt`) where the profile or a kept
 *   result answered. A request sent with `fresh` asks past both. A visitor
 *   of a public link is not told: their page has no Refresh.
 * - **A dashboard filter** lists what it says it lists, and nothing else: its
 *   own list (`list`), nothing for a free-form input (no `values`), and for
 *   `targets` the columns it is wired to on the cards the person may see.
 * - **A card is decided whole first.** Before any of its wires is read, its
 *   question is decided as running it as saved is (every data source, every
 *   table at any depth, a question in SQL anywhere in it). A card that would
 *   be refused adds no value, and is a list that could not be made.
 * - **Each wire lists the question cut at its column's step**: that step's
 *   rows, with its joins and filters, before it summarizes (`listingQuery`),
 *   as a run as saved, with the other filters' current values applied
 *   through that card's wiring (its own value is left out). Filters wired to
 *   a later step than the listed column do not narrow it. Where the cut
 *   reads several data sources it is combined as any run is, under the cap,
 *   reading the inputs the card's question reads (`plan`), which the cache
 *   answers once the card has run. A filter wired to a SQL question's field
 *   filter lists that field's values; the other filters do not narrow those.
 * - **A list that cannot be had** is not a part of one: a card that could not
 *   be listed while others were sets `someFailed`, one out of time lists
 *   nothing (`timedOut`), and when no card could be listed the first refusal
 *   is the answer. Cards the person may not see add nothing and say nothing.
 */

/** How many values a widget is given when it does not ask for a number. */
const DEFAULT_VALUES = 100;

/** What one list came to. */
interface Listed {
  values: FilterValue[];
  /** Whether it holds every value: not cut at the limit, not stopped by time. */
  complete: boolean;
  timedOut: boolean;
  /** When it was read, where it was kept from before; null for one read now. */
  readAt: string | null;
}

const OUT_OF_TIME: Listed = { values: [], complete: false, timedOut: true, readAt: null };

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
function searchFilter(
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

/**
 * The values in a result's first column, without missing ones, in the
 * result's order. What is shown for bytes is their size, no value of theirs.
 */
export function valuesOf(result: ResultSet): FilterValue[] {
  const data = result.data[0];
  if (data === undefined || result.columns[0]?.baseType === "binary") return [];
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
  return {
    values: values.map((value) => ({ value })),
    complete: true,
    timedOut: false,
    readAt: fingerprint.sampledAt,
  };
}

/**
 * A field named by its table and column, from its profile when the person
 * may see the table; null otherwise, and the list is run (which decides,
 * and refuses, as any run does).
 */
async function fromProfileOf(
  env: RunEnvironment,
  datasourceId: string,
  table: { schema: string | null; name: string },
  column: string,
  search: string | undefined,
): Promise<Listed | null> {
  if (env.scope.checker.link) return null;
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
  if (!dataAllows(access.level, "view")) return null;
  return fromProfile(field.fingerprint, access, typeOf(field.baseType), search);
}

/**
 * Runs a list's query, whose last step lists the values (or is made to, by
 * `spec.listing`): at most `wanted` of them, any ones, within the listing's
 * time. The step takes one more than kept and no sort, so it takes some
 * rows (`ResolvedStage.someRows`), which the engine may stop at, and a list
 * cut short is known to be.
 */
async function listByRunning(
  time: ListingTime,
  spec: Omit<RunSpec, "rowLimit" | "timeoutMs" | "source" | "choices">,
  query: StructuredQuery,
  wanted: number,
): Promise<Listed> {
  if (time.over()) return OUT_OF_TIME;
  const last = query.stages.length - 1;
  const some: StructuredQuery = spec.listing
    ? query
    : {
        ...query,
        stages: query.stages.map((stage, index) =>
          index === last ? { ...stage, limit: wanted + 1 } : stage,
        ),
      };
  try {
    const result = await runQuery(time.env, {
      ...spec,
      source: { type: "query", query: some },
      choices: true,
      rowLimit: wanted,
      timeoutMs: Math.max(1, time.until - Date.now()),
    });
    return {
      values: valuesOf(result),
      complete: !result.truncated,
      timedOut: false,
      readAt: result.fromCache && !time.env.scope.checker.link ? result.computedAt : null,
    };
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
  // Instants in one form (`toISOString`), whose order as text is their order in time.
  const [readAt] = lists.flatMap((list) => list.readAt ?? []).sort();
  return {
    values: values.slice(0, wanted),
    truncated: !complete || values.length > wanted,
    timedOut: lists.some((list) => list.timedOut),
    someFailed: failures.length > 0,
    ...(readAt === undefined ? {} : { readAt }),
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
  fresh = false,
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
    (fresh ? null : fromProfile(row.fingerprint, access, type, search)) ??
    (await listByRunning(
      listingTime(env),
      { kind: "field-values", origin: "composed", fresh },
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

/** What listing one wire of one card needs. */
interface CardWire {
  dashboardId: string | undefined;
  question: QuestionRow;
  parameter: Parameter;
  target: ParameterTarget;
  /** The card's wiring of the other filters, and their values. */
  others: readonly ParameterWiring[];
  values: ParameterValues;
  search: string | undefined;
  wanted: number;
  /** Whether to ask past the profile and what was kept. */
  fresh: boolean;
}

/** One list to make: identical lists of several cards are made once. */
interface ListPlan {
  key: string;
  list(time: ListingTime): Promise<Listed>;
}

/** How one wire of a card is listed, or null when it lists nothing. */
function planList(env: RunEnvironment, wire: CardWire): ListPlan | null {
  const { question, parameter, search, wanted, fresh } = wire;
  const choice = choiceSource(question.query, wire.target);
  if (!choice) return null;
  if (choice.type === "field") {
    const { schema, table: name, column, datasourceId } = choice.field;
    const table = { schema, name };
    const values = distinctValuesQuery(
      datasourceId,
      table,
      col(column),
      searchFilter(col(column), null, search),
    );
    return {
      key: JSON.stringify(values),
      list: async (time) =>
        (fresh ? null : await fromProfileOf(env, datasourceId, table, column, search)) ??
        listByRunning(
          time,
          { kind: "parameter-values", origin: "saved", dashboardId: wire.dashboardId, fresh },
          values,
          wanted,
        ),
    };
  }
  const { query, target } = choice;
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
  // The question up to the listed column's step, whose rows are listed.
  const cut: StructuredQuery = { ...query, stages: query.stages.slice(0, target.stage + 1) };
  const searched = searchFilter(target.column, searchedAs(parameter), search);
  const listing: Listing = {
    name: "value",
    column: target.column,
    filters: [call("not-null", [target.column]), ...(searched ? [searched] : [])],
    limit: wanted + 1,
  };
  // The other filters on the steps up to the listed column's; later steps are cut off.
  const others = wire.others.filter(
    (other) => other.target.type === "column" && other.target.stage <= target.stage,
  );
  const applied = Object.fromEntries(
    others.flatMap((other) => {
      const value = wire.values[other.parameter.id];
      return value === undefined ? [] : [[other.parameter.id, value]];
    }),
  );
  const first = cut.stages[0];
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
          parameterValue(other.parameter, applied),
        ) === null,
    );
  const source = query.source;
  const name = target.column.name;
  return {
    key: JSON.stringify([
      cut,
      listing,
      others.map((other) => [other.parameter.id, other.target]),
      applied,
    ]),
    list: async (time) =>
      (plain && !fresh && source.type === "table"
        ? await fromProfileOf(
            env,
            query.datasourceId,
            { schema: source.schema, name: source.table },
            name,
            search,
          )
        : null) ??
      listByRunning(
        time,
        {
          kind: "parameter-values",
          origin: "saved",
          dashboardId: wire.dashboardId,
          wiring: others,
          values: applied,
          listing,
          fresh,
        },
        cut,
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
  copy?: PublishedFilters,
  fresh = false,
): Promise<FilterValues> {
  // What to list is the request's own preparing: done in a turn of the person's, as a run's is.
  env = startingRun(env);
  const planned = await inTurn(env, () =>
    planValues(env, dashboardId, parameterId, search, limit, others, fresh, copy),
  );
  if (!("plans" in planned)) return planned;
  const time = listingTime(env);
  const lists: Listed[] = [];
  const failures: unknown[] = [...planned.refused];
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

/** Only the wires and parameters of the confirmed copy may supply a public list. */
interface PublishedFilters {
  standalone: boolean;
  parameters: Parameter[];
  cards: { questionId: string; wiring: CardWiring[] }[];
}

/**
 * What `parameterValues` answers without running anything (a filter's own
 * list, or nothing), or the lists to run for it, each once, and the
 * refusals of the cards that may not be run.
 */
async function planValues(
  env: RunEnvironment,
  dashboardId: string,
  parameterId: string,
  search: string | undefined,
  limit: number | undefined,
  others: ParameterValues,
  fresh: boolean,
  copy?: PublishedFilters,
): Promise<FilterValues | { plans: ListPlan[]; refused: unknown[]; wanted: number }> {
  const dashboard = copy ?? (await visibleDashboard(env, dashboardId));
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
  if (!listsTargets(parameter)) return nothing;

  // Its own value does not narrow its choices.
  const values = Object.fromEntries(Object.entries(others).filter(([id]) => id !== parameterId));
  const cards =
    copy?.cards ??
    (await env.services.db
      .select()
      .from(dashboardCards)
      .where(
        and(eq(dashboardCards.dashboardId, dashboardId), eq(dashboardCards.kind, "question")),
      ));
  const plans = new Map<string, ListPlan>();
  const refused: unknown[] = [];
  const wiresOf = (card: (typeof cards)[number]) =>
    card.wiring.filter((wire) => wire.parameterId === parameterId);
  // A visitor's filter runs the questions of its publication. What it takes from these as they
  // are now is what a run has learned of their columns (`PublishedScope`).
  await env.scope.loadQuestions(
    cards.flatMap((card) => (card.questionId && wiresOf(card).length > 0 ? card.questionId : [])),
  );
  const giveWay = givingWay();
  for (const card of cards) {
    // With the questions read, little of it waits for the database.
    await giveWay();
    if (card.questionId === null) continue;
    const wires = wiresOf(card);
    if (wires.length === 0) continue;
    const question = await env.scope.question(card.questionId);
    // A card the person may not see adds nothing and says nothing.
    if (!question || !(await env.scope.canViewQuestion(question))) continue;
    // Decided whole, as running it as saved is, before any wire of it is read.
    try {
      await authorizeOnly(env, {
        kind: "card",
        origin: "saved",
        source: { type: "question", questionId: question.id },
        dashboardId: copy?.standalone ? undefined : dashboardId,
      });
    } catch (error) {
      if (env.signal.aborted) throw error;
      refused.push(error);
      continue;
    }
    const wiring = card.wiring.flatMap((wire) => {
      const other = parameters.get(wire.parameterId);
      return other && other.id !== parameterId ? [{ parameter: other, target: wire.target }] : [];
    });
    for (const wire of wires) {
      const plan = planList(env, {
        dashboardId: copy?.standalone ? undefined : dashboardId,
        question,
        parameter,
        target: wire.target,
        others: wiring,
        values,
        search,
        wanted,
        fresh,
      });
      if (plan && !plans.has(plan.key)) plans.set(plan.key, plan);
    }
  }
  return { plans: [...plans.values()], refused, wanted };
}
