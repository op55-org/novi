import type { TimePart, TimeUnit } from "@novi/core";
import { formatDay, formatLocal, parseTime } from "@novi/core";
import type {
  CallContext,
  Comparison,
  Compiled,
  Dialect,
  FunctionWriter,
  TimeOps,
  TimeSettings,
} from "../dialect.ts";
import { join, param, raw, type Sql, sql } from "../sql.ts";

/**
 * Time in statements: conversions between kinds of time values, comparisons
 * that leave stored columns alone, and the time functions of the registry,
 * all built on a dialect's few primitives.
 */

/** The conversions and comparisons of times for one statement. */
export function timeOps(dialect: Dialect, settings: TimeSettings): TimeOps {
  const t = dialect.time;
  const report = settings.reportTimeZone;
  const source = settings.sourceTimeZone;

  const toInstant = (value: Compiled): Sql => {
    switch (value.time ?? "instant") {
      case "instant":
        return value.sql;
      case "source-local":
        return t.fromLocal(value.sql, source);
      case "report-local":
        return t.fromLocal(value.sql, report);
      case "date":
        return t.fromLocal(t.dateToLocal(value.sql), report);
    }
  };

  const toReportLocal = (value: Compiled): Sql => {
    switch (value.time ?? "instant") {
      case "instant":
        return t.toLocal(value.sql, report);
      case "report-local":
        return value.sql;
      case "source-local":
        return source === report ? value.sql : t.toLocal(t.fromLocal(value.sql, source), report);
      case "date":
        return t.dateToLocal(value.sql);
    }
  };

  /** A stored column compared with a constant: the constant is converted, the column is not. */
  const compareStored = (
    operator: Comparison,
    stored: NonNullable<Compiled["stored"]>,
    constant: NonNullable<Compiled["literal"]>,
  ): Sql | undefined => {
    if (typeof constant.value !== "string" || constant.as === undefined) return undefined;
    const epoch = parseTime(constant.value, report);
    if (epoch === null) return undefined;
    const column = t.read(stored.column, stored.storage).sql;
    const op = raw(operator);
    switch (stored.storage) {
      case "instant":
        return sql`(${column} ${op} ${param(epoch, "instant")})`;
      case "local":
      case "iso-text":
        return sql`(${column} ${op} ${param(formatLocal(epoch, source), "local")})`;
      case "epoch-seconds":
        return sql`(${stored.column} ${op} ${param(epoch / 1000, Number.isInteger(epoch / 1000) ? "integer" : "number")})`;
      case "epoch-ms":
        return sql`(${stored.column} ${op} ${param(epoch, "integer")})`;
      case "date":
        return compareDate(operator, column, epoch, report);
    }
  };

  const compare = (operator: Comparison, left: Compiled, right: Compiled): Sql => {
    if (left.stored && right.literal) {
      const fast = compareStored(operator, left.stored, right.literal);
      if (fast) return fast;
    }
    if (right.stored && left.literal) {
      const fast = compareStored(FLIPPED[operator], right.stored, left.literal);
      if (fast) return fast;
    }
    const op = raw(operator);
    const same =
      left.time === right.time &&
      (left.time === "date" || left.time === "report-local" || left.time === "source-local");
    if (same) return sql`(${left.sql} ${op} ${right.sql})`;
    if (left.time === undefined || right.time === undefined)
      return sql`(${left.sql} ${op} ${right.sql})`;
    return sql`(${toInstant(left)} ${op} ${toInstant(right)})`;
  };

  return { toInstant, toReportLocal, compare };
}

const FLIPPED: Record<Comparison, Comparison> = {
  "=": "=",
  "<>": "<>",
  "<": ">",
  "<=": ">=",
  ">": "<",
  ">=": "<=",
};

const nextDay = (day: string): string =>
  new Date((parseTime(day, "UTC") as number) + 86_400_000).toISOString().slice(0, 10);

/**
 * A date column compared with an instant. A day stands for its midnight in
 * the report zone, so `day >= instant` holds from the first day whose
 * midnight is not before the instant.
 */
function compareDate(operator: Comparison, column: Sql, epoch: number, zone: string): Sql {
  const day = formatDay(epoch, zone);
  const exact = parseTime(day, zone) === epoch;
  const after = nextDay(day);
  const date = (value: string) => param(value, "date");
  switch (operator) {
    case ">=":
      return sql`(${column} >= ${date(exact ? day : after)})`;
    case "<":
      return sql`(${column} < ${date(exact ? day : after)})`;
    case ">":
      return sql`(${column} >= ${date(after)})`;
    case "<=":
      return sql`(${column} < ${date(after)})`;
    // A day equals an instant only at its midnight. `column <> column` is
    // false for every day and missing for a missing one, like a comparison.
    case "=":
      return exact ? sql`(${column} = ${date(day)})` : sql`(${column} <> ${column})`;
    case "<>":
      return exact ? sql`(${column} <> ${date(day)})` : sql`(${column} = ${column})`;
  }
}

const bool = (value: Sql): Compiled => ({ sql: value, type: "boolean" });

/** The kind of time value a temporal result has, from its type. */
const timeResult = (call: CallContext["call"], local: Sql, date: (local: Sql) => Sql): Compiled =>
  call.type === "date"
    ? { sql: date(local), type: "date", time: "date" }
    : { sql: local, type: "datetime", time: "report-local" };

const weekStart = (context: CallContext): Sql => param(context.settings.weekStart, "integer");

const timeBucket: FunctionWriter = (context) => {
  const [value] = context.args as [Compiled];
  const unit = context.call.options.unit as TimeUnit;
  const local = context.time.toReportLocal(value);
  const truncated = context.dialect.time.truncate(local, unit, weekStart(context));
  return timeResult(context.call, truncated, context.dialect.time.localToDate);
};

