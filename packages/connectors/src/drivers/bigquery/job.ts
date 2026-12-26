import { randomUUID } from "node:crypto";
import type { RunRoom } from "../../room.ts";
import { CONFIRMED, unconfirmed, waitedOut } from "../../run-control.ts";
import type { RunOptions, StopOutcome } from "../../types.ts";
import { isBusy, ServiceError } from "./failures.ts";
import {
  answerOf,
  countOf,
  flagOf,
  type JsonObject,
  listOf,
  objectOf,
  textOf,
  UnreadableAnswer,
} from "./json.ts";
import {
  isRefusal,
  type Lane,
  mayPass,
  pathOf,
  pause,
  type Rest,
  startedNothing,
  TRIES,
  waitAfter,
} from "./rest.ts";
import { PageReader } from "./rows.ts";

/**
 * One run's job in BigQuery, by the name Novi gives it before it is asked
 * for (`jobs.insert`, "Running jobs programmatically"). A name is used
 * once: asked for again, BigQuery answers that there is a job by it
 * (`duplicate`), so a request whose answer was lost never starts a second,
 * and the job can be found, followed, and stopped by a name that no answer
 * has to give. `jobs.query` names its job itself, and what it says of asking
 * twice (`requestId`) it says of statements that write.
 *
 * Every answer about the job is held to it: its project, its id, and where
 * it runs.
 */

/** The first request for results may be kept open this long for a statement that ends soon, in milliseconds. */
const FIRST_ANSWER_MS = 1000;
/** The waits between asking whether a job ended: the first, and the longest they grow to. */
const FIRST_POLL_MS = 250;
const LONGEST_POLL_MS = 3000;
/** How long the request for a job goes on once its run was stopped: its answer says that there is one to stop. */
const GRACE_MS = 5000;
/**
 * How long a run's end waits to be told what it read, in milliseconds. Told
 * later, it is still reported, and whoever counts it counts it then.
 */
const TOTALS_MS = 3000;

const nextWait = (wait: number): number => Math.min(LONGEST_POLL_MS, wait * 1.5);

/**
 * Whether `text` is a location as BigQuery names them: a multi-region, a
 * region (`europe-west3`), or one of another cloud's (`aws-us-east-1`).
 */
export const isLocation = (text: string): boolean =>
  /^(?:US|EU|(?:[a-z]{2,12}-){1,2}[a-z]{2,12}-?\d{1,2})$/i.test(text);

/** A name for a job: random, so that no other has it, in the letters BigQuery takes. */
const jobName = (): string => `novi_${randomUUID().replaceAll("-", "")}`;

/** A job's whole name; undefined for where it runs lets BigQuery choose, by the datasets it reads. */
export interface JobReference {
  projectId: string;
  jobId: string;
  location?: string;
}

export const jobReference = (project: string, location: string | undefined): JobReference => ({
  projectId: project,
  jobId: jobName(),
  ...(location === undefined ? {} : { location }),
});

/** What a job is run with. */
export interface JobOptions {
  rest: Rest;
  /** Whose connections its results arrive on. */
  lane: Lane;
  project: string;
  location: string | undefined;
  /** The time limit the job is given, in milliseconds. */
  limitMs: number;
  lingering?: RunOptions["lingering"];
  reportRead?: RunOptions["reportRead"];
  /** Keeps a task that goes on without the run, for closing to wait for. */
  track<T>(task: Promise<T>): Promise<T>;
}

/** The start of a page of results: what is around its rows, and its reader where it has rows. */
export interface Opened {
  around: JsonObject;
  page: PageReader | null;
}

const NOT_THERE =
  "BigQuery did not say whether it took the request to start the statement, and knew of no statement by its name until the time limit it was given had passed.";
const STILL_RUNNING =
  "BigQuery took the request to stop the statement, and had not stopped it by the time limit it was given.";
const STOP_REFUSED =
  "BigQuery refused the request to stop the statement, so Novi could not confirm that it stopped. BigQuery tries to end it at the time limit it was given, which Novi waited for.";
const STOP_UNANSWERED =
  "The request to stop the statement was not answered, so Novi could not confirm that it stopped. BigQuery tries to end it at the time limit it was given, which Novi waited for.";

