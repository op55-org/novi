import {
  type BaseType,
  baseTypeSchema,
  call,
  col,
  type Expr,
  type FilterValue,
  type FilterValues,
  type Json,
  lit,
  NoviError,
  newId,
  type Parameter,
  type ParameterTarget,
  type ParameterValues,
  type Query,
  type ResultSet,
  type Stage,
  type StructuredQuery,
  typeFamily,
  valueAt,
} from "@novi/core";
import type { ParameterWiring } from "@novi/query";
import type { SqlParam } from "@novi/sql";
import { and, eq, inArray } from "drizzle-orm";
import { contentAllows, dataAllows } from "../access/checker.ts";
import { dashboardCards, dashboards, fields, tables } from "../db/schema.ts";
import { compileOnly, type RunEnvironment, type RunSpec, runHeld, runQuery } from "./run.ts";
import { errorEvent, type RunStream } from "./stream.ts";

/**
 * The operations that run queries, each with its own rules, all through
 * `runQuery`:
 *
 * | Operation | Runs | As |
 * | --- | --- | --- |
 * | `runQuestion` | A saved question by id, with values for its own tags | saved |
 * | `runDashboard` | Cards' questions with the dashboard's filters through each card's wiring | saved |
 * | `runAdHoc` | A query the client sent | composed |
 * | `statementOf` | Nothing: the SQL a structured query compiles to | composed, and `native` |
 * | `fieldValues` | A field's distinct values | composed |
 * | `parameterValues` | A dashboard filter's values, from the columns it is wired to | saved |
 */

/** Default and largest number of values a filter widget is given. */
const DEFAULT_VALUES = 100;

/** How a run should read: `fresh` skips the cache (Refresh, auto-refresh). */
export interface RunChoices {
  fresh?: boolean | undefined;
}

/**
 * Runs one query and writes it to the stream: `started`, then the result
 * (whole or in pieces) or `error`. The result's memory is held until it has
 * been written. The stream is told what the run is doing, for heartbeats.
 */
async function runOne(
  env: RunEnvironment,
  stream: RunStream,
  spec: Omit<RunSpec, "runId">,
  key?: string,
): Promise<void> {
  const runId = newId(env.services.clock.now().getTime());
  const slot = key ?? "";
  await stream.emit(
    key === undefined ? { type: "started", runId } : { type: "started", runId, key },
  );
  stream.state(slot, "running");
  try {
    const held = await runHeld(
      { ...env, progress: (state) => stream.state(slot, state) },
      { ...spec, runId },
    );
    try {
      stream.state(slot, null);
      await stream.result(held.result, key);
    } finally {
      held.release();
    }
  } catch (error) {
    stream.state(slot, null);
    await stream.emit(errorEvent(error, key));
  }
}

/** Runs a saved question as saved; streams `started`, then `result` or `error`. */
export async function runQuestion(
  env: RunEnvironment,
  stream: RunStream,
  questionId: string,
  values: ParameterValues,
  choices: RunChoices = {},
): Promise<void> {
  await runOne(env, stream, {
    kind: "question",
    origin: "saved",
    source: { type: "question", questionId },
    values,
    fresh: choices.fresh,
  });
}

/** Runs a query the client composed; streams `started`, then `result` or `error`. */
export async function runAdHoc(
  env: RunEnvironment,
  stream: RunStream,
  query: Query,
  values: ParameterValues,
  choices: RunChoices = {},
): Promise<void> {
  await runOne(env, stream, {
    kind: "ad-hoc",
    origin: "composed",
    source: { type: "query", query },
    values,
    fresh: choices.fresh,
  });
}

/** A dashboard the subject may see, or the refusal. */
async function visibleDashboard(env: RunEnvironment, id: string) {
  const [dashboard] = await env.services.db.select().from(dashboards).where(eq(dashboards.id, id));
  if (!dashboard) throw new NoviError("not-found", "There is no such dashboard.");
  const level = await env.scope.checker.collectionLevel(dashboard.collectionId);
  if (!contentAllows(level, "view")) {
    throw new NoviError("forbidden", "You do not have access to this dashboard.");
  }
  return dashboard;
}

/**
 * Runs dashboard cards in one stream: each card's events carry its id as
 * `key`, results come in the order they finish, and the stream ends with
 * `done`. Each card is judged as its question; one the person may not see
 * fails alone with `forbidden`, saying nothing of the question. Identical
 * statements running at once execute once. Filter values are by parameter
 * id; one the dashboard does not have refuses the whole run.
 */
export async function runDashboard(
  env: RunEnvironment,
  stream: RunStream,
  dashboardId: string,
  cardIds: readonly string[],
  values: ParameterValues,
  choices: RunChoices = {},
): Promise<void> {
  try {
    await runCards(env, stream, dashboardId, cardIds, values, choices);
  } catch (error) {
    // A refusal of the whole dashboard has no card's key.
    await stream.emit(errorEvent(error));
  }
  await stream.emit({ type: "done" });
}

