import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  type Collected,
  type CollectedColumn,
  type Connection,
  collect,
  type Driver,
  type DriverValue,
  EngineFailure,
  type FileColumn,
  type FileRows,
  fileColumn,
  type HeldData,
  isExhausted,
  type Kept,
  keep as keepValues,
  type RowBatch,
  type RunColumn,
  type RunEnd,
  type RunHandle,
  type RunOptions,
  type RunRead,
  type RunRoom,
  type StrayValue,
  stoppedError,
  transportBytes,
} from "@novi/connectors";
import {
  asQueryColumn,
  type BaseType,
  baseTypeSchema,
  type ColumnDecoding,
  type DownloadCut,
  type DownloadFormat,
  type Expr,
  isNoviError,
  type Json,
  metadataFrom,
  type NativeQuery,
  NoviError,
  newId,
  type ParameterValues,
  type ParamKind,
  type Query,
  type QueryColumn,
  REPORT_LIMITS,
  RESULT_VERSION,
  type ResultColumn,
  type ResultSet,
  type RunState,
  SQL_LANGUAGE,
  type StructuredQuery,
  TABLE_VIEW_VERSION,
  type TableAccess,
  type TableSource,
  type TableView,
  type TemplateTag,
  type ViewWindowEnd,
  type WeekStart,
} from "@novi/core";
import {
  blankColumn,
  choicesTaken,
  fileColumnNames,
  generatedName,
  isUnsteady,
  isViewRefusal,
  type Listing,
  listingQuery,
  neededVariables,
  orderedRowsQuery,
  outputColumns,
  type ParameterWiring,
  type Place,
  type ResolvedQuery,
  rawRole,
  resolve,
  resolveRelativeTimes,
  rowsOf,
  VIEW_SOURCE,
  viewProblem,
  type WindowQuery,
  windowQuery,
  windowResolveOptions,
  withChoices,
  withUnitsTaken,
} from "@novi/query";
import {
  type ChangedKind,
  type CompiledQuery,
  changedColumn,
  compile,
  type Dialect,
  describeNative,
  type NativeLanguage,
  type NativeRead,
  type NestedQuestion,
  needsAliases,
  type RenderedSql,
  renderNative,
  type SqlParam,
  templatePlace,
  viewEngine,
} from "@novi/sql";
import { and, eq, ne, sql } from "drizzle-orm";
import { z } from "zod";
import { unseen, unseenSource } from "../access/checker.ts";
import type { QuestionRow } from "../content/items.ts";
import type { PoolLease } from "../datasources/connections.ts";
import { RELEASE } from "../db/database.ts";
import { isApplicationDatabaseError, momentaryFailure } from "../db/errors.ts";
import {
  currentLayout,
  previousColumns,
  type Reservations,
  type StoredColumns,
  withReservations,
} from "../db/result-columns.ts";
import {
  dashboards,
  publicLinks,
  queryExecutionInputs,
  queryExecutions,
  questions,
} from "../db/schema.ts";
import { transaction } from "../db/transactions.ts";
import { languageNames, queryLanguage, readingRevision } from "../engines.ts";
import { invocationRecord } from "../identity/invocation.ts";
import type { Subject, UserSubject } from "../identity/subject.ts";
import type { Services } from "../services.ts";
import { type GraphAccess, inspectAccess, requireAccess, requireFound } from "./authorize.ts";
import {
  type CachedResult,
  COPY_ANSWER_SECONDS,
  cacheKey,
  expiryOf,
  expirySpread,
  refreshWindowMs,
  type StoredEntry,
} from "./cache.ts";
import { checkedDownload } from "./checked-download.ts";
import { unchosenColumns } from "./choices.ts";
import { type Claim, ClaimLost } from "./claims.ts";
import {
  type CombinedRun,
  combinedKey,
  compileCombined,
  dialectOf,
  executeCombined,
  type InputReading,
  inputStatements,
  isDecided,
  openCombined,
  optionsFor,
  overCap,
  planCombined,
} from "./combine.ts";
import { confirmedColumns } from "./confirmed.ts";
import { type Executed, type ExecutionControl, OwnRefusal } from "./executions.ts";
import {
  type AuthorizedView,
  applyPrepareChanges,
  type CompiledView,
  type ExecutedView,
  frozen,
  type NormalizedView,
  type PreparedView,
  type RecordedView,
  type RunView,
} from "./hooks.ts";
import { type MemoryPerson, MemoryRefusal } from "./memory.ts";
import { readKey } from "./metadata.ts";
import {
  agreed,
  availableColumns,
  builderConflict,
  columnsSeen,
  nativeNames,
  sqlSignature,
} from "./native-names.ts";
import {
  type Bound,
  bindValues,
  filterOf,
  mismatchedWire,
  namingTag,
  staleWire,
} from "./parameters.ts";
import type { HookPoint } from "./pipeline.ts";
import { holdsNumber, tablePolicy } from "./policies.ts";
import {
  checkPivotReading,
  type DownloadOrder,
  digestOf,
  expired,
  INDISTINCT,
  keepPivotKeys,
  listOf,
  NOT_SQL,
  openColumns,
  openPlace,
  openReading,
  outOfReach,
  type Reading,
  readerOf,
  readingExpired,
  readingOf,
  readsOnOf,
  sealColumns,
  sealReading,
  severalSources,
  tooFar,
  type WindowRun,
  wholeTableEstimate,
  windowAnswer,
  windowOrder,
  writtenStatement,
} from "./readings.ts";
import { type Attempt, readied, withRoom } from "./room.ts";
import { calendarOf, type QueryScope, readRunSource } from "./scope.ts";
import { DEFAULT_STATEMENT_LIMIT, type WorkClass } from "./shares.ts";
import {
  asSource,
  graphColumns,
  graphErrors,
  resolveSources,
  type SourceGraph,
} from "./sources.ts";
import { type HeldResultSet, plainResult } from "./stream.ts";
import type { Turn } from "./turns.ts";
import { inOwnWords } from "./words.ts";

/**
 * The query pipeline: every run, whatever asked for it, goes through the
 * same fixed phases over one context object.
 *
 * | Phase | Does |
 * | --- | --- |
 * | load | Loads the saved question (checking `view` on its collection) or takes the client's query; finds the data source, its driver and dialect, a native query's language, and the time zones; binds parameter values |
 * | resolve | Expands the questions it is built on and resolves every structured query in it (`sources.ts`) |
 * | authorize | Decides access to every table and question it reads (`authorize.ts`) |
 * | prepare | Applies row policies with the person's attributes, gives each automatic grouping the unit of time that fits the period it shows, turns relative dates into ranges with one "now", caps the rows |
 * | plan | For a question that reads several data sources: splits it into inputs, each of one source, and the rest that combines them (`combine.ts`) |
 * | compile | Writes the statement with the source's dialect, or a native query's text in its language; row policies go where each table is read |
 * | cache | Looks the statement up where results are kept, if the source allows caching |
 * | execute | Joins the statement's execution on this server or another, or runs it on the driver within a place for the person and the source and the time limit |
 * | normalize | Reads the rows into a result described by `describe()` (or the driver, for SQL) |
 * | record | Writes one `query_executions` row, whatever happened |
 *
 * The phases from `load` to `cache` are the run's preparing, done in its
 * person's turn (`turns.ts`), which ends before it waits for a place:
 * `runHeld`, `openDownload`, and `compileOnly` take it, so every route that
 * runs through them takes part.
 *
 * Parameters are bound in `load`, before anything is resolved: a dashboard
 * filter wired through a foreign key reads another table, and authorization
 * must see every table the statement will read. The compiler asks for each
 * table's row policy as it writes the table, and a table that was not
 * authorized stops it there, so nothing reaches the statement unchecked.
 *
 * Extensions add work at hooks after each phase from authorization on
 * (`pipeline.ts`), each seeing a frozen view made for its point and changing
 * only what that point allows (`hooks.ts`); they cannot reorder the phases
 * or run before authorization.
 */

/** What asked for a run, as recorded in `query_executions.context`. */
export type RunKind =
  | "question"
  | "card"
  | "ad-hoc"
  | "field-values"
  | "parameter-values"
  | "subscription"
  | "subscription-csv"
  | "profile"
  | "download"
  /** A cached result about to expire, computed again while people are served the old one. */
  | "refresh";

/** What to run: a saved question by id, or a query in hand. */
export type RunSource = { type: "question"; questionId: string } | { type: "query"; query: Query };

/** One run, as an operation describes it. */
export interface RunSpec {
  /** What a download's file is written as. */
  format?: DownloadFormat;
  /**
   * For SQL that is read for a saved question without being a run of it (a
   * draft of it, a publication's review): the question whose history names
   * the outputs, with its columns, and its chart where the SQL is the
   * question's own. Nothing is written to it.
   */
  namedAs?: { id: string; columns: StoredColumns; settings?: Json | undefined } | undefined;
  /** Only a public card sets this. SQL is sent intact, then projected before sharing the result. */
  confirmed?: readonly string[];
  kind: RunKind;
  /**
   * `saved`: exactly as someone saved it, so `view` on its data is enough.
   * `composed`: put together by the client (or by the server from what the
   * client asked), so `query` is needed on everything it reads.
   */
  origin: "saved" | "composed";
  source: RunSource;
  /** The dashboard the run is for, if any. */
  dashboardId?: string | undefined;
  /** A dashboard's filters as wired to the question; `values` are then by parameter id. */
  wiring?: readonly ParameterWiring[] | undefined;
  /** With `wiring`, values by parameter id; without, a native query's values by tag name. */
  values?: ParameterValues | undefined;
  /** At most this many rows, within the limits. */
  rowLimit?: number | undefined;
  /**
   * Only the columns are wanted. One row tells them where the engine
   * declares their kinds. Where it reads a kind from the values
   * (`NativeColumns.checkValue`) the run is an ordinary one, so it learns
   * as much of a column as a run of the question does.
   */
  describes?: true | undefined;
  /** The run's id, when the caller has already announced it (a `started` event). */
  runId?: string | undefined;
  /** A shorter time limit than the server's, in milliseconds. */
  timeoutMs?: number | undefined;
  /** For a query about to be saved over a question: that question, which the query may not read. */
  replaces?: string | undefined;
  /** Skip the cache: execute (or join an identical execution) and replace the cached entry. */
  fresh?: boolean | undefined;
  /** For a refresh: what kind of run found the entry, whose class of work it takes. */
  refreshes?: RunKind | undefined;
  /**
   * A window of a table's reading (`readings.ts`): the run reads the window
   * of the answer the view lists, not the answer.
   */
  window?: WindowRun | undefined;
  /**
   * A download of a table that reads on, in the order a person gave it on
   * screen: every row, listed as the table's windows list them
   * (`compileOrdered`).
   */
  order?: DownloadOrder | undefined;
  /**
   * A filter's choices (`values.ts`): the query's last step made to list
   * them (`listingQuery`), authorized as the query is. Over several data
   * sources, it reads the inputs the query itself reads (`plan`).
   */
  listing?: Listing | undefined;
  /** Set where the query's last step lists values to filter by (`CompileOptions.choices`). */
  choices?: true | undefined;
}

/** What a run shares with the request it belongs to. */
export interface RunEnvironment {
  services: Services;
  subject: Subject;
  scope: QueryScope;
  /** Aborted when the client goes away: stops waiting and cancels the statement. */
  signal: AbortSignal;
  /** The request's one "now", in epoch milliseconds, for relative dates. */
  now: number;
  /** When a turn taken before the run's own preparation began stops waiting, on performance.now(). */
  turnBy?: number;
  /** Told what the run is doing: waiting for a place at its data source, or running. */
  progress?: ((state: RunState) => void) | undefined;
  /**
   * The person's turn to prepare one run (`PrepareTurns`), when its caller
   * took it to do part of that preparing first (judging a draft's card):
   * the run prepares in it and ends it, instead of taking its own. Set it
   * on an environment for that one run alone.
   */
  turn?: Turn | undefined;
  /**
   * Told, once a run is planned and before any of its statements runs,
   * how many it runs at data sources: one for a question of one source,
   * one for each input of a question over several, whether or not the
   * cache answers it. Throwing refuses the run. An agent's call counts
   * them against its budgets.
   */
  statements?: ((count: number) => Promise<void>) | undefined;
  /**
   * Told what the run read in all, by the engine's account, where that came
   * after the run was recorded: some engines say it only once a statement
   * that was stopped or that failed has ended. May be told again. An
   * agent's call counts it against its budgets.
   */
  readLater?: ((read: RunRead) => void) | undefined;
}

/** The data source a run reads, as the pipeline needs it. */
export interface RunDatasource {
  id: string;
  engine: string;
  timeZone: string | null;
  cacheTtlSeconds: number | null;
  /** `ResultStore.forgotten` before this was read: another since, and the lifetime may have changed. */
  forgotten: number;
  settingsVersion: number;
  /** Raised when its tables or fields change; part of every cache key. */
  metadataGeneration: number;
  /** How many statements it runs at once, all servers together: its own setting, else its engine's default. */
  statementLimit: number;
  revision: number;
  /** The limit holds on each server instead (its engine's `statementLimitPerServer`). */
  limitPerServer: boolean;
  /**
   * The file of the copy a synced source's questions read, as the run was
   * prepared; null for a database and before the first copy. Absent for an
   * input of a question over several data sources, whose values are kept
   * only by its source's cache lifetime.
   */
  copy?: string | null;
}

/** A statement ready for the driver, and how to read its rows. */
export interface CompiledStatement {
  /** `kind` is the language's id: `sql` for the engine's SQL. */
  request: {
    kind: string;
    text: string;
    params: SqlParam[];
    kinds: ParamKind[];
    /** Set for a question written by hand run on its own (`RunRequest`). */
    byHand?: true;
  };
  /**
   * For a question written by hand run on its own: where each piece of its
   * text landed in `request.text`, to find in the text a place the engine
   * names.
   */
  marks?: RenderedSql["marks"];
  /** For a structured query, the columns as `describe()` gives them; null for SQL. */
  columns: QueryColumn[] | null;
  decoding: ColumnDecoding[] | null;
  /** Rows to keep; one more is asked for, so a cut is known. */
  maxRows: number;
  /** For a structured query whose rows come in no particular order: `ResultSet.someRows`. */
  someRows?: { of: number | null } | undefined;
  /** Whether its answer's table reads on, where a limit cuts it: `ResultSet.readsOn`. */
  readsOn?: ResultSet["readsOn"];
  aliases?: CompiledQuery["aliases"];
  /** SQL questions whose current columns must be checked on a cache miss. */
  native?: NativeRead[];
}

/** What `prepare` makes: queries ready to compile, and each authorized table's row policy. */
export interface PreparedRun {
  root: Query;
  /** The structured questions it is built on, with relative dates resolved, by id. */
  questions: Map<string, StructuredQuery>;
  /** By `readKey`; undefined for a table the person sees whole. */
  policies: Map<string, Expr | undefined>;
  maxRows: number;
}

/** The one object a run's phases fill in, in order. Hooks never see it: they get views (`hooks.ts`). */
export interface RunContext {
  readonly runId: string;
  readonly spec: RunSpec;
  readonly env: RunEnvironment;
  /** When the run began. */
  readonly startedAt: Date;
  /** `performance.now()` when the run began, for its duration. */
  readonly began: number;
  /**
   * When the run's time is up, as `Date.now()` milliseconds: its time limit
   * from when it began, covering every phase, plus every wait of its own
   * for a turn (its person's turn to prepare, a place, room for its
   * result, a place to combine), which have their own limit (`turnBy`).
   * It moves later as each wait ends (`ExecutionControl.pause`).
   */
  deadline: number;
  /**
   * When the run's wait for its turn ends, as `performance.now()`:
   * `queueWaitMs` from when it began, for every wait of its own together (a
   * place, room in memory, its server current). Time it spends waiting on
   * another run's execution, on this server or another, moves it later: a
   * run an execution passes to, or that claims a statement whose runner
   * stopped, has what is left of its own time.
   */
  turnBy: number;
  /** The question's timer may fire before its driver's, including while several inputs wait. */
  engineWaits?: Map<string, string>;
  question: QuestionRow | null;
  datasource: RunDatasource | null;
  driver: Driver | null;
  /** The engine's dialect; null for an engine that takes no SQL. */
  dialect: Dialect | null;
  /** A native query's language; null for a structured query. */
  language: NativeLanguage | null;
  zones: { report: string; source: string; weekStart: WeekStart } | null;
  bound: Bound | null;
  graph: SourceGraph | null;
  access: GraphAccess | null;
  prepared: PreparedRun | null;
  statement: CompiledStatement | null;
  cacheKey: string | null;
  /** A kept result found for the statement whose rows are not in memory: read in `execute`. */
  stored: StoredEntry | null;
  executed: CachedResult | null;
  /** Gives back the run's share of its result's memory; null when it holds none. */
  release: (() => void) | null;
  /** The copy its statement read (`PoolLease.copy`), once this run executed it. */
  readCopy?: string | null;
  /** Whether the rows came from the cache or from an identical statement already executing. */
  cacheHit: boolean;
  /** Whether the rows were kept from an earlier execution (the cache), not read now. */
  fromCache: boolean;
  result: HeldResultSet | null;
  /** What an answer of SQL says of its outputs, which its question learns its columns from. */
  outputs?: SeenOutput[];
  /** For a download: the rows written, and the limit that ended them before the answer's last. */
  downloaded: number | null;
  cut: DownloadCut | null;
  /**
   * What the run's statement read, by the engine's account, as last
   * reported (`RunOptions.reportRead`); null where the engine said nothing.
   */
  read: RunRead | null;
  /** Whether the run's record is written: a final read reported later updates it. */
  recorded: boolean;
  error: NoviError | null;
  /** A check (`checkOnly`): it compiles its statement and runs nothing. */
  checking?: boolean;
  /** For a question that reads several data sources: its plan and inputs (`plan`). */
  combined: CombinedRun | null;
  /** For a run that is an input of such a question: what makes it one. */
  input: InputReading | null;
  /** For such a question: the runs of its inputs that started, in order. */
  inputs: RunContext[] | null;
  /** For a window: what its statement reads, as `compile` built it. */
  window: WindowStatement | null;
  /** For a window: the reading it belongs to, opened or begun; its id is in the run's record. */
  reading: Reading | null;
  /** For a window: where it leaves its list, made in `normalize`. */
  windowEnd: ViewWindowEnd | null;
}

