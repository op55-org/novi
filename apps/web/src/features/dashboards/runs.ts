import {
  type Card,
  type CardQuestion,
  type CardWiring,
  type DraftRunCard,
  isNoviError,
  NoviError,
  type Parameter,
  type ParameterValues,
  type ResultSet,
  routeUrl,
  runRoutes,
} from "@novi/core";
import { hasValue } from "@novi/query";
import { type RunStreamEvent, type RunStreamOptions, runStream } from "../../api/index.ts";
import { t } from "../../i18n/index.ts";
import { type RunPhase, runError, runPhaseAfter } from "../runs/index.ts";
import type { VisualizationRun } from "../visualization/index.ts";
import { currentValue } from "./filters.ts";

/**
 * Running a dashboard's cards. The page says what each card needs (its key:
 * the values of the filters wired to it) and where each card is (in view,
 * near it, or far); the runner asks the server for the cards that need an
 * answer, those in view first, then those coming near, as one stream per
 * batch whose events arrive per card.
 *
 * - One stream at a time: the server runs a stream's cards as many at a
 *   time as one person may run, so a dashboard of fifty cards never starts
 *   fifty statements from one browser. Identical cards are one execution on
 *   the server already; the runner never splits them to defeat it.
 * - A card that has its answer for its key is not asked again, however
 *   often it scrolls in and out of view.
 * - A change that makes a card in the stream under way stale (a filter
 *   wired to it, a refresh) cancels that stream; its cards that are still
 *   current are asked again with the next batch. A card is busy only while
 *   it is asked for: one that will not be asked again now shows what it
 *   showed before.
 * - What the runner keeps is apart from what it may run. It keeps the
 *   answers of every card on the dashboard, so coming back to a tab shows
 *   them without a run; it runs only the cards the page plans now (on the
 *   tab shown, with their required filters set). Work waiting for a card
 *   that left the plan is dropped, and a stream that serves only such
 *   cards is ended.
 * - Results stay out of React state: each card reads its own snapshot,
 *   which changes once per event about it.
 */

/**
 * How a card's answer is asked for, always from the dashboard's run route:
 * as the dashboard saved it (`card`), or, while the editor holds a draft,
 * as the draft holds it (`draft`: its question, or the draft's query of a
 * question of the dashboard's own it made or changed, with its wiring),
 * with the draft's filters.
 */
export type CardRoute = { kind: "card" } | { kind: "draft"; card: DraftRunCard };

/** What the page plans for a card. */
export interface PlannedCard {
  id: string;
  /** What its answer depends on; an answer for another key is stale. */
  key: string;
  route: CardRoute;
  /** The revision of the saved question the card shows; an answer for another is out of date. */
  revision?: number | undefined;
}

/** How near the window a card is: in it, near enough to run ahead, or far. */
export type Visibility = "visible" | "near" | "far";

/** A card's run, as the card reads it. */
export interface CardRunState {
  /** What the visualization is given; null before the card is first asked for. */
  run: VisualizationRun | null;
  phase: RunPhase | null;
  /** When the run under way was sent (`Date.now()`). */
  startedAt: number | null;
  /** When the answer shown arrived (`Date.now()`). */
  finishedAt: number | null;
  /**
   * The run failed with its whole stream (the request failed, ended early,
   * or the server refused it as a whole), not for anything about the card.
   */
  failedWithStream: boolean;
  /**
   * The answer is to another revision of the question than the card shows:
   * drawn as out of date, taking no clicks, until the page reads the
   * question again and the card runs for it.
   */
  outOfDate: boolean;
  /**
   * The key (`PlannedCard.key`) the answer or failure shown was asked with;
   * null before the first. An answer whose key is not the one the page
   * plans now is out of date, from the moment the page plans another.
   */
  answered: string | null;
  /**
   * The revision of the saved question the answer shown ran, as the
   * server said (or as it was asked for, where it said none); null for an
   * answer to a query the page composed, and before the first answer.
   * What the card offers from its answer is built from a reading of the
   * question at this revision.
   */
  revision: number | null;
}