async function runCards(
  env: RunEnvironment,
  stream: RunStream,
  dashboardId: string,
  cardIds: readonly string[],
  values: ParameterValues,
  choices: RunChoices,
): Promise<void> {
  const dashboard = await visibleDashboard(env, dashboardId);
  const parameters = new Map(dashboard.parameters.map((parameter) => [parameter.id, parameter]));
  const unknown = Object.keys(values).find((id) => !parameters.has(id));
  if (unknown !== undefined) {
    throw new NoviError("invalid-request", `This dashboard has no filter "${unknown}".`);
  }
  const wanted = [...new Set(cardIds)];
  const cards = await env.services.db
    .select()
    .from(dashboardCards)
    .where(and(eq(dashboardCards.dashboardId, dashboardId), inArray(dashboardCards.id, wanted)));
  const byId = new Map(cards.map((card) => [card.id, card]));

  const runCard = async (cardId: string) => {
    if (env.signal.aborted) return;
    const card = byId.get(cardId);
    if (card?.kind !== "question" || card.questionId === null) {
      await stream.emit(
        errorEvent(
          new NoviError("not-found", "There is no such question card on this dashboard."),
          cardId,
        ),
      );
      return;
    }
    const wiring: ParameterWiring[] = card.wiring.flatMap((wire) => {
      const parameter = parameters.get(wire.parameterId);
      return parameter ? [{ parameter, target: wire.target }] : [];
    });
    await runOne(
      env,
      stream,
      {
        kind: "card",
        origin: "saved",
        source: { type: "question", questionId: card.questionId },
        dashboardId,
        wiring,
        values,
        fresh: choices.fresh,
      },
      cardId,
    );
  };

  // A dashboard runs no more of its cards at once than its viewer may run
  // queries, so it holds at most that many results that are not yet written.
  await inTurns(wanted, env.services.pipeline.limits.perUser, runCard);
}

/** Calls `work` for each item, at most `width` at a time. */
async function inTurns<T>(items: readonly T[], width: number, work: (item: T) => Promise<void>) {
  let next = 0;
  const lane = async () => {
    while (next < items.length) {
      const item = items[next++] as T;
      await work(item);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(width, items.length)) }, lane));
}

/** The statement a structured query the client composed compiles to. Needs `native` on its source. */
export function statementOf(
  env: RunEnvironment,
  query: StructuredQuery,
): Promise<{ text: string; params: SqlParam[] }> {
  return compileOnly(env, { kind: "ad-hoc", origin: "composed", source: { type: "query", query } });
}

// ---------------------------------------------------------------------------
// Values for filter widgets
// ---------------------------------------------------------------------------

/** The condition that a column's values hold `search`, for types that can be searched; null otherwise. */
function searchFilter(
  column: Expr,
  type: BaseType | null,
  search: string | undefined,
): Expr | null {
  if (search === undefined || search === "") return null;
  const family = type === null ? "string" : typeFamily(type);
  if (family === "string") return call("contains", [column, lit(search)]);
  if (family === "number") return call("contains", [call("to-text", [column]), lit(search)]);
  return null;
}

/** The values in a result's first column, without missing ones. */
function valuesOf(result: ResultSet): FilterValue[] {
  const data = result.data[0];
  if (data === undefined) return [];
  const out: FilterValue[] = [];
  for (let row = 0; row < result.rowCount; row++) {
    const value = valueAt(data, row);
    if (value !== null) out.push({ value });
  }
  return out;
}