/** A window's statement, beside the run's: what its answer is made from. */
interface WindowStatement {
  built: WindowQuery;
  /** The columns of the question the view is of. */
  columns: QueryColumn[];
  list: string;
  place: Place | null;
}

type PhaseName =
  | "load"
  | "resolve"
  | "authorize"
  | "prepare"
  | "plan"
  | "compile"
  | "cache"
  | "execute"
  | "normalize";

/** The phases, in their one order, and the hook point after each. `record` follows whatever happened. */
const PHASES: readonly {
  name: PhaseName;
  run: (context: RunContext) => Promise<void>;
  after?: HookPoint;
}[] = [
  { name: "load", run: load },
  { name: "resolve", run: resolveGraph },
  { name: "authorize", run: authorize, after: "afterAuthorize" },
  { name: "prepare", run: prepare, after: "afterPrepare" },
  { name: "plan", run: planCombined },
  { name: "compile", run: compileStatement, after: "afterCompile" },
  { name: "cache", run: lookUpCache },
  { name: "execute", run: execute, after: "afterExecute" },
  { name: "normalize", run: normalize, after: "afterNormalize" },
];

/** A single run may start preparing before its query and context are known. */
export function startingRun(env: RunEnvironment): RunEnvironment {
  return { ...env, turnBy: turnDeadline(env) };
}

function turnDeadline(env: RunEnvironment): number {
  return env.turnBy ?? performance.now() + env.services.pipeline.limits.queueWaitMs;
}

function newContext(env: RunEnvironment, spec: RunSpec): RunContext {
  const limit = env.services.pipeline.limits.timeoutMs;
  return {
    runId: spec.runId ?? newId(env.services.clock.now().getTime()),
    spec,
    env,
    startedAt: env.services.clock.now(),
    began: performance.now(),
    deadline: Date.now() + Math.min(limit, spec.timeoutMs ?? limit),
    turnBy: turnDeadline(env),
    question: null,
    datasource: null,
    driver: null,
    dialect: null,
    language: null,
    zones: null,
    bound: null,
    graph: null,
    access: null,
    prepared: null,
    statement: null,
    cacheKey: null,
    stored: null,
    executed: null,
    release: null,
    cacheHit: false,
    fromCache: false,
    result: null,
    downloaded: null,
    cut: null,
    read: null,
    recorded: false,
    error: null,
    window: null,
    reading: null,
    windowEnd: null,
    combined: null,
    input: null,
    inputs: null,
  };
}

/** Runs the phases from `from` up to and including `until`, in their order. */
async function runPhases(context: RunContext, from: PhaseName, until: PhaseName): Promise<void> {
  let started = false;
  for (const phase of PHASES) {
    started ||= phase.name === from;
    if (!started) continue;
    checkTime(context);
    await phase.run(context);
    if (phase.after) await runHooks(context, phase.after);
    if (phase.name === until) return;
  }
}

/** A run's result, and the share of the server's result memory it holds until it is written. */
export interface HeldResult {
  result: HeldResultSet;
  /** The revision of the saved question that ran; null for a query the client composed. */
  questionRevision: number | null;
  /** For a window: its reading, and where it leaves its list. Null for a run of the whole answer. */
  window: ViewWindowEnd | null;
  /** Gives the memory back; call it once the result has been written (or dropped). */
  release(): void;
}

/**
 * Runs a query through every phase and returns its result, holding its
 * share of the server's result memory until `release`. Failures are
 * `NoviError`s fit for the person: the database's own text is kept only for
 * those who may write SQL on the source.
 */
export async function runHeld(env: RunEnvironment, spec: RunSpec): Promise<HeldResult> {
  const context = newContext(env, spec);
  try {
    await prepared(context, "cache");
    await env.statements?.(context.combined?.inputs.length ?? 1);
    await runPhases(context, "execute", "normalize");
    const release = context.release ?? (() => undefined);
    const questionRevision =
      spec.source.type === "question" ? (context.question?.revision ?? null) : null;
    return {
      result: need(context.result, "normalize"),
      questionRevision,
      window: context.windowEnd,
      release,
    };
  } catch (error) {
    context.release?.();
    context.error = await publicError(context, error);
    throw context.error;
  } finally {
    await record(context);
  }
}

/**
 * Runs the phases a run does before it takes a place at its data source,
 * from `load` up to `until`, in its person's turn (`PrepareTurns`): the one
 * its caller took for it (`RunEnvironment.turn`), or its own. The turn
 * ends with them, whatever happened.
 */
async function prepared(context: RunContext, until: PhaseName): Promise<void> {
  const turn = context.env.turn ?? (await preparingTurn(context));
  try {
    await runPhases(context, "load", until);
  } finally {
    turn.end();
  }
}

/**
 * Waits for the turn of the person a run of `kind` is for, to prepare it
 * (`PrepareTurns`); a run of the system, or a refresh, which does the work
 * of a run that had its turn, waits for none. The wait ends at `waitUntil`
 * (`performance.now()`) if sooner than `queueWaitMs` from now.
 */
export function takeTurn(env: RunEnvironment, kind: RunKind, waitUntil?: number): Promise<Turn> {
  return env.services.pipeline.turns.take(personOf(env, kind), env.signal, waitUntil ?? env.turnBy);
}

/**
 * Takes the person's turn to prepare a run (`takeTurn`): the wait for it is
 * a wait for a turn, so the run's deadline moves past it.
 */
export async function preparingTurn(context: RunContext): Promise<Turn> {
  const from = Date.now();
  const turn = await takeTurn(context.env, context.spec.kind, context.turnBy);
  context.deadline += Date.now() - from;
  return turn;
}

/** Waits for a turn (`wait`) with the run's time stopped by `pause` (`ExecutionControl.pause`). */
export async function waitingForTurn<T>(pause: () => () => void, wait: Promise<T>): Promise<T> {
  const resume = pause();
  try {
    return await wait;
  } finally {
    resume();
  }
}

/** Does `work`, the preparing of a request's runs that no one run does, in a turn of the person's. */
export async function inTurn<T>(env: RunEnvironment, work: () => Promise<T>): Promise<T> {
  const turn = await takeTurn(env, "ad-hoc");
  try {
    return await work();
  } finally {
    turn.end();
  }
}

/** Runs a query through every phase and returns its result, for work that uses it at once. */
export async function runQuery(env: RunEnvironment, spec: RunSpec): Promise<ResultSet> {
  const held = await runHeld(env, spec);
  held.release();
  return plainResult(held.result);
}

/** A statement for "View the SQL"; over several data sources, with each input's (`SqlStatement`). */
export interface ShownStatement {
  text: string;
  params: SqlParam[];
  inputs?: { source: string; name: string; text: string; params: SqlParam[] }[];
}

/**
 * The statement a structured query compiles to, for "View the SQL": every
 * phase up to `compile`, as a run the client composed. It needs `native` on
 * the source, since the text shows the person's row policies; over several
 * data sources, on each, and each input's statement is given with the one
 * that combines them. Nothing runs, and nothing is recorded.
 */
export async function compileOnly(env: RunEnvironment, spec: RunSpec): Promise<ShownStatement> {
  const context = newContext(env, spec);
  const needsNative = async (datasourceId: string) => {
    if (!(await env.scope.checker.sourceAccess(datasourceId)).native) {
      throw new NoviError(
        "forbidden",
        "Seeing a question's SQL needs permission to write SQL on its data source. Ask an administrator for it.",
      );
    }
  };
  const turn = await preparingTurn(context);
  try {
    await runPhases(context, "load", "load");
    await needsNative(need(context.datasource, "load").id);
    await runPhases(context, "resolve", "resolve");
    for (const id of need(context.graph, "resolve").sources.keys()) await needsNative(id);
    await runPhases(context, "authorize", "compile");
    const statement = need(context.statement, "compile");
    return {
      text: statement.request.text,
      params: statement.request.params,
      ...(context.combined ? { inputs: inputStatements(context) } : {}),
    };
  } catch (error) {
    throw await publicError(context, error);
  } finally {
    turn.end();
  }
}

/**
 * Checks a query as running it would, and runs nothing: every phase up to
 * `compile` (its authorization, row policies, and hooks to `afterCompile`
 * included), so a refusal the compiler makes for the engine is told before
 * anything runs. The statement is not given out, and nothing is recorded.
 * It takes no turn (`PrepareTurns`): it is called within one.
 */
export async function checkOnly(env: RunEnvironment, spec: RunSpec): Promise<SourceGraph> {
  const context: RunContext = { ...newContext(env, spec), checking: true };
  try {
    await runPhases(context, "load", "compile");
    return need(context.graph, "resolve");
  } catch (error) {
    throw await publicError(context, error);
  }
}

/** The columns' keys in a file of JSON lines, each as JSON. */
export const jsonKeys = (columns: readonly { displayName: string }[]): string[] =>
  fileColumnNames(columns, (name) => JSON.stringify(name));

/**
 * What a download tells its driver of its file (`RunOptions.file`). Nothing
 * for an Excel file, whose rows are written here, nor for the JSON lines of
 * SQL: they are keyed by its columns' names, which are known once it runs.
 */
function fileRows(statement: CompiledStatement, format?: DownloadFormat): FileRows | undefined {
  const { columns, decoding, maxRows } = statement;
  if (format === "xlsx") return undefined;
  if (format !== "jsonl") return { decoding, maxRows };
  return columns ? { decoding, maxRows, keys: jsonKeys(columns) } : undefined;
}

/** One column of a download: its heading, and how its values are written. */
export interface DownloadColumn extends FileColumn {
  displayName: string;
}

/** A download under way: its statement is running, and its rows are read as they are written. */
export interface OpenDownload {
  /** The run's id, by which the person asks how the download ended (`access/downloads.ts`). */
  id: string;
  /** Key after authorization and compilation, only for a sending's attachments. */
  attachmentKey?: string;
  columns: DownloadColumn[];
  /** The most rows the file may hold. */
  maxRows: number;
  /** The rows, a batch at a time, as the driver hands them over, some written already, and how they ended. */
  batches: AsyncIterator<RowBatch, RunEnd>;
  /** For a synced source: when the copy the file is read from was taken. Null otherwise. */
  asOf: Date | null;
  /** The zone the run reports times in (the instance's report zone). */
  timeZone: string;
  /** The zone that times its data source stores without one are of. */
  sourceTimeZone: string;
  /**
   * When the download's time is up, as `Date.now()` milliseconds: its
   * file, written to its last byte, ends by then or is broken there.
   */
  deadline: number;
  /** Stops the statement. */
  stop(): void;
  /**
   * Gives back its place at the data source once every row it writes has
   * been read from it (once the engine's work has ended). Once; `finish`
   * does it too.
   */
  release(): void;
  /**
   * Ends the download, once: `error` when it failed or was stopped, `cut`
   * when a limit ended its file before its answer's last row. Gives back
   * what it holds (`release`, and a combined answer's memory, held until
   * then, while its file is read) and records the run with the rows
   * written. Settles once that is recorded, or could not be: before what
   * follows a record, extensions' work included.
   */
  finish(rows: number, error?: unknown, cut?: DownloadCut | null): Promise<void>;
}

/**
 * Starts a download: every phase up to `compile`, as `spec` says (its
 * authorization, row policies, and hooks to `afterCompile` included), then
 * a place at the data source and the statement, with the download's own
 * row limit (`prepare`), time limit, and byte budget. A report can reuse
 * a complete attachment within this sending after the same checks. For
 * an open download the caller must call `finish`, which also closes any
 * temporary file held through a column check.
 */
export function openDownload(env: RunEnvironment, spec: RunSpec): Promise<OpenDownload>;
export function openDownload(
  env: RunEnvironment,
  spec: RunSpec,
  files: ReadonlyMap<string, Buffer>,
): Promise<OpenDownload | Buffer>;
export async function openDownload(
  env: RunEnvironment,
  spec: RunSpec,
  files?: ReadonlyMap<string, Buffer>,
): Promise<OpenDownload | Buffer> {
  const context = newContext(env, {
    ...spec,
    kind: env.scope.checker.report ? "subscription-csv" : "download",
  });
  const { services } = env;
  const { limits, gate, stops } = services.pipeline;
  context.deadline = Date.now() + limits.downloadTimeoutMs;
  const stopper = new AbortController();
  // The server stopping cancels it too, which ends its file.
  const signal = AbortSignal.any([env.signal, stopper.signal, services.pipeline.lifetime]);
  const lingering: Promise<unknown>[] = [];
  let release: (() => void) | null = null;
  let pool: PoolLease | null = null;
  let closeFile: (() => Promise<void>) | null = null;
  /** A combined answer's memory, held until its file has been read, or the download ends. */
  let answer: (() => void) | null = null;
  const letGo = () => {
    const held = answer;
    answer = null;
    held?.();
  };
  const giveBack = () => {
    // A place also bounds temporary storage until the file is closed.
    if (closeFile) lingering.push(closeFile());
    closeFile = null;
    const place = release;
    const leased = pool;
    release = null;
    pool = null;
    const done = () => {
      place?.();
      leased?.release();
    };
    if (lingering.length === 0) done();
    else void Promise.allSettled(lingering).then(done);
  };
  try {
    await prepared(context, "compile");
    const attachmentKey =
      files && env.scope.checker.report
        ? JSON.stringify([
            context.question?.revision,
            context.combined ? combinedKey(context) : statementKey(context),
          ])
        : undefined;
    const previous = attachmentKey && files?.get(attachmentKey);
    if (previous) {
      context.cacheHit = true;
      await record(context);
      return previous;
    }
    const source = need(context.datasource, "load");
    let statement = need(context.statement, "compile");
    let handle: RunHandle;
    if (context.combined) {
      // Its inputs run as any run's; the step that combines them ends, and is held, before the file starts.
      const combining = await openCombined(context, signal, {
        // One more than kept, so a file cut by the limit is known to be.
        maxRows: statement.maxRows + 1,
      });
      answer = combining.close;
      handle = combining.handle;
      statement = combining.statement;
      context.statement = statement;
    } else {
      const waitStarted = Date.now();
      const place = await gate.enter(admission(context), {
        signal,
        waitUntil: context.turnBy,
        pause: () => {
          const from = Date.now();
          return () => {
            context.deadline += Date.now() - from;
          };
        },
      });
      release = place;
      context.deadline += Date.now() - waitStarted;
      const linger = (stopped: Parameters<NonNullable<RunOptions["lingering"]>>[0]) =>
        lingering.push(
          stops.track(stopped, services.logger, { runId: context.runId, datasourceId: source.id }),
        );
      const checked = await reach(async () => {
        const leased = await leaseForRun(context, source.id);
        pool = leased;
        checkTime(context);
        return runStatement(context, leased.connection, statement, {
          signal,
          place,
          // One more than kept, so a file cut by the limit is known to be.
          maxRows: statement.maxRows + 1,
          maxBytes: limits.downloadMaxBytes,
          maxRowBytes: limits.downloadMaxRowBytes,
          // Rows that wait for a last check of their columns (`checkedDownload`) wait as rows.
          ...(statement.native?.length ? {} : { file: fileRows(statement, spec.format) }),
          reportRead: readReporter(context),
          lingering: linger,
        });
      });
      if (checked.verify) {
        const buffered = await checkedDownload(
          checked,
          checked.verify,
          services.secrets,
          statement.maxRows,
          limits.downloadMaxBytes,
          () => checkWork(context, signal),
        );
        closeFile = buffered.close;
        handle = buffered.handle;
      } else handle = checked;
    }
    const columns = handle.columns.map((column, index): DownloadColumn => {
      const described = statement.columns?.[index];
      return {
        displayName: described?.displayName ?? nativeName(column.name, index),
        ...fileColumn(column, statement.decoding?.[index]),
      };
    });
    let finished = false;
    return {
      id: context.runId,
      columns,
      ...(attachmentKey ? { attachmentKey } : {}),
      maxRows: statement.maxRows,
      asOf: (pool as PoolLease | null)?.asOf ?? null,
      timeZone: need(context.zones, "load").report,
      sourceTimeZone: need(context.zones, "load").source,
      batches: handle.batches[Symbol.asyncIterator](),
      deadline: context.deadline,
      stop: () => stopper.abort(),
      release: giveBack,
      async finish(rows, error, cut = null) {
        if (finished) return;
        finished = true;
        context.downloaded = rows;
        context.cut = cut;
        if (error !== undefined) context.error = await publicError(context, error);
        giveBack();
        letGo();
        // Its file waits for the row that says how it ended, and for nothing after it: what
        // extensions do then (`afterRecord`) may take its time, and holds nobody's file.
        await new Promise<void>((resolve) => void record(context, resolve).then(resolve));
      },
    };
  } catch (error) {
    giveBack();
    letGo();
    context.error = await publicError(context, error);
    await record(context);
    throw context.error;
  }
}

