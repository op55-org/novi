import { type ParameterValues, type Query, type ResultSet, routeUrl, runRoutes } from "@novi/core";
import { sameExpr } from "@novi/query";
import { type QueryClient, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState, useSyncExternalStore } from "react";
import { failedTableRun, RUN_KEY, runStream } from "../../api/index.ts";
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
function requestKey(request: RunRequest): string {
  const inputs = request.answerKey ? `@inputs:${request.answerKey}` : "";
  const values = request.parameters === undefined ? "" : `:${JSON.stringify(request.parameters)}`;
  if (request.kind === "question")
    return `question:${request.questionId}:${request.revision}${values}${inputs}`;
  const draft = request.draftOf === undefined ? "" : `:draft:${request.draftOf}`;
  return `query:${JSON.stringify(request.query)}${draft}${values}${inputs}`;
}

/**
 * What a request asks, whichever way it is asked: its query, and for SQL
 * what each variable is run with, whether that was given for the run or is
 * its default. Saving a question as it is on screen changes none of it.
 */
export function askedOf({ query, parameters }: Pick<RunRequest, "query" | "parameters">): unknown {
  if (query.type !== "native") return query;
  return {
    ...query,
    tags: query.tags.map(({ default: usual, ...tag }) => ({
      ...tag,
      value:
        (parameters && Object.hasOwn(parameters, tag.name) ? parameters[tag.name] : usual) ?? null,
    })),
  };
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
function runBody(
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

/** An answer on screen, for a page that takes the place of the one it was read on. */
export type KeptAnswer = Pick<RunSnapshot, "result" | "answers" | "finishedAt">;

/** What a snapshot says once no run is under way. */
const ENDED = { busy: false, startedAt: null, phase: null } as const;

function urlOf(request: RunRequest): string {
  return request.kind === "question"
    ? routeUrl(runRoutes.question.path, { id: request.questionId })
    : runRoutes.adHoc.path;
}

/** A question's runs: start one, cancel it, read what it came to. */
export class QuestionRunner {
  #snapshot: RunSnapshot;
  #listeners = new Set<() => void>();
  #controller: AbortController | null = null;
  /** The key of what the page asks that the run under way is for. */
  #standsFor: string | null = null;
  /** What ran last; the page's own reading of it, once its access is another. */
  #last: RunRequest | null = null;
  /** Whether that was asked past the cache. */
  #lastFresh = false;
  onFailure: ((request: RunRequest, error: unknown) => boolean) | undefined;
  #refused: string | null = null;
  /** When the page last asked something else (`Date.now()`), and the run that waits for it to rest. */
  #askedAt: number | null = null;
  #resting: number | undefined;
  /** What that run asks. */
  #waiting: RunRequest | null = null;
  /** Whether the run that waits is of a change by itself, and waits only for the page to settle. */
  #settling = false;

  /** `kept` is shown from the start, while the first run goes. */
  constructor(kept?: KeptAnswer) {
    this.#snapshot = kept?.result
      ? { ...IDLE, ...kept, run: { status: "done", result: kept.result } }
      : IDLE;
  }

  /** A metadata refresh after a refusal must not start the same refused run again. */
  refused(request: RunRequest): boolean {
    return this.#refused === requestKey({ ...request, answerKey: 0 });
  }

  /** Has the page read again what a run that failed was refused for, if it was refused. */
  #failed(request: RunRequest, error: unknown): void {
    if (this.onFailure?.(request, error)) this.#refused = requestKey({ ...request, answerKey: 0 });
  }

  /**
   * An answer's next window is a run with the same inputs. Where it is
   * refused, the page says what it says of a refused run, and the rows read
   * before go: what they came from is read again, and an answer drawn anew
   * after that would ask for the window again, be refused again, and so on.
   */
  failedRead(request: RunRequest, error: unknown): void {
    this.#failed(request, error);
    const { answers } = this.#snapshot;
    if (answers === null || !this.refused(answers)) return;
    this.#set({
      // A run under way says for itself what it comes to.
      run: this.#controller ? { status: "running" } : { status: "failed", error },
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

  /**
   * The page asks `request` from now on, or nothing it can run. The run
   * under way stops at once: its answer would be to a question the page no
   * longer asks. A change by itself runs as soon as the page has settled on
   * it: what the page asks on the way there never runs. One that follows another
   * within `REST_MS` runs once nothing has changed for as long, so of a row
   * of quick changes the first and the last run, and none between. So does
   * what a page asks first: what it reads as it opens may still take it back.
   */
  ask(request: RunRequest | null): void {
    if (request !== null && this.#controller && requestKey(request) === this.#standsFor) {
      // Run by hand as the page came to ask it: that is its run.
      this.#askedAt = Date.now();
      return;
    }
    this.abandon();
    const settling = this.#settling;
    this.#stopWaiting();
    if (request === null) return;
    const now = Date.now();
    const rested = this.#askedAt !== null && Math.abs(now - this.#askedAt) >= REST_MS;
    this.#askedAt = now;
    if (this.refused(request)) {
      this.#last = request;
      return;
    }
    this.#waiting = request;
    this.#settling = settling || rested;
    this.#resting = window.setTimeout(() => this.run(request), this.#settling ? 0 : REST_MS);
  }

  #stopWaiting(): void {
    window.clearTimeout(this.#resting);
    this.#waiting = null;
    this.#settling = false;
  }

  /**
   * Runs `request`, cancelling the run under way. `fresh` asks past the
   * cache: for a run the person asked for by hand (Run, Refresh), who may
   * have changed the data a moment ago. `asked` is what the page asks from
   * now on where the run is of something else (a selection): the page's
   * asking it does not put another run in this one's place.
   */
  run(request: RunRequest, fresh = false, asked: RunRequest | null = request): void {
    this.#stopWaiting();
    this.#controller?.abort();
    const controller = new AbortController();
    this.#controller = controller;
    this.#last = request;
    this.#lastFresh = fresh;
    this.#standsFor = asked === null ? null : requestKey(asked);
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
      this.#failed(request, error);
      this.#set({
        run: { status: "failed", error },
        answers: null,
        ...(this.refused(request) ? { result: null, finishedAt: null } : {}),
        ...ENDED,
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
            ...ENDED,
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

  /**
   * Runs again what ran last. While a change waits to run, that is run in
   * its place; one the page has taken back is not. A run asked past the
   * cache is asked so again: what was kept is not its answer.
   */
  retry(fresh = false): void {
    const waiting = this.#waiting;
    if (waiting) this.run(waiting, fresh);
    else if (this.#last) this.run(this.#last, fresh || this.#lastFresh);
  }

  /** Stops the run under way; the result before it, if any, stays on screen. */
  cancel(): void {
    this.#end({ cancelled: true });
  }

  /**
   * Stops the run under way because what should run changed: its answer is
   * no one's now. The answer before, if any, stays, still saying what it
   * answers. Unlike `cancel`, nothing says the person stopped it.
   */
  abandon(): void {
    this.#end({});
  }

  #end(told: Partial<RunSnapshot>): void {
    if (!this.#controller) return;
    this.#controller.abort();
    this.#controller = null;
    const previous = this.#snapshot.result;
    this.#set({
      run: previous ? { status: "done", result: previous } : null,
      ...ENDED,
      ...told,
    });
  }

  /** Cancels what is running; the page is leaving. */
  dispose(): void {
    this.#stopWaiting();
    this.#controller?.abort();
    this.#controller = null;
  }
}

/**
 * Runs `request` whenever it changes (`QuestionRunner.ask`), cancels on
 * leaving, and gives the runner and its snapshot. `onOtherRevision` is
 * called when a saved question's answer is for another revision than the
 * one asked about. `kept` is an answer the page starts with (`KeptAnswer`).
 */
export function useQuestionRun(
  request: RunRequest | null,
  onOtherRevision?: (revision: number) => void,
  kept?: KeptAnswer,
): {
  runner: QuestionRunner;
  snapshot: RunSnapshot;
} {
  const [runner] = useState(() => new QuestionRunner(kept));
  const client = useQueryClient();
  runner.onFailure = (sent, error) => failedTableRun(client, sent.query, error);
  runner.onOtherRevision = onOtherRevision ?? null;
  const snapshot = useSyncExternalStore(runner.subscribe, runner.getSnapshot);
  const key = request === null ? null : requestKey(request);
  useEffect(() => () => runner.dispose(), [runner]);
  useEffect(() => runner.ask(request), [runner, key]);
  return { runner, snapshot };
}

/**
 * Whether the snapshot's answer is the answer to `request`, the question as
 * the page asks it now: the same request, or one that asks the same
 * (`askedOf`), as the draft just saved does of the question it became.
 */
export function answersRequest(
  { answers }: Pick<RunSnapshot, "answers">,
  request: RunRequest | null,
): boolean {
  if (request === null || answers === null) return false;
  if (requestKey(answers) === requestKey(request)) return true;
  return (
    (answers.answerKey ?? 0) === (request.answerKey ?? 0) &&
    sameExpr(askedOf(answers), askedOf(request))
  );
}

const LEFT = "left";

/**
 * What a page leaves for the page of the question it saved: the values its
 * variables have, and the answer on screen where that answers what was
 * saved. The page that comes shows both from the start.
 */
export interface LeftBehind {
  values: ParameterValues;
  answer: KeptAnswer | undefined;
}

export function leaveFor(client: QueryClient, questionId: string, left: LeftBehind): void {
  client.setQueryData([RUN_KEY, LEFT, questionId], left);
}

/** What was left for the page of a question; taken once, by the page that opens. */
export function useLeftBehind(questionId: string | undefined): LeftBehind | undefined {
  const client = useQueryClient();
  const key = [RUN_KEY, LEFT, questionId];
  const [left] = useState(() => client.getQueryData<LeftBehind>(key));
  useEffect(() => client.removeQueries({ queryKey: key, exact: true }), []);
  return left;
}

/** How long nothing may have changed for the last of a row of quick changes to run, in milliseconds. */
const REST_MS = 120;
