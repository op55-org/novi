import {
  type Collected,
  type CombiningDatabase,
  collect,
  type Driver,
  type DriverValue,
  holdRows,
  type Kept,
  type KeptColumn,
  keptInstant,
  type LoadedColumn,
  type RunEnd,
  type RunHandle,
  type RunRoom,
} from "@novi/connectors";
import {
  type CombinedInputSize,
  combinedTooLargeMessage,
  isNoviError,
  type Json,
  metadataFrom,
  NoviError,
  newId,
  type QueryColumn,
  type QuestionInfo,
  type RunState,
  SQL_LANGUAGE,
  type StructuredQuery,
} from "@novi/core";
import {
  listingQuery,
  loadedColumns,
  MAX_INPUTS,
  outputColumns,
  type PlannedInput,
  type PlanQuestion,
  plan,
  type QueryPlan,
  type ResolvedQuery,
  type ResolveOptions,
  resolve,
  rowsOf,
  tooManyInputs,
  transferChecks,
  withBinsTaken,
} from "@novi/query";
import { compile, type Dialect, type InputColumn, type NestedQuestion } from "@novi/sql";
import { eq } from "drizzle-orm";
import { engineWarning } from "../datasources/engine-hosts.ts";
import { dataSources } from "../db/schema.ts";
import type { CombiningEngine } from "../engines.ts";
import type { Services } from "../services.ts";
import type { CachedResult } from "./cache.ts";
import { type Executed, type ExecutionControl, OwnRefusal, TurnClock } from "./executions.ts";
import type { MemoryHold } from "./memory.ts";
import { type QuestionColumns, readKey } from "./metadata.ts";
import { together } from "./progress.ts";
import { SEVERAL_SOURCES_READS_ON } from "./readings.ts";
import { type Attempt, readied, WaitBudget, withRoom } from "./room.ts";
import {
  type CompiledStatement,
  checkWork,
  execute,
  lookUpCache,
  need,
  own,
  personOf,
  preparingTurn,
  publicError,
  type RunContext,
  type RunDatasource,
  resultRoomCap,
  statementKey,
  waitingForTurn,
} from "./run.ts";
import { DEFAULT_STATEMENT_LIMIT } from "./shares.ts";
import { asSource, graphColumns } from "./sources.ts";
import type { Turn } from "./turns.ts";

/**
 * Running a question over several data sources (`docs/architecture.md`,
 * "Questions over several data sources"). The query library plans it into
 * inputs, each an ordinary query of one data source, and the rest, which
 * reads them. Each input runs as a run of its own at its source, as the
 * person: through the cache, shared executions, claims across servers, and
 * the run gate, with its own row policies. The rest runs in the engine
 * that combines (`EngineDefinition.combines`), over what the inputs handed
 * over, kept exactly (`keep` in the connectors).
 *
 * | Phase | For a combined question |
 * | --- | --- |
 * | plan | Plans it once relative times are resolved, and finds each input's data source, driver, and dialect |
 * | compile | Each input in its source's dialect, with its row policies, asking for one row more than the cap allows it; the rest in the combining engine's, for the types its inputs will most likely load as (for checks, hooks, and "View the SQL") |
 * | cache | Keys the run by its inputs' keys and the rest. The answer is not kept; its inputs are, by their sources' rules |
 * | execute | Runs the inputs, at most as many at once as the person may run, counting their values against the cap as rows arrive; then, holding no place at a source or at the person's limit, takes a place to combine, loads the inputs, compiles the rest for the types loaded, and runs it |
 * | record | One record of the run, and one of each input with its own numbers (`query_execution_inputs`) |
 */

/** One input of a combined question, ready to run at its source. */
export interface InputRun {
  planned: PlannedInput;
  /** Its place among the inputs, from 1: it is loaded as `i<index>`. */
  index: number;
  /** As people read it: its table's or saved question's name. */
  name: string;
  /** Its data source's name. */
  sourceName: string;
  /** Whether its data source is the question's own. */
  own: boolean;
  datasource: RunDatasource;
  driver: Driver;
  dialect: Dialect;
  zones: NonNullable<RunContext["zones"]>;
  /** Its statement once compiled; `maxRows` is the most rows it may hand over (⌊cap ÷ `width`⌋). */
  statement: CompiledStatement | null;
  /** Its columns as the rest reads them, its position last where the rest keeps its order. */
  columns: QueryColumn[];
  /** The values a row counts as: its columns, and its position. */
  width: number;
}

/** A combined question, planned (`RunContext.combined`). */
export interface CombinedRun {
  plan: Extract<QueryPlan, { kind: "combined" }>;
  /** The question as resolved to plan it: the answer's columns are its. */
  root: ResolvedQuery;
  inputs: InputRun[];
  combining: CombiningEngine;
}

/** What makes a run an input of another (`RunContext.input`). */
export interface InputReading {
  /** The run it is an input of. */
  parent: RunContext;
  /** Its place among the parent's inputs, from 1. */
  position: number;
  /** Told of each batch's rows before they are kept; false once the parent's inputs together passed the cap. */
  take(rows: number): boolean;
  /** How long it took, from its start to its end; null while it runs. */
  durationMs: number | null;
  /** Stops its question's time while it waits for a turn (`QuestionClock.pause`). */
  pause(): () => void;
}

/**
 * A question's time, as its inputs see it. It does not run while any of
 * them, or its combining step, waits for a turn: the question's deadline
 * moves past each such wait, as an input's own does past its own.
 */
interface QuestionClock {
  /** Stops the question's time until the returned function is called (once); stops nest. */
  pause(): () => void;
  /** When the question's time is up, as `Date.now()` milliseconds, a stop under way not counted. */
  deadline(): number;
}