/**
 * Decides whether a query may run as `spec` says, without running it: the
 * load, resolve, and authorize phases, and nothing after (no hooks, no
 * record). Saving a question's query uses it, so saving and running decide
 * alike. Returns the resolved graph. It takes no turn (`PrepareTurns`):
 * judging a draft's card calls it within the card's.
 */
export async function authorizeOnly(env: RunEnvironment, spec: RunSpec): Promise<SourceGraph> {
  const context = newContext(env, spec);
  try {
    await load(context, true);
    await resolveGraph(context);
    await authorize(context);
    return need(context.graph, "resolve");
  } catch (error) {
    throw await publicError(context, error);
  }
}

// ---------------------------------------------------------------------------
// Phases
// ---------------------------------------------------------------------------

/** Stops a run that was cancelled or whose time is up, or that its stopping server refuses. */
export function checkTime(context: RunContext): void {
  checkWork(context, context.env.signal);
}

/**
 * Stops work done under `signal` whose time is up, or that its stopping
 * server refuses. Inside an execution `signal` is the execution's own,
 * which ends only when no run waits on it: the run it runs as may have
 * left while others wait for it, and its leaving ends nothing of theirs.
 */
export function checkWork(context: RunContext, signal: AbortSignal): void {
  if (signal.aborted) throw cancelled();
  if (context.env.services.pipeline.lifetime.aborted && context.spec.kind !== "refresh") {
    throw stopping();
  }
  if (Date.now() >= context.deadline) throw timedOut();
}

/** `deciding`: nothing is run after, so the data source's row may be one its request has read. */
async function load(context: RunContext, deciding = false): Promise<void> {
  const { services, scope } = context.env;
  const { spec } = context;
  const rootId = spec.source.type === "question" ? spec.source.questionId : undefined;
  scope.checker.requireReportRun(
    spec.kind,
    spec.origin,
    rootId,
    spec.dashboardId,
    undefined,
    spec.values,
  );
  let query: Query;
  if (spec.source.type === "question") {
    const row = await scope.question(spec.source.questionId);
    if (!row || !(await scope.canViewQuestion(row))) {
      // A card is on a dashboard the person may see: its question is refused, not hidden.
      if (row && spec.kind === "card") {
        throw new NoviError("forbidden", "You do not have access to this question.");
      }
      throw unseen("question");
    }
    scope.checker.requireReportRun(
      spec.kind,
      spec.origin,
      rootId,
      spec.dashboardId,
      row.revision,
      spec.values,
    );
    context.question = row;
    query = row.query;
  } else {
    query = spec.source.query;
  }

  // Whether the subject may use the source at all is decided before it is looked for: what is
  // read of it (that it exists, its engine, what its engine takes) is told only to those who may.
  // A saved question they may see names its source already, and is refused as before.
  if (!(await scope.checker.hasAnyDataAccess(query.datasourceId))) {
    throw spec.source.type === "question"
      ? new NoviError(
          "forbidden",
          "You may see this question, but not the data it reads. Ask an administrator for access to the data.",
        )
      : unseenSource();
  }
  const forgotten = services.pipeline.cache.forgotten(query.datasourceId);
  const source = deciding
    ? await scope.runSource(query.datasourceId)
    : await readRunSource(services.db, query.datasourceId);
  if (!source) throw unseenSource();
  const engine = services.engines.get(source.engine);
  const driver = engine?.driver;
  context.datasource = {
    ...source,
    forgotten,
    statementLimit:
      source.statementLimit ?? driver?.defaultStatementLimit ?? DEFAULT_STATEMENT_LIMIT,
    limitPerServer: driver?.statementLimitPerServer === true,
  };
  if (!engine || !driver) {
    throw new NoviError(
      "unsupported",
      `This server has no driver for the engine "${source.engine}". It may have been removed from this build.`,
    );
  }
  // What the engine takes is said by the names of its languages (`EngineDefinition.languages`).
  const takes = languageNames(engine);
  const dialect = engine.dialect ?? null;
  if (query.type === "structured" && (!driver.capabilities.structured || dialect === null)) {
    throw new NoviError(
      "unsupported",
      takes === null
        ? "This data source cannot run questions built without SQL."
        : `This data source cannot run questions built without SQL. Write the question in ${takes}, which its engine takes.`,
    );
  }
  if (query.type === "native" && !driver.capabilities.native) {
    throw new NoviError("unsupported", "This data source does not take questions written by hand.");
  }
  const language = query.type === "native" ? queryLanguage(engine, query.language) : undefined;
  if (query.type === "native" && language === undefined) {
    throw new NoviError(
      "unsupported",
      `This data source does not take questions written in “${query.language}”. Write it in ${takes ?? "a language its engine takes"}.`,
    );
  }
  // Values are bound, never written into a statement's text: an engine that
  // takes no bound values runs no question built without SQL, and its
  // languages take no tags (`NativeSyntax.tagKinds`), which the template
  // reader refuses as it reads them.
  if (!driver.capabilities.binds && query.type === "structured") {
    throw new NoviError(
      "unsupported",
      "This data source's engine takes a query only as text, without values apart from it, so Novi cannot run questions built without SQL on it: they compare columns with values. Write the question in the engine's own language instead.",
    );
  }
  context.driver = driver;
  context.dialect = dialect;
  context.language = language ?? null;

  const { timeZone, weekStart } = calendarOf(query, source.timeZone, await scope.settings());
  context.zones = { report: timeZone, source: source.timeZone ?? "UTC", weekStart };
  context.bound = bindValues(query, spec.wiring, spec.values ?? {});
}

async function resolveGraph(context: RunContext): Promise<void> {
  const bound = need(context.bound, "load");
  context.graph = await resolveQuery(context, bound.query);
}

/** Resolves what a query reads, as the run reads it. */
function resolveQuery(context: RunContext, query: Query): Promise<SourceGraph> {
  const { engines } = context.env.services;
  const own = need(context.datasource, "load").id;
  return resolveSources(context.env.scope, query, {
    rootQuestionId: context.question?.id ?? context.spec.replaces,
    rootScope: context.spec.origin === "saved" ? "all" : "visible",
    // Each query with its own source's functions; without a dialect only a native query runs.
    resolve: (source) =>
      optionsFor(
        context,
        source.id === own ? (context.dialect ?? undefined) : engines.get(source.engine)?.dialect,
      ),
    checkpoint: () => checkTime(context),
  });
}

async function authorize(context: RunContext): Promise<void> {
  const graph = need(context.graph, "resolve");
  const bound = need(context.bound, "load");
  context.access = await authorized(context, graph, bound, (access) =>
    openWindowReading(context, access),
  );
  if (context.question && graph.root.resolved) {
    const conflict = builderConflict(context.question, outputColumns(graph.root.resolved));
    if (conflict) throw new NoviError("invalid-query", conflict);
  }
  // A listing reads what its query reads and its column, which may be of another table (through
  // foreign keys): both are decided, and the tables of both are authorized for the run.
  const listing = context.spec.listing;
  if (listing && bound.query.type === "structured") {
    const listed = await resolveQuery(context, listingQuery(bound.query, listing));
    const access = await authorized(context, listed, bound);
    for (const [key, table] of access.tables) context.access.tables.set(key, table);
  }
}

/**
 * Decides whether the run may read what `graph` reads, as `authorize`
 * says; `allowed` runs once the person is let read it, before what is
 * wrong with the query is said.
 */
async function authorized(
  context: RunContext,
  graph: SourceGraph,
  bound: Bound,
  allowed?: (access: GraphAccess) => void,
): Promise<GraphAccess> {
  const access = await inspectAccess(context.env.scope.checker, graph);
  // What was found is authorized first: the diagnostics of what was not can
  // name tables and columns, so only someone who may read the rest gets them.
  requireFound(access, context.spec.origin);
  // What cannot be bound to a table refuses the run; the diagnostics say where.
  if (!access.bound)
    throw (
      invalidQuery(context, graph, bound) ??
      new NoviError("forbidden", "What this query reads could not be decided, so it was not run.")
    );
  requireAccess(access, context.spec.origin);
  allowed?.(access);
  const invalid = invalidQuery(context, graph, bound);
  if (invalid) throw invalid;
  return access;
}

/**
 * The reading a window goes on from, opened only once the run is
 * authorized (a person refused is refused as the whole run refuses them,
 * whatever token they send) and before anything else is said of the
 * window: a reading that no longer stands for what it reads (its source's
 * settings or metadata changed, the person's row policies changed, a
 * question it is built on or what Novi chose in it changed, or it is older
 * than it may be) ends here, so the page says its rows are out of date,
 * not why the question, its order, or its place would not run now.
 * A question over several data sources has no reading to go on from: its
 * window is refused in its own words (`severalSources`), whatever token it
 * names.
 */
function openWindowReading(context: RunContext, access: GraphAccess): void {
  const window = context.spec.window;
  if (window === undefined || window.token === null) return;
  if (need(context.graph, "resolve").combined) return;
  const { services } = context.env;
  const reading = openReading(services.secrets, window.binding, window.token);
  const source = need(context.datasource, "load");
  if (readingExpired(reading, source, services.clock.now().getTime())) throw expired();
  if (reading.policies !== policiesDigest(tablePolicies(context, access))) throw expired();
  if (reading.basis !== basisDigest(context)) throw expired();
  context.reading = reading;
}

/** Each table's row policy as its own source's engine runs it, by the table's key; undefined for none. */
function tablePolicies(context: RunContext, access: GraphAccess): Map<string, Expr | undefined> {
  const { subject } = context.env;
  const attributes = subject.type === "user" ? subject.attributes : {};
  const policies = new Map<string, Expr | undefined>();
  for (const [key, table] of access.tables) {
    const dialect = dialectOf(context, table.datasourceId);
    policies.set(
      key,
      tablePolicy(table, attributes, optionsFor(context, dialect), holdsNumber(dialect)),
    );
  }
  return policies;
}

/** What a reading holds of the row policies it was read under: another digest is another answer. */
const policiesDigest = (policies: ReadonlyMap<string, Expr | undefined>): string =>
  digestOf(Object.fromEntries([...policies].map(([key, policy]) => [key, policy ?? null])));

/**
 * What a reading holds of all its question stands on besides its own text,
 * which the reading's target is: each question it is built on, however far
 * down, as that asks and by the columns read of one written in SQL; what
 * Novi chose in each and in its own; and the calendar its days are of.
 */
function basisDigest(context: RunContext): string {
  const { root, questions } = need(context.graph, "resolve");
  const chosen = (resolved: ResolvedQuery | null) => resolved && choicesTaken(resolved);
  return digestOf(
    need(context.zones, "load"),
    chosen(root.resolved),
    [...questions].map(([id, { row, resolved, columns }]) => [
      id,
      row.query,
      resolved === null ? columns : chosen(resolved),
    ]),
  );
}

/** What the first variable a query written in SQL cannot run without, and has no default for, is called; null when there is none. */
function lackingDefault(
  context: RunContext,
  graph: SourceGraph,
  query: NativeQuery,
): string | null {
  const source = graph.sources.get(query.datasourceId);
  const engine = source && context.env.services.engines.get(source.engine);
  const syntax = engine && queryLanguage(engine, query.language)?.syntax;
  return neededVariables(query, syntax).find((need) => !need.hasDefault)?.label ?? null;
}

/**
 * The refusal for a graph with errors: the dashboard filter wired to what
 * is gone or of another type now, the root's diagnostics with their paths, or the first invalid
 * question.
 */
function invalidQuery(context: RunContext, graph: SourceGraph, bound: Bound): NoviError | null {
  // Only a run of the SQL itself can supply the names and types for this revision.
  for (const [id, node] of graph.questions) {
    if (node.row.query.type === "native" && node.columns.length === 0) {
      // One that lacks a default has perhaps been run since, with a value given: its columns are
      // read from a run with none (`resolveSources` let only who may see it come this far).
      const lacking = lackingDefault(context, graph, node.row.query);
      return new NoviError(
        "invalid-query",
        lacking
          ? `This is built on “${node.row.name}”, whose variable “${lacking}” needs a default. Give it one and run it, then try again: its columns are read once it has run with that.`
          : `This is built on “${node.row.name}”, which is written in SQL and has not been run since its SQL changed. Run it, then try again.`,
        // A page that finds each column missing says this instead (`columnsUnknown`).
        { details: { questionId: id, columnsUnknown: true } },
      );
    }
  }
  const errors = graphErrors(graph);
  if (!errors) return null;
  const filter = errors.questionId === null ? filterOf(bound, errors.diagnostics) : null;
  if (filter) {
    const mismatch = errors.diagnostics.find(
      (diagnostic) =>
        diagnostic.code === "type-mismatch" && filterOf(bound, [diagnostic]) === filter,
    );
    return mismatch ? mismatchedWire(filter, mismatch.message) : staleWire(filter);
  }
  const missing = errors.diagnostics.find((d) => d.missingColumn);
  if (missing?.missingColumn) {
    const { questionId } = missing.missingColumn;
    const node = graph.questions.get(questionId);
    if (node?.row.query.type === "native")
      return new NoviError(
        "invalid-query",
        `“${node.row.name}” has changed. ${missing.message} Run this question again after your edit.`,
        { details: { questionId } },
      );
  }
  if (errors.questionId !== null) {
    return new NoviError(
      "invalid-query",
      "A saved question this reads is not valid. Open it to see what to fix.",
      { details: { questionId: errors.questionId } },
    );
  }
  return new NoviError(
    "invalid-query",
    errors.diagnostics[0]?.message ?? "The query is not valid.",
    {
      details: {
        diagnostics: errors.diagnostics.map(({ missingColumn, ...diagnostic }) =>
          missingColumn && !generatedName(missingColumn.name)
            ? { ...diagnostic, missingColumn }
            : diagnostic,
        ) as unknown as Json,
      },
    },
  );
}

/**
 * The instant a run's relative periods are computed from: its request's,
 * or for a window of a reading, the reading's, so they stay where its
 * first window put them.
 */
function runNow(context: RunContext): number {
  return context.reading?.now ?? context.env.now;
}

async function prepare(context: RunContext): Promise<void> {
  const { env, spec } = context;
  // Everything prepared here is run, but for a check, which compiles and runs nothing: an agent
  // reads rows only when its person allowed it.
  if (!context.checking) env.scope.checker.requireRows();
  const access = need(context.access, "authorize");
  const graph = need(context.graph, "resolve");
  const bound = need(context.bound, "load");
  // A value it needs and lacks: refused once authorized, so the refusal says nothing it should not.
  if (bound.missing) throw bound.missing;
  const zones = need(context.zones, "load");
  // Nor does a question over several data sources read on (`SEVERAL_SOURCES`): refused once
  // authorized, before its inputs are planned.
  if ((spec.window !== undefined || spec.order !== undefined) && graph.combined) {
    throw severalSources();
  }

  // A window of a reading goes on from it, opened once authorized (`openWindowReading`).
  const window = spec.window;
  const now = runNow(context);
  const policies = tablePolicies(context, access);

  // What is compiled, and described with the answer, names each unit of time. The units come from
  // the question with its relative periods still relative: how long one is, which does not change
  // as the clock moves, and so neither does its unit.
  // One "now" for the whole request; the function truncates it to each unit.
  const prepared = (resolved: ResolvedQuery) =>
    resolveRelativeTimes(withUnitsTaken(resolved), now, zones.report, zones.weekStart);
  const nested = new Map<string, StructuredQuery>();
  for (const [id, node] of graph.questions) {
    if (node.resolved !== null) nested.set(id, prepared(node.resolved));
  }

  const limits = env.services.pipeline.limits;
  // A download wants every row, up to its own limit; a result shown in the app, fewer.
  let maxRows =
    spec.kind === "download" || spec.kind === "subscription-csv"
      ? limits.downloadMaxRows
      : limits.maxRows;
  // A listing groups its last step.
  if (
    bound.query.type === "structured" &&
    spec.kind !== "download" &&
    spec.kind !== "subscription-csv" &&
    !spec.listing
  ) {
    const last = graph.root.resolved?.stages.at(-1);
    if (last && !last.grouped && last.limit === undefined) maxRows = limits.defaultRows;
  }
  if (spec.rowLimit !== undefined) maxRows = Math.max(1, Math.min(maxRows, spec.rowLimit));
  if (spec.describes && !context.dialect?.nativeColumns.checkValue) maxRows = 1;
  // A window holds what it asks for, within the server's limit; totals are one row.
  if (window !== undefined) {
    const asked = window.window;
    const rows =
      asked.part === "totals" ? 1 : asked.part === "cells" ? asked.rows.length : asked.limit;
    maxRows = Math.min(limits.maxRows, rows);
  }

  let root: Query = graph.root.resolved === null ? bound.query : prepared(graph.root.resolved);
  // Over one data source a listing runs as it is; over several it is planned (`planCombined`).
  if (spec.listing && root.type === "structured" && !graph.combined) {
    root = listingQuery(root, spec.listing);
  }
  context.prepared = {
    root,
    questions: nested,
    policies,
    maxRows,
  };
}