/**
 * A field's distinct values, for filter widgets while building: a run the
 * client composed (it chose the field), so it needs `query` on the field's
 * table, and the person's row policies apply. Values are sorted and
 * missing ones left out.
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
      tableId: tables.id,
      schema: tables.schema,
      table: tables.name,
      datasourceId: tables.datasourceId,
    })
    .from(fields)
    .innerJoin(tables, eq(tables.id, fields.tableId))
    .where(and(eq(fields.id, fieldId), eq(fields.active, true), eq(tables.active, true)));
  if (!row) throw new NoviError("not-found", "There is no such field.");
  // Decided before the run, so a field of a table the person may not see says no more than this.
  const access = await env.scope.checker.tableAccess(row.datasourceId, {
    tableId: row.tableId,
    schema: row.schema,
  });
  if (!dataAllows(access.level, "query")) {
    throw new NoviError("forbidden", "You do not have access to this field's values.");
  }
  const column = col(row.name);
  const parsed = baseTypeSchema.safeParse(row.baseType);
  const searched = searchFilter(column, parsed.success ? parsed.data : null, search);
  const query: StructuredQuery = {
    type: "structured",
    version: 1,
    datasourceId: row.datasourceId,
    source: { type: "table", schema: row.schema, table: row.table },
    stages: [
      {
        filters: [call("not-null", [column]), ...(searched ? [searched] : [])],
        breakouts: [{ name: "value", expr: column }],
      },
    ],
  };
  const wanted = Math.min(limit ?? DEFAULT_VALUES, 1000);
  const result = await runQuery(env, {
    kind: "field-values",
    origin: "composed",
    source: { type: "query", query },
    rowLimit: wanted,
  });
  return { values: valuesOf(result), truncated: result.truncated };
}

/** A question's query cut at a filter's target, returning the distinct values of the target column. */
function valuesQuery(
  query: StructuredQuery,
  target: Extract<ParameterTarget, { type: "column" }>,
  parameter: Parameter,
  search: string | undefined,
): StructuredQuery | null {
  const stage = query.stages[target.stage];
  if (!stage) return null;
  const type: BaseType | null =
    parameter.type === "text" ? "string" : parameter.type === "number" ? "float" : "boolean";
  const searched = searchFilter(target.column, parameter.type === "boolean" ? null : type, search);
  const values: Stage = {
    filters: [
      ...(stage.filters ?? []),
      call("not-null", [target.column]),
      ...(searched && parameter.type !== "boolean" ? [searched] : []),
    ],
    breakouts: [{ name: "value", expr: target.column }],
  };
  if (stage.joins) values.joins = stage.joins;
  if (stage.custom) values.custom = stage.custom;
  return { ...query, stages: [...query.stages.slice(0, target.stage), values] };
}

/** Orders filter values: booleans, then numbers, then text, each in its own order. */
function compareValues(a: FilterValue["value"], b: FilterValue["value"]): number {
  const rank = (value: FilterValue["value"]) =>
    typeof value === "boolean" ? 0 : typeof value === "number" ? 1 : 2;
  if (rank(a) !== rank(b)) return rank(a) - rank(b);
  if (typeof a === "string" && typeof b === "string") return a.localeCompare(b);
  return Number(a) - Number(b);
}

/**
 * The values a saved dashboard's filter offers: its own list, or the
 * distinct values of the columns it is wired to, on the cards the person may
 * see. Each is a run as saved of what the card already reads, so it needs
 * what seeing the card needs, and the person's row policies apply. Cards
 * they may not see add nothing.
 */
export async function parameterValues(
  env: RunEnvironment,
  dashboardId: string,
  parameterId: string,
  search: string | undefined,
  limit: number | undefined,
): Promise<FilterValues> {
  const dashboard = await visibleDashboard(env, dashboardId);
  const parameter = dashboard.parameters.find((candidate) => candidate.id === parameterId);
  if (!parameter) throw new NoviError("not-found", "This dashboard has no such filter.");
  const wanted = Math.min(limit ?? DEFAULT_VALUES, 1000);
  const needle = search?.toLowerCase() ?? "";

  if (parameter.values?.source === "list") {
    const matching = parameter.values.options.filter(
      (option) =>
        needle === "" ||
        String(option.value).toLowerCase().includes(needle) ||
        (option.label ?? "").toLowerCase().includes(needle),
    );
    return {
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
  if (parameter.type === "date" || parameter.type === "date-range")
    return { values: [], truncated: false };

  const cards = await env.services.db
    .select()
    .from(dashboardCards)
    .where(and(eq(dashboardCards.dashboardId, dashboardId), eq(dashboardCards.kind, "question")));
  const seen = new Set<string>();
  const found = new Map<string, FilterValue>();
  let truncated = false;
  const failures: unknown[] = [];
  for (const card of cards) {
    if (card.questionId === null) continue;
    for (const wire of card.wiring) {
      if (wire.parameterId !== parameterId || wire.target.type !== "column") continue;
      const key = JSON.stringify([card.questionId, wire.target] as Json);
      if (seen.has(key)) continue;
      seen.add(key);
      const question = await env.scope.question(card.questionId);
      if (!question || !(await env.scope.canViewQuestion(question))) continue;
      if (question.query.type !== "structured") continue;
      const query = valuesQuery(question.query, wire.target, parameter, search);
      if (!query) continue;
      try {
        const result = await runQuery(env, {
          kind: "parameter-values",
          origin: "saved",
          source: { type: "query", query },
          dashboardId,
          rowLimit: wanted,
        });
        truncated ||= result.truncated;
        for (const value of valuesOf(result)) found.set(JSON.stringify(value.value), value);
      } catch (error) {
        // A card the person may not see the data of adds nothing; other failures are reported.
        if (!(error instanceof NoviError && error.code === "forbidden")) failures.push(error);
      }
    }
  }
  if (found.size === 0 && failures.length > 0) throw failures[0];
  const values = [...found.values()].sort((a, b) => compareValues(a.value, b.value));
  return { values: values.slice(0, wanted), truncated: truncated || values.length > wanted };
}
