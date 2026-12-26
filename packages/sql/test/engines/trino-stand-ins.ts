/**
 * Stand-ins that let the Trino dialect's statements run on DuckDB, so the
 * compiler's suites check the dialect's logic: zones, buckets, missing
 * values, rounding, matching. They check that logic, not Trino: each does
 * what Trino's documentation (https://trino.io/docs/current/functions.html)
 * says the function does, for the arguments the dialect gives it, and
 * nothing more. Run the suites against a server (`NOVI_TEST_TRINO_URL`) to
 * check Trino itself.
 *
 * DuckDB has functions of the same names that differ, so a call is written
 * anew rather than given a macro. Only names in capitals are, as the
 * dialect writes them; a person's own SQL in a test uses the ones both have,
 * or these in capitals.
 *
 * | Trino | On DuckDB |
 * | --- | --- |
 * | `CAST(AT_TIMEZONE(x, zone) AS timestamp(3))` | `TIMEZONE(zone, x)`: DuckDB keeps no zone with a time |
 * | `AT_TIMEZONE(x, zone)` elsewhere | `x`: the same instant |
 * | `WITH_TIMEZONE(x, zone)` | `TIMEZONE(zone, x)` |
 * | `DATE_ADD(unit, n, x)` | `x + TO_…S(n)`, `n` cast to 32 bits, past which every version before 480 fails |
 * | `DATE_DIFF(unit, a, b)` (whole units between) | `DATE_SUB(unit, a, b)`; DuckDB's `DATE_DIFF` counts boundaries |
 * | `DAY_OF_WEEK`, `DAY_OF_YEAR`, `TO_UNIXTIME`, `FROM_UNIXTIME` | `ISODOW`, `DAYOFYEAR`, `EPOCH`, `TO_TIMESTAMP` |
 * | `REGEXP_LIKE`, `REGEXP_REPLACE` (every match), `REGEXP_EXTRACT` (missing for none) | `REGEXP_MATCHES`, `REGEXP_REPLACE(…, 'g')`, `NULLIF(REGEXP_EXTRACT(…), '')` |
 * | `IS_FINITE`, `INFINITY()`, `NAN()`, `TRUNCATE`, `APPROX_DISTINCT`, `SEQUENCE` | `ISFINITE`, casts of text, `TRUNC`, `APPROX_COUNT_DISTINCT`, `GENERATE_SERIES` |
 * | `timestamp(p)`, `timestamp(p) with time zone` | `TIMESTAMP`, `TIMESTAMPTZ`, which hold microseconds |
 * | `SELECT * FROM (…) AS d LIMIT 0` | `(…) LIMIT 0`: DuckDB renames a name a subquery repeats, and Trino keeps both |
 *
 * What DuckDB does differently and the stand-ins cannot show: Trino's casts
 * round a time to fewer digits, and fail for an instant past the year 73326
 * cast to three (`TRY_CAST` gives a missing value), its decimals' types grow with arithmetic
 * and fail past 38 digits, its sums of whole numbers fail past 64 bits,
 * comparisons with not-a-number are false there, and its regular
 * expressions are Java's.
 */
import { lex } from "@novi/query";
import { trino } from "../../src/index.ts";

const UNITS: Readonly<Record<string, string>> = {
  "'millisecond'": "TO_MILLISECONDS",
  "'second'": "TO_SECONDS",
  "'minute'": "TO_MINUTES",
  "'hour'": "TO_HOURS",
  "'day'": "TO_DAYS",
  "'month'": "TO_MONTHS",
};

const renamed =
  (name: string) =>
  (args: readonly string[]): string =>
    `${name}(${args.join(", ")})`;

/** What each call becomes, its arguments already written for DuckDB. */
const CALLS: Readonly<Record<string, (args: readonly string[]) => string>> = {
  AT_TIMEZONE: ([value]) => `(${value})`,
  WITH_TIMEZONE: ([value, zone]) => `TIMEZONE(${zone}, ${value})`,
  DATE_ADD: ([unit = "", amount, value]) => {
    const interval = UNITS[unit];
    if (interval === undefined) throw new Error(`No stand-in for DATE_ADD with ${unit}.`);
    return `(${value} + ${interval}(CAST(${amount} AS INTEGER)))`;
  },
  DATE_DIFF: renamed("DATE_SUB"),
  DAY_OF_WEEK: renamed("ISODOW"),
  DAY_OF_YEAR: renamed("DAYOFYEAR"),
  TO_UNIXTIME: renamed("EPOCH"),
  FROM_UNIXTIME: renamed("TO_TIMESTAMP"),
  REGEXP_LIKE: renamed("REGEXP_MATCHES"),
  REGEXP_REPLACE: (args) => `REGEXP_REPLACE(${args.join(", ")}, 'g')`,
  REGEXP_EXTRACT: (args) => `NULLIF(REGEXP_EXTRACT(${args.join(", ")}), '')`,
  IS_FINITE: renamed("ISFINITE"),
  INFINITY: () => "CAST('Infinity' AS DOUBLE)",
  NAN: () => "CAST('NaN' AS DOUBLE)",
  TRUNCATE: renamed("TRUNC"),
  APPROX_DISTINCT: renamed("APPROX_COUNT_DISTINCT"),
  SEQUENCE: renamed("GENERATE_SERIES"),
};

