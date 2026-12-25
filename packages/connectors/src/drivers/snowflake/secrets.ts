import { NoviError } from "@novi/core";

/** The least characters of a secret looked for inside a text, as in an engine's messages (`redact`). */
const SHORTEST = 4;
/** The least characters of a line of a key that say which key it is. */
const KEY_LINE = 32;

/** An answer that repeats what Novi signs in with: not shown, not kept, and not repeated here. */
const repeatsSecret = (): NoviError =>
  new NoviError(
    "query-failed",
    "An answer from Snowflake's address repeats a secret of this data source (its private key, its passphrase, or the token Novi signed in with), so Novi does not use it. Check whether a proxy is in between, and that nothing in Snowflake is named by the passphrase.",
  );

/**
 * What a data source signs in with, looked for in what Snowflake answers.
 *
 * Every text of an answer that is not a row's value is held to it once it
 * was decoded (`check`): the names and types of columns, the names and
 * comments of the catalog, the version. In the bytes of an answer a secret
 * can be written with JSON's escapes, and is not found. A message, which is
 * shown for what it says, has them taken out instead (`texts`, with
 * `databaseDetails`).
 *
 * Rows are data: a value a question reads is not looked at, since a person
 * may well ask for one that a secret happens to be.
 */
export class Secrets {
  /** The private key, each line of it, and its passphrase. */
  readonly texts: readonly string[];
  readonly #known: readonly string[];

  /** `mark` is what every token starts with (`Tokens.mark`). */
  constructor(mark: string, privateKey: string, passphrase: string | undefined) {
    // A line of the key says as much as the whole of it.
    const lines = privateKey.split(/\s+/).filter((line) => line.length >= KEY_LINE);
    const phrase = passphrase === undefined || passphrase === "" ? [] : [passphrase];
    this.texts = [privateKey, ...lines, ...phrase];
    this.#known = [mark, ...lines, ...phrase];
  }

  /**
   * Refuses `text` where it holds a secret. One of fewer than `shortest`
   * characters is found only where it is all of the text: inside others it
   * would be found by chance.
   */
  check(text: string, shortest = SHORTEST): void {
    if (
      this.#known.some(
        (secret) => text === secret || (secret.length >= shortest && text.includes(secret)),
      )
    ) {
      throw repeatsSecret();
    }
  }
}