async function compileStatement(context: RunContext): Promise<void> {
  if (context.combined) return compileCombined(context);
  const graph = need(context.graph, "resolve");
  const access = need(context.access, "authorize");
  const prepared = need(context.prepared, "prepare");
  const zones = need(context.zones, "load");
  const bound = need(context.bound, "load");
  const source = need(context.datasource, "load");
  const options = optionsFor(context, context.dialect ?? undefined);
  const now = runNow(context);
  const times = {
    reportTimeZone: zones.report,
    sourceTimeZone: zones.source,
    weekStart: zones.weekStart,
  };

  // What a native question's field filter reads, the same whether it runs
  // alone or is built on.
  const field = (field: NonNullable<TemplateTag["field"]>) =>
    graph.metadata
      .get({ schema: field.schema, table: field.table })
      ?.relation.columns.find((column) => column.name === field.column);

  const overView = context.spec.window !== undefined || context.spec.order !== undefined;
  if (prepared.root.type === "native" && !overView) {
    const root = prepared.root;
    const language = need(context.language, "load");
    const rendered = (() => {
      try {
        return renderNative(root, bound.tagValues, language, {
          ...times,
          now,
          functions: options.functions,
          field,
        });
      } catch (error) {
        throw namingTag(error, context.spec.wiring);
      }
    })();
    context.statement = {
      request: {
        kind: language.id,
        text: rendered.text,
        params: rendered.params,
        kinds: rendered.kinds,
        byHand: true,
      },
      ...(rendered.marks ? { marks: rendered.marks } : {}),
      columns: null,
      decoding: null,
      maxRows: prepared.maxRows,
    };
    return;
  }

  const dialect = need(context.dialect, "load");
  const columns = graphColumns(graph);
  const nested: Record<string, NestedQuestion> = {};
  for (const [id, node] of graph.questions) {
    const query = prepared.questions.get(id);
    if (node.row.query.type === "native") {
      // Only SQL is embedded in SQL: a question in another of the engine's languages is not built on.
      if (node.row.query.language !== SQL_LANGUAGE) {
        throw new NoviError(
          "unsupported",
          `This is built on “${node.row.name}”, which is not written in SQL. A question can be built only on questions written in SQL.`,
          { details: { questionId: id } },
        );
      }
      nested[id] = { type: "native", query: node.row.query, values: {} };
    } else if (query) {
      nested[id] = {
        type: "structured",
        resolved: await graph.metadata.resolve(query, columns, "all", asSource(options)),
      };
    }
  }
  const scope = context.spec.origin === "saved" ? "all" : "visible";
  const rowPolicy = (table: { schema: string | null; table: string }) => {
    const key = readKey({ datasourceId: source.id, schema: table.schema, table: table.table });
    if (!access.tables.has(key)) {
      throw new NoviError(
        "forbidden",
        "This query reads a table that was not authorized for this run, so it was not run.",
      );
    }
    return prepared.policies.get(key);
  };
  if (overView) {
    const root = prepared.root;
    const own: NestedQuestion =
      root.type === "native"
        ? nativeOfWindow(context, root)
        : {
            type: "structured",
            resolved: await graph.metadata.resolve(root, columns, scope, options),
          };
    const compiling = { ...times, now, field, rowPolicy };
    if (context.spec.window !== undefined) compileWindow(context, own, nested, compiling);
    else compileOrdered(context, own, nested, compiling);
    return;
  }
  if (prepared.root.type !== "structured") throw new Error("A native query is compiled above.");
  const resolved = await graph.metadata.resolve(prepared.root, columns, scope, options);
  const compiled = compile(resolved, dialect, {
    ...times,
    // One more than kept, so a result cut by the limit is known to be.
    maxRows: prepared.maxRows + 1,
    now,
    field,
    questions: nested,
    rowPolicy,
    choices: context.spec.choices,
  });
  // Rows in no particular order are some rows of a table read whole, whose
  // count stands for what they are some of where no row policy narrows it.
  const rows = rowsOf(resolved);
  let someRows: CompiledStatement["someRows"];
  if (rows.order === "none") {
    // Of how many: told only as a reading's estimate is, where the answer is a table whole.
    someRows = { of: wholeTableEstimate(resolved, (table) => tableAccessOf(context, table)) };
  }
  context.statement = {
    ...compiled,
    maxRows: prepared.maxRows,
    ...(someRows === undefined ? {} : { someRows }),
    readsOn: readsOnOf(
      { resolved, columns: outputColumns(resolved), unconditioned: unconditioned(prepared) },
      viewEngine(dialect),
      null,
    ),
  };
}

/** The person's access to a table of the run's own source, as the run was authorized. */
function tableAccessOf(context: RunContext, table: TableSource): TableAccess | undefined {
  const source = need(context.datasource, "load");
  return need(context.access, "authorize").tables.get(
    readKey({ datasourceId: source.id, ...table }),
  )?.access;
}

/** Whether no row policy conditions what a run reads. */
const unconditioned = (prepared: PreparedRun): boolean =>
  [...prepared.policies.values()].every((policy) => policy === undefined);

/**
 * A question written by hand, as the question a window's view is of: SQL
 * only, as for a question built on it. Its columns are the saved
 * question's, or those the client sent where the question is not saved or
 * has none remembered; a reading keeps the first window's, and a window
 * with others is refused.
 */
function nativeOfWindow(
  context: RunContext,
  root: Extract<Query, { type: "native" }>,
): Extract<NestedQuestion, { type: "native" }> {
  if (root.language !== SQL_LANGUAGE) {
    throw new NoviError("unsupported", NOT_SQL, { details: { reading: "language" } });
  }
  return {
    type: "native",
    query: root,
    values: need(context.bound, "load").tagValues,
    whole: true,
  };
}

/**
 * The columns of a question written in SQL that a window or a download in
 * the order on screen reads, checked against a window's reading: those the
 * run that answered the page read, sealed for the person and the statement
 * (`sealColumns`) and sent back as `sent` says, or else those its saved
 * question remembers. Never what the page says they are.
 */
function writtenColumns(
  context: RunContext,
  sent: { columns: string | null; reader: string },
): QueryColumn[] {
  const sealed =
    sent.columns === null
      ? null
      : openColumns(context.env.services.secrets, sent.reader, statementOf(context), sent.columns);
  const saved = context.question ? availableColumns(context.question) : null;
  const columns = sealed ?? (saved !== null && saved.length > 0 ? saved : null);
  if (columns === null) {
    throw new NoviError(
      "invalid-request",
      "Run this SQL once before its table reads on, so Novi knows its columns.",
    );
  }
  const digest = digestOf(columns);
  const reading = context.reading;
  if (reading !== null && reading.columns !== digest) throw expired();
  return columns;
}

/** What the run's statement written in SQL is, as its columns are sealed for it (`writtenStatement`). */
function statementOf(context: RunContext): string {
  return writtenStatement(
    need(context.datasource, "load").id,
    need(context.prepared, "prepare").root,
    need(context.bound, "load").tagValues,
  );
}

/**
 * The answer's columns sealed for the person, where its table is of SQL,
 * which reads on as it is or once a header sorts it
 * (`ResultSet.sealedColumns`); nothing otherwise.
 */
function sealedColumnsOf(
  context: RunContext,
  columns: readonly ResultColumn[],
): { sealedColumns?: string } {
  const { subject } = context.env;
  const root = need(context.prepared, "prepare").root;
  if (subject.type !== "user" || root.type !== "native" || root.language !== SQL_LANGUAGE) {
    return {};
  }
  const sealed = sealColumns(
    context.env.services.secrets,
    readerOf(subject.userId),
    statementOf(context),
    columns.map(asQueryColumn),
  );
  return sealed === null ? {} : { sealedColumns: sealed };
}

/**
 * Compiles a window: the view as a stage over the question (`windowQuery`),
 * from its place, in the order its list is read in, skipping what it skips
 * within the server's bound, at most its limit and one row more.
 */
function compileWindow(
  context: RunContext,
  own: NestedQuestion,
  nested: Record<string, NestedQuestion>,
  options: Omit<Parameters<typeof compile>[2], "maxRows" | "offset" | "questions" | "reads">,
): void {
  const { services } = context.env;
  const run = context.spec.window as WindowRun;
  const dialect = need(context.dialect, "load");
  const prepared = need(context.prepared, "prepare");
  const source = need(context.datasource, "load");
  const resolvedRoot: ResolvedQuery | null = own.type === "structured" ? own.resolved : null;
  const columns =
    resolvedRoot === null
      ? writtenColumns(context, { columns: run.columns, reader: run.binding.reader })
      : outputColumns(resolvedRoot);
  const problem = viewProblem(run.view, columns);
  if (problem !== null) throw new NoviError("invalid-request", problem.message);
  const order = windowOrder(
    run.view,
    run.window.part,
    { resolved: resolvedRoot, columns, unconditioned: unconditioned(prepared) },
    viewEngine(dialect),
  );
  // The reading the window belongs to: its first window begins it. A reading gone on from was
  // checked when it was opened (`openWindowReading`).
  const now = services.clock.now().getTime();
  context.reading ??= {
    id: newId(now),
    startedAt: now,
    now: context.env.now,
    settingsVersion: source.settingsVersion,
    metadataGeneration: source.metadataGeneration,
    asOf: null,
    estimate:
      resolvedRoot === null
        ? null
        : wholeTableEstimate(resolvedRoot, (table) => tableAccessOf(context, table)),
    columns: resolvedRoot === null ? digestOf(columns) : null,
    basis: basisDigest(context),
    policies: policiesDigest(prepared.policies),
  };
  const reading = context.reading;
  const window = run.window;
  checkPivotReading(reading, run);
  const list = listOf(run.view, window, order);
  let place: Place | null = null;
  if ("after" in window) {
    if (window.after !== null) {
      if (run.token === null) throw expired();
      place = openPlace(services.secrets, reading.id, list, window.after);
    }
    // A jump is bounded in its own words; the rows a place counts are bounded where it is made
    // (`windowAnswer`), so a window skips at most twice the bound.
    const bound = services.pipeline.limits.maxSkipRows;
    if (window.skip > bound) throw tooFar(bound);
    if ((place?.equal ?? 0) > bound) throw new NoviError("invalid-request", INDISTINCT);
  }
  const built = windowQuery({
    datasourceId: source.id,
    columns,
    view: run.view,
    order,
    window,
    place,
    engine: viewEngine(dialect),
  });
  if (isViewRefusal(built)) {
    throw new NoviError("unsupported", built.message, { details: { reading: built.code } });
  }
  if (built === null) {
    throw new NoviError(
      "invalid-request",
      "This table cannot go on from there: its groups changed. Refresh the table.",
    );
  }
  // One more than kept, so a window with more after it is known to have them.
  const compiled = compileOverQuestion(context, built.query, columns, own, nested, {
    ...options,
    maxRows: prepared.maxRows + 1,
    offset: built.offset,
    reads: run.view.pivot ? "pivot" : undefined,
  });
  context.window = { built, columns, list, place };
  context.statement = {
    ...compiled,
    maxRows: prepared.maxRows,
  };
}

/**
 * Compiles a download in the order of the table on screen: every row of
 * the question, as a stage over it (`orderedRowsQuery`), in the order the
 * table's windows list its rows, checked as a window's is (`viewProblem`,
 * `windowOrder`), up to the download's row limit.
 */
function compileOrdered(
  context: RunContext,
  own: NestedQuestion,
  nested: Record<string, NestedQuestion>,
  options: Omit<Parameters<typeof compile>[2], "maxRows" | "offset" | "questions">,
): void {
  const sent = context.spec.order as DownloadOrder;
  const dialect = need(context.dialect, "load");
  const prepared = need(context.prepared, "prepare");
  const source = need(context.datasource, "load");
  const resolvedRoot: ResolvedQuery | null = own.type === "structured" ? own.resolved : null;
  const columns =
    resolvedRoot === null ? writtenColumns(context, sent) : outputColumns(resolvedRoot);
  const view: TableView = { version: TABLE_VIEW_VERSION, sort: [...sent.sort] };
  const problem = viewProblem(view, columns);
  if (problem !== null) throw new NoviError("invalid-request", problem.message);
  const order = windowOrder(
    view,
    "rows",
    { resolved: resolvedRoot, columns, unconditioned: unconditioned(prepared) },
    viewEngine(dialect),
  );
  const query = orderedRowsQuery({ datasourceId: source.id, columns, order });
  // One more than kept, so a file cut by the limit is known to be.
  const compiled = compileOverQuestion(context, query, columns, own, nested, {
    ...options,
    maxRows: prepared.maxRows + 1,
  });
  context.statement = {
    ...compiled,
    maxRows: prepared.maxRows,
  };
}

/**
 * Resolves and compiles a query over the question (`VIEW_SOURCE`, whose
 * columns are `columns`), the question compiled within it as `own`.
 */
function compileOverQuestion(
  context: RunContext,
  query: StructuredQuery,
  columns: readonly QueryColumn[],
  own: NestedQuestion,
  nested: Record<string, NestedQuestion>,
  options: Omit<Parameters<typeof compile>[2], "questions">,
): ReturnType<typeof compile> {
  const name = context.question?.name ?? "Query";
  const resolved = resolve(
    query,
    metadataFrom([], { [VIEW_SOURCE]: { name, columns: [...columns] } }),
    windowResolveOptions(optionsFor(context, context.dialect ?? undefined)),
  );
  if (resolved.diagnostics.some((diagnostic) => diagnostic.severity === "error")) {
    throw new NoviError(
      "invalid-request",
      resolved.diagnostics[0]?.message ?? "This table cannot be read so.",
    );
  }
  return compile(resolved, need(context.dialect, "load"), {
    ...options,
    questions: { ...nested, [VIEW_SOURCE]: own },
  });
}

/**
 * The key of a run's statement where results are kept and executions
 * shared: everything its rows depend on. `combined`, for a question over
 * several data sources, holds its inputs' keys and the rest.
 */
export function statementKey(context: RunContext, combined?: Json): string {
  const { services } = context.env;
  const source = need(context.datasource, "load");
  const statement = need(context.statement, "compile");
  const prepared = need(context.prepared, "prepare");
  const zones = need(context.zones, "load");
  return cacheKey({
    datasourceId: source.id,
    settingsVersion: source.settingsVersion,
    metadataGeneration: source.metadataGeneration,
    reading: readingRevision(need(context.driver, "load")),
    ...(source.copy ? { copy: [source.copy, RELEASE, context.driver?.engineVersion ?? null] } : {}),
    kind: statement.request.kind,
    text: statement.request.text,
    params: statement.request.params,
    kinds: statement.request.kinds,
    policies: Object.fromEntries(
      [...prepared.policies].map(([key, policy]) => [key, policy ?? null]),
    ),
    reportTimeZone: zones.report,
    sourceTimeZone: zones.source,
    weekStart: zones.weekStart,
    maxRows: statement.maxRows,
    maxBytes: services.pipeline.limits.maxResultBytes,
    decodings: statement.decoding,
    // A filter or an aggregate can have identical SQL and decoding with
    // different input kinds. Shared executions must agree on their checks.
    native: statement.native?.map(({ id, columns, used, positional }) => ({
      id,
      positional,
      confirmed: context.env.scope.confirmed(id),
      used: [...used],
      columns: columns.map(({ reportedName, displayName, baseType, databaseType }) => [
        reportedName ?? displayName,
        baseType,
        databaseType ?? "",
      ]),
    })),
    ...(statement.columns === null && context.spec.confirmed
      ? { confirmed: context.spec.confirmed }
      : {}),
    ...(context.input !== null ? { purpose: "combining" as const } : {}),
    ...(combined !== undefined ? { combined } : {}),
    // One sending may reuse its own answers without keeping a private result alive.
    ...(context.env.scope.checker.report
      ? { sending: context.env.scope.checker.report.sending }
      : {}),
    // A public lifetime must never lengthen the life of a private answer.
    ...(context.env.scope.checker.link
      ? { publicLifetime: context.env.scope.checker.link.lifetime }
      : {}),
  });
}