/** Whether BigQuery says that it has no job by the name asked for. */
const isNotFound = (error: unknown): boolean =>
  error instanceof ServiceError && error.status === 404;

export class JobRun {
  readonly #options: JobOptions;
  readonly #reference: JobReference;
  /** Ends the run's requests, but those that stop its job and ask what it read. */
  readonly #stopping = new AbortController();
  /** Settles once the job was asked for, or could not be; null before. */
  #asked: Promise<void> | null = null;
  /**
   * What there is of the job in BigQuery: nothing, as far as Novi can tell
   * perhaps one, or one; and nothing that runs once it has ended.
   */
  #state: "nothing" | "perhaps" | "there" | "ended" = "nothing";
  /** When the job's own time limit is up, as epoch milliseconds. */
  #deadline: number;
  #page: PageReader | null = null;
  #totals: Promise<void> | null = null;
  #reported = false;
  #stopped: Promise<StopOutcome> | null = null;

  constructor(options: JobOptions) {
    this.#options = options;
    this.#reference = jobReference(options.project, options.location);
    this.#deadline = Date.now() + options.limitMs;
  }

  /** The job's name, as BigQuery's console lists it. */
  get id(): string {
    return this.#reference.jobId;
  }

  /** Where the job runs, once that is known. */
  get location(): string | undefined {
    return this.#reference.location;
  }

  /** Aborts when the run is stopped. */
  get signal(): AbortSignal {
    return this.#stopping.signal;
  }

  /** Bytes read ahead of the rows handed over. */
  get held(): number {
    return this.#page?.held ?? 0;
  }

  /** Asks for the job, by its name; resolves once BigQuery has it. */
  start(configuration: JsonObject): Promise<void> {
    this.#asked = this.#ask(configuration);
    this.#asked.catch(() => undefined);
    return this.#asked;
  }

