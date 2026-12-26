import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { UnreadableAnswer } from "../../json-rows.ts";

/** The most pages of one series told apart: a hundred million rows of Athena's, which no run waits for. */
const MOST_PAGES = 100_000;

/** The error for a page that leads back: its rows would be given twice, or asked for without an end. */
export const readAlready = (): UnreadableAnswer =>
  new UnreadableAnswer("A page names one that was read already as the next.");

/**
 * The pages a series was asked for by, be it their tokens or their
 * addresses, each kept as a digest. A series of more than `MOST_PAGES` is
 * refused, since past them one that leads back could not be told.
 */
export class SeenPages {
  readonly #seen = new Set<string>();

  /** `page`, where the series has not had it. */
  fresh(page: string): string {
    const digest = createHash("sha256").update(page).digest("base64url").slice(0, 22);
    if (this.#seen.has(digest)) throw readAlready();
    if (this.#seen.size >= MOST_PAGES) {
      throw new UnreadableAnswer("An answer has more pages than Novi reads.");
    }
    this.#seen.add(digest);
    return page;
  }
}

/**
 * What the pages of one result say of its columns. Its rows are read by the
 * first of them, so every other has to say the same, and of every part:
 * which of them a value is read by is the reader's to know.
 */
export class ColumnsDescribed {
  #first: unknown;

  /** Takes a page's description, as the service gave it; refuses one that differs from the first. */
  agree(columns: unknown): void {
    this.#first ??= columns;
    if (!isDeepStrictEqual(this.#first, columns)) {
      throw new UnreadableAnswer("A page describes other columns than those before it.");
    }
  }
}