/**
 * Looks the statement up where results are kept. A combined question's
 * answer is not kept: its key only shares its execution, and its inputs
 * are looked up as they run.
 */
export async function lookUpCache(context: RunContext): Promise<void> {
  const { services } = context.env;
  if (context.combined) {
    context.cacheKey = combinedKey(context);
    return;
  }
  context.cacheKey = statementKey(context);
  if (!cacheable(context) || context.spec.fresh) return;
  const store = services.pipeline.cache;
  let entry: StoredEntry | null;
  try {
    entry = await store.find(context.cacheKey, services.clock.now().getTime());
  } catch (error) {
    services.logger.warn("Looking up a kept result failed; the query runs instead.", {
      runId: context.runId,
      error,
    });
    return;
  }
  if (entry === null) return;
  const { link, report } = context.env.scope.checker;
  if (!link && !report && !keptWithCopy(context)) refreshAhead(context, entry);
  if (!entry.inMemory) {
    // Read in `execute`, once for every run of this server that wants it.
    context.stored = entry;
    return;
  }
  const hit = await store.read(entry);
  if (hit) {
    context.executed = hit;
    context.cacheHit = true;
    context.fromCache = true;
  }
}

function invocationLifetime(context: RunContext) {
  const { checker } = context.env.scope;
  return checker.report ? REPORT_LIMITS.durationMs / 1000 : checker.link?.lifetime;
}

/**
 * Whether a run's answer is the same for as long as its source's copy is, so
 * that it is kept with the copy its key names, whatever the source's cache
 * lifetime. Not where the answer can move by itself (SQL written by hand,
 * which may say `random()`, and what is built on it; a time now in the
 * question or a row policy), not for a public link or a report, whose
 * lifetimes are their own, and not what is not asked again as it was: a
 * window of a table's reading, a profile's sample.
 */
function keptWithCopy(context: RunContext): boolean {
  const { spec, graph, prepared, datasource } = context;
  if (!datasource?.copy || graph === null || graph.combined || graph.readsNative) return false;
  if (spec.window !== undefined || spec.kind === "profile") return false;
  if (invocationLifetime(context) !== undefined) return false;
  const { functions } = context.env.services.pipeline;
  return ![
    graph.root.query,
    ...[...graph.questions.values()].map(({ row }) => row.query),
    ...(prepared?.policies.values() ?? []),
  ].some((asked) => asked && asked.type !== "native" && isUnsteady(asked, functions));
}

/** Whether this run's answer is kept, for how many seconds; 0 when it is not. */
function cacheable(context: RunContext): number {
  const ttl =
    invocationLifetime(context) ??
    (keptWithCopy(context) ? COPY_ANSWER_SECONDS : context.datasource?.cacheTtlSeconds) ??
    null;
  if (ttl === null || ttl <= 0 || context.env.services.pipeline.limits.cacheBytes <= 0) return 0;
  return ttl;
}

// The execution starter owns every statement on the lease, including a column
// check and a retry. A refresh still runs for its runner even though it takes no place of theirs.
function leaseForRun(context: RunContext, datasourceId: string) {
  const { subject, services } = context.env;
  return services.connections.lease(
    datasourceId,
    subject.type === "user"
      ? {
          runId: context.runId,
          person: runnerOf(subject),
          waiting(message) {
            const question = context.input?.parent ?? context;
            if (message) {
              question.engineWaits ??= new Map();
              question.engineWaits.set(context.runId, message);
            } else question.engineWaits?.delete(context.runId);
          },
        }
      : undefined,
  );
}

/** What a run asks of the run gate: its person (none for the system's work), its source, and its class. */
function admission(context: RunContext) {
  const source = need(context.datasource, "load");
  const { kind, refreshes } = context.spec;
  return {
    userId: personOf(context.env, kind),
    source: {
      id: source.id,
      limit: source.statementLimit,
      revision: source.revision,
      perServer: source.limitPerServer,
    },
    // A refresh does the work of the run that found the entry, in its class.
    workClass: workClassOf(kind === "refresh" ? (refreshes ?? "question") : kind),
  };
}

/**
 * The person whose place and turn a run of `kind` takes; none for the
 * system's work, or for a refresh, which does the work of a run that had
 * them.
 */
export function personOf(env: RunEnvironment, kind: RunKind): string | null {
  return env.subject.type === "user" && kind !== "refresh" ? runnerOf(env.subject) : null;
}

/**
 * Whose a run is wherever runs are counted or kept apart by who started
 * them. A public link's visitors are the link: what they do never counts
 * against its publisher, or against another link of theirs.
 */
function runnerOf(subject: UserSubject): string {
  return subject.link ? `link:${subject.link.id}` : subject.userId;
}

/** The class of work a run is: downloads and maintenance are kept from the places questions need. */
function workClassOf(kind: RunKind): WorkClass {
  if (kind === "download" || kind === "subscription" || kind === "subscription-csv")
    return "download";
  if (kind === "profile") return "maintenance";
  return "question";
}

/** Thrown to the runs of this server reading a kept result that is gone: they execute instead. */
class StoredGone extends Error {}

/** Refusals a run's wait for its turn may end in, which are about the run and not its statement. */
const OWN_REFUSALS: ReadonlySet<string> = new Set(["rate-limited", "unavailable", "unsupported"]);

/**
 * Waits for what a run needs before its statement can run (a place, room
 * in memory, its server current) and marks a refusal there as the run's
 * own: it ends that run alone, and the runs sharing its execution go on
 * (`OwnRefusal`); a refusal for `person`'s share of memory ends their
 * runs sharing it too.
 */
export async function own<T>(work: Promise<T>, person?: MemoryPerson): Promise<T> {
  try {
    return await work;
  } catch (error) {
    if (error instanceof MemoryRefusal && error.ownShare && person !== undefined) {
      throw new OwnRefusal(error, { person });
    }
    if (isNoviError(error) && OWN_REFUSALS.has(error.code)) throw new OwnRefusal(error);
    throw error;
  }
}

export async function execute(context: RunContext): Promise<void> {
  if (context.executed) return;
  const key = need(context.cacheKey, "cache");
  const { env } = context;
  const { executions } = env.services.pipeline;
  const waiter = {
    signal: env.signal,
    timeout: () => {
      const wait = context.input
        ? context.input.parent.engineWaits?.get(context.runId)
        : context.engineWaits?.values().next().value;
      return wait ? new NoviError("query-timeout", wait) : timedOut();
    },
    deadline: context.deadline,
    person: personOf(env, context.spec.kind),
    onState: env.progress,
    // The execution waited for a turn while this run waited on it: that is not its time.
    onMoved: (ms: number) => {
      context.deadline += ms;
    },
    // An input's wait for a turn stops its question's time too.
    onPause: context.input?.pause,
  };
  if (context.combined) {
    // Shared by identical runs of this server; its inputs are shared wherever they run.
    const joined = await executions.join(key, waiter, (control) =>
      executeCombined(context, control),
    );
    context.executed = joined.result;
    context.release = joined.release;
    // Recorded as answered by the cache only where it answered every input; the answer is as old
    // as its oldest input, and says so where any was kept.
    context.cacheHit = joined.joined || context.inputs?.every((input) => input.fromCache) === true;
    context.fromCache = joined.fromCache;
    return;
  }
  const stored = context.stored;
  if (stored !== null) {
    try {
      const joined = await executions.join(`read:${stored.id}`, waiter, (control) =>
        readStored(context, stored, control),
      );
      context.executed = joined.result;
      context.release = joined.release;
      context.cacheHit = true;
      context.fromCache = true;
      return;
    } catch (error) {
      if (!(error instanceof StoredGone)) throw error;
    }
  }
  const joinedAt = performance.now();
  for (;;) {
    const asking = { ...waiter, deadline: context.deadline };
    const joined = await executions.join(key, asking, (control) => {
      // Started now, or passed on to this run by the one that started it.
      context.turnBy += performance.now() - joinedAt;
      return obtain(context, key, control);
    });
    if (!(context.spec.fresh && joined.joined && joined.keptBefore)) {
      context.executed = joined.result;
      context.release = joined.release;
      context.cacheHit = joined.joined || joined.fromCache;
      context.fromCache = joined.fromCache;
      return;
    }
    // Sent for what the source says now, it asks again where what it joined was kept before.
    joined.release();
  }
}

/** Reads a kept result into memory, once room for it is reserved; `StoredGone` when it is gone. */
async function readStored(
  context: RunContext,
  entry: StoredEntry,
  control: ExecutionControl,
): Promise<Executed> {
  const { cache, memory } = context.env.services.pipeline;
  const hold = await waitingForTurn(
    control.pause,
    own(
      memory.reserve(
        personOf(context.env, context.spec.kind),
        entry.resultBytes,
        control.signal,
        context.turnBy,
      ),
    ),
  );
  try {
    const result = await cache.read(entry);
    if (result === null) throw new StoredGone();
    hold.shrink(result.collected.bytes);
    return { result, hold, fromCache: true };
  } catch (error) {
    hold.release();
    throw error;
  }
}

/**
 * The statement's result for every run of this server waiting on it. Alone,
 * the server executes it. With others, it claims the statement first: when
 * another server holds the claim, it waits for that execution's outcome
 * (and claims the statement itself if that claim lapses or is given up).
 * Having won the claim of a statement whose source caches, it looks the
 * result up once more: another server may have stored it since this run
 * looked.
 */
async function obtain(
  context: RunContext,
  key: string,
  control: ExecutionControl,
): Promise<Executed> {
  const { claims, cache } = context.env.services.pipeline;
  if (claims === null) {
    const executed = await executeStatement(context, control, null);
    await keep(context, key, executed.result, null);
    return executed;
  }
  const source = need(context.datasource, "load");
  for (;;) {
    if (control.signal.aborted) throw cancelled();
    if (Date.now() >= context.deadline) throw timedOut();
    const claim = await own(claims.claim(key, source.id, context.deadline, context.turnBy));
    if (claim !== null) {
      if (cacheable(context) > 0 && !context.spec.fresh) {
        const found = await keptSince(context, key, control, claim);
        if (found !== null) return found;
      }
      return runClaimed(context, key, control, claim);
    }
    const waitedFrom = performance.now();
    // While the server running the statement waits for its turn, no run's time runs here either.
    const stop: { resume: (() => void) | null } = { resume: null };
    const outcome = await claims
      .wait(key, {
        signal: control.signal,
        deadline: context.deadline,
        onState: (state, paused) => {
          control.progress.follow(state);
          if (paused) stop.resume ??= control.pause();
          else {
            stop.resume?.();
            stop.resume = null;
          }
        },
      })
      .finally(() => {
        // The remote statement ended. Reading its answer, or taking
        // over its claim, can have waits of its own on this server.
        control.progress.onWait();
        stop.resume?.();
      });
    // Waiting on another server's execution is not this run's wait for its turn.
    context.turnBy += performance.now() - waitedFrom;
    if (outcome.type === "failed") throw outcome.error;
    if (outcome.type === "free") continue;
    const entry = await cache.handed(outcome.entryId, key);
    if (entry === null) continue;
    const read = await readHanded(context, entry, control);
    if (read !== null) return read;
  }
}

/** Reads a result another server stored for this statement; null when it is gone. */
async function readHanded(
  context: RunContext,
  entry: StoredEntry,
  control: ExecutionControl,
): Promise<Executed | null> {
  const { cache, memory } = context.env.services.pipeline;
  const hold = await waitingForTurn(
    control.pause,
    own(
      memory.reserve(
        personOf(context.env, context.spec.kind),
        entry.resultBytes,
        control.signal,
        context.turnBy,
      ),
    ),
  );
  try {
    const result = await cache.read(entry);
    if (result === null) {
      hold.release();
      return null;
    }
    hold.shrink(result.collected.bytes);
    return { result, hold, fromCache: true };
  } catch (error) {
    hold.release();
    throw error;
  }
}

/**
 * The result another server kept for this statement while this run was on
 * its way to claiming it: served, so the statement is not executed again,
 * and the claim given up. A run waiting on it elsewhere finds the same as
 * this one did, and one sent with `fresh`, which may have been asked for
 * after that was computed, executes the statement; so does one that shares
 * this execution (`Executed.keptBefore`). Null when there is none.
 */
async function keptSince(
  context: RunContext,
  key: string,
  control: ExecutionControl,
  claim: Claim,
): Promise<Executed | null> {
  const { cache } = context.env.services.pipeline;
  let entry: StoredEntry | null;
  try {
    entry = await cache.find(key, context.env.services.clock.now().getTime());
  } catch {
    return null;
  }
  if (entry === null) return null;
  if (entry.inMemory) {
    const read = await cache.read(entry);
    if (read === null) return null;
    await claim.abandon();
    return { result: read, fromCache: true, keptBefore: true };
  }
  let read: Executed | null;
  try {
    read = await readHanded(context, entry, control);
  } catch (error) {
    await claim.abandon();
    throw error;
  }
  if (read === null) return null;
  await claim.abandon();
  return { ...read, keptBefore: true };
}

/**
 * Executes a statement this server claimed, and ends the claim with the
 * outcome. When this server's last run waiting on it leaves, it goes on
 * while runs on other servers wait (or when that cannot be told), and is
 * cancelled once none do; a cancelled execution gives the claim up, and so
 * does one whose run was refused for a reason of its own (another run, here
 * or on another server, then claims it).
 */
async function runClaimed(
  context: RunContext,
  key: string,
  control: ExecutionControl,
  claim: Claim,
): Promise<Executed> {
  control.whenIdle(({ cancel, rejoined }) => {
    void (async () => {
      while (!rejoined.aborted && !control.signal.aborted) {
        const others = await claim.othersWaiting();
        if (rejoined.aborted) return;
        if (others === false) {
          cancel();
          return;
        }
        await claim.changed();
      }
    })();
  });
  // Runs waiting on the claim on other servers stop their time whenever this server's do, and
  // go on with them: for its place at the source, its result's first room, its whole limit.
  control.watchClock({
    stopped: () => void claim.waiting(),
    timed: (state) => void claim.running(context.deadline, state),
  });
  // What was learned is the execution's on whichever server it runs: each takes the other's.
  if (claim.reserved) control.learned.reserved = true;
  else if (control.learned.reserved) await claim.learn();
  let executed: Executed;
  try {
    executed = await executeStatement(context, control, claim);
  } catch (error) {
    if (control.signal.aborted || error instanceof OwnRefusal) await claim.abandon();
    else
      await claim.failed(
        isNoviError(error)
          ? error
          : new NoviError(
              "internal",
              "The query failed on the server that ran it, which logged why.",
            ),
      );
    throw error;
  }
  try {
    await keep(context, key, executed.result, claim);
  } catch (error) {
    executed.hold?.release();
    throw error;
  }
  return executed;
}

/**
 * Keeps an executed result: for later runs when the source caches, and for
 * runs waiting on other servers when the statement was claimed (only for as
 * long as it takes them to read it, when the source does not cache). With a
 * claim, the result is kept and the claim ended in one transaction, only
 * while the claim holds: a claim taken over (its lease lapsed while the
 * statement ran) keeps nothing, and the result goes to this server's own
 * runs alone. A claim whose result could not be kept is given up, so its
 * waiters execute the statement themselves.
 */
async function keep(
  context: RunContext,
  key: string,
  result: CachedResult,
  claim: Claim | null,
): Promise<void> {
  const { cache } = context.env.services.pipeline;
  const source = need(context.datasource, "load");
  const meta = {
    datasourceId: source.id,
    // An input's is its question's: what it kept goes with it.
    questionId: (context.input?.parent ?? context).question?.id,
    settingsVersion: source.settingsVersion,
    metadataGeneration: source.metadataGeneration,
  };
  // Published as it waited, another copy was read than its key names: it is no later run's answer.
  const moved = source.copy !== undefined && source.copy !== context.readCopy;
  const lifetime =
    invocationLifetime(context) ?? (keptWithCopy(context) ? COPY_ANSWER_SECONDS : undefined);
  // Its source's lifetime changed as it ran, and what was kept by the one before went then.
  const outlived = lifetime === undefined && source.forgotten !== cache.forgotten(source.id);
  const ttl = moved || outlived ? 0 : cacheable(context);
  const spread = lifetime ? 1 : expirySpread();
  try {
    if (ttl > 0) {
      const entry = await cache.write(
        key,
        result,
        {
          ...meta,
          lifetime,
          expiresAt: expiryOf(result.computedAt, ttl, spread),
          spread,
          kind: "cache",
        },
        claim?.write,
      );
      if (entry !== null) await dropIfGone(context, meta.questionId);
      if (entry !== null || claim === null) return;
    }
    if (claim === null) return;
    if ((await claim.othersWaiting()) === false) {
      await claim.forget();
      return;
    }
    const entry = await cache.write(
      key,
      result,
      { ...meta, expiresAt: 0, spread, kind: "handover" },
      claim.write,
    );
    // Its waiters execute the statement themselves, from what this claim's runs learned.
    if (entry === null) await claim.abandon();
  } catch (error) {
    if (!(error instanceof ClaimLost)) throw error;
    claim?.write.lost();
    context.env.services.logger.warn(
      "A statement's claim was taken over while it ran; its result went to this server's runs alone.",
      { runId: context.runId, datasourceId: source.id },
    );
  }
}