const IDLE: CardRunState = {
  run: null,
  phase: null,
  startedAt: null,
  finishedAt: null,
  failedWithStream: false,
  outOfDate: false,
  answered: null,
  revision: null,
};

/** A card's state once a run of it is let go: the answer it had, or none. */
function settledBefore(state: CardRunState): Partial<CardRunState> {
  const result = state.run?.status === "running" ? state.run.result : undefined;
  return {
    run: result ? { status: "done", result } : state.run?.status === "running" ? null : state.run,
    phase: null,
    startedAt: null,
  };
}

/**
 * Every card that ran failed with its stream (the server could not be
 * reached, or ended the run early): the page says it once, and the cards
 * stay quiet.
 */
export interface SharedFailure {
  /** A failed stream's error, for its message. */
  error: unknown;
}

interface Entry {
  id: string;
  key: string;
  route: CardRoute;
  revision: number | undefined;
  visibility: Visibility;
  /** The key (with the refresh it belongs to) of the answer or failure shown. */
  doneKey: string | null;
  /** The refresh the answer shown was asked at; 0, none, before the first. */
  doneAt: number;
  /** The key being asked for, while it is. */
  runningKey: string | null;
  /** Its next answer skips the cache (Refresh on the card). */
  forceFresh: boolean;
  /** Whether its last run skipped the cache, as a Retry of it then does. */
  lastFresh: boolean;
  state: CardRunState;
  listeners: Set<() => void>;
}

interface Batch {
  controller: AbortController;
  /** The key each card was asked with, with the refresh it belongs to. */
  keys: Map<string, string>;
  /** The key each card was asked with, as the page planned it. */
  asked: Map<string, string>;
  /** The revision of its question each card was asked for. */
  revisions: Map<string, number | undefined>;
  /** Cards with no answer yet. */
  pending: Set<string>;
}

type Stream = (url: string, body: unknown, options: RunStreamOptions) => Promise<void>;

export interface DashboardRunnerOptions {
  /** Reads a run's stream; the API client's by default. */
  stream?: Stream;
  /** How many cards near the window, not in it, are asked for in one stream. */
  nearBatch?: number;
  /**
   * A card was answered for another revision of its question than it
   * shows: the page reads the question again.
   */
  onOtherRevision?: (cardId: string) => void;
  /**
   * A card's run was refused (`forbidden`) or its question not found: it
   * may have moved out of the person's sight or into the trash since the
   * page read the dashboard, which the page reads again.
   */
  onGone?: (cardId: string) => void;
  /** A failed run may withdraw cached table choices. */
  onFailure?: (cardId: string, error: unknown) => void;
}

/** What cards are run on: a saved dashboard, by id, or one to be made in a collection. */
export type RunTarget = string | { collectionId: string };

const runUrl = (target: RunTarget): string =>
  typeof target === "string"
    ? routeUrl(runRoutes.dashboard.path, { id: target })
    : routeUrl(runRoutes.newDashboard.path, { id: target.collectionId });

/** A dashboard's card runs. One per page; `dispose` when the page goes. */
export class DashboardRunner {
  #url: string;
  readonly #stream: Stream;
  readonly #nearBatch: number;
  readonly #onOtherRevision: ((cardId: string) => void) | undefined;
  readonly #onFailure: ((cardId: string, error: unknown) => void) | undefined;
  readonly #onGone: ((cardId: string) => void) | undefined;
  #entries = new Map<string, Entry>();
  #values: ParameterValues = {};
  /** The draft's filters, which a draft's cards are run with. */
  #filters: readonly Parameter[] = [];
  /** Raised by each refresh: every answer from before it is stale, and asked for afresh. */
  #generation = 0;
  #batch: Batch | null = null;
  #scheduled = false;
  /** Set when the page goes; planning again starts it once more. */
  #stopped = false;
  /** The cards the last refresh asked for, in view or near, that have not come to anything yet. */
  #refreshed = new Set<string>();
  #busyListeners = new Set<() => void>();
  /** The cards the page planned last: those that count toward a shared failure. */
  #planned = new Set<string>();
  #shared: SharedFailure | null = null;
  #sharedListeners = new Set<() => void>();