/** The clock of a question whose time is `context.deadline`, stopped by `pause`. */
function questionClock(
  context: RunContext,
  pause: () => () => void,
  stoppedSince: () => number | null,
): QuestionClock {
  return {
    pause,
    deadline: () => {
      const since = stoppedSince();
      return context.deadline + (since === null ? 0 : Date.now() - since);
    },
  };
}

/** Inputs' errors and the cap's refusal, already in words fit for the person (`publicError` keeps them). */
const decided = new WeakSet<NoviError>();

/** Whether an error is an input's, or the cap's, already in words fit for the person. */
export function isDecided(error: unknown): boolean {
  return isNoviError(error) && decided.has(error);
}

function decide(error: NoviError): NoviError {
  decided.add(error);
  return error;
}

/** The dialect of a data source a run reads; undefined for an engine without one. */
export function dialectOf(context: RunContext, datasourceId: string): Dialect | undefined {
  if (datasourceId === context.datasource?.id) return context.dialect ?? undefined;
  const engine = context.graph?.sources.get(datasourceId)?.engine;
  return engine === undefined ? undefined : context.env.services.engines.get(engine)?.dialect;
}

/**
 * The resolve options for a query of a data source with `dialect`: the
 * functions it runs, those the engine that combines runs, where one is
 * registered, and the report's zone and week start.
 */
export function optionsFor(context: RunContext, dialect: Dialect | undefined): ResolveOptions {
  return {
    ...sourceOptions(context.env.services, dialect),
    timeZone: context.zones?.report,
    weekStart: context.zones?.weekStart,
  };
}

/** Functions available at a source and when combining several sources. */
export function sourceOptions(
  services: Pick<Services, "pipeline" | "engines">,
  dialect: Dialect | undefined,
): ResolveOptions {
  const pipeline = services.pipeline;
  const combining = services.engines.combining();
  return {
    functions: pipeline.functions,
    keyTypes: dialect?.keyTypes ?? [],
    ...(dialect ? { supports: pipeline.supported(dialect) } : {}),
    ...(combining ? { combines: pipeline.supported(combining.dialect) } : {}),
  };
}

/** The data source of an input, as the pipeline needs it, with its driver and dialect. */
async function inputSource(context: RunContext, datasourceId: string) {
  const { services } = context.env;
  const forgotten = services.pipeline.cache.forgotten(datasourceId);
  const [row] = await services.db
    .select({
      id: dataSources.id,
      engine: dataSources.engine,
      timeZone: dataSources.timeZone,
      cacheTtlSeconds: dataSources.cacheTtlSeconds,
      settingsVersion: dataSources.settingsVersion,
      metadataGeneration: dataSources.metadataGeneration,
      statementLimit: dataSources.statementLimit,
      revision: dataSources.revision,
    })
    .from(dataSources)
    .where(eq(dataSources.id, datasourceId));
  const engine = row === undefined ? undefined : services.engines.get(row.engine);
  const driver = engine?.driver;
  const dialect = engine?.dialect;
  if (row === undefined || driver === undefined || dialect === undefined) return null;
  if (!driver.capabilities.structured || !driver.capabilities.binds) return null;
  const datasource: RunDatasource = {
    ...row,
    forgotten,
    statementLimit: row.statementLimit ?? driver.defaultStatementLimit ?? DEFAULT_STATEMENT_LIMIT,
    limitPerServer: driver.statementLimitPerServer === true,
  };
  return { datasource, driver, dialect };
}

/**
 * The plan phase: for a question that reads more than one data source,
 * plans it with its relative times resolved, and sets `context.combined`;
 * nothing for any other.
 */