/** The index after the string or quoted name that starts at `at`. */
function quotedEnd(text: string, at: number): number {
  const quote = text[at] as string;
  let end = at + 1;
  while (end < text.length) {
    if (text[end] !== quote) end += 1;
    else if (text[end + 1] === quote) end += 2;
    else return end + 1;
  }
  return end;
}

/** The arguments of a call whose parenthesis opens at `open`, and the index after it closes. */
function argumentsAt(text: string, open: number): { args: string[]; end: number } {
  const args: string[] = [];
  let depth = 0;
  let start = open + 1;
  for (let at = open; at < text.length; at++) {
    const char = text[at];
    if (char === "'" || char === '"') {
      at = quotedEnd(text, at) - 1;
    } else if (char === "(") depth += 1;
    else if (char === ")") {
      depth -= 1;
      if (depth === 0) {
        const last = text.slice(start, at).trim();
        if (last !== "" || args.length > 0) args.push(last);
        return { args, end: at + 1 };
      }
    } else if (char === "," && depth === 1) {
      args.push(text.slice(start, at).trim());
      start = at + 1;
    }
  }
  throw new Error("A call in a statement does not close.");
}

/** Types as DuckDB names them; a time's digits are not kept. */
const typed = (text: string): string =>
  text
    .replace(/\btimestamp\(\d+\) with time zone/gi, "TIMESTAMPTZ")
    .replace(/\btimestamp\(\d+\)/gi, "TIMESTAMP");

/** The reading of a zone's clock: `CAST(AT_TIMEZONE(x, zone) AS timestamp(3))`, by the text in its parentheses. */
const READING = /^AT_TIMEZONE\(.*\) AS timestamp\(\d+\)$/s;

/** A statement read for its columns' names alone (`namedColumns.describe`). */
const DESCRIBED = /^SELECT \* FROM \(\n(.*)\n\) AS \w+ LIMIT 0$/s;

/**
 * A statement of the Trino dialect, or the name of a Trino type, as DuckDB
 * reads it. Its values are numbered in the statement's own order, `$1` for
 * the first `?`: a call written anew may name them in another.
 */
export function onDuckdb(text: string): string {
  let numbered = "";
  let from = 0;
  let count = 0;
  for (const token of lex(text, trino.syntax).tokens) {
    if (token.kind !== "placeholder") continue;
    count += 1;
    numbered += `${text.slice(from, token.start)}$${count}`;
    from = token.start + token.text.length;
  }
  return rewritten(numbered + text.slice(from));
}

function rewritten(text: string): string {
  const described = DESCRIBED.exec(text)?.[1];
  if (described !== undefined) return `(\n${rewritten(described)}\n) LIMIT 0`;
  const written: string[] = [];
  let from = 0;
  const word = /[A-Za-z_][A-Za-z0-9_]*/y;
  let at = 0;
  while (at < text.length) {
    const char = text[at] as string;
    if (char === "'" || char === '"') {
      written.push(typed(text.slice(from, at)));
      from = at;
      at = quotedEnd(text, at);
      written.push(text.slice(from, at));
      from = at;
      continue;
    }
    word.lastIndex = at;
    const name = word.exec(text)?.[0];
    if (name === undefined) {
      at += 1;
      continue;
    }
    const after = at + name.length;
    const call = Object.hasOwn(CALLS, name) ? CALLS[name] : undefined;
    if (text[after] === "(" && (call !== undefined || name === "CAST")) {
      const { args, end } = argumentsAt(text, after);
      const only = args.length === 1 ? (args[0] as string) : "";
      let replacement: string | undefined;
      if (name === "CAST" && READING.test(only)) {
        const inner = argumentsAt(only, "AT_TIMEZONE".length);
        // The cast of the whole, and not of an argument inside.
        if (/^ AS timestamp\(\d+\)$/.test(only.slice(inner.end))) {
          const [value = "", zone = ""] = inner.args;
          replacement = `TIMEZONE(${rewritten(zone)}, ${rewritten(value)})`;
        }
      }
      replacement ??= call?.(args.map(rewritten));
      if (replacement !== undefined) {
        written.push(typed(text.slice(from, at)), replacement);
        at = end;
        from = at;
        continue;
      }
    }
    at = after;
  }
  written.push(typed(text.slice(from)));
  return written.join("");
}