/**
 * Drops from this server's memory a result just kept for a question that was
 * deleted for good while the run was on its way: the deletion dropped what
 * was there before this was. Asked after it was kept, so a deletion that is
 * not seen here yet finds it.
 */
async function dropIfGone(context: RunContext, questionId: string | undefined): Promise<void> {
  if (questionId === undefined) return;
  const { db, pipeline } = context.env.services;
  const there = await db
    .select({ id: questions.id })
    .from(questions)
    .where(eq(questions.id, questionId))
    // Not known to be there: a result is a cache, and the run has its own.
    .catch(() => []);
  if (there.length === 0) pipeline.cache.forgetQuestions([questionId]);
}

/**
 * Computes a kept result again when it is about to expire (`refreshWindowMs`)
 * and in demand: once per statement, by one server, while everyone is
 * served the kept result until the new one replaces it. The refresh is a
 * run of its own, as the person whose run found the entry (their rows are
 * the entry's), without taking that person's place, in the class of work
 * of the run that found it, and recorded as `refresh`.
 *
 * The claim is decided before anything can join the refresh: a refresh
 * that does not win it (another server computes the statement, or this
 * server is not current) does nothing, and one that finds this server
 * already executing the statement gives its claim to that execution. So a
 * run that joins a refresh joins an execution that runs, and nothing about
 * the refresh itself can fail it.
 */
function refreshAhead(context: RunContext, entry: StoredEntry): void {
  const { services } = context.env;
  const pipeline = services.pipeline;
  const ttl = cacheable(context);
  const key = context.cacheKey;
  // An input is computed again when its question runs, as that question's person.
  if (context.input !== null) return;
  if (ttl <= 0 || key === null || pipeline.lifetime.aborted) return;
  if (entry.expiresAt - services.clock.now().getTime() > refreshWindowMs(ttl)) return;
  const keys = pipeline.refreshing;
  if (keys.has(key) || pipeline.executions.has(key)) return;
  keys.add(key);
  const limit = pipeline.limits.timeoutMs;
  const refresh: RunContext = {
    ...context,
    runId: newId(services.clock.now().getTime()),
    spec: {
      ...context.spec,
      kind: "refresh",
      refreshes: context.spec.kind === "refresh" ? context.spec.refreshes : context.spec.kind,
      fresh: true,
      runId: undefined,
    },
    env: { ...context.env, signal: pipeline.lifetime, progress: undefined },
    startedAt: services.clock.now(),
    began: performance.now(),
    deadline: Date.now() + limit,
    turnBy: performance.now() + pipeline.limits.queueWaitMs,
    stored: null,
    executed: null,
    release: null,
    cacheHit: false,
    fromCache: false,
    result: null,
    downloaded: null,
    cut: null,
    read: null,
    recorded: false,
    error: null,
  };
  const source = need(context.datasource, "load");
  void (async () => {
    try {
      let claim: Claim | null = null;
      if (pipeline.claims !== null) {
        try {
          claim = await pipeline.claims.claim(key, source.id, refresh.deadline, refresh.turnBy);
        } catch {
          // This server is not current: whoever runs the statement next computes it.
          return;
        }
        // Another server computes it.
        if (claim === null) return;
        // This server executes it meanwhile: joined, it would never run under this claim.
        if (pipeline.executions.has(key)) {
          await claim.abandon();
          return;
        }
      }
      const held = claim;
      const joined = await pipeline.executions.join(
        key,
        {
          signal: pipeline.lifetime,
          deadline: refresh.deadline,
          onMoved: (ms) => {
            refresh.deadline += ms;
          },
        },
        (control) =>
          held === null ? obtain(refresh, key, control) : runClaimed(refresh, key, control, held),
      );
      refresh.executed = joined.result;
      refresh.release = joined.release;
      refresh.cacheHit = joined.joined || joined.fromCache;
    } catch (error) {
      refresh.error = await publicError(refresh, error);
    } finally {
      refresh.release?.();
      keys.delete(key);
      if (refresh.executed !== null || refresh.error !== null) await record(refresh);
    }
  })();
}

/**
 * Executes the statement for every run waiting on it: a place at the data
 * source for its class (and for the person of the run that started it),
 * then the driver within the starter's time, under the execution's own
 * signal (aborted when nobody waits on it any more), in a room of the
 * server's result memory (`withRoom`): its first grant once the driver
 * has a connection, growing as its rows are taken in, and, where it could
 * not have its room, once more with its whole limit reserved.
 */
async function executeStatement(
  context: RunContext,
  control: ExecutionControl,
  claim: Claim | null,
): Promise<Executed> {
  const { services } = context.env;
  const { limits, gate, memory, stops } = services.pipeline;
  const { signal } = control;
  const source = need(context.datasource, "load");
  const statement = need(context.statement, "compile");
  const zones = need(context.zones, "load");
  const person = personOf(context.env, context.spec.kind);
  // Waiting for a place, and for the result's first grant, has its own limit, so neither wait
  // counts against the time of any run waiting on the execution, this one's included.
  const { progress } = control;
  const release = await waitingForTurn(
    control.pause,
    own(
      gate.enter(admission(context), {
        signal,
        pause: control.pause,
        ...progress,
        waitUntil: context.turnBy,
      }),
    ),
  );
  // Work a stopped statement leaves running in the engine; the run keeps its place until it ends.
  const lingering: Promise<unknown>[] = [];
  // The pool the statement runs on; it stays open for the run even if the source's settings change.
  let pool: PoolLease | undefined;
  try {
    // The claim's deadline moves with the run's, past its waits for a turn.
    await claim?.running(context.deadline, progress.state);
    const started = performance.now();
    const linger = (stopped: Parameters<NonNullable<RunOptions["lingering"]>>[0]) =>
      lingering.push(
        stops.track(stopped, services.logger, { runId: context.runId, datasourceId: source.id }),
      );
    const { value, room } = await own(
      withRoom(
        {
          memory,
          person,
          cap: resultRoomCap(limits),
          signal,
          budget: release.turns,
          deadline: () => context.deadline,
          pause: control.pause,
          learned: control.learned,
          onLearned: () => claim?.learn(),
          ...progress,
        },
        async (room): Promise<Attempt<Read>> => {
          const handle = await reach(async () => {
            pool ??= await leaseForRun(context, source.id);
            context.readCopy = pool.copy;
            checkWork(context, signal);
            // A refusal of the run's own: another run sharing the statement goes on, and checks for itself.
            if (!copyStands(context, pool.asOf)) throw new OwnRefusal(expired());
            return runStatement(context, pool.connection, statement, {
              signal,
              place: release,
              // One more than kept, so a result cut by the limit is known to be.
              maxRows: statement.maxRows + 1,
              maxBytes:
                context.input === null
                  ? limits.maxResultBytes
                  : transportBytes(inputLimits(context)),
              room,
              reportRead: readReporter(context),
              lingering: linger,
            });
          });
          await readied(handle, room);
          if (context.input !== null) {
            const kept = await keepInput(context, handle, signal, room);
            await handle.verify?.();
            return { value: { kind: "kept", kept }, cut: kept.ended === "bytes" };
          }
          const collected = await collect(handle, {
            maxRows: statement.maxRows,
            maxBytes: limits.maxResultBytes,
            timeZone: zones.report,
            sourceTimeZone: zones.source,
            decodings: statement.decoding ?? undefined,
            signal,
            deadline: context.deadline,
            room,
          });
          await handle.verify?.();
          if (statement.columns === null && context.spec.confirmed) {
            collected.columns = confirmedColumns(
              collected.columns,
              context.spec.confirmed,
              context.dialect,
            );
          }
          // Cut short of the row limit: it may have been cut where its room was refused.
          const cut = collected.truncated && collected.rowCount < statement.maxRows;
          return { value: { kind: "collected", collected }, cut };
        },
      ),
      person,
    );
    const hold = room.hold ?? undefined;
    const asOf = (pool as PoolLease | undefined)?.asOf ?? null;
    const done = {
      durationMs: Math.round(performance.now() - started),
      computedAt: services.clock.now().getTime(),
      // A property of the copy the statement read, whatever engine reads it.
      ...(asOf === null ? {} : { asOf: asOf.getTime() }),
    };
    try {
      if (value.kind === "kept") {
        const kept = inputKept(value.kept);
        hold?.shrink(kept.bytes);
        const result: CachedResult = {
          ...done,
          collected: { columns: [], rowCount: kept.rowCount, truncated: false, bytes: kept.bytes },
          kept,
        };
        return { result, hold };
      }
      hold?.shrink(value.collected.bytes);
      return { result: { ...done, collected: value.collected }, hold };
    } catch (error) {
      room.release();
      throw error;
    }
  } finally {
    const leased = pool;
    const done = () => {
      release();
      leased?.release();
    };
    if (lingering.length === 0) done();
    else void Promise.allSettled(lingering).then(done);
  }
}

/** What a statement's run read: an input's values kept, or a result collected. */
type Read = { kind: "kept"; kept: Kept } | { kind: "collected"; collected: Collected };

/**
 * The most a run's room grows to, and what a run that runs again reserves:
 * its result's limit, as a run reserved on main. What drivers take in past
 * it is their slack past what the result keeps (their meters end the rows
 * at the limit), counted in the room and never refused (`ServerRoom.take`).
 */
export function resultRoomCap(limits: { maxResultBytes: number }): number {
  return limits.maxResultBytes;
}

/**
 * Whether a window's reading may go on with the synced copy the connection
 * reads (`asOf`), before its statement runs: only with the copy its first
 * window read. The reading's own check (`readingExpired`) read the source
 * before the run waited for its place, and a copy can be published since.
 */
function copyStands(context: RunContext, asOf: Date | null): boolean {
  const reading = context.reading;
  const run = context.spec.window;
  if (reading === null || run === undefined || run.token === null) return true;
  return reading.asOf === (asOf?.getTime() ?? null);
}

const kindWords: Record<BaseType, string> = {
  integer: "a whole number",
  float: "a floating-point number",
  decimal: "a decimal number",
  string: "text",
  boolean: "a yes or no value",
  date: "a date",
  datetime: "a date and time",
  time: "a time",
  binary: "binary data",
  json: "JSON",
  unknown: "an unknown type",
};

/** A binding failure can be diagnosed by the columns the SQL returns, independently of the engine's wording. */
const mayBeColumns = (error: unknown): boolean =>
  !(error instanceof EngineFailure) &&
  isNoviError(error) &&
  (error.code === "query-failed" || error.code === "invalid-query");

function columnRefusal(
  row: Pick<QuestionRow, "name" | "id"> | undefined,
  changed: Pick<QueryColumn, "displayName"> | ChangedKind | "shape" | "during" | "distinct",
): NoviError {
  const question = row ? `“${row.name}”` : "the SQL question this is built on";
  let problem: string;
  if (changed === "shape")
    problem = `The columns of ${question} no longer match the ones this question uses.`;
  else if (changed === "distinct")
    problem = `Give the columns in ${question} distinct names in the SQL.`;
  else if (changed === "during") problem = `The columns of ${question} changed while this ran.`;
  else if ("column" in changed) {
    const { column, now } = changed;
    const why =
      column.baseType === now
        ? "has a different database type"
        : `is now ${kindWords[now]} and was ${kindWords[column.baseType]}`;
    problem = `In ${question}, “${column.displayName}” ${why}.`;
  } else
    problem = `This question is built on ${question}, which no longer returns a single column named “${changed.displayName}”.`;
  return new NoviError(
    "invalid-query",
    `${problem} Run ${question} again, or ask the person who maintains it to check its columns.`,
    row ? { details: { questionId: row.id } } : undefined,
  );
}

/** Something is computed from an output whose values are of no one kind known. Running the SQL again as it is may not help. */
function mixedRefusal(
  row: Pick<QuestionRow, "name" | "id"> | undefined,
  column: Pick<QueryColumn, "displayName">,
): NoviError {
  const name = row && `“${row.name}”`;
  return new NoviError(
    "invalid-query",
    `${name ? `In ${name}, ` : ""}“${column.displayName}” holds values of more than one kind, or held none when its SQL last ran, so nothing can be computed from it. Convert it to one kind in the SQL and run ${name ?? "it"} again.`,
    row ? { details: { questionId: row.id } } : undefined,
  );
}

const strayValueSchema = z.object({
  column: z.number().int().nonnegative(),
  label: z.string(),
  declared: baseTypeSchema,
  found: baseTypeSchema,
}) satisfies z.ZodType<StrayValue>;

/** An answer of a person's own SQL refused for a value that is not of its column's type, which the SQL can convert. */
function strayRefusal(context: RunContext, stray: StrayValue): NoviError {
  const { column, label, declared, found } = stray;
  const { question } = context;
  return new NoviError(
    "invalid-query",
    `${question ? `In “${question.name}”, ` : ""}“${nativeName(label, column)}” holds ${kindWords[found]} where its type is ${kindWords[declared]}. In the SQL, convert it to text to show the values as they are stored, or to a number, then run it again.`,
    question ? { details: { questionId: question.id } } : undefined,
  );
}

/** No answer can be shared, combined or sent until its cursor has closed and this check has passed. */
interface CheckedHandle extends RunHandle {
  verify?: () => Promise<void>;
}

/** One place at the source, connection and deadline for the statement and both descriptions. */
async function runStatement(
  context: RunContext,
  connection: Connection,
  statement: CompiledStatement,
  options: Omit<RunOptions, "runId" | "timeoutMs">,
): Promise<CheckedHandle> {
  const { signal } = options;
  const time = () => {
    checkWork(context, signal);
    return { runId: context.runId, signal, timeoutMs: Math.max(1, context.deadline - Date.now()) };
  };
  if (!statement.native?.length)
    return connection.run(statement.request, { ...options, ...time() });
  const dialect = need(context.dialect, "load");
  const before = new Map<NativeRead, RunColumn[]>();
  const aliases = new Map<string, string[]>();
  const describe = async (read: NativeRead) => {
    try {
      const handle = await connection.run(describeNative(read, dialect), {
        ...time(),
        place: options.place,
        maxRows: 1,
        maxBytes: context.env.services.pipeline.limits.maxResultBytes,
        lingering: options.lingering,
      });
      for await (const _ of handle.batches) {
        throw new NoviError(
          "internal",
          "The data source returned rows while describing a question.",
        );
      }
      return handle.columns;
    } catch (error) {
      if (!mayBeColumns(error)) throw error;
      if (read.id === VIEW_SOURCE) throw expired();
      if (before.has(read))
        throw columnRefusal(context.graph?.questions.get(read.id)?.row, "during");
      if (read.positional) throw columnRefusal(context.graph?.questions.get(read.id)?.row, "shape");
      throw error;
    }
  };
  for (const read of statement.native) {
    const found = await describe(read);
    const changed = changedColumn(read, found, dialect, context.env.scope.confirmed(read.id));
    if (changed) {
      // Refreshing an initial window cannot make duplicate names usable.
      if (read.id === VIEW_SOURCE && changed === "distinct" && !context.spec.window?.token)
        throw columnRefusal(context.question ?? undefined, changed);
      if (read.id === VIEW_SOURCE) throw expired();
      throw columnRefusal(context.graph?.questions.get(read.id)?.row, changed);
    }
    before.set(read, found);
    const names = found.map((c) => c.name);
    if (needsAliases(read, names, dialect)) aliases.set(read.id, names);
  }
  const verify = async () => {
    for (const [read, columns] of before) {
      const after = await describe(read);
      if (
        columns.length !== after.length ||
        columns.some(
          (c, i) =>
            c.name !== after[i]?.name ||
            c.baseType !== after[i]?.baseType ||
            c.databaseType !== after[i]?.databaseType,
        )
      ) {
        if (read.id === VIEW_SOURCE) throw expired();
        throw columnRefusal(context.graph?.questions.get(read.id)?.row, "during");
      }
    }
  };
  const request = aliases.size
    ? need(statement.aliases ?? null, "compile")(aliases)
    : statement.request;
  try {
    const handle = await connection.run(request, { ...options, ...time() });
    return { ...handle, verify };
  } catch (error) {
    if (mayBeColumns(error)) await verify();
    throw error;
  }
}