export async function planCombined(context: RunContext): Promise<void> {
  const graph = need(context.graph, "resolve");
  if (!graph.combined) return;
  const prepared = need(context.prepared, "prepare");
  if (prepared.root.type !== "structured") return;
  const { services } = context.env;
  const combining = services.engines.combining();
  if (combining === undefined) {
    throw new NoviError("unsupported", "This server cannot combine data sources.");
  }
  const pipeline = services.pipeline;
  const others = (id: string) => graph.sources.get(id);
  const columns = graphColumns(graph);

  /**
   * A question as it is planned: a number of bins by the width they come
   * to, since the rest may cut them over rows whose range it does not know.
   */
  const cutByWidth = async (
    resolved: ResolvedQuery,
    again: (query: StructuredQuery) => Promise<ResolvedQuery>,
  ) => {
    const cut = withBinsTaken(resolved);
    return cut === resolved.query ? resolved : again(cut);
  };

  const questions = new Map<string, PlanQuestion>();
  for (const [id, node] of graph.questions) {
    const query = prepared.questions.get(id);
    const own = graph.sources.get(node.row.query.datasourceId);
    let resolved: ResolvedQuery | null = null;
    if (query !== undefined && own !== undefined) {
      const options = asSource(optionsFor(context, dialectOf(context, own.id)));
      const again = (as: StructuredQuery) =>
        own.metadata.resolve(as, columns, "all", options, others);
      resolved = await cutByWidth(await again(query), again);
    }
    questions.set(id, { datasourceId: node.row.query.datasourceId, name: node.row.name, resolved });
  }
  const scope = context.spec.origin === "saved" ? "all" : "visible";
  const resolveRoot = (query: StructuredQuery) =>
    graph.metadata.resolve(
      query,
      columns,
      scope,
      optionsFor(context, context.dialect ?? undefined),
      others,
    );
  const asked = await resolveRoot(prepared.root);
  const whole = await cutByWidth(asked, resolveRoot);
  // A filter's choices: the answer is the listing's; its inputs are the query's own.
  const listing = context.spec.listing;
  const root = listing ? await resolveRoot(listingQuery(prepared.root, listing)) : asked;
  const listed = root.stages.at(-1)?.breakouts[0]?.expr;
  const planned = plan(
    { datasourceId: graph.datasourceId, root: whole, questions },
    {
      departures: (id) => dialectOf(context, id)?.departures ?? new Set(),
      combining: combining.dialect.departures,
      supports: (id) => {
        const dialect = dialectOf(context, id);
        return dialect === undefined ? undefined : pipeline.supported(dialect);
      },
    },
    listing && listed ? { ...listing, resolved: listed } : undefined,
  );
  if (planned.kind !== "combined") return;
  if (planned.inputs.length > MAX_INPUTS) {
    throw new NoviError("invalid-query", tooManyInputs(planned.inputs.length));
  }

  const zones = need(context.zones, "load");
  const inputs: InputRun[] = [];
  for (const [at, input] of planned.inputs.entries()) {
    const found = await inputSource(context, input.datasourceId);
    if (found === null) {
      throw new NoviError(
        "unsupported",
        `${input.name} is on a data source that cannot run questions built without SQL, so it cannot be combined with other data. Leave it out of the question.`,
      );
    }
    inputs.push({
      planned: input,
      index: at + 1,
      name: input.name,
      sourceName: graph.sources.get(input.datasourceId)?.name ?? input.name,
      own: input.datasourceId === graph.datasourceId,
      ...found,
      zones: {
        report: zones.report,
        source: found.datasource.timeZone ?? "UTC",
        weekStart: zones.weekStart,
      },
      statement: null,
      columns: [],
      width: 1,
    });
  }
  context.combined = { plan: planned, root, inputs, combining };
}

/**
 * The compile phase of a combined question: each input in its source's
 * dialect, with the row policy of each table it reads, asking for one row
 * more than the cap allows it; and the rest in the combining engine's, for
 * the types its inputs will most likely be loaded as. `context.statement`
 * is then the rest's; it is compiled again for the types loaded.
 */
export async function compileCombined(context: RunContext): Promise<void> {
  const combined = need(context.combined, "plan");
  const graph = need(context.graph, "resolve");
  const access = need(context.access, "authorize");
  const prepared = need(context.prepared, "prepare");
  const cap = context.env.services.pipeline.limits.combineValues;
  const columns = graphColumns(graph);
  const others = (id: string) => graph.sources.get(id);

  for (const input of combined.inputs) {
    const datasourceId = input.planned.datasourceId;
    const source = graph.sources.get(datasourceId);
    if (source === undefined) {
      throw new NoviError("internal", "An input reads a data source the run did not resolve.");
    }
    const options = optionsFor(context, input.dialect);
    const resolved = await source.metadata.resolve(
      input.planned.query,
      columns,
      "all",
      options,
      others,
    );
    const error = resolved.diagnostics.find((d) => d.severity === "error");
    if (error !== undefined) throw new NoviError("invalid-query", error.message);
    const described = outputColumns(resolved);
    const position = input.planned.position;
    const width = described.length + (position === null ? 0 : 1);
    const bound = Math.max(1, Math.floor(cap / width));
    const compiled = compile(resolved, input.dialect, {
      transferChecks: transferChecks(described, input.planned.keys, {
        keyTypes: input.dialect.keyTypes,
        checkedTransfer: input.dialect.nativeColumns.checkedTransfer,
        table: (ref) => source.metadata.get(ref)?.relation,
      }),
      transferred: true,
      reportTimeZone: input.zones.report,
      sourceTimeZone: input.zones.source,
      weekStart: input.zones.weekStart,
      // One more than kept, so an input past the cap is known to be.
      maxRows: bound + 1,
      now: context.env.now,
      field: (field) =>
        source.metadata
          .get({ schema: field.schema, table: field.table })
          ?.relation.columns.find((column) => column.name === field.column),
      questions: await nestedOf(context, datasourceId, options, columns),
      rowPolicy: (table) => {
        const key = readKey({ datasourceId, schema: table.schema, table: table.table });
        if (!access.tables.has(key)) {
          throw new NoviError(
            "forbidden",
            "This query reads a table that was not authorized for this run, so it was not run.",
          );
        }
        return prepared.policies.get(key);
      },
    });
    input.statement = {
      ...compiled,
      maxRows: bound,
    };
    input.width = width;
    input.columns =
      position === null
        ? described
        : [
            ...described,
            {
              name: position,
              displayName: "Position",
              baseType: "integer",
              kind: "raw",
              role: "dimension",
            },
          ];
  }
  const zones = need(context.zones, "load");
  context.statement = compileRest(
    context,
    combined,
    zones.source,
    guessedTypes(combined),
    "estimate",
  );
}

/** The questions an input's statement may read: those of its own source, none combined. */
async function nestedOf(
  context: RunContext,
  datasourceId: string,
  options: ResolveOptions,
  columns: ReadonlyMap<string, QuestionColumns>,
): Promise<Record<string, NestedQuestion>> {
  const graph = need(context.graph, "resolve");
  const prepared = need(context.prepared, "prepare");
  const source = graph.sources.get(datasourceId);
  const nested: Record<string, NestedQuestion> = {};
  if (source === undefined) return nested;
  for (const [id, node] of graph.questions) {
    if (node.row.query.datasourceId !== datasourceId || node.combined) continue;
    if (node.row.query.type === "native") {
      if (node.row.query.language !== SQL_LANGUAGE) {
        throw new NoviError(
          "unsupported",
          `This is built on “${node.row.name}”, which is not written in SQL. A question can be built only on questions written in SQL.`,
          { details: { questionId: id } },
        );
      }
      nested[id] = { type: "native", query: node.row.query, values: {} };
      continue;
    }
    const query = prepared.questions.get(id);
    if (query === undefined) continue;
    nested[id] = {
      type: "structured",
      resolved: await source.metadata.resolve(query, columns, "all", asSource(options)),
    };
  }
  return nested;
}

