/**
 * Stand-ins that let the Redshift dialect's statements run on PostgreSQL
 * (PGlite), so the compiler's suites check the dialect's logic: zones,
 * buckets, missing values, rounding, matching. They check that logic, not
 * Redshift: each stand-in does what Redshift's documentation says the
 * function does, for the arguments the dialect gives it, and nothing more.
 * Run the suites against a real cluster (`NOVI_TEST_REDSHIFT_URL`) to check
 * Redshift itself.
 *
 * | Stand-in | Redshift's |
 * | --- | --- |
 * | `CONVERT_TIMEZONE(source, target, timestamp)` | https://docs.aws.amazon.com/redshift/latest/dg/CONVERT_TIMEZONE.html (the dialect converts from UTC only) |
 * | `DATEADD(part, n, timestamp)` | https://docs.aws.amazon.com/redshift/latest/dg/r_DATEADD_function.html (second, minute, hour, day, month) |
 * | `DATEDIFF(part, a, b)` | https://docs.aws.amazon.com/redshift/latest/dg/r_DATEDIFF_function.html (second and microsecond boundaries crossed) |
 * | `GETDATE()` | https://docs.aws.amazon.com/redshift/latest/dg/r_GETDATE.html |
 * | `DLOG10(x)` | https://docs.aws.amazon.com/redshift/latest/dg/r_DLOG10.html |
 * | `DLN(x)` | https://docs.aws.amazon.com/redshift/latest/dg/r_DLN.html |
 * | `ROUND(double, digits)` | https://docs.aws.amazon.com/redshift/latest/dg/r_ROUND.html (a `FLOAT8` rounds to a `FLOAT8`; the dialect gives it only values a decimal cannot hold well) |
 * | `COLLATE(text, 'case_sensitive')`, as `novi_collate` | https://docs.aws.amazon.com/redshift/latest/dg/r_COLLATE.html (PostgreSQL reserves the word; its default collation is case-sensitive) |
 * | `APPROXIMATE COUNT(DISTINCT x)`, as `COUNT(DISTINCT x)` | https://docs.aws.amazon.com/redshift/latest/dg/r_COUNT.html (syntax PostgreSQL cannot parse; the exact count is what an approximation of a few values gives) |
 *
 * Session settings PostgreSQL has are set as the dialect declares them
 * (`timezone`, `extra_float_digits`); Redshift's own are left out:
 * `enable_numeric_rounding` (PostgreSQL rounds decimals cast to integers,
 * as that setting makes Redshift do) and `enable_case_sensitive_identifier`
 * (PostgreSQL keeps the case of a quoted name).
 *
 * What PostgreSQL does differently and the stand-ins cannot show: Redshift
 * ignores trailing spaces when it compares text, `AVG` of whole numbers is
 * a whole number there (the dialect casts), and functions that run only on
 * the leader node fail there on a statement that reads a table.
 */

/** Creates the stand-in functions. Every argument type the dialect passes has an overload. */
export const STAND_INS = `
CREATE FUNCTION convert_timezone(text, text, timestamp) RETURNS timestamp
  LANGUAGE sql IMMUTABLE AS $$ SELECT ($3 AT TIME ZONE $1) AT TIME ZONE $2 $$;
CREATE FUNCTION convert_timezone(text, text, timestamptz) RETURNS timestamp
  LANGUAGE sql IMMUTABLE AS $$ SELECT $3 AT TIME ZONE $2 $$;

CREATE FUNCTION dateadd(text, bigint, timestamp) RETURNS timestamp
  LANGUAGE plpgsql IMMUTABLE AS $$
BEGIN
  RETURN CASE $1
    WHEN 'second' THEN $3 + make_interval(secs => $2)
    WHEN 'minute' THEN $3 + make_interval(mins => $2::integer)
    WHEN 'hour' THEN $3 + make_interval(hours => $2::integer)
    WHEN 'day' THEN $3 + make_interval(days => $2::integer)
    WHEN 'month' THEN $3 + make_interval(months => $2::integer)
  END;
END $$;
CREATE FUNCTION dateadd(text, bigint, timestamptz) RETURNS timestamp
  LANGUAGE sql IMMUTABLE AS $$ SELECT dateadd($1, $2, $3 AT TIME ZONE 'UTC') $$;

CREATE FUNCTION datediff(text, timestamp, timestamp) RETURNS bigint
  LANGUAGE plpgsql IMMUTABLE AS $$
BEGIN
  RETURN CASE $1
    WHEN 'second' THEN floor(extract(epoch FROM $3)) - floor(extract(epoch FROM $2))
    WHEN 'microsecond' THEN round((extract(epoch FROM $3) - extract(epoch FROM $2)) * 1000000)
  END;
END $$;
CREATE FUNCTION datediff(text, timestamptz, timestamptz) RETURNS bigint
  LANGUAGE sql IMMUTABLE AS $$ SELECT datediff($1, $2 AT TIME ZONE 'UTC', $3 AT TIME ZONE 'UTC') $$;

CREATE FUNCTION getdate() RETURNS timestamp
  LANGUAGE sql STABLE AS $$ SELECT date_trunc('second', localtimestamp) $$;

CREATE FUNCTION dlog10(double precision) RETURNS double precision
  LANGUAGE sql IMMUTABLE AS $$ SELECT log($1) $$;

CREATE FUNCTION dln(double precision) RETURNS double precision
  LANGUAGE sql IMMUTABLE AS $$ SELECT ln($1) $$;

CREATE FUNCTION round(double precision, integer) RETURNS double precision
  LANGUAGE sql IMMUTABLE AS $$ SELECT CAST(round(CAST($1 AS numeric), $2) AS double precision) $$;

CREATE FUNCTION novi_collate(text, text) RETURNS text
  LANGUAGE sql IMMUTABLE AS $$ SELECT $1 $$;
`;

/** The session settings of the dialect that PostgreSQL has. */
export const POSTGRES_SETTINGS = new Set(["timezone", "extra_float_digits"]);

/** A Redshift statement as PostgreSQL parses it: the syntax stand-ins above. */
export function onPostgres(text: string): string {
  return text
    .replaceAll("COLLATE(", "novi_collate(")
    .replaceAll("APPROXIMATE COUNT(DISTINCT ", "COUNT(DISTINCT ");
}