/** A value of another kind than its column's is found only as the engine reads it. */
function dynamicColumnError(context: RunContext, error: NoviError): NoviError {
  const stray = strayValueSchema.safeParse(error.details?.strayValue);
  if (stray.success) return strayRefusal(context, stray.data);
  const source = error.details?.nativeSource;
  const index = error.details?.nativeColumn;
  if (typeof source !== "number" || typeof index !== "number") return error;
  const read = context.statement?.native?.find((r) => r.sources.includes(source));
  const column = read?.columns[index];
  const now = baseTypeSchema.safeParse(error.details?.nativeType);
  if (!read || !column || !now.success) return error;
  if (column.baseType === "unknown") {
    const row = context.graph?.questions.get(read.id)?.row ?? context.question ?? undefined;
    return mixedRefusal(row, column);
  }
  if (read.id === VIEW_SOURCE) return expired();
  return columnRefusal(context.graph?.questions.get(read.id)?.row, { column, now: now.data });
}

/** What an input is held to, and how its values are read and checked as they are kept. */
function inputLimits(context: RunContext) {
  const statement = need(context.statement, "compile");
  return {
    transferChecks: context.dialect?.transferChecks,
    maxRows: statement.maxRows,
    maxBytes: context.env.services.pipeline.limits.maxResultBytes,
    decodings: statement.decoding ?? [],
  };
}

/**
 * Keeps an input's values exactly, for the step that combines them, in its
 * run's room. Its rows past the most it may have are the statement's
 * answer, for every run sharing it (`inputKept`); its question's inputs
 * together past the cap, its own run's alone (`OwnRefusal`): another run
 * sharing the statement may be within it.
 */
async function keepInput(
  context: RunContext,
  handle: RunHandle,
  signal: AbortSignal,
  room: RunRoom,
): Promise<Kept> {
  const input = need(context.input, "plan");
  const statement = need(context.statement, "compile");
  const zones = need(context.zones, "load");
  const kept = await keepValues(handle, {
    ...inputLimits(context),
    labels: statement.columns?.map((column) => column.displayName),
    zones: { report: zones.report, source: zones.source },
    take: (rows) => input.take(rows),
    signal,
    deadline: context.deadline,
    room,
  });
  if (kept.ended === "cap") throw new OwnRefusal(overCap());
  return kept;
}

/** An input's values, kept whole; refused as the statement's answer where they passed what an input may hold. */
function inputKept(kept: Kept): Kept {
  if (kept.ended === "all") return kept;
  throw new NoviError("query-too-large", "An input of the question holds more than its share.", {
    details: { inputEnd: kept.ended },
  });
}

/**
 * Opens the source and starts the statement. Authorization is done by now,
 * so a refusal here comes from the operator's rules for hosts and files:
 * it is the source that cannot be reached, said as such. What the driver
 * throws without describing it, starting or while its rows arrive, is the
 * data source's (`sourceError`).
 */
async function reach(work: () => Promise<CheckedHandle>): Promise<CheckedHandle> {
  let handle: CheckedHandle;
  try {
    handle = await work();
  } catch (error) {
    if (error instanceof OwnRefusal) throw error;
    if (isNoviError(error) && error.code === "forbidden") {
      throw new NoviError("datasource-unavailable", error.message);
    }
    throw sourceError(error);
  }
  const rows = handle.batches;
  return {
    ...handle,
    batches: {
      [Symbol.asyncIterator]() {
        const iterator = rows[Symbol.asyncIterator]();
        const step = async (
          next: Promise<IteratorResult<DriverValue[][], RunEnd>>,
        ): Promise<IteratorResult<DriverValue[][], RunEnd>> => {
          try {
            return await next;
          } catch (error) {
            throw sourceError(error);
          }
        };
        return {
          next: () => step(iterator.next()),
          return: (value?: RunEnd | PromiseLike<RunEnd>) =>
            iterator.return
              ? step(iterator.return(value))
              : Promise.resolve({ done: true as const, value: value as RunEnd }),
        };
      },
    },
  };
}

/**
 * An error out of a data source's driver that it did not describe as a
 * `NoviError` (a bare socket error, a fault of the driver): the data
 * source's, never taken for the application database's by its look. The
 * person reads what they read for a source that cannot be reached; an
 * administrator, the driver's own words (`publicError`). An error the
 * application database's pool raised (the lease reads it) stays its own.
 */
function sourceError(error: unknown): unknown {
  if (isNoviError(error) || isApplicationDatabaseError(error)) return error;
  const words = error instanceof Error ? error.message : String(error);
  return new NoviError("datasource-unavailable", `The data source failed: ${words}`, {
    cause: error,
  });
}

async function normalize(context: RunContext): Promise<void> {
  const executed = need(context.executed, "execute");
  const statement = need(context.statement, "compile");
  const zones = need(context.zones, "load");
  const collected = executed.collected;
  // Its first row alone is larger than an answer may be. Said here, of one
  // kept or another server's too: without a row it reads as nothing found.
  if (collected.truncated && collected.rowCount === 0) {
    throw new NoviError(
      "query-too-large",
      "The first row of this answer is larger than a whole answer may be. Show fewer columns, or only part of the long values.",
    );
  }
  let columns: ResultColumn[];
  let data = collected.columns.map((column) => column.data);
  if (statement.columns) {
    if (statement.columns.length !== collected.columns.length) {
      throw new NoviError(
        "internal",
        "The data source returned other columns than the query describes.",
      );
    }
    columns = statement.columns.map((column, index) =>
      withEncoding(column, collected.columns[index] as CollectedColumn),
    );
  } else {
    ({ columns, data } = nativeColumns(collected, context));
  }
  context.result = {
    version: RESULT_VERSION,
    runId: context.runId,
    timeZone: zones.report,
    weekStart: zones.weekStart,
    columns,
    data,
    rowCount: collected.rowCount,
    truncated: collected.truncated,
    ...(statement.someRows === undefined ? {} : { someRows: statement.someRows }),
    ...(collected.truncated && context.window === null ? readsOnAnswer(context, columns) : {}),
    durationMs: executed.durationMs,
    computedAt: new Date(executed.computedAt).toISOString(),
    // What is kept with its copy is what the copy answers now.
    fromCache: context.fromCache && !keptWithCopy(context),
    ...(executed.asOf === undefined ? {} : { asOf: new Date(executed.asOf).toISOString() }),
  };
  if (context.window !== null) answerWindow(context, executed.asOf ?? null);
}

/**
 * What a result the limit cut says of its table: whether it reads on (a
 * question written by hand by its columns as they came, which only its
 * language and a header's sort decide), how its database finds texts
 * equal, which its groups follow, and for SQL its columns, sealed.
 */
function readsOnAnswer(
  context: RunContext,
  columns: readonly ResultColumn[],
): Pick<ResultSet, "readsOn" | "textEquality" | "sealedColumns"> {
  const dialect = need(context.dialect, "load");
  const readsOn =
    need(context.statement, "compile").readsOn ??
    readsOnOf(
      {
        resolved: null,
        columns,
        unconditioned: unconditioned(need(context.prepared, "prepare")),
      },
      viewEngine(dialect),
      context.language?.id ?? null,
    );
  return {
    readsOn,
    textEquality: dialect.textOrderTotal ? "identical" : "source",
    ...sealedColumnsOf(context, columns),
  };
}

/**
 * A window's answer: its result as the answer carries it, and where it
 * leaves its list, with its reading's token. A synced source's copy taken
 * since the reading began expires it; its first window says which copy it
 * read.
 */
function answerWindow(context: RunContext, asOf: number | null): void {
  const statement = need(context.window, "compile");
  const reading = need(context.reading, "compile");
  const run = context.spec.window as WindowRun;
  if (run.token === null) reading.asOf = asOf;
  else if (reading.asOf !== asOf) throw expired();
  const { secrets } = context.env.services;
  const answered = windowAnswer(
    {
      run,
      built: statement.built,
      columns: statement.columns,
      list: statement.list,
      readingId: reading.id,
      place: statement.place,
      secrets,
      maxSkipRows: context.env.services.pipeline.limits.maxSkipRows,
    },
    need(context.result, "normalize"),
  );
  keepPivotKeys(reading, run, answered.result, answered.end);
  context.result = answered.result;
  context.windowEnd = {
    ...answered.end,
    reading: readingOf(
      sealReading(secrets, run.binding, reading),
      reading,
      context.env.services.pipeline.limits.maxSkipRows,
    ),
  };
}

function withEncoding(column: QueryColumn, collected: CollectedColumn): ResultColumn {
  const out: ResultColumn = { ...column, encoding: collected.encoding };
  if (collected.lossy) out.lossy = true;
  if (collected.unread) out.unread = true;
  if (collected.nonFinite) out.nonFinite = true;
  return out;
}

/** A native query's column as a run names it before names are made unique: a blank one by its place. */
function nativeName(name: string, index: number): string {
  return blankColumn(name) ? `column_${index + 1}` : name;
}

/** An output of an answer without its values: all that its question's columns learn from. */
type SeenOutput = Omit<CollectedColumn, "data">;

/** What is known of the values of an output of SQL. */
type Kind = Pick<QueryColumn, "baseType" | "mixed" | "digits">;

const MIXED: Kind = { baseType: "unknown", mixed: true };

const isNumeric = (type: BaseType): boolean => type === "integer" || type === "float";

/**
 * The kind of an output, from the values this run read and from what is
 * known already of the same output of the same SQL. No value to read a kind
 * from says nothing. An answer cut short says nothing of the rows after it,
 * so what it says joins what was known, and nothing known is dropped: which
 * rows come first does not decide what the column holds. All that such an
 * answer teaches is in `Kind`, so what is to be kept of it goes there. A
 * `whole` answer with values settles the kind anew.
 */
function joinedKind(seen: SeenOutput, known: QueryColumn | undefined, whole: boolean): Kind {
  const { baseType, encoding, inferredFrom } = seen;
  if (inferredFrom === undefined) return { baseType };
  let read: Kind = { baseType };
  if (inferredFrom > 0) {
    if (baseType === "unknown") read = MIXED;
    // Whole numbers travel as text only where one is too wide for a double.
    else if (baseType === "integer" && encoding !== "f64") read = { baseType, digits: true };
  }
  if (!known || known.databaseType) return read;
  const before: Kind = { baseType: known.baseType };
  if (known.mixed) before.mixed = true;
  if (known.digits) before.digits = true;
  if (inferredFrom === 0) return before;
  if (whole || (before.baseType === "unknown" && !before.mixed)) return read;
  if (before.baseType === baseType) return { ...before, ...read };
  // A fraction widens whole numbers, unless one of them needs its digits.
  const widens = isNumeric(before.baseType) && isNumeric(baseType);
  return widens && !before.digits && !read.digits ? { baseType: "float" } : MIXED;
}

/** An output's values as a column of its joined kind travels. */
function inKind(column: CollectedColumn, kind: Kind): CollectedColumn {
  if (kind.mixed && column.encoding === "f64") {
    const data = (column.data as (number | null)[]).map((n) => (n === null ? null : String(n)));
    return { ...column, encoding: "string", data };
  }
  // It held no value, and is of numbers all the same.
  if (column.inferredFrom === 0 && isNumeric(kind.baseType)) return { ...column, encoding: "f64" };
  return column;
}

/** Whether this run gave a native question's tags a value. Its columns can be others than the question's own. */
const hasTagValues = (context: RunContext): boolean =>
  Object.keys(context.bound?.tagValues ?? {}).length > 0;

/** Whether the native query this run reads has tags, so its answers can have other columns by their values. */
const hasTags = (context: RunContext): boolean => {
  const query = context.bound?.query;
  return query?.type === "native" && query.tags.length > 0;
};

/**
 * The columns of the run's answer of SQL, joined to what `before` knows of
 * them, and the names given up. `whole` says that the answer settles the
 * kind of each column anew.
 */
function sqlColumns(
  context: RunContext,
  before: StoredColumns,
  whole: boolean,
): { columns: QueryColumn[]; state: Reservations } {
  const { namedAs } = context.spec;
  const outputs = need(context.outputs ?? null, "normalize");
  const known = new Map(currentLayout(before).map((column) => [column.name, column]));
  const { keys, state } = nativeNames(
    outputs.map((output) => output.name),
    before,
    context.dialect,
    context.question?.id ?? namedAs?.id ?? "",
    () => sqlSignature(context.env.services.secrets, need(context.bound, "load").query),
    context.question?.visualization.settings ?? namedAs?.settings,
    { variables: hasTags(context), withValues: hasTagValues(context) },
  );
  const columns = outputs.map((output, index) => {
    const name = keys[index];
    if (name === undefined) throw Error("Missing native column name");
    const kind = joinedKind(output, known.get(name), whole);
    const column: QueryColumn = {
      name,
      reportedName: output.name,
      displayName: nativeName(output.name, index),
      kind: "raw",
      role: rawRole(kind.baseType, null),
      ...kind,
    };
    if (output.databaseType !== "") column.databaseType = output.databaseType;
    return column;
  });
  return { columns, state };
}

/** SQL's columns and their values. Names used in a result are the same ones a saved question will remember. */
function nativeColumns(
  collected: Collected,
  context: RunContext,
): { columns: ResultColumn[]; data: HeldData[] } {
  context.outputs = collected.columns.map(({ data: _, ...output }) => output);
  const before = context.question?.resultColumns ?? context.spec.namedAs?.columns ?? [];
  const { columns } = sqlColumns(context, before, !collected.truncated);
  const carried = columns.map((column, index) =>
    inKind(collected.columns[index] as CollectedColumn, column),
  );
  return {
    columns: columns.map((column, index) =>
      withEncoding(column, carried[index] as CollectedColumn),
    ),
    data: carried.map((column) => column.data),
  };
}

// ---------------------------------------------------------------------------
// Recording and errors
// ---------------------------------------------------------------------------

/**
 * Writes the run's `query_executions` row: who, what kind of run, the
 * question and dashboard, how long, how many rows, from the cache or not,
 * the error code, and what cut a download's file, which is no error. Never
 * parameters, and never the statement: only a digest of its text, which
 * holds placeholders rather than values. Then remembers a saved native
 * question's columns from a good run.
 *
 * A question over several data sources is one run, of its own source,
 * whose read is its inputs' together; each input that started has a
 * `query_execution_inputs` row with its own numbers. An input is recorded
 * only so, with its question.
 *
 * `written` is called once the run's own row is written, or could not be:
 * before anything that follows it, extensions' work included.
 */
async function record(context: RunContext, written?: () => void): Promise<void> {
  if (context.input !== null) return;
  const { services, subject } = context.env;
  // What the engine read for this run; a run answered by the cache or by
  // another run's execution read nothing of its own.
  const read =
    context.inputs !== null ? inputsRead(context.inputs) : context.cacheHit ? null : context.read;
  const link = context.env.scope.checker.link;
  try {
    await services.db.insert(queryExecutions).values({
      id: context.runId,
      startedAt: context.startedAt,
      userId: subject.type === "user" ? subject.userId : null,
      datasourceId: context.datasource?.id ?? null,
      questionId: stillThere(questions, context.question?.id),
      dashboardId: stillThere(dashboards, context.spec.dashboardId),
      context: context.spec.kind,
      queryHash: context.statement ? digest(context.statement.request.text) : null,
      durationMs: Math.round(performance.now() - context.began),
      rowCount: context.result?.rowCount ?? context.downloaded,
      cacheHit: context.cacheHit,
      errorCode: context.error?.code ?? null,
      cut: context.cut,
      readingId: context.reading?.id ?? null,
      publicLinkId: stillThere(publicLinks, link?.id),
      publicationId: link
        ? sql`(select ${link.publicationId}::uuid from ${publicLinks} where ${publicLinks.id} = ${link.id})`
        : null,
      ...readTotals(read),
      ...invocationRecord(subject.type === "user" ? subject.invocation : null),
    });
    written?.();
    if (context.inputs !== null && context.inputs.length > 0) {
      await services.db.insert(queryExecutionInputs).values(
        context.inputs.map((input) => ({
          id: input.runId,
          executionId: context.runId,
          position: input.input?.position ?? 0,
          datasourceId: input.datasource?.id ?? null,
          startedAt: input.startedAt,
          queryHash: input.statement ? digest(input.statement.request.text) : null,
          durationMs: input.input?.durationMs ?? null,
          rowCount: input.executed?.kept?.rowCount ?? null,
          cacheHit: input.cacheHit,
          errorCode: input.error?.code ?? null,
          ...readTotals(input.cacheHit ? null : input.read),
        })),
      );
      for (const input of context.inputs) input.recorded = true;
      // Totals reported while the records were written.
      const now = inputsRead(context.inputs);
      if (now !== null && JSON.stringify(now) !== JSON.stringify(read)) {
        for (const input of context.inputs) {
          if (!input.cacheHit && input.read?.final) await updateRead(input, input.read);
        }
      }
    }
    context.recorded = true;
    // Totals reported while the record was written.
    if (
      context.inputs === null &&
      !context.cacheHit &&
      context.read !== read &&
      context.read?.final
    ) {
      await updateRead(context, context.read);
    }
    if (!link && !context.env.scope.checker.report) await rememberColumns(context);
  } catch (error) {
    services.logger.warn("Recording a query run failed.", { runId: context.runId, error });
  }
  // The row could not be written: nothing is left to wait for.
  written?.();
  // The run's answer is decided: a hook failing here is logged, and fails nothing.
  try {
    await runHooks(context, "afterRecord");
  } catch (error) {
    services.logger.warn("A hook after recording a query run failed.", {
      runId: context.runId,
      error,
    });
  }
}