/** The types each input will most likely be loaded as, before its values are known. */
function guessedTypes(combined: CombinedRun): InputColumn[][] {
  return combined.inputs.map((input) =>
    input.columns.map((column, index) => {
      const time = input.statement?.decoding?.[index]?.time;
      return {
        databaseType: combined.combining.combiner.inputType(column.baseType, time),
        ...(time !== undefined ? { time } : {}),
      };
    }),
  );
}

/**
 * The rest compiled over its inputs as loaded (`loaded[i]`, the columns of
 * input `i + 1`), reading its times without a zone in `sourceZone`.
 */
function compileRest(
  context: RunContext,
  combined: CombinedRun,
  sourceZone: string,
  loaded: readonly (readonly InputColumn[])[],
  kept: readonly Kept[] | "estimate",
): CompiledStatement {
  const prepared = need(context.prepared, "prepare");
  const zones = need(context.zones, "load");
  const pipeline = context.env.services.pipeline;
  const infos: Record<string, QuestionInfo> = {};
  const nested: Record<string, NestedQuestion> = {};
  for (const input of combined.inputs) {
    const physical = loaded[input.index - 1] ?? [];
    infos[input.planned.id] = {
      name: input.name,
      columns: loadedColumns(input.columns, physical, {
        exactTextGrouping: combined.combining.combiner.exactTextGrouping,
        keyTypes: input.dialect.keyTypes,
        checkedTransfer: input.dialect.nativeColumns.checkedTransfer,
        kept: kept === "estimate" ? "estimate" : kept[input.index - 1]?.columns,
        table: (ref) =>
          context.graph?.sources.get(input.planned.datasourceId)?.metadata.get(ref)?.relation,
      }),
    };
    nested[input.planned.id] = {
      type: "input",
      table: `i${input.index}`,
      columns: [...physical],
    };
  }
  const options: ResolveOptions = {
    functions: pipeline.functions,
    supports: pipeline.supported(combined.combining.dialect),
    keyTypes: combined.combining.dialect.keyTypes,
  };
  // A combined question it is built on is planned before what reads it.
  for (const [id, query] of combined.plan.questions) {
    const resolved = resolveOver(query, infos, options);
    nested[id] = { type: "structured", resolved };
    infos[id] = { name: id, columns: outputColumns(resolved) };
  }
  const rest = resolveOver(combined.plan.rest, infos, options);
  const compiled = compile(rest, combined.combining.dialect, {
    reportTimeZone: zones.report,
    sourceTimeZone: sourceZone,
    weekStart: zones.weekStart,
    // One more than kept, so a result cut by the limit is known to be.
    maxRows: prepared.maxRows + 1,
    now: context.env.now,
    questions: nested,
    rowPolicy: () => {
      throw new NoviError("internal", "The step that combines data sources read a table.");
    },
  });
  const columns = outputColumns(combined.root);
  if (columns.length !== compiled.columns.length) {
    throw new NoviError(
      "internal",
      "The step that combines data sources returns other columns than the question describes.",
    );
  }
  return {
    request: compiled.request,
    columns,
    decoding: compiled.decoding,
    maxRows: prepared.maxRows,
    ...(rowsOf(combined.root).order === "none" ? { someRows: { of: null } } : {}),
    readsOn: SEVERAL_SOURCES_READS_ON,
  };
}

function resolveOver(
  query: StructuredQuery,
  infos: Readonly<Record<string, QuestionInfo>>,
  options: ResolveOptions,
): ResolvedQuery {
  const resolved = resolve(query, metadataFrom([], infos), options);
  const error = resolved.diagnostics.find((d) => d.severity === "error");
  if (error !== undefined) throw new NoviError("invalid-query", error.message);
  return resolved;
}

/**
 * The context of one input's run: a run of its own at its source, as the
 * same person, for the same kind of work, stopped by `signal`, with its own
 * wait for a turn from when it starts.
 */
function inputContext(
  parent: RunContext,
  input: InputRun,
  signal: AbortSignal,
  take: (rows: number) => boolean,
  clock: QuestionClock,
  progress?: (state: RunState) => void,
): RunContext {
  const prepared = need(parent.prepared, "prepare");
  const statement = need(input.statement, "compile");
  // The row policies of its own source's tables: those its statement may apply.
  const own = JSON.stringify([input.datasource.id]).slice(0, -1);
  const policies = new Map([...prepared.policies].filter(([key]) => key.startsWith(`${own},`)));
  const { services } = parent.env;
  return {
    ...parent,
    runId: newId(services.clock.now().getTime()),
    // Its own turn to prepare, taken when it starts: its question's ended before it ran.
    env: { ...parent.env, signal, progress, turn: undefined },
    startedAt: services.clock.now(),
    began: performance.now(),
    // What is left of its question's time: its own waits for a turn move it, and stop the question's.
    deadline: clock.deadline(),
    turnBy: performance.now() + services.pipeline.limits.queueWaitMs,
    datasource: input.datasource,
    driver: input.driver,
    dialect: input.dialect,
    language: null,
    zones: input.zones,
    prepared: { ...prepared, policies, maxRows: statement.maxRows },
    statement,
    cacheKey: null,
    stored: null,
    executed: null,
    release: null,
    cacheHit: false,
    fromCache: false,
    result: null,
    downloaded: null,
    read: null,
    recorded: false,
    error: null,
    combined: null,
    input: { parent, position: input.index, take, durationMs: null, pause: clock.pause },
    inputs: null,
  };
}

