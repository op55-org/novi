/**
 * Stand-ins that let the Snowflake dialect's statements run on DuckDB, so
 * the compiler's suites check the dialect's logic: zones, buckets, missing
 * values, rounding, matching, exact products. They check that logic, not
 * Snowflake: each stand-in does what Snowflake's documentation says the
 * function does, for the arguments the dialect gives it, and nothing more.
 * Run the suites on an account (`NOVI_TEST_SNOWFLAKE_URL`) to check
 * Snowflake itself.
 *
 * | Stand-in | Snowflake's (docs.snowflake.com/en/sql-reference/functions/…) |
 * | --- | --- |
 * | `CONVERT_TIMEZONE(source, target, timestamp_ntz)` | `convert_timezone` (the dialect converts from UTC only) |
 * | `DATEADD(part, n, time)` | `dateadd` (second, minute, hour, day, month) |
 * | `TO_TIMESTAMP_NTZ`, `TO_TIMESTAMP_LTZ` of a number and a scale, or of text and a format | `to_timestamp` (the text is always in the one form the format names) |
 * | `TRY_TO_TIMESTAMP_NTZ`, `TO_DATE`, `TRY_TO_DATE` | `try_to_timestamp`, `to_date`, `try_to_date` |
 * | `TO_CHAR(time, format)` | `to_char`, for the three formats the dialect writes |
 * | `TO_DOUBLE`, `TRY_TO_DOUBLE`, `TRY_TO_NUMBER` | `to_double`, `try_to_double`, `try_to_decimal` |
 * | `REGEXP_LIKE`, `REGEXP_SUBSTR` | `regexp_like` (the whole text), `regexp_substr` (missing where nothing matches) |
 * | `SUBSTR(text, first, count)`, as `novi_substr` | `substr` (DuckDB's takes no whole number of 38 digits) |
 * | `x % n` of a bound whole number, as `novi_remainder` | `mod` (DuckDB's of a decimal of 38 digits is a double) |
 * | `COLLATE(text, '')`, as `novi_uncollated` | `collate` (DuckDB reserves the word), with no collation: compared by its bytes |
 *
 * `DATEDIFF`, `DATE_PART`, `DATE_TRUNC`, `APPROX_COUNT_DISTINCT`,
 * `PERCENTILE_CONT`, and `TRANSLATE` are DuckDB's own, which do the same for
 * what the dialect gives them. A column made with a collation that ignores
 * case (`COLLATE 'en-ci'`) has DuckDB's own that does.
 *
 * What DuckDB does differently and the stand-ins cannot show: `/` of two
 * `NUMBER`s is a double here and a rounded decimal there; `*` of two
 * decimals keeps every place here and drops some there, so that the dialect
 * writes the products that would lose places in `DECFLOAT` is asserted as
 * text; and doubles past their range are infinite here, which Snowflake does
 * not document.
 */
export const STAND_INS = [
  "CREATE MACRO convert_timezone(source, target, reading) AS timezone(target, timezone(source, reading))",
  // Each argument is written once: a macro copies them, and moves in zones nest.
  `CREATE MACRO dateadd(part, n, moment) AS moment + CAST(n AS BIGINT) * (CASE part
     WHEN 'second' THEN INTERVAL 1 SECOND
     WHEN 'minute' THEN INTERVAL 1 MINUTE
     WHEN 'hour' THEN INTERVAL 1 HOUR
     WHEN 'day' THEN INTERVAL 1 DAY
     WHEN 'month' THEN INTERVAL 1 MONTH
   END)`,
  `CREATE MACRO to_timestamp_ntz(value) AS make_timestamp(CAST(value AS BIGINT) * 1000000),
     (value, form) AS (CASE WHEN TRY_CAST(form AS INTEGER) IS NOT NULL
       THEN make_timestamp(TRY_CAST(value AS BIGINT) * CAST(POWER(10, 6 - TRY_CAST(form AS INTEGER)) AS BIGINT))
       ELSE CAST(CAST(value AS VARCHAR) AS TIMESTAMP) END)`,
  `CREATE MACRO to_timestamp_ltz(value, form) AS (CASE WHEN TRY_CAST(form AS INTEGER) IS NOT NULL
       THEN timezone('UTC', make_timestamp(TRY_CAST(value AS BIGINT) * CAST(POWER(10, 6 - TRY_CAST(form AS INTEGER)) AS BIGINT)))
       ELSE CAST(REPLACE(CAST(value AS VARCHAR), ' +', '+') AS TIMESTAMPTZ) END)`,
  "CREATE MACRO try_to_timestamp_ntz(value, form) AS TRY_CAST(value AS TIMESTAMP)",
  "CREATE MACRO to_date(value, form) AS CAST(value AS DATE)",
  "CREATE MACRO try_to_date(value, form) AS TRY_CAST(value AS DATE)",
  `CREATE MACRO to_char(moment, form) AS (CASE form
     WHEN 'YYYY-MM-DD' THEN strftime(moment, '%Y-%m-%d')
     WHEN 'YYYY-MM-DD HH24:MI:SS.FF3' THEN strftime(moment, '%Y-%m-%d %H:%M:%S.%g')
     WHEN 'YYYY-MM-DD HH24:MI:SS.FF3 TZHTZM' THEN strftime(moment, '%Y-%m-%d %H:%M:%S.%g') || ' +0000'
   END)`,
  "CREATE MACRO to_double(value) AS CAST(value AS DOUBLE)",
  "CREATE MACRO try_to_double(value) AS TRY_CAST(value AS DOUBLE)",
  "CREATE MACRO try_to_number(value) AS TRY_CAST(value AS BIGINT)",
  "CREATE MACRO regexp_like(value, pattern) AS regexp_full_match(value, pattern)",
  "CREATE MACRO regexp_substr(value, pattern) AS (CASE WHEN regexp_matches(value, pattern) THEN regexp_extract(value, pattern) END)",
  // The cast says what a macro cannot know of its argument: that it is text.
  `CREATE MACRO novi_uncollated(value, spec) AS (CAST(value AS VARCHAR) COLLATE "binary")`,
  `CREATE MACRO novi_substr(value, first) AS substr(value, CAST(first AS BIGINT)),
     (value, first, count) AS substr(value, CAST(first AS BIGINT), CAST(count AS BIGINT))`,
  // The nearest whole number's remainder and what is left over, with the sign of the value.
  `CREATE MACRO novi_near_remainder(value, width) AS
     (CAST(value AS HUGEINT) % width) + (value - CAST(value AS HUGEINT))`,
  `CREATE MACRO novi_remainder(value, width) AS (CASE
     WHEN value < 0 AND novi_near_remainder(value, width) > 0 THEN novi_near_remainder(value, width) - width
     WHEN value > 0 AND novi_near_remainder(value, width) < 0 THEN novi_near_remainder(value, width) + width
     ELSE novi_near_remainder(value, width) END)`,
];

