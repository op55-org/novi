import { type ParameterValues, type Query, type ResultSet, routeUrl, runRoutes } from "@novi/core";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useState, useSyncExternalStore } from "react";
import { failedTableRun, runStream } from "../../api/index.ts";
import { type RunPhase, runError, runPhaseAfter } from "../runs/events.ts";
import type { VisualizationRun } from "../visualization/index.ts";

export type { RunPhase } from "../runs/events.ts";

/**
 * Running a question: one run at a time, as a stream of events. A new run
 * cancels the one before (closing its connection cancels the statement),
 * leaving the page cancels what is running, and the result is held here,
 * outside React state: the page reads a snapshot that changes once per
 * event, and the `VisualizationRun` in it is one object per change.
 */

/**
 * What to run: a saved question as saved (at a revision, with its query),
 * or a query the page composed. Either way the request names the query its
 * answer is to, so the answer's clicks are worked out from it. A question
 * written in SQL is run with values for its tags, by tag name: a tag
 * absent from them takes its default, and one given as `null` is cleared.
 * SQL drafted over a saved question names that one (`draftOf`), so its
 * answer has the column names the question will have once it is saved so.
 */
export type RunRequest = { answerKey?: number } & (
  | {
      kind: "question";
      questionId: string;
      revision: number;
      query: Query;
      parameters?: ParameterValues | undefined;
    }
  | {
      kind: "query";
      query: Query;
      draftOf?: string | undefined;
      parameters?: ParameterValues | undefined;
    }
);

/** A request as one key: two requests with one key ask the same. */
export function requestKey(request: RunRequest): string {
  const inputs = request.answerKey ? `@inputs:${request.answerKey}` : "";
  const values = request.parameters === undefined ? "" : `:${JSON.stringify(request.parameters)}`;
  if (request.kind === "question")
    return `question:${request.questionId}:${request.revision}${values}${inputs}`;
  const draft = request.draftOf === undefined ? "" : `:draft:${request.draftOf}`;
  return `query:${JSON.stringify(request.query)}${draft}${values}${inputs}`;
}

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
  /** The request `result` answers; an answer to another request than the page's now is out of date. */
  answers: RunRequest | null;
  /** When that result arrived (`Date.now()`). */
  finishedAt: number | null;
}

/**
 * The body of a run request. `fresh` skips the cache and replaces its entry
 * (Refresh); without it, a cached result may answer.
 */
export function runBody(
  request: RunRequest,
  fresh: boolean,
): { query?: Query; draftOf?: string; parameters?: ParameterValues; fresh?: true } {
  const body: ReturnType<typeof runBody> = {};
  if (request.kind === "query") {
    body.query = request.query;
    if (request.draftOf !== undefined) body.draftOf = request.draftOf;
  }
  if (request.parameters !== undefined) body.parameters = request.parameters;
  if (fresh) body.fresh = true;
  return body;
}

// ----------------------------------------------------------------------------

const IDLE: RunSnapshot = {
  run: null,
  busy: false,
  startedAt: null,
  phase: null,
  cancelled: false,
  result: null,
  answers: null,
  finishedAt: null,
};

function urlOf(request: RunRequest): string {
  return request.kind === "question"
    ? routeUrl(runRoutes.question.path, { id: request.questionId })
    : runRoutes.adHoc.path;
}

/** A question's runs: start one, cancel it, read what it came to. */
export class QuestionRunner {
  #snapshot: RunSnapshot = IDLE;
  #listeners = new Set<() => void>();
  #controller: AbortController | null = null;
  #last: { request: RunRequest; fresh: boolean } | null = null;
  onFailure: ((request: RunRequest, error: unknown) => boolean) | undefined;
  #refused: { key: string; error: unknown } | null = null;

  /** A metadata refresh after a refusal must not start the same refused run again. */
  refused(request: RunRequest): boolean {
    return this.#refused?.key === requestKey({ ...request, answerKey: 0 });
  }

  /** An answer's next window is a run with the same inputs. */
  failedRead(request: RunRequest, error: unknown): void {
    if (this.onFailure?.(request, error))
      this.#refused = { key: requestKey({ ...request, answerKey: 0 }), error };
  }

