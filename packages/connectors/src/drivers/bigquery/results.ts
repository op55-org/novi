import { NoviError } from "@novi/core";
import type { RunRoom } from "../../room.ts";
import type { JobRun } from "./job.ts";
import { countOf, type JsonObject, listOf, objectOf, textOf, UnreadableAnswer } from "./json.ts";
import type { PageReader } from "./rows.ts";
import { type Field, readFields } from "./types.ts";

/** The error for rows that ended before their end. */
const endedEarly = (): NoviError =>
  new NoviError(
    "query-failed",
    "BigQuery stopped sending this result before its end. Run the question again.",
  );

/**
 * The rows of a job that has ended, page after page (`jobs.getQueryResults`).
 * What every page says of the whole result (the job, the columns, how many
 * rows there are) is the same on each, wherever in the answer it comes; a
 * page that disagrees, a token given twice, and more or fewer rows than were
 * said fail the run, so what is handed over is one job's result and all of
 * it.
 */
export class ResultPages {
  readonly #job: JobRun;
  readonly fields: readonly Field[];
  /** The columns as compared from page to page. */
  readonly #shape: string;
  /** How many rows there are, once an answer said so. */
  #total: number | undefined;
  readonly #tokens = new Set<string>();
  /** The page whose rows are being read. */
  #page: PageReader | null;
  /** Where the next page begins: `from` undefined is the first, and null is past the last. */
  #next: { from: string | undefined } | null = null;
  #read = 0;

  /** Waits for `job` to end, and opens its first page, asked for as `query` says. */
  static async open(
    job: JobRun,
    query: Record<string, string>,
    room: RunRoom,
  ): Promise<ResultPages> {
    const { around, page } = await job.results(query, room);
    if (page === null || around.schema !== undefined) return new ResultPages(job, around, page);
    // Its rows came before what describes them: passed over, and asked for again.
    await page.skip();
    job.passed();
    const pages = new ResultPages(job, objectOf(page.envelope()), null);
    pages.#next = { from: undefined };
    pages.#tokens.clear();
    return pages;
  }

  private constructor(job: JobRun, around: JsonObject, page: PageReader | null) {
    this.#job = job;
    this.fields = readFields(around.schema);
    if (this.fields.length === 0) throw new UnreadableAnswer("The result has no columns.");
    this.#shape = JSON.stringify(this.fields);
    this.#page = page;
    this.#check(around, page === null);
    if (page === null) this.#passed(around);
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
    const from = this.#next?.from;
    const opened = await this.#job.page(
      from === undefined ? query : { ...query, pageToken: from },
      room,
    );
    if (opened === null) throw new UnreadableAnswer("A job that had ended runs again.");
    this.#check(opened.around, opened.page === null);
    this.#page = opened.page;
    if (opened.page === null) this.#passed(opened.around);
  }

  /** The next row of the page at hand (`PageReader.row`); null once it was read whole. */
  async row(limit: number): ReturnType<PageReader["row"]> {
    const page = this.#page;
    if (page === null) return null;
    const text = await page.row(limit);
    if (text === null) {
      this.#page = null;
      this.#job.passed();
      const around = objectOf(page.envelope());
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
    if (
      around.schema !== undefined &&
      JSON.stringify(readFields(around.schema)) !== this.#shape
    ) {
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
    if (token !== undefined && this.#tokens.has(token)) {
      throw new UnreadableAnswer("A page names itself, or one before it, as the next.");
    }
    if (token !== undefined) this.#tokens.add(token);
    this.#next = token === undefined ? null : { from: token };
  }
}
