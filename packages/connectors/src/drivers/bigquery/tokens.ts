import { createHash } from "node:crypto";
import { UnreadableAnswer } from "./json.ts";

/** The longest token taken, in characters: it goes into the address the next page is asked for at. */
const LONGEST_TOKEN = 8192;
/**
 * The most pages followed. BigQuery ends a page of results at some
 * megabytes, and a page of a listing holds up to a thousand names, so this
 * is far past any run and any project.
 */
const MOST_PAGES = 100_000;

/**
 * The tokens the pages of one list gave for the page after them. Each may be
 * given once: a token given again leads back, to pages already read. What is
 * held for one is its digest, so all of them together are a few megabytes
 * at most, however long they are.
 */
export class PageTokens {
  readonly #given = new Set<string>();
  readonly #most: number;

  /** `most` is how many pages are followed; `MOST_PAGES` when absent. */
  constructor(most = MOST_PAGES) {
    this.#most = most;
  }

  /** Notes `token`, which a page gave for the next, and returns it. */
  take(token: string): string {
    if (token.length > LONGEST_TOKEN) {
      throw new UnreadableAnswer("The name of the next page is longer than BigQuery's are.");
    }
    const digest = createHash("sha256").update(token).digest("base64");
    if (this.#given.has(digest)) {
      throw new UnreadableAnswer("A page names itself, or one before it, as the next.");
    }
    if (this.#given.size >= this.#most) {
      throw new UnreadableAnswer("There are more pages than Novi follows.");
    }
    this.#given.add(digest);
    return token;
  }
}