const timePart: FunctionWriter = (context) => {
  const [value] = context.args as [Compiled];
  const t = context.dialect.time;
  const local = context.time.toReportLocal(value);
  const part = context.call.options.part as TimePart;
  const integer = (expr: Sql): Compiled => ({ sql: expr, type: "integer" });
  switch (part) {
    case "minute-of-hour":
      return integer(t.part(local, "minute"));
    case "hour-of-day":
      return integer(t.part(local, "hour"));
    case "day-of-month":
      return integer(t.part(local, "day"));
    case "day-of-year":
      return integer(t.part(local, "doy"));
    case "month-of-year":
      return integer(t.part(local, "month"));
    case "quarter-of-year":
      return integer(t.part(local, "quarter"));
    case "year":
      return integer(t.part(local, "year"));
    case "day-of-week":
      // 1 to 7 from the configured week start.
      return integer(sql`(((${t.part(local, "dow")} + 7 - ${weekStart(context)}) % 7) + 1)`);
    case "week-of-year": {
      // Week 1 holds January 1st; weeks start on the configured day.
      const doy = t.part(local, "doy");
      const dow = t.part(local, "dow");
      const offset = sql`((((${dow} - ${doy} + 1 - ${weekStart(context)}) % 7) + 7) % 7)`;
      return integer(
        sql`(${context.dialect.intDivide(sql`(${doy} - 1 + ${offset})`, raw("7"))} + 1)`,
      );
    }
  }
};

/** Whole units from one time to another (see the `time-diff` definition). */
const timeDiff: FunctionWriter = (context) => {
  const [from, to] = context.args as [Compiled, Compiled];
  const unit = context.call.options.unit as TimeUnit;
  const { dialect } = context;
  const t = dialect.time;
  const whole = (expr: Sql): Compiled => ({ sql: dialect.truncate(expr), type: "integer" });
  if (unit === "minute" || unit === "hour") {
    const seconds = sql`(${t.epochSeconds(context.time.toInstant(to), "instant")} - ${t.epochSeconds(context.time.toInstant(from), "instant")})`;
    return whole(sql`(${seconds} / ${raw(unit === "minute" ? "60.0" : "3600.0")})`);
  }
  const a = context.time.toReportLocal(from);
  const b = context.time.toReportLocal(to);
  if (unit === "day" || unit === "week") {
    const seconds = sql`(${t.epochSeconds(b, "local")} - ${t.epochSeconds(a, "local")})`;
    return whole(sql`(${seconds} / ${raw(unit === "day" ? "86400.0" : "604800.0")})`);
  }
  const months = sql`(((${t.part(b, "year")} - ${t.part(a, "year")}) * 12) + (${t.part(b, "month")} - ${t.part(a, "month")}))`;
  const intoMonth = (local: Sql) =>
    sql`(${t.epochSeconds(local, "local")} - ${t.epochSeconds(t.truncate(local, "month", raw("0")), "local")})`;
  const restA = intoMonth(a);
  const restB = intoMonth(b);
  const exact = sql`(CASE WHEN ${months} > 0 AND ${restB} < ${restA} THEN ${months} - 1 WHEN ${months} < 0 AND ${restB} > ${restA} THEN ${months} + 1 ELSE ${months} END)`;
  if (unit === "month") return { sql: exact, type: "integer" };
  return whole(sql`(${exact} / ${raw(unit === "quarter" ? "3.0" : "12.0")})`);
};

/** A time moved by whole units on the report zone's calendar. */
const timeAdd: FunctionWriter = (context) => {
  const [value, amount] = context.args as [Compiled, Compiled];
  const unit = context.call.options.unit as TimeUnit;
  const { dialect } = context;
  const t = dialect.time;
  const count = dialect.toInteger(amount.sql);
  if (unit === "minute" || unit === "hour") {
    const minutes = unit === "hour" ? sql`(${count} * 60)` : count;
    return {
      sql: t.addMinutes(context.time.toInstant(value), minutes),
      type: "datetime",
      time: "instant",
    };
  }
  const scale = unit === "week" ? 7 : unit === "quarter" ? 3 : unit === "year" ? 12 : 1;
  const steps = scale === 1 ? count : sql`(${count} * ${raw(String(scale))})`;
  const step = unit === "day" || unit === "week" ? "day" : "month";
  const local = context.time.toReportLocal(value);
  return timeResult(context.call, t.addLocal(local, steps, step), t.localToDate);
};

/** A time in a half-open range: from (included) up to (not included). */
const timeRange: FunctionWriter = (context) => {
  const [value, from, to] = context.args as [Compiled, Compiled, Compiled];
  const conditions: Sql[] = [];
  if (from.literal?.value !== null) conditions.push(context.time.compare(">=", value, from));
  if (to.literal?.value !== null) conditions.push(context.time.compare("<", value, to));
  if (conditions.length === 0) return bool(sql`(${value.sql} IS NOT NULL)`);
  return bool(sql`(${join(conditions, " AND ")})`);
};

const now: FunctionWriter = (context) => ({
  sql: context.dialect.time.now(),
  type: "datetime",
  time: "instant",
});

const timeRelative: FunctionWriter = (context) =>
  context.unsupported(
    "Relative dates are turned into ranges before a query is compiled (resolveRelativeTimes).",
  );

/** The time functions, written the same way for every dialect on its primitives. */
export const TIME_WRITERS: Record<string, FunctionWriter> = {
  "time-bucket": timeBucket,
  "time-part": timePart,
  "time-diff": timeDiff,
  "time-add": timeAdd,
  "time-range": timeRange,
  "time-relative": timeRelative,
  now,
};