/** Where the parenthesis opens that encloses what stands before `end`. */
function openedBefore(text: string, end: number): number {
  let depth = 1;
  let start = end;
  while (depth > 0 && start > 0) {
    start--;
    if (text[start] === ")") depth++;
    else if (text[start] === "(") depth--;
  }
  return start;
}

/** `text` with each part that ends with `mark` written by `write`, which is given it from its parenthesis to the mark. */
function eachBefore(
  text: string,
  mark: string,
  write: (before: string, inside: string) => string,
): string {
  let written = text;
  for (let end = written.indexOf(mark); end >= 0; end = written.indexOf(mark)) {
    const start = openedBefore(written, end);
    const part = write(written.slice(0, start), written.slice(start + 1, end));
    written = `${part}${written.slice(end + mark.length)}`;
  }
  return written;
}

/** `CAST(x AS DECFLOAT)` as `x`: DuckDB's decimals keep every place of a product. */
const withoutDecfloat = (text: string): string =>
  eachBefore(
    text,
    " AS DECFLOAT)",
    (before, inside) => `${before.slice(0, -"CAST".length)}(${inside})`,
  );

/** The remainder by a bound whole number, as bins are found, by a stand-in that keeps a decimal exact. */
const withExactRemainders = (text: string): string =>
  eachBefore(
    text,
    " % CAST(? AS NUMBER(38, 0)))",
    (before, inside) => `${before}novi_remainder(${inside}, CAST(? AS NUMBER(38, 0)))`,
  );

/** A Snowflake type as the DuckDB type that holds what it holds. */
export function typeOnDuckdb(type: string): string {
  return type
    .replace(/\bNUMBER\(\d+,\s*0\)/g, "HUGEINT")
    .replace(/\bNUMBER\((\d+),\s*(\d+)\)/g, "DECIMAL($1, $2)")
    .replace(/\bTIMESTAMP_LTZ(?:\(\d\))?/g, "TIMESTAMPTZ")
    .replace(/\bTIMESTAMP_TZ(?:\(\d\))?/g, "TIMESTAMPTZ")
    .replace(/\bTIMESTAMP_NTZ(?:\(\d\))?/g, "TIMESTAMP")
    .replace(/\bFLOAT\b/g, "DOUBLE")
    .replace(/ COLLATE '(?:\w+-)?ci'/g, " COLLATE NOCASE")
    .replace(/ COLLATE '[^']*'/g, "");
}

/** A Snowflake statement as DuckDB parses it: its types, and the syntax stand-ins above. */
export function onDuckdb(text: string): string {
  return (
    typeOnDuckdb(withExactRemainders(withoutDecfloat(text)))
      // DuckDB adds a number to a name a subquery repeats, and not at the top.
      .replace(/^SELECT \* FROM (\(\n[\s\S]*\n\)) AS \S+ LIMIT 0$/, "$1 LIMIT 0")
      .replaceAll("COLLATE(", "novi_uncollated(")
      .replace(/\bSUBSTR\(/g, "novi_substr(")
      .replaceAll("CURRENT_TIMESTAMP()", "now()")
      .replaceAll("'dayofweekiso'", "'isodow'")
      .replace(/TABLE\(GENERATOR\(ROWCOUNT => (\d+)\)\)/g, "range($1)")
      .replaceAll("SEQ8()", "1")
  );
}