/**
 * The key a combined run is shared by on this server: each input's key, in
 * order, the rest, what the combining step is held to, and whether its
 * inputs may be ones kept from before: a run past the cache joins none that
 * may have read there.
 */
export function combinedKey(context: RunContext): string {
  const combined = need(context.combined, "plan");
  const statement = need(context.statement, "compile");
  const limits = context.env.services.pipeline.limits;
  const never = new AbortController().signal;
  return statementKey(context, {
    combining: [combined.combining.id, combined.combining.reading],
    inputs: combined.inputs.map((input) =>
      statementKey(inputContext(context, input, never, () => true, unstopped(context))),
    ),
    rest: statement.request.text,
    cap: limits.combineValues,
    memory: limits.combineMemoryBytes,
    ...(context.spec.fresh ? { fresh: true } : {}),
  });
}

/** The clock of a question that runs nothing: it never stops. */
function unstopped(context: RunContext): QuestionClock {
  return questionClock(
    context,
    () => () => {},
    () => null,
  );
}

/** Why an input's reading ended early, where it did (`KeptEnd`). */
function inputEnd(error: unknown): "rows" | "bytes" | "cap" | null {
  const end = isNoviError(error) ? error.details?.inputEnd : undefined;
  return end === "rows" || end === "bytes" || end === "cap" ? end : null;
}

/** The refusal of an input whose reading the run's cap stopped (`KeepOptions.take`). */
export const overCap = (): NoviError =>
  new NoviError("query-too-large", "The question's inputs together passed the cap.", {
    details: { inputEnd: "cap" },
  });

/** The inputs of a run, read: their values, and what reading them holds. */
interface ReadInputs {
  kept: Kept[];
  children: RunContext[];
  /** Whether any input's rows were kept from an earlier execution: the answer is as old as they are. */
  fromCache: boolean;
  /** Gives back what the inputs hold of the server's result memory; once loaded, or on failure. */
  release(): void;
}

/**
 * Runs the inputs: as many at once as the person may run (all, for the
 * system's work), each as a run of its own, counting their values against
 * the cap as rows arrive, and stopping the others when one fails or the
 * cap is passed. Throws the refusal or failure in words fit for the person.
 */
async function readInputs(
  context: RunContext,
  signal: AbortSignal,
  clock: QuestionClock,
  setState: (state: RunState) => void,
): Promise<ReadInputs> {
  const combined = need(context.combined, "plan");
  const { services, subject } = context.env;
  const { limits } = services.pipeline;
  const cap = limits.combineValues;
  const stopper = new AbortController();
  const stopped = AbortSignal.any([signal, stopper.signal]);
  const inputs = combined.inputs;

  let total = 0;
  let over = false;
  const counted = inputs.map(() => 0);
  const ended = inputs.map(() => false);
  const count = (at: number, values: number) => {
    counted[at] = (counted[at] ?? 0) + values;
    total += values;
    if (total > cap) over = true;
    return !over;
  };
  // What the client is told: running while any input runs, waiting otherwise.
  const states = new Map<number, RunState>();
  const tell = (at: number, state: RunState | null) => {
    if (state === null) states.delete(at);
    else states.set(at, state);
    setState(together(states.values()));
  };

  const children: (RunContext | undefined)[] = inputs.map(() => undefined);
  const kept: (Kept | undefined)[] = inputs.map(() => undefined);
  let failure: { at: number; error: unknown } | null = null;
  const runOne = async (at: number) => {
    const input = inputs[at] as InputRun;
    const child = inputContext(
      context,
      input,
      stopped,
      (rows) => count(at, rows * input.width),
      clock,
      (state) => tell(at, state),
    );
    children[at] = child;
    try {
      checkWork(context, signal);
      // Looking in the cache is preparing, in a turn of the person's; running is not.
      const turn: Turn = await waitingForTurn(clock.pause, preparingTurn(child));
      try {
        await lookUpCache(child);
      } finally {
        turn.end();
      }
      await execute(child);
      const values = need(child.executed, "execute").kept;
      if (values === undefined) {
        throw new NoviError("internal", "An input's values were not kept for combining.");
      }
      // Rows another run read, or the cache kept, are counted here, once.
      if (child.cacheHit) count(at, values.rowCount * input.width);
      kept[at] = values;
      ended[at] = true;
      if (over) throw overCap();
    } catch (error) {
      child.error = isNoviError(error) ? error : null;
      const end = inputEnd(error);
      if (end === "rows") {
        // Past the most it may hold alone: more than the cap, whatever the others hold.
        over = true;
        counted[at] = Math.max(counted[at] ?? 0, (input.statement?.maxRows ?? 0) * input.width + 1);
      } else if (end === "cap") {
        over = true;
      } else if (!over && failure === null) {
        failure = { at, error };
      }
      stopper.abort();
    } finally {
      if (child.input !== null) {
        child.input.durationMs = Math.round(performance.now() - child.began);
      }
      tell(at, null);
    }
  };

  // A person runs at most `perUser` statements at once: more inputs would only wait on each other.
  const atOnce =
    subject.type === "user" && context.spec.kind !== "refresh"
      ? Math.max(1, limits.perUser)
      : inputs.length;
  let next = 0;
  const worker = async () => {
    while (next < inputs.length && !stopper.signal.aborted) await runOne(next++);
  };
  await Promise.all(Array.from({ length: Math.min(atOnce, inputs.length) }, worker));

  const started = children.filter((child): child is RunContext => child !== undefined);
  context.inputs = started;
  const release = () => {
    for (const child of started) {
      child.release?.();
      child.release = null;
    }
  };
  if (over || failure !== null || stopped.aborted) {
    release();
    if (over) throw tooLarge(context, counted, ended);
    if (failure !== null) {
      const { at, error } = failure;
      const child = children[at];
      throw child === undefined ? error : await inputError(child, inputs[at] as InputRun, error);
    }
    checkWork(context, signal);
    throw new NoviError("query-cancelled", "The query was cancelled.");
  }
  return {
    kept: kept as Kept[],
    children: started,
    fromCache: started.some((child) => child.fromCache),
    release,
  };
}

