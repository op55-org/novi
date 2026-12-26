const QUOTE = 0x22;
const BACKSLASH = 0x5c;
const COMMA = 0x2c;
const COLON = 0x3a;
const OPEN_ARRAY = 0x5b;
const CLOSE_ARRAY = 0x5d;
const OPEN_OBJECT = 0x7b;
const CLOSE_OBJECT = 0x7d;
const SMALL_U = 0x75;

const isSpace = (byte: number): boolean =>
  byte === 0x20 || byte === 0x0a || byte === 0x0d || byte === 0x09;

/**
 * The most values within values that one read past may hold. Nothing parses
 * it, so its depth costs a flag each; a query's plan nests two for a stage.
 */
const DEEPEST_SKIPPED = 10_000;

/** A JSON value that is no string, object, or array. */
const SCALAR = /^(?:true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)$/;
/** The most characters of one: no service writes a number near as long. */
const SCALAR_CHARACTERS = 1000;

const isScalar = (byte: number): boolean =>
  (byte >= 0x30 && byte <= 0x39) || // 0 to 9
  (byte >= 0x61 && byte <= 0x7a) || // a to z
  byte === 0x2d || // -
  byte === 0x2b || // +
  byte === 0x2e || // .
  byte === 0x45; // E

const isHex = (byte: number): boolean =>
  (byte >= 0x30 && byte <= 0x39) ||
  (byte >= 0x41 && byte <= 0x46) ||
  (byte >= 0x61 && byte <= 0x66);

/** What may follow a backslash in a text, but for the `u` of four hexadecimal digits. */
const ESCAPES: ReadonlySet<number> = new Set(Buffer.from('"\\/bfnrt'));

/**
 * Reads past exactly one JSON value, however its pieces fall, and keeps
 * nothing of it. It is held to JSON's grammar, the separators within it
 * included: a value whose end is only guessed at takes what follows it along
 * unseen, be it the error of the statement that was asked about. `wrong`
 * makes the error for what is no JSON, or, told `true`, nests deeper than
 * `DEEPEST_SKIPPED`.
 */
export class ReadPast {
  readonly #wrong: (deep: boolean) => Error;
  /** The containers open around the next byte: true for an array. */
  readonly #open: boolean[] = [];
  /** What may come next: a value, one or an array's end, a key, one or an object's end, a colon, or a comma or an end. */
  #due: "value" | "first" | "key" | "keys" | "colon" | "comma" = "value";
  #inText = false;
  /** What an escape in a text still wants: its letter (5), or so many hexadecimal digits. */
  #escape = 0;
  /** The number or word being read. */
  #scalar = "";

  constructor(wrong: (deep: boolean) => Error) {
    this.#wrong = wrong;
  }

  /** Reads `piece` from `at` on, and gives where the value ended in it; null where it goes on after it. */
  read(piece: Buffer, from: number): number | null {
    for (let at = from; at < piece.length; at++) {
      const byte = piece[at] as number;
      if (this.#inText) {
        if (!this.#textEnds(byte)) continue;
        if (this.#due === "key" || this.#due === "keys") this.#due = "colon";
        else if (this.#valueEnds()) return at + 1;
        continue;
      }
      if (this.#scalar !== "") {
        if (isScalar(byte) && this.#scalar.length < SCALAR_CHARACTERS) {
          this.#scalar += String.fromCharCode(byte);
          continue;
        }
        if (!SCALAR.test(this.#scalar)) throw this.#wrong(false);
        this.#scalar = "";
        // The byte after it is no part of it.
        if (this.#valueEnds()) return at;
      }
      if (!isSpace(byte) && this.#take(byte)) return at + 1;
    }
    return null;
  }

  /** Takes a byte between texts and scalars; whether it ends the value. */
  #take(byte: number): boolean {
    const due = this.#due;
    const array = this.#open.at(-1);
    if (due === "comma") {
      if (byte === COMMA) this.#due = array ? "value" : "key";
      else return this.#closes(byte);
    } else if (due === "colon") {
      if (byte !== COLON) throw this.#wrong(false);
      this.#due = "value";
    } else if (due === "key" || due === "keys") {
      if (byte === QUOTE) this.#inText = true;
      else if (due === "keys") return this.#closes(byte);
      else throw this.#wrong(false);
    } else if (byte === QUOTE) this.#inText = true;
    else if (byte === OPEN_ARRAY || byte === OPEN_OBJECT) {
      if (this.#open.length >= DEEPEST_SKIPPED) throw this.#wrong(true);
      this.#open.push(byte === OPEN_ARRAY);
      this.#due = byte === OPEN_ARRAY ? "first" : "keys";
    } else if (due === "first" && byte === CLOSE_ARRAY) return this.#closes(byte);
    else if (isScalar(byte)) this.#scalar = String.fromCharCode(byte);
    else throw this.#wrong(false);
    return false;
  }

  /** Closes the innermost container, which `byte` has to be the end of; whether that ends the value. */
  #closes(byte: number): boolean {
    const array = this.#open.pop();
    if (byte !== (array ? CLOSE_ARRAY : CLOSE_OBJECT)) throw this.#wrong(false);
    return this.#valueEnds();
  }

  /** Takes a byte of a text; whether it ends it. */
  #textEnds(byte: number): boolean {
    if (this.#escape === 5) {
      if (byte !== SMALL_U && !ESCAPES.has(byte)) throw this.#wrong(false);
      this.#escape = byte === SMALL_U ? 4 : 0;
    } else if (this.#escape > 0) {
      if (!isHex(byte)) throw this.#wrong(false);
      this.#escape -= 1;
    } else if (byte === BACKSLASH) this.#escape = 5;
    else if (byte === QUOTE) {
      this.#inText = false;
      return true;
    } else if (byte < 0x20) throw this.#wrong(false);
    return false;
  }

  /** Goes on after a value that ended; whether it was the whole of it. */
  #valueEnds(): boolean {
    this.#due = "comma";
    return this.#open.length === 0;
  }
}
