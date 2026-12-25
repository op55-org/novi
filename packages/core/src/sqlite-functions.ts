import { RESULT_READERS, resultReaders } from "./result-readers.ts";
import { valueKind } from "./value-kind.ts";
import { type ZoneClock, zoneClock, zoneClockSource } from "./zone-clock.ts";

/**
 * The functions a SQLite connection must have for `@novi/sql`'s SQLite
 * dialect to mean what the other dialects mean: SQLite has no time zones,
 * folds only ASCII letters, reads numbers loosely, ignores negative rounding
 * digits, and has no stable variance. This is the one place they are
 * implemented: the dialect declares the names it calls (its
 * `session.functions`), and a SQLite driver registers exactly those, from
 * here, on every connection. They live in `core` because they are built from
 * the same code as `time.ts`, which every engine is held to.
 *
 * Like the zone clock, the functions are made by a factory whose code uses
 * nothing from outside its own body but JavaScript's built-ins and the zone
 * clock, readers, and value classifier it is given, so a driver can run the very same code in a worker
 * thread from source text (`sqliteFunctionsSource`). Keep it so: no imports,
 * helpers, or module-level values inside the factory.
 *
 * | Function | Gives |
 * | --- | --- |
 * | `novi_key_text(value)` | Text as the driver sees it, or null for other storage or an embedded zero. |
 * | `novi_read_time(value, mode, zone)` | One for a value the raw date or local time reader accepts, otherwise null. |
 * | `novi_read_flag(value)`, `novi_read_number(value)` | One for a value the flag or number reader accepts, otherwise null. |
 * | `novi_checked(value, expected, source, index)` | A SQL output, with whole numbers passed on as integers. A change of kind fails the query before any implicit conversion. |
 * | `novi_to_zone(epochMs, zone)` | The wall-clock time in `zone` at an instant, as `YYYY-MM-DD HH:MM:SS.sss` (`formatLocal`). |
 * | `novi_from_zone(text, zone)` | The instant at which `zone`'s clock reads `text` (`parseTime`); text with an offset is that instant. |
 * | `novi_move_local(epochMs, amount, unit, zone)` | The instant `epochMs` moved by `amount` whole `'day'`s or `'month'`s on `zone`'s clock, the reading it lands on read as `novi_from_zone` reads it: what `novi_from_zone(strftime(…, novi_to_zone(epochMs, zone), '+amount days'), zone)` gives (months with `'floor'`), in one call. |
 * | `novi_iso_instant(text, zone)` | The instant ISO text names: with an offset, that instant; without one, a reading of `zone`'s clock (`parseIsoText`). |
 * | `novi_iso_day(text)` | The day ISO text starts with, as `YYYY-MM-DD`, when the text is in `parseIsoText`'s grammar. |
 * | `novi_number_text(value)` | A stored number as the text a result shows it by, which reads back as the same number. |
 * | `novi_fold(text)` | Text with Unicode simple case folding applied, for matching that ignores case. |
 * | `novi_lower(text)`, `novi_upper(text)` | Text in lowercase or uppercase, one character for one, as PostgreSQL and DuckDB write it. |
 * | `novi_to_number(value)` | A number, or text in the grammar of `to-number`, as a number; otherwise missing. |
 * | `novi_round(value, digits)` | `value` rounded to `digits` decimal places (negative for tens, hundreds…), halves away from zero. |
 * | `novi_add(a, b)`, `novi_sub(a, b)`, `novi_mul(a, b)`, `novi_neg(a)` | Arithmetic that is exact for whole numbers and fails past 64 bits, where SQLite's own turns the result into a double. Other numbers as SQLite computes them. |
 * | `novi_var_samp(value)`, `novi_stddev_samp(value)` | Aggregates: the sample variance and standard deviation, computed stably. |
 *
 * Except for `novi_checked`, arguments of the wrong kind give null.
 */

/** An aggregate as `DatabaseSync.aggregate` takes it. */
export interface SqliteAggregate {
  start: () => unknown;
  step: (state: never, value: unknown) => unknown;
  result: (state: never) => unknown;
}