/** The refusal of a run whose inputs passed the cap, in core's words. */
function tooLarge(
  context: RunContext,
  counted: readonly number[],
  ended: readonly boolean[],
): NoviError {
  const combined = need(context.combined, "plan");
  const limit = context.env.services.pipeline.limits.combineValues;
  const inputs: CombinedInputSize[] = combined.inputs.map((input, at) => ({
    name: input.name,
    source: input.own ? null : input.sourceName,
    values: counted[at] ?? 0,
    ended: ended[at] === true,
  }));
  const details = { limit, inputs };
  return decide(
    new NoviError("query-too-large", combinedTooLargeMessage(details), {
      details: details as unknown as Record<string, Json>,
    }),
  );
}

/** An input's failure, in the words its own data source allows, naming the input. */
async function inputError(child: RunContext, input: InputRun, failure: unknown): Promise<unknown> {
  if (inputEnd(failure) === "bytes") {
    return decide(
      new NoviError(
        "query-too-large",
        `${named(input)} holds more than Novi reads of one input to combine it with other data. Filter or summarize it first.`,
      ),
    );
  }
  const error = await publicError(child, failure);
  // A stop, a time limit, or a busy server is the run's, not its input's.
  if (
    error.code === "query-cancelled" ||
    error.code === "query-timeout" ||
    error.code === "rate-limited" ||
    error.code === "unavailable"
  ) {
    return error;
  }
  return decide(
    new NoviError(error.code, `${named(input)}: ${error.message}`, {
      ...(error.details ? { details: error.details } : {}),
      cause: error,
    }),
  );
}

/** An input as people read it: its name, and its data source's where that is not the question's own. */
const named = (input: InputRun) =>
  input.own ? input.name : `${input.name} from ${input.sourceName}`;

/** How the rest reads its inputs' times. */
interface Times {
  /** The zone the rest reads times without a zone in. */
  sourceZone: string;
  /** Times without a zone, only passed on, from a source of another zone: loaded as instants (`<input index>:<column index>`). */
  asInstants: Set<string>;
}

/**
 * Refuses what the rest cannot compute exactly: times finer than a
 * microsecond in a column it uses `exact`; times without a zone, read in
 * different zones, that it computes with. Says in which zone the rest reads
 * times without a zone, and which, only passed on, are loaded as the
 * instants they stand for.
 */
function timesOf(context: RunContext, kept: readonly Kept[]): Times {
  const combined = need(context.combined, "plan");
  const zones = need(context.zones, "load");
  const computed: { label: string; zone: string }[] = [];
  const passed: { key: string; zone: string }[] = [];
  for (const [at, input] of combined.inputs.entries()) {
    for (const [index, column] of (kept[at]?.columns ?? []).entries()) {
      const described = input.columns[index];
      if (described === undefined) continue;
      const use = input.planned.uses.get(described.name) ?? "passed";
      const label = `${described.displayName} of ${named(input)}`;
      if (column.finer && use === "exact") {
        throw decide(
          new NoviError(
            "unsupported",
            `${label} holds times finer than a microsecond, which Novi cannot compare exactly where data sources are combined. Group it by a unit of time, or leave it out of what is compared.`,
          ),
        );
      }
      if (column.time !== "source-local") continue;
      if (use === "passed") {
        passed.push({ key: `${at + 1}:${index}`, zone: input.zones.source });
        continue;
      }
      const other = computed.find((each) => each.zone !== input.zones.source);
      if (other !== undefined) {
        throw decide(
          new NoviError(
            "unsupported",
            `${other.label} and ${label} are times without a time zone, read in different zones (${other.zone} and ${input.zones.source}), so Novi cannot compute with them together. Set both data sources to the same time zone, or use a time with a zone.`,
          ),
        );
      }
      computed.push({ label, zone: input.zones.source });
    }
  }
  const sourceZone = computed[0]?.zone ?? zones.source;
  return {
    sourceZone,
    asInstants: new Set(passed.filter((each) => each.zone !== sourceZone).map((each) => each.key)),
  };
}

/** A column of times without a zone, read in `zone`, as the instants they stand for. */
function asInstant(column: KeptColumn, zone: string): KeptColumn {
  return {
    ...column,
    time: "instant",
    values: column.values.map((value) =>
      typeof value === "string" ? keptInstant(value, zone) : value,
    ),
  };
}

/** The combining step ready to run: its statement over the loaded inputs. */
interface Combining {
  statement: CompiledStatement;
  sourceZone: string;
  /**
   * Starts its statement in `room`, with what is left of the run's time
   * then; again, where a run could not have its room (`withRoom`).
   */
  run(room: RunRoom): Promise<RunHandle>;
  /** Closes its database, stopping its statement if it still runs; once. */
  close(): void;
}

