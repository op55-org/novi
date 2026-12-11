import { type DataLevel, NoviError, type QueryColumn } from "@novi/core";

/**
 * What extensions see of a run at each hook point, and what they may
 * change. Each point gets a view of its own: plain data made for the hook,
 * frozen all the way down, so nothing a hook does reaches what was
 * authorized, prepared, or compiled. What a hook may change it returns, and
 * the pipeline checks it before applying it:
 *
 * | Point | Sees | May return |
 * | --- | --- | --- |
 * | `afterAuthorize` | The run, and every table it reads with the person's level on it | nothing |
 * | `afterPrepare` | And the rows it keeps | `{ maxRows }`: fewer rows, never more |
 * | `afterCompile` | And the statement's text and how many values it binds (never the values) | nothing |
 * | `afterExecute` | And whether the cache answered, the rows, and how long it took | nothing |
 * | `afterNormalize` | And the result's columns | nothing |
 * | `afterRecord` | The run, and how it ended | nothing |
 *
 * A hook that throws before `afterRecord` stops the run with its error (a
 * `NoviError`, or `internal`). A hook at `afterRecord` runs after the run's
 * answer is decided: what it throws is logged and does not fail the run.
 * A download (kind `download`) runs the hooks to `afterCompile`, then
 * `afterRecord`: its rows are written, not collected, so it has no
 * `afterExecute` or `afterNormalize`.
 */

/** The run, as every view shows it. */
export interface RunView {
  readonly runId: string;
  readonly kind: string;
  readonly origin: "saved" | "composed";
  /** The person running it, or null for the system. */
  readonly userId: string | null;
  readonly datasourceId: string | null;
  readonly questionId: string | null;
  readonly dashboardId: string | null;
}

export interface AuthorizedView extends RunView {
  readonly tables: readonly {
    /** Its data source: the run's own, or another a question over several data sources reads. */
    readonly datasourceId: string;
    readonly schema: string | null;
    readonly table: string;
    readonly level: DataLevel;
    readonly rowsLimited: boolean;
  }[];
  readonly readsNative: boolean;
}

export interface PreparedView extends AuthorizedView {
  readonly maxRows: number;
}

export interface CompiledView extends PreparedView {
  readonly statement: { readonly text: string; readonly parameterCount: number };
}

export interface ExecutedView extends CompiledView {
  readonly cacheHit: boolean;
  readonly rowCount: number;
  readonly truncated: boolean;
  readonly durationMs: number;
}

export interface NormalizedView extends ExecutedView {
  readonly columns: readonly Readonly<QueryColumn>[];
}

export interface RecordedView extends RunView {
  /** The error code it ended with, or null. */
  readonly errorCode: string | null;
  readonly rowCount: number | null;
  readonly cacheHit: boolean;
  readonly durationMs: number;
}

/** What each point's hooks see. */
export interface HookViews {
  afterAuthorize: AuthorizedView;
  afterPrepare: PreparedView;
  afterCompile: CompiledView;
  afterExecute: ExecutedView;
  afterNormalize: NormalizedView;
  afterRecord: RecordedView;
}

/** What `afterPrepare`'s hooks may change. */
export interface PrepareChange {
  /** Keep at most this many rows: a whole number from 1 to the rows already kept. */
  maxRows?: number;
}

/** What each point's hooks may return. */
export interface HookResults {
  afterAuthorize: undefined;
  afterPrepare: PrepareChange | undefined;
  afterCompile: undefined;
  afterExecute: undefined;
  afterNormalize: undefined;
  afterRecord: undefined;
}

/** A view frozen all the way down. */
export function frozen<T>(value: T): T {
  if (typeof value === "object" && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const inner of Object.values(value)) frozen(inner);
  }
  return value;
}

/** Applies what `afterPrepare` hooks returned to the rows kept, refusing what is not allowed. */
export function applyPrepareChanges(maxRows: number, changes: readonly unknown[]): number {
  let rows = maxRows;
  for (const change of changes) {
    if (change === undefined) continue;
    const wanted =
      typeof change === "object" && change !== null
        ? (change as { maxRows?: unknown }).maxRows
        : Number.NaN;
    if (wanted === undefined) continue;
    if (typeof wanted !== "number" || !Number.isInteger(wanted) || wanted < 1 || wanted > rows) {
      throw new NoviError(
        "internal",
        "An extension of the query pipeline asked for something it may not change.",
      );
    }
    rows = wanted;
  }
  return rows;
}