/** SQLite's session functions and the type check shared with the driver. */
export interface SqliteFunctions {
  /** The kind of one non-null value of an expression without a declared type. */
  valueType: typeof valueKind;
  /** A conflicting kind before an operator, a result or a file can coerce the value. */
  mismatch: (value: unknown, expected: unknown) => ReturnType<SqliteFunctions["valueType"]> | null;
  /** Scalar functions, registered with `database.function(name, options, fn)`. */
  scalar: Record<string, (...args: never[]) => unknown>;
  /** Aggregates, registered with `database.aggregate(name, { ...options, ...aggregate })`. */
  aggregate: Record<string, SqliteAggregate>;
}

/** Makes the functions. Self-contained apart from its arguments: see the module comment. */
export function sqliteFunctions(
  clock: ZoneClock,
  readers = RESULT_READERS,
  valueType = valueKind,
): SqliteFunctions {
  // Where Unicode simple case folding differs from the simple lowercase
  // mapping: these fold to another letter's lowercase. `İ` folds to itself,
  // so it is kept apart from `i` with a noncharacter.
  const FOLDS: Record<string, string> = {
    "\u017f": "\u0073",
    "\u00b5": "\u03bc",
    "\u0345": "\u03b9",
    "\u1fbe": "\u03b9",
    "\u03d0": "\u03b2",
    "\u03f5": "\u03b5",
    "\u03d1": "\u03b8",
    "\u03f0": "\u03ba",
    "\u03d6": "\u03c0",
    "\u03f1": "\u03c1",
    "\u03c2": "\u03c3",
    "\u03d5": "\u03c6",
    "\u1c80": "\u0432",
    "\u1c81": "\u0434",
    "\u1c82": "\u043e",
    "\u1c83": "\u0441",
    "\u1c84": "\u0442",
    "\u1c85": "\u0442",
    "\u1c86": "\u044a",
    "\u1c87": "\u0463",
    "\u1c88": "\ua64b",
    "\u1e9b": "\u1e61",
    "\u0130": "\ufdd0",
  };
  const NUMBER = /^[ \t\r\n]*[-+]?([0-9]+[.]?[0-9]*|[.][0-9]+)([eE][-+]?[0-9]{1,3})?[ \t\r\n]*$/;

  const fold = (text: string): string => {
    let folded = "";
    for (const char of text) {
      const special = FOLDS[char];
      if (special !== undefined) {
        folded += special;
        continue;
      }
      const lower = char.toLowerCase();
      folded += [...lower].length === 1 ? lower : char;
    }
    return folded;
  };

  /** `value` rounded at `digits` decimal places, halves away from zero, read as the shortest decimal that is it. */
  const roundNumber = (value: number, digits: number): number => {
    if (!Number.isFinite(value) || value === 0) return value;
    const [mantissa = "0", power = "0"] = Math.abs(value).toExponential().split("e");
    const figures = mantissa.replace(".", "");
    // The value is 0.figures × 10^(exponent + 1); keep this many figures.
    const keep = Number(power) + 1 + digits;
    if (keep < 0) return 0;
    const kept = keep === 0 ? "0" : figures.slice(0, keep).padEnd(keep, "0");
    const up = (figures[keep] ?? "0") >= "5";
    const whole = BigInt(kept) + (up ? 1n : 0n);
    if (whole === 0n) return 0;
    const result = Number(`${whole}e${-digits}`);
    return value < 0 ? -result : result;
  };

  // SQLite's integers are signed 64-bit.
  const LARGEST = 2n ** 63n - 1n;
  const SMALLEST = -(2n ** 63n);
  /**
   * `exact` of two whole numbers, failing past 64 bits; `approximate` of two
   * numbers otherwise, as SQLite computes; missing where either is missing.
   */
  const whole = (
    left: unknown,
    right: unknown,
    exact: (a: bigint, b: bigint) => bigint,
    approximate: (a: number, b: number) => number,
  ): number | bigint | null => {
    if (left === null || right === null) return null;
    if (typeof left === "bigint" && typeof right === "bigint") {
      const result = exact(left, right);
      if (result > LARGEST || result < SMALLEST) {
        throw new Error("integer overflow: the result is past what SQLite holds (64 bits)");
      }
      return result;
    }
    const a = typeof left === "bigint" ? Number(left) : left;
    const b = typeof right === "bigint" ? Number(right) : right;
    if (typeof a !== "number" || typeof b !== "number") return null;
    return approximate(a, b);
  };

  const roundInteger = (value: bigint, digits: number): bigint => {
    if (digits >= 0) return value;
    const step = 10n ** BigInt(-digits);
    const quotient = value / step;
    const rest = value % step;
    const away = (rest < 0n ? -rest : rest) * 2n >= step;
    return (quotient + (away ? (value < 0n ? -1n : 1n) : 0n)) * step;
  };

  type Moments = { count: number; mean: number; squares: number };
  const moments = (): SqliteAggregate => ({
    start: () => ({ count: 0, mean: 0, squares: 0 }),
    step: (state: Moments, value: unknown) => {
      const x = typeof value === "bigint" ? Number(value) : value;
      if (typeof x !== "number" || !Number.isFinite(x)) return state;
      // Welford's running mean and sum of squared differences from it.
      const count = state.count + 1;
      const delta = x - state.mean;
      const mean = state.mean + delta / count;
      return { count, mean, squares: state.squares + delta * (x - mean) };
    },
    result: (state: Moments) => (state.count < 2 ? null : state.squares / (state.count - 1)),
  });
  // Each character's own lowercase or uppercase, one for one, as PostgreSQL
  // and DuckDB map them. Where JavaScript's mapping is several characters
  // (`ß` to `SS`), theirs is the one below, or the character itself.
  const LOWER: Record<string, string> = { "\u0130": "i" };
  const UPPER: Record<string, string> = {
    "\u00df": "\u1e9e",
    "\u1fb3": "\u1fbc",
    "\u1fc3": "\u1fcc",
    "\u1ff3": "\u1ffc",
  };
  for (const start of [0x1f80, 0x1f90, 0x1fa0]) {
    for (let offset = 0; offset < 8; offset++) {
      UPPER[String.fromCodePoint(start + offset)] = String.fromCodePoint(start + offset + 8);
    }
  }
  const mapCase = (text: string, special: Record<string, string>, upper: boolean): string => {
    let mapped = "";
    for (const char of text) {
      const fixed = special[char];
      if (fixed !== undefined) {
        mapped += fixed;
        continue;
      }
      const changed = upper ? char.toUpperCase() : char.toLowerCase();
      mapped += [...changed].length === 1 ? changed : char;
    }
    return mapped;
  };

  const variance = moments();
  const deviation = moments();

  const mismatch: SqliteFunctions["mismatch"] = (value, expected) => {
    if (value === null) return null;
    const kind = valueType(value);
    if (kind === expected || (expected === "float" && kind === "integer")) return null;
    return kind;
  };

  return {
    valueType,
    mismatch,
    scalar: {
      novi_key_text(value: unknown) {
        return typeof value === "string" && !value.includes("\0") ? value : null;
      },
      novi_read_time(value: unknown, mode: unknown, zone: unknown) {
        if ((mode !== "date" && mode !== "source-local") || typeof zone !== "string") return null;
        return typeof readers.readTime(value, mode, zone, clock) === "number" ? 1 : null;
      },
      novi_read_flag(value: unknown) {
        return readers.flag(value) === undefined ? null : 1;
      },
      novi_read_number(value: unknown) {
        if (typeof value === "bigint" || (typeof value === "number" && Number.isFinite(value)))
          return 1;
        if (typeof value !== "string") return null;
        // Past the largest double a number is missing, a whole one written in full too.
        const text = readers.numberText(value) ?? "";
        return readers.NUMBER_TEXT.test(text) && Number.isFinite(Number(text)) ? 1 : null;
      },
      // Check the actual value of an expression or numeric column before
      // SQLite can turn text into a number or a fractional value into a key.
      novi_checked(value: unknown, expected: unknown, source: unknown, index: unknown): unknown {
        const kind = mismatch(value, expected);
        // Even one integral REAL switches SUM to floating-point arithmetic.
        if (kind === null)
          return expected === "integer" && typeof value === "number" ? BigInt(value) : value;
        throw Object.assign(new Error("The kind of a SQL column changed."), {
          nativeType: kind,
          nativeSource: Number(source),
          nativeColumn: Number(index),
        });
      },
      novi_to_zone(epochMs: unknown, zone: unknown): string | null {
        if (typeof epochMs !== "number" && typeof epochMs !== "bigint") return null;
        if (typeof zone !== "string") return null;
        return clock.formatLocal(Number(epochMs), zone).replace("T", " ");
      },
      novi_from_zone(text: unknown, zone: unknown): number | null {
        if (typeof text !== "string" || typeof zone !== "string") return null;
        return clock.parseTime(text, zone);
      },
      novi_move_local(
        epochMs: unknown,
        amount: unknown,
        unit: unknown,
        zone: unknown,
      ): number | null {
        if (typeof epochMs !== "number" && typeof epochMs !== "bigint") return null;
        if (typeof amount !== "number" && typeof amount !== "bigint") return null;
        if ((unit !== "day" && unit !== "month") || typeof zone !== "string") return null;
        // SQLite's own date arithmetic reads and gives the years 0 to 9999,
        // and missing outside them, which this keeps.
        const first = -62_167_219_200_000;
        const end = 253_402_300_800_000;
        const at = Number(epochMs);
        const wall = at + clock.zoneOffset(at, zone);
        if (!(wall >= first && wall < end)) return null;
        const moved = clock.moveWall(wall, Number(amount), unit);
        if (!(moved >= first && moved < end)) return null;
        return clock.fromWall(moved, zone);
      },
      novi_iso_instant(text: unknown, zone: unknown): number | null {
        if (typeof text !== "string" || typeof zone !== "string") return null;
        return clock.parseIsoText(text, zone);
      },
      novi_iso_day(text: unknown): string | null {
        if (typeof text !== "string" || clock.parseIsoText(text, "UTC") === null) return null;
        return text.slice(0, 10);
      },
      novi_number_text(value: unknown): string | null {
        return typeof value === "bigint" || typeof value === "number" ? String(value) : null;
      },
      novi_fold(text: unknown): string | null {
        return typeof text === "string" ? fold(text) : null;
      },
      novi_lower(text: unknown): string | null {
        return typeof text === "string" ? mapCase(text, LOWER, false) : null;
      },
      novi_upper(text: unknown): string | null {
        return typeof text === "string" ? mapCase(text, UPPER, true) : null;
      },
      novi_to_number(value: unknown): number | null {
        if (typeof value === "number") return Number.isFinite(value) ? value : null;
        if (typeof value === "bigint") return Number(value);
        if (typeof value !== "string" || !NUMBER.test(value)) return null;
        const number = Number(value.trim());
        return Number.isFinite(number) ? number : null;
      },
      novi_add(left: unknown, right: unknown): number | bigint | null {
        return whole(
          left,
          right,
          (a, b) => a + b,
          (a, b) => a + b,
        );
      },
      novi_sub(left: unknown, right: unknown): number | bigint | null {
        return whole(
          left,
          right,
          (a, b) => a - b,
          (a, b) => a - b,
        );
      },
      novi_mul(left: unknown, right: unknown): number | bigint | null {
        return whole(
          left,
          right,
          (a, b) => a * b,
          (a, b) => a * b,
        );
      },
      novi_neg(value: unknown): number | bigint | null {
        return whole(
          0n,
          value,
          (a, b) => a - b,
          (a, b) => a - b,
        );
      },
      novi_round(value: unknown, digits: unknown): number | bigint | null {
        const places = typeof digits === "bigint" ? Number(digits) : digits;
        if (typeof places !== "number" || !Number.isInteger(places)) return null;
        if (typeof value === "bigint") return roundInteger(value, places);
        if (typeof value !== "number") return null;
        return roundNumber(value, places);
      },
    },
    aggregate: {
      novi_var_samp: variance,
      novi_stddev_samp: {
        start: deviation.start,
        step: deviation.step,
        result: (state: never) => {
          const value = deviation.result(state);
          return typeof value === "number" ? Math.sqrt(value) : null;
        },
      },
    },
  };
}

/**
 * The source text of an expression whose value is `sqliteFunctions` made
 * with a new zone clock, for code that must run them where modules cannot be
 * imported (a worker thread made from source text).
 */
export function sqliteFunctionsSource(): string {
  return `(${sqliteFunctions.toString()})(${zoneClockSource()}, (${resultReaders.toString()})(), ${valueKind.toString()})`;
}

/** The functions a SQLite connection needs, made in this thread. */
export const SQLITE_FUNCTIONS: SqliteFunctions = sqliteFunctions(zoneClock());