/**
 * Opens a database to combine in, loads each input (giving back what the
 * inputs hold of the server's result memory once they are loaded), and
 * compiles the rest for the types loaded. The caller runs it in a room of
 * its own, whose first grant is a wait for a turn, reads its rows, and
 * closes it.
 */
async function startCombining(
  context: RunContext,
  read: ReadInputs,
  times: Times,
  signal: AbortSignal,
  run: { maxRows: number; maxBytes: number; deadline: () => number },
): Promise<Combining> {
  const combined = need(context.combined, "plan");
  const { limits } = context.env.services.pipeline;
  const database: CombiningDatabase = await combined.combining.combiner.open({
    memoryBytes: limits.combineMemoryBytes,
    threads: limits.combineThreads,
    host: {
      of: context.cacheKey ?? combinedKey(context),
      ended: engineWarning(context.env.services.logger, "combining data sources"),
    },
  });
  try {
    const loaded: LoadedColumn[][] = [];
    for (const [at, input] of combined.inputs.entries()) {
      checkWork(context, signal);
      const values = read.kept[at] as Kept;
      const columns = values.columns.map((column, index) => ({
        column: times.asInstants.has(`${at + 1}:${index}`)
          ? asInstant(column, input.zones.source)
          : column,
        label: `${input.columns[index]?.displayName ?? column.name} of ${named(input)}`,
      }));
      loaded.push(
        await database.load(`i${input.index}`, columns, values.rowCount, {
          position: input.planned.position !== null,
          signal,
        }),
      );
    }
    read.release();
    const statement = compileRest(context, combined, times.sourceZone, loaded, read.kept);
    return {
      statement,
      sourceZone: times.sourceZone,
      run: async (room) => {
        checkWork(context, signal);
        return database.run(statement.request, {
          runId: context.runId,
          signal,
          timeoutMs: Math.max(1, run.deadline() - Date.now()),
          maxRows: run.maxRows,
          maxBytes: run.maxBytes,
          room,
        });
      },
      close: () => database.close(),
    };
  } catch (error) {
    database.close();
    throw error;
  }
}

/**
 * Executes a combined question for every run of this server waiting on it:
 * its inputs, then the rest. See the module comment.
 */
export async function executeCombined(
  context: RunContext,
  control: ExecutionControl,
): Promise<Executed> {
  const { services } = context.env;
  const { limits, combining: places, memory } = services.pipeline;
  const zones = need(context.zones, "load");
  const began = performance.now();
  // Each input is a run of its own. Keep the parent's remaining allowance
  // through those runs, then spend it on the combining place and result.
  const budget = new WaitBudget(Math.max(0, context.turnBy - performance.now()));
  let read: ReadInputs;
  try {
    read = await readInputs(
      context,
      control.signal,
      questionClock(context, control.pause, control.stoppedSince),
      (state) => control.progress.follow(state),
    );
  } catch (error) {
    // The person's limit, or this server's, refused an input: another run sharing this one may run.
    if (isNoviError(error) && (error.code === "rate-limited" || error.code === "unavailable")) {
      throw new OwnRefusal(error);
    }
    throw error;
  }
  let placeBack: (() => void) | null = null;
  let hold: MemoryHold | null = null;
  let combining: Combining | null = null;
  try {
    const times = timesOf(context, read.kept);
    checkWork(context, control.signal);
    const person = personOf(context.env, context.spec.kind);
    // Every input has ended, and given back its place at its source and at the person's limit.
    // Each wait below is a wait for a turn: the run's time moves past it, and not past the
    // loading between them.
    placeBack = await waitingForTurn(
      control.pause,
      own(
        budget.spend(() => places.enter(person, control.signal, performance.now() + budget.left)),
      ),
    );
    const step = await startCombining(context, read, times, control.signal, {
      maxRows: need(context.statement, "compile").maxRows + 1,
      maxBytes: limits.maxResultBytes,
      deadline: () => context.deadline,
    });
    combining = step;
    const statement = step.statement;
    // The answer's first grant is asked once the inputs' values are given back.
    const { value: collected, room } = await own(
      withRoom(
        {
          memory,
          person,
          cap: resultRoomCap(limits),
          signal: control.signal,
          budget,
          deadline: () => context.deadline,
          pause: control.pause,
          ...control.progress,
          learned: control.learned,
        },
        async (room): Promise<Attempt<Collected>> => {
          const handle = await readied(await step.run(room), room);
          const collected = await collect(handle, {
            maxRows: statement.maxRows,
            maxBytes: limits.maxResultBytes,
            timeZone: zones.report,
            sourceTimeZone: step.sourceZone,
            decodings: statement.decoding ?? undefined,
            signal: control.signal,
            deadline: context.deadline,
            room,
          });
          return {
            value: collected,
            cut: collected.truncated && collected.rowCount < statement.maxRows,
          };
        },
      ),
      person,
    );
    hold = room.hold;
    hold?.shrink(collected.bytes);
    context.statement = statement;
    // As old as its oldest input.
    const computedAt = Math.min(
      services.clock.now().getTime(),
      ...read.children.map((child) => child.executed?.computedAt ?? Number.POSITIVE_INFINITY),
    );
    const result: CachedResult = {
      collected,
      durationMs: Math.round(performance.now() - began),
      computedAt,
    };
    return { result, hold: hold ?? undefined, fromCache: read.fromCache };
  } catch (error) {
    hold?.release();
    throw error;
  } finally {
    read.release();
    combining?.close();
    placeBack?.();
  }
}

