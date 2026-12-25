import { NoviError } from "@novi/core";
import type { RunRoom } from "../../room.ts";
import type { JobRun, Opened } from "./job.ts";
import { answerOf, countOf, type JsonObject, listOf, textOf, UnreadableAnswer } from "./json.ts";
import type { PageReader } from "./rows.ts";
import { PageTokens } from "./tokens.ts";
import { type Field, readFields } from "./types.ts";

/** The error for rows that ended before their end. */
const endedEarly = (): NoviError =>
  new NoviError(
    "query-failed",
    "BigQuery stopped sending this result before its end. Run the question again.",
  );

/**
 * Reads past the rows of a page that begin before it says whose they are and
 * what their columns are, and keeps none of them; what is around them, for
 * the page to be asked for again once that was checked, or null for a page
 * that says so first, as BigQuery's do.
 */
async function passOver(job: JobRun, { around, page }: Opened): Promise<JsonObject | null> {
  if (page === null || (around.jobReference !== undefined && around.schema !== undefined)) {
    return null;
  }
  await page.skip();
  job.passed();
  return answerOf(page.envelope());
}

/** Where a page begins: `from` is its token, undefined for the first; `known` once an answer for it was checked whole. */
interface Place {
  from: string | undefined;
  known: boolean;
}

/**
 * The rows of a job that has ended, page after page (`jobs.getQueryResults`).
 * What every page says of the whole result (the job, the columns, how many
 * rows there are) is the same on each, and no row is read before an answer
 * for its page said the first two; a page that disagrees, a token given
 * twice, and more or fewer rows than were said fail the run, so what is
 * handed over is one job's result and all of it.
 */
export class ResultPages {
  readonly #job: JobRun;
  readonly fields: readonly Field[];
  /** The columns as compared from page to page. */
  readonly #shape: string;
  /** How many rows there are, once an answer said so. */
  #total: number | undefined;
  readonly #tokens = new PageTokens();
  /** The page whose rows are being read. */
  #page: PageReader | null = null;
  /** Where the next page begins; null past the last. */
  #next: Place | null = null;
  #read = 0;

  /** Waits for `job` to end, and opens its first page, asked for as `query` says. */
  static async open(
    job: JobRun,
    query: Record<string, string>,
    room: RunRoom,
  ): Promise<ResultPages> {
    const opened = await job.results(query, room);
    const passed = await passOver(job, opened);
    const whole = passed !== null || opened.page === null;
    const pages = new ResultPages(job, passed ?? opened.around, whole);
    if (passed === null) {
      pages.#take(opened);
    } else {
      pages.#check(passed, true);
      pages.#next = { from: undefined, known: true };
    }
    return pages;
  }

  private constructor(job: JobRun, around: JsonObject, whole: boolean) {
    this.#job = job;
    // Whose it is comes before anything else it says.
    job.check(around, whole);
    this.fields = readFields(around.schema);
    if (this.fields.length === 0) throw new UnreadableAnswer("The result has no columns.");
    this.#shape = JSON.stringify(this.fields);
  }

  /** Whether the next row is on a page that was not asked for: the one at hand was read whole. */
  get betweenPages(): boolean {
    return this.#page === null;
  }

  /** Whether there is a page after the one at hand, once that was read whole. */
  get hasMore(): boolean {
    return this.#next !== null;
  }

  /** Bytes of the row read in part. */
  get held(): number {
    return this.#page?.held ?? 0;
  }

  /** Bytes of the row the room had no place for (`NO_ROOM`). */
  get dropped(): number {
    return this.#page?.dropped ?? 0;
  }

  /** Refuses rows that ended before all there are, once there is no page more. */
  finish(): void {
    if (this.#read !== this.#total) throw endedEarly();
  }

  /** Opens the next page, which there is, asked for as `query` says. */
  async next(query: Record<string, string>, room: RunRoom): Promise<void> {
    const { from, known } = this.#next ?? { from: undefined, known: true };
    const asked = from === undefined ? query : { ...query, pageToken: from };
    let opened = await this.#open(asked, room);
    const passed = known ? null : await passOver(this.#job, opened);
    if (passed !== null) {
      this.#check(passed, true);
      opened = await this.#open(asked, room);
    }
    this.#take(opened);
  }

  async #open(query: Record<string, string>, room: RunRoom): Promise<Opened> {
    const opened = await this.#job.page(query, room);
    if (opened === null) throw new UnreadableAnswer("A job that had ended runs again.");
    return opened;
  }

  /** Has the rows of a page that was opened read next. */
  #take({ around, page }: Opened): void {
    this.#check(around, page === null);
    this.#page = page;
    if (page === null) this.#passed(around);
  }

  /** The next row of the page at hand (`PageReader.row`); null once it was read whole. */
  async row(limit: number): ReturnType<PageReader["row"]> {
    const page = this.#page;
    if (page === null) return null;
    const text = await page.row(limit);
    if (text === null) {
      this.#page = null;
      this.#job.passed();
      const around = answerOf(page.envelope());
      this.#check(around, true);
      this.#passed(around);
    } else if (typeof text === "string") {
      this.#read += 1;
      if (this.#total !== undefined && this.#read > this.#total) {
        throw new UnreadableAnswer("There are more rows than the answer says.");
      }
    }
    return text;
  }

  /** Holds what is around a page's rows to what the others said; `whole` once all of it was read. */
  #check(around: JsonObject, whole: boolean): void {
    this.#job.check(around, whole);
    if (listOf(around.rows).length > 0) throw new UnreadableAnswer("The rows are out of place.");
    if (around.schema !== undefined && JSON.stringify(readFields(around.schema)) !== this.#shape) {
      throw new UnreadableAnswer("A page has other columns than the first.");
    }
    const total = countOf(around.totalRows);
    if (total === undefined) {
      if (whole) throw new UnreadableAnswer("The answer does not say how many rows there are.");
      return;
    }
    this.#total ??= total;
    if (total !== this.#total) {
      throw new UnreadableAnswer("Two pages disagree on how many rows there are.");
    }
  }

  /** Notes where the page after one that was read whole begins. */
  #passed(around: JsonObject): void {
    const token = textOf(around.pageToken);
    this.#next = token === undefined ? null : { from: this.#tokens.take(token), known: false };
  }
}