/** An id to record, or nothing when what it names was deleted while the run was under way. */
const stillThere = (
  table: typeof questions | typeof dashboards | typeof publicLinks,
  id: string | undefined,
) => (id === undefined ? null : sql`(select ${table.id} from ${table} where ${table.id} = ${id})`);

/** A digest of a statement's text, which holds placeholders rather than values. */
const digest = (text: string) => createHash("sha256").update(text).digest("hex");

/**
 * What the inputs of a question over several data sources read together:
 * each total that any reported, summed; final once every one that reported
 * is. Null when none read anything of its own.
 */
function inputsRead(inputs: readonly RunContext[]): RunRead | null {
  const reads = inputs.flatMap((input) =>
    input.cacheHit || input.read === null ? [] : [input.read],
  );
  if (reads.length === 0) return null;
  const sum = (pick: (read: RunRead) => number | null) => {
    const known = reads.map(pick).filter((value): value is number => value !== null);
    return known.length === 0 ? null : known.reduce((a, b) => a + b, 0);
  };
  return {
    rows: sum((read) => read.rows),
    bytes: sum((read) => read.bytes),
    billedBytes: sum((read) => read.billedBytes),
    final: reads.every((read) => read.final),
  };
}

/** What a run read, as its `query_executions` columns; nothing where the engine did not say. */
function readTotals(read: RunRead | null): {
  rowsRead: number | null;
  bytesRead: number | null;
  bytesBilled: number | null;
  readFinal: boolean | null;
} {
  return {
    rowsRead: read?.rows ?? null,
    bytesRead: read?.bytes ?? null,
    bytesBilled: read?.billedBytes ?? null,
    readFinal: read?.final ?? null,
  };
}

/**
 * Keeps what the run's driver reports its statement read, however the run
 * ends. Totals that arrive once the run is recorded (an engine that writes
 * them only after the statement ended) update its record.
 */
function readReporter(context: RunContext): (read: RunRead) => void {
  return (read) => {
    context.read = read;
    if (context.recorded && read.final && !context.cacheHit) void updateRead(context, read);
  };
}

/**
 * Writes a run's final read to its record; for an input, to its own and,
 * summed again, to its question's. Whoever counts what the question read is
 * told. A failure is logged, never thrown.
 */
async function updateRead(context: RunContext, read: RunRead): Promise<void> {
  const { services } = context.env;
  const input = context.input;
  if (input === null) context.env.readLater?.(read);
  else if (input.parent.inputs !== null && input.parent.recorded) {
    const all = inputsRead(input.parent.inputs);
    if (all !== null) input.parent.env.readLater?.(all);
  }
  try {
    if (input !== null) {
      await services.db
        .update(queryExecutionInputs)
        .set(readTotals(read))
        .where(eq(queryExecutionInputs.id, context.runId));
      const parent = input.parent;
      if (parent.inputs === null || !parent.recorded) return;
      await services.db
        .update(queryExecutions)
        .set(readTotals(inputsRead(parent.inputs)))
        .where(eq(queryExecutions.id, parent.runId));
      return;
    }
    await services.db
      .update(queryExecutions)
      .set(readTotals(read))
      .where(eq(queryExecutions.id, context.runId));
  } catch (error) {
    services.logger.warn("Recording what a query run read failed.", {
      runId: context.runId,
      error,
    });
  }
}

// ---------------------------------------------------------------------------
// Hooks
// ---------------------------------------------------------------------------

/** Runs the hooks at `point` with their view, and applies what they may change. */
async function runHooks(context: RunContext, point: HookPoint): Promise<void> {
  const hooks = context.env.services.pipeline.hooks;
  if (point === "afterPrepare") {
    const prepared = need(context.prepared, "prepare");
    const results = await hooks.run(point, frozen(preparedView(context)));
    prepared.maxRows = applyPrepareChanges(prepared.maxRows, results);
    return;
  }
  switch (point) {
    case "afterAuthorize":
      await hooks.run(point, frozen(authorizedView(context)));
      return;
    case "afterCompile":
      await hooks.run(point, frozen(compiledView(context)));
      return;
    case "afterExecute":
      await hooks.run(point, frozen(executedView(context)));
      return;
    case "afterNormalize":
      await hooks.run(point, frozen(normalizedView(context)));
      return;
    case "afterRecord":
      await hooks.run(point, frozen(recordedView(context)));
      return;
  }
}

function runView(context: RunContext): RunView {
  const { spec, env } = context;
  return {
    runId: context.runId,
    kind: spec.kind,
    origin: spec.origin,
    userId: env.subject.type === "user" ? env.subject.userId : null,
    datasourceId: context.datasource?.id ?? null,
    questionId: context.question?.id ?? null,
    dashboardId: spec.dashboardId ?? null,
  };
}

function authorizedView(context: RunContext): AuthorizedView {
  const access = need(context.access, "authorize");
  return {
    ...runView(context),
    tables: [...access.tables.values()].map((table) => ({
      datasourceId: table.datasourceId,
      schema: table.schema,
      table: table.name,
      level: table.access.level,
      rowsLimited: table.access.rows !== "all",
    })),
    readsNative: access.readsNative,
  };
}

function preparedView(context: RunContext): PreparedView {
  return { ...authorizedView(context), maxRows: need(context.prepared, "prepare").maxRows };
}

function compiledView(context: RunContext): CompiledView {
  const statement = need(context.statement, "compile");
  return {
    ...preparedView(context),
    statement: { text: statement.request.text, parameterCount: statement.request.params.length },
  };
}

function executedView(context: RunContext): ExecutedView {
  const executed = need(context.executed, "execute");
  return {
    ...compiledView(context),
    cacheHit: context.cacheHit,
    rowCount: executed.collected.rowCount,
    truncated: executed.collected.truncated,
    durationMs: executed.durationMs,
  };
}

function normalizedView(context: RunContext): NormalizedView {
  const result = need(context.result, "normalize");
  return {
    ...executedView(context),
    columns: result.columns.map(asQueryColumn),
  };
}

function recordedView(context: RunContext): RecordedView {
  return {
    ...runView(context),
    errorCode: context.error?.code ?? null,
    rowCount: context.result?.rowCount ?? context.downloaded,
    cacheHit: context.cacheHit,
    durationMs: Math.round(performance.now() - context.began),
  };
}

/**
 * A saved question keeps the columns of a good run of its saved query, when
 * they differ from those stored: a native question's columns as the driver
 * reported them with stable builder names, a structured
 * one's as `describe()` gives them now (a sync may have changed them). Only a
 * whole answer of the question itself counts, with no values for a native
 * question's tags. Any other good run shows people columns of the builder's
 * questions it reads: names those have not given before are kept beside the
 * ones they hold (`columnsSeen`), so a later loss of one is known. What Novi
 * chose for this reader, or for a dashboard's filters, is kept of none of
 * them (`unchosenColumns`).
 */
async function rememberColumns(context: RunContext): Promise<void> {
  const { graph, question, result, spec } = context;
  if (context.error) return;
  const { services, scope } = context.env;
  /** Columns the run read of a question, with nothing in them chosen for this reader. */
  const unchosen = async (row: QuestionRow, columns: QueryColumn[]) => {
    const kept = graph && (await unchosenColumns(services, scope, graph, row.query, row.id));
    return kept ? withChoices(columns, kept) : columns;
  };
  const keepSeen = async (row: QuestionRow, columns: QueryColumn[]) => {
    // Most runs show no name that is new: only one that does asks what is chosen in it.
    if (columnsSeen(row, columns) === row.resultColumns) return;
    const read = await unchosen(row, columns);
    await keepColumns(context, row, (now) => columnsSeen(now, read));
  };
  for (const { row, resolved, columns } of graph?.questions.values() ?? [])
    if (resolved) await keepSeen(row, columns);
  if (!question) return;
  if (!result || spec.window !== undefined) {
    const root = graph?.root.resolved;
    if (root) await keepSeen(question, outputColumns(root));
    return;
  }
  if (hasTagValues(context)) return;
  if (question.query.type === "native") {
    await keepColumns(context, question, ({ resultColumns }) => {
      // Another answer that this one overlapped was stored first. Which of them read last is not
      // known, so neither settles a name or a kind over the other.
      const late = resultColumns !== question.resultColumns;
      const before = late ? agreed(question.id, resultColumns, result.columns) : resultColumns;
      const { columns, state } = sqlColumns(context, before, !late && !result.truncated);
      return withReservations(columns, state, Array.isArray(before) ? "known" : "saved");
    });
    return;
  }
  const read = await unchosen(question, result.columns.map(asQueryColumn));
  const given = new Set(read.map((column) => column.name));
  const began = previousColumns(question.resultColumns).map((column) => column.name);
  const gone = new Set(began.filter((name) => !given.has(name)));
  await keepColumns(context, question, (now) => columnsSeen(now, read, gone));
}

/**
 * Stores a question's columns as `join` makes them of the columns it holds
 * and of what this run read, only for the revision it read: a query changed
 * meanwhile keeps its own. The write is made only over the columns that were
 * joined. Where another run of that revision, on this server or another,
 * stored others first, the row is locked and what this one saw joins those.
 * `join` waits for nothing, and no other lock is taken beside the row's.
 */
async function keepColumns(
  context: RunContext,
  question: QuestionRow,
  join: (now: QuestionRow) => StoredColumns,
): Promise<void> {
  const { db } = context.env.services;
  const { id, revision, resultColumns } = question;
  const same = and(eq(questions.id, id), eq(questions.revision, revision));
  const columns = join(question);
  if (sameJson(columns, resultColumns)) {
    // It learned nothing over what it began with, which leaves a builder's question as it is. An
    // answer of SQL may not agree with what is there by now.
    if (question.query.type !== "native") return;
    const others = and(same, ne(questions.resultColumns, resultColumns));
    if (!(await db.select({ id: questions.id }).from(questions).where(others)).length) return;
  }
  // Take the database release fence too. A migration can start while
  // the source is answering, before this request learns the layout.
  await transaction(db, async (tx) => {
    const written = await tx
      .update(questions)
      .set({ resultColumns: columns })
      .where(and(same, eq(questions.resultColumns, resultColumns)))
      .returning({ id: questions.id });
    if (written.length) return;
    const [now] = await tx
      .select({ resultColumns: questions.resultColumns })
      .from(questions)
      .where(same)
      .for("update");
    if (!now) return;
    await tx
      .update(questions)
      .set({ resultColumns: join({ ...question, ...now }) })
      .where(same);
  });
}

/**
 * Whether a value written as JSON would say what a stored document says.
 * The database keeps a document's keys in an order of its own, so their
 * texts differ where nothing else does.
 */
const sameJson = (value: unknown, stored: unknown): boolean =>
  isDeepStrictEqual(JSON.parse(JSON.stringify(value)), stored);

/** Detail keys anyone may receive; the rest (the database's own words) only people who may write SQL. */
const PUBLIC_DETAILS = new Set([
  "diagnostics",
  "inputs",
  "issues",
  "limit",
  "parameterId",
  "questionId",
  "reading",
  "retryAfterSeconds",
  "tag",
]);

/**
 * An error as the person running may see it: one of Novi's codes and a
 * message they can act on. The database's own error text stays with those
 * who may write SQL on the source; anything that is not a `NoviError` is
 * logged and becomes `internal`.
 */
export async function publicError(context: RunContext, error: unknown): Promise<NoviError> {
  // An input's, said already in the words its own data source allows; or the cap's.
  if (isDecided(error)) return error as NoviError;
  // A passing moment of the application database: "try again", not a fault.
  const momentary = isNoviError(error) ? null : momentaryFailure(error);
  if (momentary !== null) {
    context.env.services.logger.warn(
      "A query run could not finish: the application database was busy, or a connection to it was lost.",
      { runId: context.runId, error },
    );
    return momentary;
  }
  if (!isNoviError(error)) {
    context.env.services.logger.error("A query run failed unexpectedly.", {
      runId: context.runId,
      error,
    });
    return new NoviError(
      "internal",
      `The query failed on the server. The error was logged with run id ${context.runId}.`,
    );
  }
  // Cancelled while its server stops (a caller's signal may join the server's own lifetime,
  // as an agent's does): running it again will be answered, by this server or another.
  if (error.code === "query-cancelled" && context.env.services.pipeline.lifetime.aborted) {
    return restarting();
  }
  // A window that skips rows, which the engine could not reach within what it gives one
  // statement: the reading's own refusal, whatever the engine.
  if ((context.window?.built.offset ?? 0) > 0 && isExhausted(error)) return outOfReach();
  const failure = placeInText(context, dynamicColumnError(context, error));
  // Where a source is (its host, port, database, or file) is for administrators.
  if (failure.code === "datasource-unavailable" && !context.env.scope.checker.isAdmin) {
    return new NoviError(
      "datasource-unavailable",
      "Novi could not reach this data source. Ask an administrator to check its connection.",
    );
  }
  const details = failure.details;
  if (!details || Object.keys(details).every((key) => PUBLIC_DETAILS.has(key))) return failure;
  // The step that combines several data sources' words are for whoever may write SQL on each.
  const sources = context.combined
    ? [...(context.graph?.sources.keys() ?? [])]
    : context.datasource
      ? [context.datasource.id]
      : [];
  let native = sources.length > 0;
  for (const id of sources) {
    if (!(await context.env.scope.checker.sourceAccess(id)).native) native = false;
  }
  if (native) return failure;
  const kept = Object.fromEntries(
    Object.entries(details).filter(([key]) => PUBLIC_DETAILS.has(key)),
  );
  return new NoviError(
    failure.code,
    failure.message,
    Object.keys(kept).length > 0 ? { details: kept } : undefined,
  );
}

/**
 * A failure whose engine named a place in the statement
 * (`databasePosition`), with the place in the question's own text in its
 * stead (`position`, the index from 0): the statement is the text with its
 * tags rendered, so the two differ after the first tag. A place that cannot
 * be found in the text, or in a statement that is not a question written
 * by hand run on its own, is left out. Like the database's own words, it
 * reaches only people who may write queries on the source.
 */
function placeInText(context: RunContext, error: NoviError): NoviError {
  const details = error.details;
  const at = details?.databasePosition;
  if (!details || typeof at !== "number") return error;
  const { databasePosition: _at, databasePositionUnit: unit, ...rest } = details;
  const statement = context.statement;
  const index =
    statement?.marks === undefined
      ? undefined
      : indexOf(statement.request.text, at, unit === "byte" ? "byte" : "character");
  const place = index === undefined ? undefined : templatePlace(statement?.marks, index);
  return new NoviError(error.code, error.message, {
    details: place === undefined ? rest : { ...rest, position: place },
    cause: error,
  });
}

/**
 * The index in `text` of the place an engine counts from 1, in characters
 * (code points) or bytes of its UTF-8; undefined past its end.
 */
function indexOf(text: string, at: number, unit: "character" | "byte"): number | undefined {
  let counted = 1;
  for (let index = 0; index < text.length; ) {
    if (counted === at) return index;
    const point = text.codePointAt(index) ?? 0;
    counted +=
      unit === "character" ? 1 : point < 0x80 ? 1 : point < 0x800 ? 2 : point < 0x10000 ? 3 : 4;
    // A count of bytes that lands inside a character is that character.
    if (counted > at) return index;
    index += point > 0xffff ? 2 : 1;
  }
  return undefined;
}

const cancelled = (): NoviError => stoppedError("cancelled");
const stopping = (): NoviError =>
  inOwnWords(
    new NoviError("unavailable", "This server is stopping. Try again in a moment.", {
      details: { retryAfterSeconds: 2 },
    }),
  );
const timedOut = (): NoviError => stoppedError("timeout");
const restarting = (): NoviError =>
  inOwnWords(
    new NoviError(
      "query-cancelled",
      "Novi's server is restarting, which stopped this query. Run it again.",
      { details: { retryAfterSeconds: 2 } },
    ),
  );

/** A phase's product, which must exist once that phase has run. */
export function need<T>(value: T | null, phase: PhaseName): T {
  if (value === null) throw new Error(`A run used what the ${phase} phase makes before it ran.`);
  return value;
}