  constructor(target: RunTarget, options: DashboardRunnerOptions = {}) {
    this.#url = runUrl(target);
    this.#stream = options.stream ?? runStream;
    this.#nearBatch = options.nearBatch ?? 4;
    this.#onOtherRevision = options.onOtherRevision;
    this.#onGone = options.onGone;
    this.#onFailure = options.onFailure;
  }

  // -- What cards read -----------------------------------------------------

  subscribe = (id: string, listener: () => void): (() => void) => {
    const entry = this.#entry(id);
    entry.listeners.add(listener);
    return () => entry.listeners.delete(listener);
  };

  snapshot = (id: string): CardRunState => this.#entries.get(id)?.state ?? IDLE;

  /** Whether a stream is under way. */
  get busy(): boolean {
    return this.#batch !== null;
  }

  /**
   * Whether a refresh is under way: until every card it asked for has
   * answered, failed, or is asked for no more. Cards out of view then,
   * asked past the cache once they come near, are not waited for.
   */
  get refreshing(): boolean {
    return this.#refreshed.size > 0;
  }

  /** Told when `busy` or `refreshing` may have changed. */
  subscribeBusy = (listener: () => void): (() => void) => {
    this.#busyListeners.add(listener);
    return () => this.#busyListeners.delete(listener);
  };

  /**
   * Set when at least two planned cards ran, none has an answer, and every
   * one that failed did so with its stream and was not refused. A card's
   * own error, whatever its words, stays the card's. The same object until
   * that changes.
   */
  get sharedFailure(): SharedFailure | null {
    return this.#shared;
  }

  subscribeShared = (listener: () => void): (() => void) => {
    this.#sharedListeners.add(listener);
    return () => this.#sharedListeners.delete(listener);
  };

  // -- What the page says ---------------------------------------------------

