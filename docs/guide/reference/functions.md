# Functions in formulas

<!-- Written by `pnpm docs:reference` from the code. Change what it is written from, not this page. -->

What a formula may use, in a **Column of your own** or a summary by
**Formula**. How formulas are written is in
[Columns and summaries by formula](../questions/formulas.md).

- `?` after a value means it may be left out, and `…` that it repeats.
- A value followed by a colon is an option, written by name, last:
  `timeBucket([Created at], unit: "month")`.
- **Missing when** says when the result is missing. "A value is" means one
  missing value is enough: `[Total] + [Discount]` is missing where the
  discount is.

## Summaries

Over many rows. Only in a summary's formula. Missing values are left out: the average of 2, missing, and 4 is 3.

| Write | Gives | Missing when |
| --- | --- | --- |
| `count(value?)` | The number of rows; given a value, the number of rows where it is present. | Never |
| `countDistinct(value)` | The number of different values present. | Never |
| `sum(value)` | Sum. | There are no values |
| `avg(value)` | Average. | There are no values |
| `min(value)` | Minimum. | There are no values |
| `max(value)` | Maximum. | There are no values |
| `median(value)` | The middle value, interpolated between the two middle ones. Not on MySQL, MariaDB, SQLite, SQL Server, Trino and Amazon Athena. | There are no values |
| `percentile(value, p: …)` | The value below which the share `p` (0 to 1) of values fall, interpolated. `p`: 0 to 1. Not on MySQL, MariaDB, SQLite, SQL Server, Trino and Amazon Athena. | There are no values |
| `variance(value)` | The sample variance; missing with fewer than two values. Not on Amazon Redshift, Databricks, InfluxDB, SQL Server, Snowflake, Trino and Amazon Athena. | As it says |
| `stddev(value)` | The sample standard deviation; missing with fewer than two values. Not on Amazon Redshift, Databricks, InfluxDB, SQL Server, Snowflake, Trino and Amazon Athena. | As it says |
| `countIf(condition)` | The number of rows where a condition holds. | Never |
| `sumIf(value, condition)` | The sum of a value over the rows where a condition holds. | There are no values |
| `share(condition)` | The share of rows (0 to 1) where a condition holds; missing for a group without rows. | As it says |
| `approxDistinct(value)` | The number of different values present, estimated: it may differ from the exact count by a few percent, and is much faster on large tables. Not on PostgreSQL, MySQL, MariaDB, SQLite and SQL Server. | Never |

## Numbers

| Write | Gives | Missing when |
| --- | --- | --- |
| `a + b` | Add. | A value is |
| `a - b` | The first number minus the second; with one, the number negated. | A value is |
| `a * b` | Multiply. | A value is |
| `a / b` | True division; missing when dividing by zero. | A value is |
| `abs(value)` | The number without its sign. | A value is |
| `round(value, digits?)` | The number rounded to `digits` decimal places (none by default), halves away from zero. | A value is |
| `floor(value)` | The largest whole number not above the number. | A value is |
| `ceil(value)` | The smallest whole number not below the number. | A value is |
| `power(base, exponent)` | A number raised to a power; missing where the result is not a real number. | A value is |
| `sqrt(value)` | The square root; missing for negative numbers. | A value is |
| `log(value)` | The base-10 logarithm; missing for zero and negative numbers. | A value is |
| `exp(value)` | e raised to the number. | A value is |

## Text

| Write | Gives | Missing when |
| --- | --- | --- |
| `contains(text, pattern, caseSensitive: …)` | Whether text contains the given text; false when either is missing. Case does not matter (Unicode simple case folding) unless `caseSensitive` is set. `caseSensitive`, which may be left out: `true` or `false`. | Never |
| `startsWith(text, pattern, caseSensitive: …)` | Whether text starts with the given text; false when either is missing. Case does not matter (Unicode simple case folding) unless `caseSensitive` is set. `caseSensitive`, which may be left out: `true` or `false`. | Never |
| `endsWith(text, pattern, caseSensitive: …)` | Whether text ends with the given text; false when either is missing. Case does not matter (Unicode simple case folding) unless `caseSensitive` is set. `caseSensitive`, which may be left out: `true` or `false`. | Never |
| `concat(values…)` | Joins values as text. A missing value counts as empty text. | Never |
| `lower(text)` | Lowercase. | A value is |
| `upper(text)` | Uppercase. | A value is |
| `trim(text)` | Text without spaces at either end. | A value is |
| `length(text)` | The number of characters in text. | A value is |
| `substring(text, start, length?)` | The characters from `start` (counting from 1), `length` of them or to the end. | A value is |
| `replace(text, find, replacement)` | Text with every occurrence of one piece replaced by another. | A value is |

## Dates and times

