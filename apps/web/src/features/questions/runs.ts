import {
  errorCodeSchema,
  type FilterValues,
  type Json,
  NoviError,
  type ResultSet,
  type RunEvent,
  routeUrl,
  runRoutes,
  type StructuredQuery,
} from "@novi/core";
import { useEffect, useState, useSyncExternalStore } from "react";
import { runStream } from "../../api/index.ts";
import type { VisualizationRun } from "../visualization/index.ts";

/**
 * Running a question: one run at a time, as a stream of events. A new run
 * cancels the one before (closing its connection cancels the statement),
 * leaving the page cancels what is running, and the result is held here,
 * outside React state: the page reads a snapshot that changes once per
 * event, and the `VisualizationRun` in it is one object per change.
 */

/** What to run: a saved question as saved, or a query the page composed. */
export type RunRequest =
  | { kind: "question"; questionId: string }
  | { kind: "query"; query: StructuredQuery };

/**
 * What a run is waiting on: a free slot at the data source (`queued`), or
 * the database (`running`); null while the stream has not said.
 */
export type RunPhase = "queued" | "running";

export interface RunSnapshot {
  /** What the visualization is given; null when nothing has run yet, or the first run was cancelled. */
  run: VisualizationRun | null;
  /** Whether a run is under way. */
  busy: boolean;
  /** When the run under way was sent (`Date.now()`); null when none is. */
  startedAt: number | null;
  phase: RunPhase | null;
  /** The person stopped the last run: what is shown, if anything, is from the run before. */
  cancelled: boolean;
  /** The result on screen, the last one that arrived. */
  result: ResultSet | null;
  /** When that result arrived (`Date.now()`). */
  finishedAt: number | null;
}

// -- What the run contract says, read in one place each ----------------------

/**
 * The phase a run is in after `event`. The stream says when a run started,
 * and sends heartbeats while it waits; whether it is waiting for a slot or
 * running in the database is not in the heartbeat yet, so it stays unknown.
 */
export function runPhaseAfter(event: RunEvent, current: RunPhase | null): RunPhase | null {
  if (event.type === "heartbeat" || event.type === "started") return current;
  return null;
}

/**
 * The body of a run request. `fresh` asks for data newer than the cache's;
 * the run routes have no such flag yet, so a refresh runs as any run does
 * and the cache answers when it holds the statement.
 */
export function runBody(request: RunRequest, _fresh: boolean): { query?: StructuredQuery } {
  return request.kind === "query" ? { query: request.query } : {};
}

/**
 * Whether a field's value list holds all of its values, so a checklist of
 * them leaves nothing out. An incomplete one is searched instead.
 */
export function isCompleteValueList(values: FilterValues): boolean {
  return !values.truncated;
}

// ----------------------------------------------------------------------------

const IDLE: RunSnapshot = {
  run: null,
  busy: false,
  startedAt: null,
  phase: null,
  cancelled: false,
  result: null,
  finishedAt: null,
};

function urlOf(request: RunRequest): string {
  return request.kind === "question"
    ? routeUrl(runRoutes.question.path, { id: request.questionId })
    : runRoutes.adHoc.path;
}

/** The error an `error` event carries, as the app's errors are. */
function errorOf(event: Extract<RunEvent, { type: "error" }>): NoviError {
  const code = errorCodeSchema.safeParse(event.error.code);
  const details = event.error.details as Record<string, Json> | undefined;
  return new NoviError(
    code.success ? code.data : "internal",
    event.error.message,
    details ? { details } : undefined,
  );
}

/** A question's runs: start one, cancel it, read what it came to. */
export class QuestionRunner {
  #snapshot: RunSnapshot = IDLE;
  #listeners = new Set<() => void>();
  #controller: AbortController | null = null;
  #last: { request: RunRequest; fresh: boolean } | null = null;

  subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  };

  getSnapshot = (): RunSnapshot => this.#snapshot;

  #set(next: Partial<RunSnapshot>): void {
    this.#snapshot = { ...this.#snapshot, ...next };
    for (const listener of this.#listeners) listener();
  }

  /** Runs `request`, cancelling the run under way. `fresh` asks past the cache. */
  run(request: RunRequest, fresh = false): void {
    this.#controller?.abort();
    const controller = new AbortController();
    this.#controller = controller;
    this.#last = { request, fresh };
    const previous = this.#snapshot.result;
    this.#set({
      run: previous ? { status: "running", result: previous } : { status: "running" },
      busy: true,
      startedAt: Date.now(),
      phase: null,
      cancelled: false,
    });
    const live = () => this.#controller === controller;
    runStream(urlOf(request), runBody(request, fresh), {
      signal: controller.signal,
      onEvent: (event) => {
        if (!live()) return;
        if (event.type === "result") {
          this.#controller = null;
          this.#set({
            run: { status: "done", result: event.result },
            result: event.result,
            finishedAt: Date.now(),
            busy: false,
            startedAt: null,
            phase: null,
          });
        } else if (event.type === "error") {
          this.#controller = null;
          this.#set({
            run: { status: "failed", error: errorOf(event) },
            busy: false,
            startedAt: null,
            phase: null,
          });
        } else {
          const phase = runPhaseAfter(event, this.#snapshot.phase);
          if (phase !== this.#snapshot.phase) this.#set({ phase });
        }
      },
    }).catch((error: unknown) => {
      if (!live() || controller.signal.aborted) return;
      this.#controller = null;
      this.#set({
        run: { status: "failed", error },
        busy: false,
        startedAt: null,
        phase: null,
      });
    });
  }

  /** Runs the last request again. */
  retry(fresh = false): void {
    if (this.#last) this.run(this.#last.request, fresh);
  }

  /** Stops the run under way; the result before it, if any, stays on screen. */
  cancel(): void {
    if (!this.#controller) return;
    this.#controller.abort();
    this.#controller = null;
    const previous = this.#snapshot.result;
    this.#set({
      run: previous ? { status: "done", result: previous } : null,
      busy: false,
      startedAt: null,
      phase: null,
      cancelled: true,
    });
  }

  /** Cancels what is running; the page is leaving. */
  dispose(): void {
    this.#controller?.abort();
    this.#controller = null;
  }
}

/**
 * Runs `request` whenever it changes (by `key`, a short while after the
 * last change, so quick successive edits run once), cancels on leaving,
 * and gives the runner and its snapshot.
 */
export function useQuestionRun(
  request: RunRequest | null,
  key: string | null,
): { runner: QuestionRunner; snapshot: RunSnapshot } {
  const [runner] = useState(() => new QuestionRunner());
  const snapshot = useSyncExternalStore(runner.subscribe, runner.getSnapshot);
  useEffect(() => () => runner.dispose(), [runner]);
  useEffect(() => {
    if (request === null) return;
    const timer = window.setTimeout(() => runner.run(request), RUN_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [runner, key]);
  return { runner, snapshot };
}

/** How long after a change a run starts, so changes made in quick succession run once. */
const RUN_DELAY_MS = 120;