  /**
   * The cards that may run now and the filters' values. A card whose key
   * changed has a stale answer; the stream under way is cancelled when it
   * holds one, or when every card it serves left the plan. `kept` names the
   * cards whose answers are kept for coming back (the dashboard's cards);
   * every planned card is kept too. `filters` are the draft's, for cards
   * run as the draft holds them; what of them decides an answer is in its
   * card's key.
   */
  plan(
    cards: readonly PlannedCard[],
    values: ParameterValues,
    kept: Iterable<string> = [],
    filters: readonly Parameter[] = [],
  ): void {
    this.#stopped = false;
    this.#values = values;
    this.#filters = filters;
    const planned = new Set<string>();
    this.#planned = planned;
    for (const card of cards) {
      planned.add(card.id);
      const entry = this.#entry(card.id);
      entry.key = card.key;
      entry.route = card.route;
      entry.revision = card.revision;
    }
    const keep = new Set(kept);
    for (const id of [...this.#entries.keys()]) {
      const entry = this.#entries.get(id);
      if (
        entry &&
        !planned.has(id) &&
        !keep.has(id) &&
        entry.listeners.size === 0 &&
        entry.runningKey === null
      ) {
        this.#entries.delete(id);
      }
    }
    this.#cancelStale();
    this.#updateRefreshed();
    this.#updateShared();
    this.#schedule();
  }

  /** Where a card is now; a card coming into view or near it is asked for if it needs to be. */
  setVisibility(id: string, visibility: Visibility): void {
    const entry = this.#entry(id);
    if (entry.visibility === visibility) return;
    entry.visibility = visibility;
    this.#updateRefreshed();
    this.#schedule();
  }

  /** Asks for every card afresh, past the cache; those out of view when they come near. */
  refresh(): void {
    this.#generation += 1;
    this.#cancelStale();
    for (const entry of this.#entries.values()) {
      if (this.#needs(entry)) this.#refreshed.add(entry.id);
    }
    this.#sayBusy();
    this.#schedule();
  }

  /** Asks for one card again. */
  retry(id: string): void {
    const entry = this.#entries.get(id);
    if (!entry) return;
    this.#again(entry);
    this.#schedule();
  }

  /** Has a card's run asked for again, past the cache where that run was: what was kept is not its answer. */
  #again(entry: Entry): void {
    entry.doneKey = null;
    entry.forceFresh = entry.lastFresh;
  }

  /** Asks again for every card whose run failed. */
  retryFailed(): void {
    for (const entry of this.#entries.values()) {
      if (entry.state.run?.status === "failed") this.#again(entry);
    }
    this.#schedule();
  }

  /** Asks for one card afresh, past the cache. */
  refreshCard(id: string): void {
    const entry = this.#entries.get(id);
    if (!entry || entry.runningKey !== null) return;
    entry.doneKey = null;
    entry.forceFresh = true;
    this.#schedule();
  }

  /**
   * The next window of the answer a card shows was refused, as a run of the
   * card would be: the card says what it says of a refused run, and the
   * rows read before go. Nothing for a card that shows no answer, or one
   * to something the page asks no more.
   */
  failedRead(id: string, error: unknown): void {
    const entry = this.#entries.get(id);
    const run = entry?.state.run;
    if (!entry || !run || run.status === "failed" || run.result === undefined) return;
    if (entry.state.answered !== entry.key) return;
    const running = entry.runningKey !== null;
    // Let go, a run under way leaves no answer to go back to: the card is asked for again.
    if (running) entry.doneKey = null;
    this.#set(entry, {
      // A run under way says for itself what it comes to.
      run: running ? { status: "running" } : { status: "failed", error },
      finishedAt: null,
      failedWithStream: false,
      outOfDate: false,
    });
    this.#refused(id, error);
  }

  /**
   * Runs the cards on `target` from now on (another collection was chosen
   * for a dashboard to be made): an answer had from the one before is no
   * answer of this one, so each card is asked for again.
   */
  retarget(target: RunTarget): void {
    const url = runUrl(target);
    if (url === this.#url) return;
    this.#url = url;
    for (const entry of this.#entries.values()) entry.doneKey = null;
    this.#drop();
    this.#schedule();
  }

  /**
   * Cancels what is running: the page is leaving. Cards it was asking for
   * are asked for again if the page plans them again.
   */
  dispose(): void {
    this.#stopped = true;
    this.#refreshed.clear();
    this.#drop();
  }

  // -- Inside ------------------------------------------------------------------

  /** Cancels the stream under way: what it was asked for is being asked for no more. */
  #drop(): void {
    const batch = this.#batch;
    if (!batch) return;
    batch.controller.abort();
    for (const id of batch.pending) {
      const entry = this.#entries.get(id);
      if (entry) this.#letGo(entry);
    }
    this.#finish(batch);
  }

  #entry(id: string): Entry {
    let entry = this.#entries.get(id);
    if (!entry) {
      entry = {
        id,
        key: "",
        route: { kind: "card" },
        revision: undefined,
        visibility: "far",
        doneKey: null,
        doneAt: 0,
        runningKey: null,
        forceFresh: false,
        lastFresh: false,
        state: IDLE,
        listeners: new Set(),
      };
      this.#entries.set(id, entry);
    }
    return entry;
  }

  #fullKey(entry: Entry): string {
    return `${entry.key}\u0000${this.#generation}`;
  }

  /** Says a card may be gone from the person's sight, if that is what `error` refuses. */
  #refused(id: string, error: unknown): void {
    if (!isNoviError(error) || (error.code !== "forbidden" && error.code !== "not-found")) return;
    // A wire the person may not make is refused naming its filter: the card is there.
    if (error.details?.parameterId === undefined) this.#onGone?.(id);
  }

  #set(entry: Entry, next: Partial<CardRunState>): void {
    entry.state = { ...entry.state, ...next };
    for (const listener of entry.listeners) listener();
    if (next.run !== undefined) this.#updateShared();
  }

  #updateShared(): void {
    let error: unknown;
    let failed = 0;
    let other = false;
    for (const id of this.#planned) {
      const state = this.#entries.get(id)?.state;
      const run = state?.run;
      if (!state || !run) continue;
      if (run.status !== "failed") {
        if (run.result !== undefined) other = true;
        continue;
      }
      // A refusal is not something to try again, and access is card by card.
      const refused = isNoviError(run.error) && run.error.code === "forbidden";
      if (!state.failedWithStream || refused) other = true;
      if (failed === 0) error = run.error;
      failed += 1;
    }
    const next = !other && failed >= 2 ? error : undefined;
    if (next === this.#shared?.error) return;
    this.#shared = next === undefined ? null : { error: next };
    for (const listener of this.#sharedListeners) listener();
  }

  #needs(entry: Entry): boolean {
    if (!this.#planned.has(entry.id) || entry.key === "" || entry.visibility === "far")
      return false;
    const key = this.#fullKey(entry);
    return entry.doneKey !== key && entry.runningKey !== key;
  }

  /**
   * Cancels the stream under way when one of its cards is now asked for
   * with another key, or when none of the cards it still serves is planned.
   */
  #cancelStale(): void {
    const batch = this.#batch;
    if (!batch) return;
    const stale = [...batch.pending].some((id) => {
      const entry = this.#entries.get(id);
      return !entry || (this.#planned.has(id) && this.#fullKey(entry) !== batch.keys.get(id));
    });
    const unplanned = [...batch.pending].every((id) => !this.#planned.has(id));
    if (!stale && !unplanned) return;
    batch.controller.abort();
    for (const id of batch.pending) {
      const entry = this.#entries.get(id);
      if (!entry) continue;
      this.#letGo(entry);
      // Busy is said only while a card is asked for: one that will not be asked again now (no
      // longer planned, or far from the window) shows what it showed before, until it is.
      if (!this.#needs(entry)) this.#set(entry, settledBefore(entry.state));
    }
    this.#finish(batch);
  }

  #finish(batch: Batch): void {
    if (this.#batch !== batch) return;
    this.#batch = null;
    this.#sayBusy();
  }

  #sayBusy(): void {
    for (const listener of this.#busyListeners) listener();
  }

  /** Stops waiting for the refreshed cards that will not be asked for now: gone from the plan or from view. */
  #updateRefreshed(): void {
    const before = this.#refreshed.size;
    for (const id of this.#refreshed) {
      const entry = this.#entries.get(id);
      if (!entry || (entry.runningKey === null && !this.#needs(entry))) this.#refreshed.delete(id);
    }
    if (this.#refreshed.size !== before) this.#sayBusy();
  }

  /**
   * Starts the next batch in a task of its own, after the reports of one
   * moment: the observers of what is in view and what is near report in
   * separate callbacks of one task, and a plan comes with the visibility
   * after it. They make one batch, not a stream for the first report and
   * another for the rest.
   */
  #schedule(): void {
    if (this.#scheduled) return;
    this.#scheduled = true;
    setTimeout(() => {
      this.#scheduled = false;
      this.#pump();
    }, 0);
  }

  /** Starts the next batch, if nothing is under way and a card needs an answer. */
  #pump(): void {
    if (this.#stopped || this.#batch !== null) return;
    const waiting = [...this.#entries.values()].filter((entry) => this.#needs(entry));
    if (waiting.length === 0) return;
    const visible = waiting.filter((entry) => entry.visibility === "visible");
    const first = (visible.length > 0 ? visible : waiting)[0];
    if (!first) return;
    const fresh = this.#fresh(first);
    // A stream runs cards as saved, or cards of the draft, not both.
    const pool = (visible.length > 0 ? visible : waiting).filter(
      (entry) => entry.route.kind === first.route.kind && this.#fresh(entry) === fresh,
    );
    this.#start(visible.length > 0 ? pool : pool.slice(0, this.#nearBatch), fresh);
  }

  /** Whether a card's next answer must skip the cache: it has had none since the last refresh. */
  #fresh(entry: Entry): boolean {
    return entry.forceFresh || entry.doneAt < this.#generation;
  }

  /** Lets go of a card's run before it answered: one that skipped the cache is still owed. */
  #letGo(entry: Entry): void {
    entry.runningKey = null;
    entry.forceFresh = entry.lastFresh;
  }

  #start(entries: Entry[], fresh: boolean): void {
    const controller = new AbortController();
    const batch: Batch = {
      controller,
      keys: new Map(entries.map((entry) => [entry.id, this.#fullKey(entry)])),
      asked: new Map(entries.map((entry) => [entry.id, entry.key])),
      revisions: new Map(entries.map((entry) => [entry.id, entry.revision])),
      pending: new Set(entries.map((entry) => entry.id)),
    };
    this.#batch = batch;
    this.#sayBusy();
    const now = Date.now();
    for (const entry of entries) {
      entry.runningKey = this.#fullKey(entry);
      entry.forceFresh = false;
      entry.lastFresh = fresh;
      const previous = entry.state.run;
      const shown: ResultSet | undefined =
        previous?.status === "done" || previous?.status === "running" ? previous.result : undefined;
      this.#set(entry, {
        run: shown ? { status: "running", result: shown } : { status: "running" },
        phase: null,
        startedAt: now,
        failedWithStream: false,
      });
    }
    const generation = this.#generation;
    const drafted = entries.flatMap((entry) =>
      entry.route.kind === "draft" ? [entry.route.card] : [],
    );
    const body = {
      cardIds: entries.map((entry) => entry.id),
      parameters: this.#values,
      ...(fresh ? { fresh: true } : {}),
      ...(drafted.length > 0 ? { draft: { parameters: this.#filters, cards: drafted } } : {}),
    };
    const live = () => this.#batch === batch && !controller.signal.aborted;
    const settle = (id: string, next: Partial<CardRunState>) => {
      const entry = this.#entries.get(id);
      if (!entry || !batch.pending.has(id)) return;
      batch.pending.delete(id);
      entry.runningKey = null;
      if (next.run?.status === "failed") this.#onFailure?.(id, next.run.error);
      entry.doneKey = batch.keys.get(id) ?? null;
      entry.doneAt = generation;
      this.#updateRefreshed();
      this.#set(entry, {
        ...next,
        phase: null,
        startedAt: null,
        answered: batch.asked.get(id) ?? null,
      });
    };
    /** The stream failed as a whole: every card still waiting fails with it, and says so. */
    const failAll = (error: unknown) => {
      for (const id of [...batch.pending]) {
        settle(id, { run: { status: "failed", error }, failedWithStream: true });
      }
    };
    this.#stream(this.#url, body, {
      signal: controller.signal,
      onEvent: (event: RunStreamEvent) => {
        if (!live()) return;
        const key = "key" in event ? event.key : undefined;
        const id = key;
        switch (event.type) {
          case "result": {
            if (!id) break;
            const expected = this.#entries.get(id)?.revision;
            const outOfDate =
              expected !== undefined && event.revision !== undefined && event.revision !== expected;
            const asked = batch.revisions.get(id);
            settle(id, {
              run: { status: "done", result: event.result },
              finishedAt: Date.now(),
              outOfDate,
              revision: event.revision ?? asked ?? null,
            });
            if (outOfDate) this.#onOtherRevision?.(id);
            break;
          }
          case "error": {
            const error = runError(event);
            if (key === undefined) failAll(error);
            else if (id) {
              settle(id, { run: { status: "failed", error }, outOfDate: false });
              this.#refused(id, error);
            }
            break;
          }
          case "heartbeat": {
            const waiting = event.waiting ? new Set(event.waiting) : null;
            for (const pending of batch.pending) {
              const entry = this.#entries.get(pending);
              if (!entry) continue;
              const phase = waiting
                ? waiting.has(pending)
                  ? "queued"
                  : "running"
                : runPhaseAfter(event, entry.state.phase);
              if (phase !== entry.state.phase) this.#set(entry, { phase });
            }
            break;
          }
          default:
            break;
        }
      },
    })
      .then(() => {
        if (!live()) return;
        // Every card is answered before `done`; one that was not says so.
        failAll(
          new NoviError(
            "internal",
            t("Novi's server ended the run without an answer for this question. Try again."),
          ),
        );
      })
      .catch((error: unknown) => {
        if (!live()) return;
        failAll(error);
      })
      .finally(() => {
        if (this.#batch !== batch) return;
        this.#finish(batch);
        this.#pump();
      });
  }
}

/** A question card as a key reads it: the saved card, or a card of the draft. */
export type KeyedCard = Pick<
  Extract<Card, { kind: "question" }>,
  "id" | "tabId" | "x" | "y" | "w" | "h" | "questionId" | "question" | "overrides" | "wiring"
>;

/**
 * A card's key: everything that decides its answer, read from the documents
 * it is run from, so an answer is current only for all of it: the card, its
 * question as the dashboard (or the draft) shows it, the draft's query of
 * it where it runs one, and each wire's target with the filter it carries
 * and that filter's value now (its default when the address sets none).
 * `parameters` are the filters of the document the card is run from: the
 * saved dashboard's for `card`, the draft's for `draft`.
 *
 * Each document is taken whole, less what is known not to change the
 * statement: a card's place and what it overrides of the drawing; a
 * question's words and drawing; a filter's name, address name, list of
 * values, and whether it must have a value (a card without its required
 * value is not run). So a property added to any of them decides the answer
 * until it is said here that it does not. The question's revision is part
 * of it: a question changed under a card, once read again, runs the card
 * again.
 */
export function cardKey(input: {
  route: CardRoute;
  card: KeyedCard;
  parameters: readonly Parameter[];
  values: ParameterValues;
}): string {
  const {
    id: _id,
    tabId: _tabId,
    x: _x,
    y: _y,
    w: _w,
    h: _h,
    overrides: _overrides,
    question,
    wiring,
    ...card
  } = input.card;
  const shown = questionDecides(question);
  const wires = [...wiring]
    .sort((a, b) => a.parameterId.localeCompare(b.parameterId))
    .map((wire) => {
      const parameter = input.parameters.find((each) => each.id === wire.parameterId);
      return { ...wire, filter: parameter ? filterDecides(parameter, wire, input.values) : null };
    });
  // A card of the draft that decides its answer as the saved card does has the saved card's key:
  // the editor opening runs nothing again.
  const query = input.route.kind === "draft" ? input.route.card.query : undefined;
  return stableJson(query ? ["card", card, shown, wires, query] : ["card", card, shown, wires]);
}

/** What of a card's question decides its answer: all but its words and drawing. */
function questionDecides(question: CardQuestion): unknown {
  if (!question.available) return question;
  const {
    name: _name,
    description: _description,
    visualization: _visualization,
    canEdit: _canEdit,
    ownedByDashboard: _owned,
    audience: _audience,
    ...rest
  } = question;
  return rest;
}

/** What of a filter decides the statement of a card wired to it, with its value now. */
function filterDecides(
  parameter: Parameter,
  { target }: Pick<CardWiring, "target">,
  values: ParameterValues,
): unknown {
  const {
    id: _id,
    name: _name,
    slug: _slug,
    default: _default,
    values: _values,
    required: _required,
    ...rest
  } = parameter;
  const value = currentValue(parameter, values);
  // A SQL variable takes its own default for a filter with no value, unless it was cleared.
  const cleared = target.type === "tag" && !hasValue(value) && Object.hasOwn(values, parameter.id);
  return { ...rest, value, ...(cleared ? { cleared } : {}) };
}

/** JSON with every object's keys in order, so two equal documents give one text. */
function stableJson(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) =>
    item !== null && typeof item === "object" && !Array.isArray(item)
      ? Object.fromEntries(
          Object.entries(item as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : 1)),
        )
      : item,
  );
}