/**
 * A combined download's answer, combined and held: its rows to write, and
 * how to end it. The database it was combined in is gone and its place to
 * combine given back; what it holds is counted with the server's results,
 * as its person's.
 */
export interface CombinedDownload {
  handle: RunHandle;
  statement: CompiledStatement;
  sourceZone: string;
  /** Gives back the memory its rows hold; once. */
  close(): void;
}

/**
 * Prepares a combined question's download: its inputs, then the combining
 * step, run to its end as a result is, before the file's first byte. It is
 * finished within a run's time (`timeoutMs`, within the download's own), and
 * held as an input is kept, a column at a time (`holdRows`): it holds the
 * server's result memory as the person's, a grant at a time as it grows,
 * and one larger than `maxResultBytes`, or than the room it can be given,
 * is refused, never cut. The combining database is closed and its
 * place given back before this returns, so a download read slowly, or not
 * at all, holds neither; what it holds ends with the download, by its
 * time limit at the latest.
 */
export async function openCombined(
  context: RunContext,
  signal: AbortSignal,
  run: { maxRows: number },
): Promise<CombinedDownload> {
  const { limits, combining: places, memory } = context.env.services.pipeline;
  const progress = context.env.progress;
  const budget = new WaitBudget(Math.max(0, context.turnBy - performance.now()));
  // A download is no execution's: its own clock stops while it waits for a turn.
  const turns = new TurnClock(
    () => {},
    (from, to) => {
      context.deadline += to - from;
    },
  );
  const clock = questionClock(
    context,
    () => turns.pause(),
    () => turns.since,
  );
  const read = await readInputs(context, signal, clock, (state) => progress?.(state));
  let placeBack: (() => void) | null = null;
  let combining: Combining | null = null;
  let hold: MemoryHold | null = null;
  try {
    const times = timesOf(context, read.kept);
    checkWork(context, signal);
    const person = personOf(context.env, context.spec.kind);
    // The combining step has a run's time (`timeoutMs`) from when it has its place, less its
    // waits for a turn, within the download's own.
    let stepBy = Number.POSITIVE_INFINITY;
    const pause = () => {
      const from = Date.now();
      const resume = clock.pause();
      return () => {
        resume();
        stepBy += Date.now() - from;
      };
    };
    placeBack = await waitingForTurn(
      pause,
      budget.spend(() => places.enter(person, signal, performance.now() + budget.left)),
    );
    stepBy = Date.now() + limits.timeoutMs;
    const deadline = () => Math.min(context.deadline, stepBy);
    const step = await startCombining(context, read, times, signal, {
      maxRows: run.maxRows,
      maxBytes: limits.maxResultBytes,
      deadline,
    });
    combining = step;
    // Held as an input is kept, a column at a time, and counted as it is taken in.
    const { value, room } = await withRoom(
      {
        memory,
        person,
        cap: resultRoomCap(limits),
        signal,
        budget,
        deadline,
        pause,
        // A download is no execution's: what its run learned is its own.
        learned: { reserved: false },
      },
      async (room): Promise<Attempt<{ handle: RunHandle; answer: Kept }>> => {
        const handle = await readied(await step.run(room), room);
        checkWork(context, signal);
        const answer = await holdRows(handle, {
          maxRows: run.maxRows,
          maxBytes: limits.maxResultBytes,
          signal,
          deadline: deadline(),
          room,
        });
        return { value: { handle, answer }, cut: answer.ended === "bytes" };
      },
    );
    hold = room.hold;
    const { handle, answer } = value;
    if (answer.ended === "bytes") throw downloadTooLarge();
    hold?.shrink(answer.bytes);
    // The answer is held: the database it was combined in, and its place, are not needed.
    combining = null;
    step.close();
    placeBack();
    placeBack = null;
    const held = hold;
    hold = null;
    let closed = false;
    return {
      handle: { ...handle, batches: replay(answer) },
      statement: step.statement,
      sourceZone: step.sourceZone,
      close: () => {
        if (closed) return;
        closed = true;
        held?.release();
      },
    };
  } catch (error) {
    hold?.release();
    throw error;
  } finally {
    read.release();
    combining?.close();
    placeBack?.();
  }
}

/** A combined answer larger than one result may hold, refused for a download. */
function downloadTooLarge(): NoviError {
  return new NoviError(
    "query-too-large",
    "This combined question's answer is larger than Novi holds of one answer to download it. Filter or summarize the question, or download each data source's part as a question of its own.",
  );
}

/** A held answer handed over as a run's batches, a row at a time from its columns. */
async function* replay(held: Kept): AsyncGenerator<DriverValue[][], RunEnd> {
  const size = 1_000;
  for (let at = 0; at < held.rowCount; at += size) {
    const rows: DriverValue[][] = [];
    for (let row = at; row < Math.min(at + size, held.rowCount); row++) {
      rows.push(held.columns.map((column) => column.values[row] ?? null));
    }
    yield rows;
  }
  return held.ended === "all"
    ? { complete: true }
    : { complete: false, cut: held.ended === "bytes" ? "bytes" : "rows" };
}

/** Each input's statement, under its data source's name, for "View the SQL". */
export function inputStatements(context: RunContext): {
  source: string;
  name: string;
  text: string;
  params: CompiledStatement["request"]["params"];
}[] {
  const combined = need(context.combined, "plan");
  return combined.inputs.map((input) => {
    const statement = need(input.statement, "compile");
    return {
      source: input.sourceName,
      name: input.name,
      text: statement.request.text,
      params: statement.request.params,
    };
  });
}