  /**
   * Takes away an answer whose next window was refused, for a page that has
   * to draw it anew: drawn again, it would ask for the window again, be
   * refused again, and so on. The page says what a refused run says.
   */
  dropRefused(): void {
    const { answers } = this.#snapshot;
    if (this.#refused === null || answers === null || !this.refused(answers)) return;
    this.#set({
      run: { status: "failed", error: this.#refused.error },
      result: null,
      answers: null,
      finishedAt: null,
    });
  }

  /**
   * Called when a saved question's run answered for another revision than
   * it asked about: the page reads the question again. The answer is kept,
   * answering no request, so it is shown as out of date.
   */
  onOtherRevision: ((revision: number) => void) | null = null;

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
    this.#refused = null;
    const previous = this.#snapshot.result;
    this.#set({
      run: previous ? { status: "running", result: previous } : { status: "running" },
      busy: true,
      startedAt: Date.now(),
      phase: null,
      cancelled: false,
    });
    const live = () => this.#controller === controller;
    const fail = (error: unknown) => {
      this.#controller = null;
      this.failedRead(request, error);
      this.#set({
        run: { status: "failed", error },
        answers: null,
        ...(this.refused(request) ? { result: null, finishedAt: null } : {}),
        busy: false,
        startedAt: null,
        phase: null,
      });
    };
    runStream(urlOf(request), runBody(request, fresh), {
      signal: controller.signal,
      onEvent: (event) => {
        if (!live()) return;
        if (event.type === "result") {
          this.#controller = null;
          const other =
            request.kind === "question" &&
            event.revision !== undefined &&
            event.revision !== request.revision;
          this.#set({
            run: { status: "done", result: event.result },
            result: event.result,
            answers: other ? null : request,
            finishedAt: Date.now(),
            busy: false,
            startedAt: null,
            phase: null,
          });
          if (other && event.revision !== undefined) this.onOtherRevision?.(event.revision);
        } else if (event.type === "error") {
          fail(runError(event));
        } else {
          const phase = runPhaseAfter(event, this.#snapshot.phase);
          if (phase !== this.#snapshot.phase) this.#set({ phase });
        }
      },
    }).catch((error: unknown) => {
      if (!live() || controller.signal.aborted) return;
      fail(error);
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

  /**
   * Stops the run under way because what should run changed: its answer is
   * no one's now. The answer before, if any, stays, still saying what it
   * answers. Unlike `cancel`, nothing says the person stopped it.
   */
  abandon(): void {
    if (!this.#controller) return;
    this.#controller.abort();
    this.#controller = null;
    const previous = this.#snapshot.result;
    this.#set({
      run: previous ? { status: "done", result: previous } : null,
      busy: false,
      startedAt: null,
      phase: null,
    });
  }

  /** Cancels what is running; the page is leaving. */
  dispose(): void {
    this.#controller?.abort();
    this.#controller = null;
  }
}

/**
 * Runs `request` whenever it changes (a short while after the last change,
 * so quick successive edits run once), cancels on leaving, and gives the
 * runner and its snapshot. Every change of what should run, to nothing
 * included, stops the run under way at once: its answer would be to a
 * question the page no longer asks. `onOtherRevision` is called when a
 * saved question's answer is for another revision than the one asked about.
 */
export function useQuestionRun(
  request: RunRequest | null,
  onOtherRevision?: (revision: number) => void,
): {
  runner: QuestionRunner;
  snapshot: RunSnapshot;
} {
  const [runner] = useState(() => new QuestionRunner());
  const client = useQueryClient();
  runner.onFailure = (sent, error) => failedTableRun(client, sent.query, error);
  runner.onOtherRevision = onOtherRevision ?? null;
  const snapshot = useSyncExternalStore(runner.subscribe, runner.getSnapshot);
  const key = request === null ? null : requestKey(request);
  useEffect(() => () => runner.dispose(), [runner]);
  useEffect(() => {
    runner.abandon();
    if (request === null || runner.refused(request)) return;
    const timer = window.setTimeout(() => runner.run(request), RUN_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [runner, key]);
  return { runner, snapshot };
}

/** Whether the snapshot's answer is the answer to `request`, the question as the page asks it now. */
export function answersRequest(snapshot: RunSnapshot, request: RunRequest | null): boolean {
  return (
    request !== null &&
    snapshot.answers !== null &&
    requestKey(snapshot.answers) === requestKey(request)
  );
}

/** How long after a change a run starts, so changes made in quick succession run once. */
const RUN_DELAY_MS = 120;