  async #ask(configuration: JsonObject): Promise<void> {
    const { rest, lane, project, limitMs } = this.#options;
    for (let tried = 1; ; tried++) {
      this.#deadline = Date.now() + limitMs;
      try {
        const answer = await rest.json(lane, {
          method: "POST",
          path: pathOf("projects", project, "jobs"),
          scope: "jobs",
          again: "unsent",
          body: { jobReference: { ...this.#reference }, configuration },
          signal: this.signal,
          graceMs: GRACE_MS,
          until: this.#deadline,
        });
        this.#hold(answer.jobReference);
        this.#state = "there";
        return;
      } catch (error) {
        if (error instanceof ServiceError && error.reason === "duplicate") {
          // The answer that was lost, or this one's own: the name is no other job's.
          this.#state = "there";
          this.#locate(error.message);
          return;
        }
        const refused = startedNothing(error);
        if (!refused && this.#state === "nothing") this.#state = "perhaps";
        const mayGoBetter =
          error instanceof ServiceError
            ? isBusy(error) || !isRefusal(error)
            : !refused && !(error instanceof UnreadableAnswer);
        if (mayGoBetter && tried < TRIES) await pause(waitAfter(error, tried), this.signal);
        const stopped = this.signal.aborted;
        if (mayGoBetter && !stopped && this.#state !== "nothing" && (await this.#find())) return;
        if (!mayGoBetter || stopped || tried >= TRIES) {
          // Refused each time it was asked for, the job never was; one asked for in a request
          // whose answer was lost may come to be long after BigQuery says it knows of none.
          if (this.#state === "nothing") this.#state = "ended";
          throw error;
        }
      }
    }
  }

  /** Whether BigQuery says that it has the job; that it has none yet says nothing of what is to come. */
  async #find(): Promise<boolean> {
    try {
      await this.#isDone("control");
      return true;
    } catch {
      return false;
    }
  }

  /** Refuses an answer about another job than this one, and learns where this one runs where BigQuery chose it. */
  #hold(said: unknown): void {
    const { projectId, jobId, location } = objectOf(said);
    const where = textOf(location);
    const { projectId: project, jobId: id, location: here } = this.#reference;
    if (
      textOf(projectId)?.toLowerCase() !== project.toLowerCase() ||
      textOf(jobId) !== id ||
      (where !== undefined && !isLocation(where)) ||
      (where !== undefined && here !== undefined && where.toLowerCase() !== here.toLowerCase())
    ) {
      throw new UnreadableAnswer("The answer is about another job.");
    }
    if (where !== undefined) this.#reference.location = where;
  }

  /** Learns where the job runs from the refusal to make it again (`Already Exists: Job shop:EU.novi_…`). */
  #locate(message: string): void {
    const [, where] = new RegExp(`:([\\w-]+)\\.${this.id}\\b`).exec(message) ?? [];
    if (where !== undefined && isLocation(where)) this.#reference.location ??= where;
  }

  /**
   * Waits for results, and opens their first page: the job has ended once
   * `check` holds the page to be its own. Between one question and the next
   * no connection is held. A job that failed rejects with its failure.
   */
  async results(query: Record<string, string>, room: RunRoom): Promise<Opened> {
    let hold = FIRST_ANSWER_MS;
    for (let wait = FIRST_POLL_MS; ; wait = nextWait(wait)) {
      try {
        const opened = await this.page({ timeoutMs: String(hold), ...query }, room);
        if (opened !== null) return opened;
      } catch (error) {
        // How a job that failed answers, or a refusal of the question: the job's own state says which.
        if (error instanceof ServiceError) await this.told();
        throw error;
      }
      hold = 0;
      await pause(wait, this.signal);
    }
  }

  /** Opens a page of the job's results; null while it still runs. */
  async page(query: Record<string, string>, room: RunRoom): Promise<Opened | null> {
    const { rest, lane, project } = this.#options;
    const { stream, token } = await rest.open(lane, {
      method: "GET",
      path: pathOf("projects", project, "queries", this.id),
      query: { location: this.location, "formatOptions.useInt64Timestamp": "true", ...query },
      scope: "read",
      again: "safe",
      signal: this.signal,
      until: this.#deadline,
    });
    const page = new PageReader(stream, room, token);
    this.#page = page;
    await page.open();
    const around = answerOf(page.envelope());
    if (page.inRows) {
      // Whose they are, and what their columns are, is held to the run's before one is given on.
      if (around.jobReference === undefined || around.schema === undefined) {
        throw new UnreadableAnswer("The answer has rows before it says whose they are.");
      }
      return { around, page };
    }
    this.#page = null;
    if (flagOf(around.jobComplete) === false) {
      this.#hold(around.jobReference);
      if (around.schema !== undefined || around.totalRows !== undefined) {
        throw new UnreadableAnswer("The answer has results of a job it says still runs.");
      }
      return null;
    }
    return { around, page: null };
  }

  /**
   * Checks what an answer with results says of itself; `whole` once all of
   * it was read, and nothing may be missing. One that names this job says
   * that it has ended: rows and their columns are "present only when the
   * query completes successfully" (`jobs.getQueryResults`).
   */
  check(around: JsonObject, whole: boolean): void {
    if (whole || around.jobReference !== undefined) this.#hold(around.jobReference);
    // Warnings, which do not mean that it failed; a list of anything else is no answer of BigQuery's.
    for (const warning of listOf(around.errors)) objectOf(warning);
    if ((whole || around.jobComplete !== undefined) && around.jobComplete !== true) {
      // It says two things of its end: only the job's own state is taken for it now.
      if (this.#state === "ended") this.#state = "there";
      throw new UnreadableAnswer("The answer has rows of a job it does not say has ended.");
    }
    if (around.jobReference !== undefined && this.#state !== "ended") {
      this.#state = "ended";
      void this.#tell();
    }
  }

  /** The page read last was read whole. */
  passed(): void {
    this.#page = null;
  }

  /** Waits, not for long, until what the job read was reported; not at all once the run was stopped. */
  async told(): Promise<void> {
    if (this.signal.aborted) return;
    await Promise.race([this.#tell(), pause(TOTALS_MS, this.signal)]);
  }

  /** Asks what the job read, once, and reports it, where someone counts it; or whether a job that failed has ended. */
  #tell(): Promise<void> {
    if (this.#state === "ended" && this.#options.reportRead === undefined) return Promise.resolve();
    this.#totals ??= this.#options.track(
      this.#untilDone("totals").then(
        () => undefined,
        () => undefined,
      ),
    );
    return this.#totals;
  }

  /** Follows the job until it has ended; whether it had by its time limit. */
  async #untilDone(lane: Lane): Promise<boolean> {
    // A job may be done at the very end of its time, and is asked about once more after it.
    const until = this.#deadline + LONGEST_POLL_MS;
    for (let wait = FIRST_POLL_MS; ; wait = nextWait(wait)) {
      try {
        if (await this.#isDone(lane)) return true;
      } catch (error) {
        if (!mayPass(error, "safe")) throw error;
      }
      if (Date.now() > until) return false;
      await pause(wait);
    }
  }

  /** Asks how far the job is, and reports what it read once it has ended; whether it has. */
  async #isDone(lane: Lane): Promise<boolean> {
    const { rest, project, reportRead } = this.#options;
    const about = await rest.json(lane, {
      method: "GET",
      path: pathOf("projects", project, "jobs", this.id),
      query: { location: this.location },
      scope: "read",
      again: "safe",
    });
    this.#hold(about.jobReference);
    const status = objectOf(about.status);
    const state = textOf(status.state);
    // How it failed is asked for with its results; one that says so in no form there is says nothing.
    objectOf(status.errorResult);
    if (state !== "DONE") {
      if (state !== "PENDING" && state !== "RUNNING") {
        throw new UnreadableAnswer("The job is in no state there is.");
      }
      if (this.#state !== "ended") this.#state = "there";
      return false;
    }
    this.#state = "ended";
    const statistics = objectOf(about.statistics);
    const query = objectOf(statistics.query);
    const bytes = countOf(query.totalBytesProcessed) ?? countOf(statistics.totalBytesProcessed);
    const billedBytes = countOf(query.totalBytesBilled) ?? null;
    if (bytes !== undefined && !this.#reported) {
      this.#reported = true;
      // BigQuery counts the bytes of the columns read, and not the rows.
      reportRead?.({ rows: null, bytes, billedBytes, final: true });
    }
    return true;
  }

  /**
   * Stops the run, once: its requests are closed, and its job, where one may
   * be running, is cancelled by name and followed until BigQuery says it is
   * done.
   */
  stop(): void {
    if (this.#stopped !== null) return;
    this.#stopping.abort();
    this.#page?.destroy();
    this.#stopped =
      this.#state === "ended" || this.#asked === null
        ? Promise.resolve(CONFIRMED)
        : this.#options.track(
            this.#cancel().catch((error: unknown) =>
              waitedOut(
                this.#deadline,
                unconfirmed(error instanceof ServiceError ? STOP_REFUSED : STOP_UNANSWERED),
              ),
            ),
          );
    this.#options.lingering?.(this.#stopped);
  }

  async #cancel(): Promise<StopOutcome> {
    // Asked to stop before it is there, a job would run all the same.
    await this.#asked?.catch(() => undefined);
    if (this.#state === "ended") {
      // Refused, or done by itself, and what it read is still to be said.
      return CONFIRMED;
    }
    const { rest, project } = this.#options;
    for (let wait = FIRST_POLL_MS; ; wait = nextWait(wait)) {
      try {
        // What it answers is not read: the job's own state says whether it ended.
        await rest.json("control", {
          method: "POST",
          path: `${pathOf("projects", project, "jobs", this.id)}/cancel`,
          query: { location: this.location },
          scope: "jobs",
          again: "safe",
        });
        break;
      } catch (error) {
        // One whose request got no answer may still come to be, and is then to be stopped.
        if (!isNotFound(error)) throw error;
        if (Date.now() >= this.#deadline) return unconfirmed(NOT_THERE);
        await pause(wait);
      }
    }
    return (await this.#untilDone("control")) ? CONFIRMED : unconfirmed(STILL_RUNNING);
  }

  /**
   * Gives up what the run holds, its job stopped where it has not ended.
   * Settles once none of its requests holds a connection of its lane.
   */
  async release(): Promise<void> {
    if (this.#state === "ended" || this.#asked === null) this.#stopping.abort();
    else this.stop();
    this.#page?.destroy();
    this.#page = null;
    await this.#asked?.catch(() => undefined);
  }
}