| Write | Gives | Missing when |
| --- | --- | --- |
| `timeBucket(time, unit: …)` | The start of the minute, hour, day, week, month, quarter, or year a time is in. Hours and longer are read on the report time zone's clock (both 01:00 hours of a night the clocks go back are one hour); minutes are exact spans. `unit`: `"minute"`, `"hour"`, `"day"`, `"week"`, `"month"`, `"quarter"`, `"year"`. | A value is |
| `timePart(time, part: …)` | A number from a time: its hour, day of the week (1 to 7 from the week start), month… `part`: `"minute-of-hour"`, `"hour-of-day"`, `"day-of-week"`, `"day-of-month"`, `"day-of-year"`, `"week-of-year"`, `"month-of-year"`, `"quarter-of-year"`, `"year"`. | A value is |
| `timeRelative(time, direction: …, amount: …, unit: …, includeCurrent: …)` | Whether a time is in a period relative to now: the whole units of the report time zone's calendar before or after the current one, with the current one or without it. False when the time is missing. `direction`: `"last"`, `"next"`, `"current"`. `amount`: 1 to 10000. `unit`: `"minute"`, `"hour"`, `"day"`, `"week"`, `"month"`, `"quarter"`, `"year"`. `includeCurrent`: `true` or `false`. | Never |
| `timeRange(time, from, to)` | Whether a time is in a half-open range: from the first time (included) to the second (not included). Either end may be missing, leaving it open. A day stands for its first moment in the report time zone. False when the time is missing. | Never |
| `timeDiff(from, to, unit: …)` | The whole units from the first time to the second, negative when the second is earlier: minutes and hours exactly, days and longer on the report time zone's clock. `unit`: `"minute"`, `"hour"`, `"day"`, `"week"`, `"month"`, `"quarter"`, `"year"`. | A value is |
| `timeAdd(time, amount, unit: …)` | A time moved by whole units: minutes and hours exactly, days and longer on the report time zone's clock (a day later is the same time of day); the last day of a month stays in range. `unit`: `"minute"`, `"hour"`, `"day"`, `"week"`, `"month"`, `"quarter"`, `"year"`. | A value is |
| `now()` | The current time. | Never |

## Bins

| Write | Gives | Missing when |
| --- | --- | --- |
| `bin(value, width: …, origin: …, count: …)` | Puts numbers in bins of equal width and gives each bin's lower edge. Given a number of bins, the width is a readable one that makes about as many of the field's range. `width`, which may be left out: more than 0. `origin`, which may be left out: a number. `count`, which may be left out: 1 to 1000. | A value is |

## Comparisons

Each is true or false.

| Write | Gives | Missing when |
| --- | --- | --- |
| `a = b` | Whether two values are equal; false when either is missing. Equal to the missing value means is missing. | Never |
| `a != b` | Whether two values differ; true when either is missing. Not equal to the missing value means is not missing. | Never |
| `a < b` | Whether the first value is less than the second; false when either is missing. | Never |
| `a <= b` | Whether the first value is at most the second; false when either is missing. | Never |
| `a > b` | Whether the first value is more than the second; false when either is missing. | Never |
| `a >= b` | Whether the first value is at least the second; false when either is missing. | Never |
| `between(value, low, high)` | Whether a value lies between two others, both included; false when any is missing. | Never |
| `in(value, values…)` | Whether a value equals one of a list; a missing value matches only the missing value in the list. With an empty list, no row matches. | Never |
| `notIn(value, values…)` | Whether a value equals none of a list; a missing value does, unless the list holds the missing value. With an empty list, every row matches. | Never |
| `isNull(value)` | Whether a value is missing. | Never |
| `notNull(value)` | Whether a value is present. | Never |
| `isEmpty(value)` | Whether text is missing or has no characters. | Never |
| `notEmpty(value)` | Whether text is present and has at least one character. | Never |

## Conditions together

| Write | Gives | Missing when |
| --- | --- | --- |
| `a and b` | Whether every condition holds. | Never |
| `a or b` | Whether any condition holds. | Never |
| `not a` | Whether a condition does not hold: true where it is false or missing. | Never |

## Choosing a value

| Write | Gives | Missing when |
| --- | --- | --- |
| `case(conditionsAndValues…)` | The value after the first condition that holds; the last argument, when there is an odd number, is the value when none does. | As it says |
| `coalesce(values…)` | The first value that is not missing; missing when all are. | All values are |

## Changing a value's type

| Write | Gives | Missing when |
| --- | --- | --- |
| `toNumber(value)` | A number, or text read as a number; missing when the text is not one. Text is read when it is digits with an optional point (or a point and digits), an optional sign before them, an optional exponent of at most three digits after (`e-5`), and spaces, tabs, or line breaks around; a number beyond the range of a double is missing. | A value is |
| `toText(value)` | A value written as text, the way the database writes it. | A value is |
