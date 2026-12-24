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
 * | `COLLATE(text, '')`, as `novi_uncollated` | `collate` (DuckDB reserves the word; its text has no collation unless given one) |
 *
 * `DATEDIFF`, `DATE_PART`, `DATE_TRUNC`, `APPROX_COUNT_DISTINCT`,
 * `PERCENTILE_CONT`, and `TRANSLATE` are DuckDB's own, which do the same for
 * what the dialect gives them.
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
  `CREATE MACRO dateadd(part, n, moment) AS (CASE part
     WHEN 'second' THEN moment + to_seconds(CAST(n AS BIGINT))
     WHEN 'minute' THEN moment + to_minutes(CAST(n AS BIGINT))
     WHEN 'hour' THEN moment + to_hours(CAST(n AS BIGINT))
     WHEN 'day' THEN moment + to_days(CAST(n AS INTEGER))
     WHEN 'month' THEN moment + to_months(CAST(n AS INTEGER))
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
  "CREATE MACRO novi_uncollated(value, spec) AS value",
];

/** `CAST(x AS DECFLOAT)` as `x`: DuckDB's decimals keep every place of a product. */
function withoutDecfloat(text: string): string {
  const mark = " AS DECFLOAT)";
  let written = text;
  for (let end = written.indexOf(mark); end >= 0; end = written.indexOf(mark)) {
    let depth = 1;
    let start = end;
    while (depth > 0 && start > 0) {
      start--;
      if (written[start] === ")") depth++;
      else if (written[start] === "(") depth--;
    }
    // `start` is the parenthesis of the `CAST(` the mark ends.
    written = `${written.slice(0, start - "CAST".length)}(${written.slice(start + 1, end)})${written.slice(end + mark.length)}`;
  }
  return written;
}

/** A Snowflake type as the DuckDB type that holds what it holds. */
export function typeOnDuckdb(type: string): string {
  return type
    .replace(/\bNUMBER\(\d+,\s*0\)/g, "HUGEINT")
    .replace(/\bNUMBER\((\d+),\s*(\d+)\)/g, "DECIMAL($1, $2)")
    .replace(/\bTIMESTAMP_LTZ(?:\(\d\))?/g, "TIMESTAMPTZ")
    .replace(/\bTIMESTAMP_TZ(?:\(\d\))?/g, "TIMESTAMPTZ")
    .replace(/\bTIMESTAMP_NTZ(?:\(\d\))?/g, "TIMESTAMP")
    .replace(/\bFLOAT\b/g, "DOUBLE")
    .replace(/ COLLATE '[^']*'/g, "");
}

/** A Snowflake statement as DuckDB parses it: its types, and the syntax stand-ins above. */
export function onDuckdb(text: string): string {
  return typeOnDuckdb(withoutDecfloat(text))
    .replaceAll("COLLATE(", "novi_uncollated(")
    .replaceAll("CURRENT_TIMESTAMP()", "now()")
    .replaceAll("'dayofweekiso'", "'isodow'")
    .replace(/TABLE\(GENERATOR\(ROWCOUNT => (\d+)\)\)/g, "range($1)")
    .replaceAll("SEQ8()", "1");
}
