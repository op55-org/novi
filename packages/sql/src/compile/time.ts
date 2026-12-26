import type { TimePart, TimeUnit, WeekStart } from "@novi/core";
import {
  binEnd,
  binIsRange,
  binStart,
  bucketEdgeIsExact,
  bucketReading,
  exactBin,
  formatDay,
  formatLocal,
  parseTime,
  shiftBucket,
  skippedLabelDistances,
  startOf,
  zoneOffset,
} from "@novi/core";
import type {
  CallContext,
  Comparison,
  Compiled,
  Dialect,
  FunctionWriter,
  ListChoice,
  TimeDialect,
  TimeOps,
  TimeSettings,
} from "../dialect.ts";
import { join, param, raw, type Sql, sql } from "../sql.ts";
import { presence, readable } from "./presence.ts";

/**
 * Time in statements: conversions between kinds of time values, comparisons
 * that leave stored columns alone where their storage allows, and the time
 * functions of the registry, all built on a dialect's few primitives.
 *
 * Comparisons follow the rules of "Time" in docs/architecture.md:
 *
 * - A date and time compared with a date is compared by its day in the
 *   report zone (`created_at = 15 January` holds all that day), and a date
 *   compared with an instant is compared with the instant's day there.
 * - A wall-clock reading a calculation makes is read through its instant
 *   (R2) before anything reads it, and readings are ordered by their
 *   instants, which their own order is not where a zone skips readings.
 * - A bucket (`time-bucket`) compared with a constant is the range of times
 *   the bucket holds, as `startOf` and `shiftBucket` of `@novi/core` give it,
 *   so a filter on a bar selects exactly the rows the bar counts.
 * - A column whose storage is ordered (`TimeDialect.ordered`) compared with
 *   a constant is compared as stored. A wall-clock column near a clock change
 *   keeps that comparison as a coarse range and adds the exact one beside it.
 */

const DAY = 86_400_000;
const HOUR = 3_600_000;

/** A bound of a range of instants (or numbers). */
interface Bound {
  at: number;
  inclusive: boolean;
}

/**
 * What a comparison with a constant asks of a value: nothing matches, the
 * value equals a point, or it lies in a range whose ends may be open.
 */
type Condition =
  | { kind: "none" }
  | { kind: "point"; at: number }
  | { kind: "range"; from?: Bound | undefined; to?: Bound | undefined };

/** The condition `value op constant` puts on the value. */
function conditionOf(operator: Comparison, at: number): Condition {
  switch (operator) {
    case "=":
      return { kind: "point", at };
    case "<":
      return { kind: "range", to: { at, inclusive: false } };
    case "<=":
      return { kind: "range", to: { at, inclusive: true } };
    case ">":
      return { kind: "range", from: { at, inclusive: false } };
    case ">=":
      return { kind: "range", from: { at, inclusive: true } };
  }
}

/** Buckets of numbers or times: where the one holding a value starts, and where the next does. */
interface Buckets {
  start(at: number): number;
  next(start: number): number;
}

/**
 * A condition on bucket values as one on the values put in buckets. A bucket
 * value is the start of its bucket, so `bucket >= a` holds from the first
 * bucket starting at or after `a`, and `bucket = c` only when `c` starts one.
 */
function throughBuckets(condition: Condition, buckets: Buckets): Condition {
  const ceil = (at: number) => {
    const start = buckets.start(at);
    return start === at ? at : buckets.next(start);
  };
  const after = (at: number) => buckets.next(buckets.start(at));
  switch (condition.kind) {
    case "none":
      return condition;
    case "point": {
      const start = buckets.start(condition.at);
      if (start !== condition.at) return { kind: "none" };
      return {
        kind: "range",
        from: { at: start, inclusive: true },
        to: { at: buckets.next(start), inclusive: false },
      };
    }
    case "range": {
      const from = condition.from;
      const to = condition.to;
      const result: Condition = { kind: "range" };
      if (from)
        result.from = { at: from.inclusive ? ceil(from.at) : after(from.at), inclusive: true };
      if (to) result.to = { at: to.inclusive ? after(to.at) : ceil(to.at), inclusive: false };
      if (result.from && result.to && result.from.at >= result.to.at) return { kind: "none" };
      return result;
    }
  }
}

const FALSE = (): Sql => raw("(1 = 0)");
/** A column that holds a value: what a comparison with a constant past its every value holds for. */
const present = (column: Sql): Sql => sql`(${column} IS NOT NULL)`;

/** The conversions and comparisons of times for one statement. */
export function timeOps(dialect: Dialect, settings: TimeSettings): TimeOps {
  const t = dialect.time;
  const report = settings.reportTimeZone;
  const source = settings.sourceTimeZone;
  const weekStart = settings.weekStart as WeekStart;

  /** How far a skipped bucket reading can lie past its change, in the report zone (`skippedLabelDistances`). */
  let distances: readonly number[] | undefined;
  const labelDistances = (): readonly number[] => {
    distances ??= skippedLabelDistances(report, weekStart).filter((d) => d % 60_000 === 0);
    return distances;
  };

  /**
   * The buckets that hold the first instant a dialect's conversions reach
   * (`TimeDialect.zoneRange`) but start before it, one of each unit at most:
   * each one's first reading, the reading its first moment shows, and that
   * moment, as core works them out, since the engine cannot convert one into
   * another there. So such a bucket keeps its first moment wherever it is
   * used (R3), where it would be missing.
   */
  let straddles: { label: string; shown: string; at: number }[] | undefined;
  const straddling = (): readonly { label: string; shown: string; at: number }[] => {
    if (straddles !== undefined) return straddles;
    straddles = [];
    const first = t.zoneRange?.surely[0];
    if (first === undefined || !Number.isFinite(first) || report === "UTC") return straddles;
    const seen = new Set<string>();
    for (const unit of ["hour", "day", "week", "month", "quarter", "year"] as const) {
      const at = startOf(first, unit, report, weekStart);
      const label = bucketReading(first, unit, report, weekStart);
      if (at >= first || seen.has(label)) continue;
      seen.add(label);
      straddles.push({ label, shown: formatLocal(at, report), at });
    }
    return straddles;
  };

  /** `otherwise`, but where `label` is the first reading of a bucket that straddles the range's start (`straddling`), `known` of it. */
  const unlessStraddling = (
    label: Sql,
    known: (bucket: { label: string; shown: string; at: number }) => Sql,
    otherwise: Sql,
  ): Sql => {
    const buckets = straddling();
    if (buckets.length === 0) return otherwise;
    const cases = buckets.map(
      (bucket) => sql`WHEN ${label} = ${param(bucket.label, "local")} THEN ${known(bucket)}`,
    );
    return sql`(CASE ${join(cases, " ")} ELSE ${otherwise} END)`;
  };

  /**
   * The first moment of the bucket whose first reading is `label` (R3): the
   * reading's instant (R2), or where the zone skips the reading part of the
   * way into a change, the change. Read with the offset before the change,
   * a skipped reading is its distance past the change's start; the largest
   * known distance back from it at which the clock reads `label` or later
   * is the change. Zones with no such distance (most) read it by R2 alone.
   */
  const firstMoment = (label: Sql): Sql => {
    if (t.bucketStart !== undefined && report !== "UTC") {
      const start = t.bucketStart.at(label, report);
      return unlessStraddling(label, (bucket) => param(bucket.at, "instant"), start);
    }
    const read = t.fromLocal(label, report);
    const known = report === "UTC" ? [] : labelDistances();
    if (known.length === 0) {
      return unlessStraddling(label, (bucket) => param(bucket.at, "instant"), read);
    }
    const steps = known.map((distance) => {
      const back = t.addMinutes(read, param(-distance / 60_000, "integer"));
      return sql`WHEN ${t.toLocal(back, report)} >= ${label} THEN ${back}`;
    });
    return unlessStraddling(
      label,
      (bucket) => param(bucket.at, "instant"),
      sql`(CASE ${join(steps, " ")} ELSE ${read} END)`,
    );
  };

  const toInstant = (value: Compiled): Sql => {
    switch (value.time ?? "instant") {
      case "instant":
        return value.sql;
      case "source-local":
        return t.fromLocal(value.sql, source);
      case "report-local":
        return value.reading === "ordered"
          ? firstMoment(value.sql)
          : t.fromLocal(value.sql, report);
      case "date":
        return t.fromLocal(t.dateToLocal(value.sql), report);
    }
  };

  /** A reading of the report zone's clock as the reading its instant shows (R2). */
  const shown = (local: Sql): Sql =>
    report === "UTC"
      ? local
      : t.shownLocal !== undefined
        ? t.shownLocal(local, report)
        : t.toLocal(t.fromLocal(local, report), report);

  const toReportLocal = (value: Compiled): Sql => {
    switch (value.time ?? "instant") {
      case "instant":
        return t.toLocal(value.sql, report);
      case "report-local":
        // A computed reading may be one the zone skips (the start of a day
        // whose midnight it skips): read as the instant it stands for (R2),
        // and a bucket's first reading as its first moment (R3).
        if (report === "UTC" || value.reading === "shown") return value.sql;
        if (value.reading !== "ordered") return shown(value.sql);
        return unlessStraddling(
          value.sql,
          (bucket) => param(bucket.shown, "local"),
          t.bucketStart !== undefined
            ? t.bucketStart.shown(value.sql, report)
            : labelDistances().length > 0
              ? t.toLocal(firstMoment(value.sql), report)
              : shown(value.sql),
        );
      case "source-local": {
        // A reading the zone skips becomes the reading it stands for: in the
        // same zone, the reading its instant shows, written the shorter way.
        const through =
          t.betweenZones !== undefined && source !== "UTC" && report !== "UTC"
            ? t.betweenZones(value.sql, source, report)
            : t.toLocal(t.fromLocal(value.sql, source), report);
        if (source !== report) return through;
        if (report === "UTC") return value.sql;
        const direct = shown(value.sql);
        return direct.size <= through.size ? direct : through;
      }
      case "date":
        return t.dateToLocal(value.sql);
    }
  };

  /**
   * Whether readings of this kind are ordered as their instants are: only
   * on a clock that never skips (UTC). Elsewhere a reading the zone skips
   * stands for an instant after readings that come after it (02:30 on the
   * night New York springs forward is 03:30 EDT, after 03:00 EDT).
   */
  const timeOrdered = (value: Compiled): boolean => {
    if (value.reading !== undefined) return true;
    switch (value.time) {
      case "source-local":
        return source === "UTC";
      case "report-local":
        return report === "UTC";
      default:
        return true;
    }
  };

  const sortable = (value: Compiled): Compiled =>
    timeOrdered(value) ? value : { ...value, sql: toInstant(value), time: "instant" };

  /** The instant a date or time constant stands for: a day is its midnight in the report zone. */
  const instantOf = (literal: NonNullable<Compiled["literal"]>): number | null => {
    if (typeof literal.value !== "string") return null;
    if (literal.as !== "date" && literal.as !== "datetime") return null;
    return parseTime(literal.value, report);
  };

  const timeBuckets = (unit: TimeUnit): Buckets => ({
    start: (at) => startOf(at, unit, report, weekStart),
    next: (start) => shiftBucket(start, 1, unit, report, weekStart),
  });

  /**
   * Whether a column of `databaseType` may hold times finer than
   * milliseconds (`TimeDialect.finerThanMilliseconds`). A column whose type
   * is not known may, where the dialect has any that do: comparing it by
   * the millisecond is never wrong, and an equality could miss its rows.
   */
  const finer = (databaseType: string | undefined): boolean => {
    const classify = t.finerThanMilliseconds;
    return classify !== null && (databaseType === undefined || classify(databaseType));
  };

  /**
   * A comparison with the millisecond `at` names, as a column's values are
   * shown, from comparisons of the column with instants: `= at` is the
   * range from `at` to the next millisecond.
   */
  const byMillisecond = (
    operator: Comparison,
    at: number,
    compare: (how: Comparison, instant: number) => Sql,
  ): Sql => {
    switch (operator) {
      case "=":
        return sql`(${compare(">=", at)} AND ${compare("<", at + 1)})`;
      case "<=":
        return compare("<", at + 1);
      case ">":
        return compare(">=", at + 1);
      default:
        return compare(operator, at);
    }
  };

  /**
   * The one stored value of a column equal to an instant, where the column
   * equal to it is that stored value: undefined where the equality is
   * written otherwise (a wall-clock reading near a clock change, a time
   * finer than milliseconds, which equals the millisecond as a range), and
   * `none` where no stored value is equal to it (a day, against an instant
   * that is not its midnight).
   */
  const storedPoint = (
    stored: NonNullable<Compiled["stored"]>,
    at: number,
    databaseType: string | undefined,
  ): ListChoice | "none" | undefined => {
    if (!t.ordered.has(stored.storage)) return undefined;
    if ((stored.storage === "instant" || stored.storage === "local") && finer(databaseType)) {
      return undefined;
    }
    switch (stored.storage) {
      case "instant":
        // In the column's own terms where the dialect has them (`compareStored`).
        if (t.storedInstant !== null) return undefined;
        return databaseType !== undefined && t.instantAs?.(databaseType) === "local"
          ? { value: formatLocal(at, "UTC"), kind: "local" }
          : { value: at, kind: "instant" };
      case "epoch-seconds": {
        const seconds = at / 1000;
        return { value: seconds, kind: Number.isInteger(seconds) ? "integer" : "number" };
      }
      case "epoch-ms":
        return { value: at, kind: "integer" };
      case "date": {
        // A day equals an instant only at its midnight; otherwise no day does.
        const day = formatDay(at, report);
        return parseTime(day, report) === at ? { value: day, kind: "date" } : "none";
      }
      case "local": {
        // In the column's own terms where the dialect has them (`compareLocal`).
        if (t.storedReading !== undefined) return undefined;
        const offset = zoneOffset(at, source);
        const steady = [at - 2 * DAY, at + 2 * DAY].every(
          (when) => zoneOffset(when, source) === offset,
        );
        return steady ? { value: formatLocal(at + offset, "UTC"), kind: "local" } : undefined;
      }
      default:
        return undefined;
    }
  };

  /**
   * A stored column compared with a constant in its own terms: decided
   * outright where the constant lies past what the column can hold.
   */
  const inOwnTerms = (how: Comparison, column: Sql, bound: Sql | "before" | "after"): Sql => {
    if (bound === "before") return how === ">" || how === ">=" ? present(column) : FALSE();
    if (bound === "after") return how === "<" || how === "<=" ? present(column) : FALSE();
    return sql`(${column} ${raw(how)} ${bound})`;
  };

  /** A stored column compared with an instant as it is stored, when its storage allows. */
  const compareStored = (
    operator: Comparison,
    stored: NonNullable<Compiled["stored"]>,
    at: number,
    databaseType: string | undefined,
  ): Sql | undefined => {
    if (!t.ordered.has(stored.storage)) return undefined;
    const column = stored.column;
    if (operator === "=") {
      const point = storedPoint(stored, at, databaseType);
      if (point === "none") return FALSE();
      if (point !== undefined) return sql`(${column} = ${param(point.value, point.kind)})`;
    }
    const op = raw(operator);
    switch (stored.storage) {
      case "instant": {
        const local = databaseType !== undefined && t.instantAs?.(databaseType) === "local";
        // The column compared with an instant, in the column's own terms where the dialect
        // has them (`TimeDialect.storedInstant`): decided outright past what it can hold.
        const compare = (how: Comparison, instant: number): Sql =>
          inOwnTerms(
            how,
            column,
            (local ? undefined : t.storedInstant?.(instant, databaseType)) ??
              (local ? param(formatLocal(instant, "UTC"), "local") : param(instant, "instant")),
          );
        return finer(databaseType) ? byMillisecond(operator, at, compare) : compare(operator, at);
      }
      case "epoch-seconds": {
        const seconds = at / 1000;
        return sql`(${column} ${op} ${param(seconds, Number.isInteger(seconds) ? "integer" : "number")})`;
      }
      case "epoch-ms":
        return sql`(${column} ${op} ${param(at, "integer")})`;
      case "date":
        return compareDate(operator, column, at, report);
      case "local":
        return finer(databaseType)
          ? byMillisecond(operator, at, (how, instant) =>
              compareLocal(how, column, instant, databaseType),
            )
          : compareLocal(operator, column, at, databaseType);
      default:
        return undefined;
    }
  };

  /**
   * A wall-clock column compared with an instant. Away from clock changes a
   * reading compares as its instant does, so the column is compared with
   * the instant's reading. Near one, a reading can stand for an instant out
   * of its order (a skipped reading) or the comparison must know which
   * occurrence a constant is, so the column's range is kept as a coarse
   * filter and the exact comparison is added beside it.
   */
  const compareLocal = (
    operator: Comparison,
    column: Sql,
    at: number,
    databaseType: string | undefined,
  ): Sql => {
    const offsets = [at - 2 * DAY, at, at + 2 * DAY].map((when) => zoneOffset(when, source));
    const low = Math.min(...offsets);
    const high = Math.max(...offsets);
    /** The column compared with a reading, in the column's own terms where the dialect has them. */
    const against = (how: Comparison, reading: number): Sql =>
      inOwnTerms(
        how,
        column,
        t.storedReading?.(reading, databaseType) ?? param(formatLocal(reading, "UTC"), "local"),
      );
    const op = raw(operator);
    if (low === high) return against(operator, at + low);
    // A reading r stands for an instant between r - high and r - low.
    const exact = sql`(${t.fromLocal(column, source)} ${op} ${param(at, "instant")})`;
    let coarse: Sql;
    switch (operator) {
      case ">=":
      case ">":
        coarse = against(operator, at + low);
        break;
      case "<=":
      case "<":
        coarse = against(operator, at + high);
        break;
      case "=":
        coarse = sql`(${against(">=", at + low)} AND ${against("<=", at + high)})`;
        break;
    }
    return sql`(${coarse} AND ${exact})`;
  };

  /**
   * A value compared with an instant: as stored where it can be, and only
   * where the column as read is present (`StoredRead.present`); else
   * converted.
   */
  const compareInstant = (operator: Comparison, value: Compiled, at: number): Sql => {
    if (value.stored) {
      const fast = compareStored(operator, value.stored, at, value.databaseType);
      const present = value.storedRead?.present;
      if (fast) return present === undefined ? fast : sql`(${fast} AND ${present})`;
    }
    if (value.time === "date") return compareDate(operator, value.sql, at, report);
    const compare = (how: Comparison, instant: number): Sql =>
      sql`(${toInstant(value)} ${raw(how)} ${param(instant, "instant")})`;
    // A time read from a question this is built on (or computed) is shown to its millisecond as a column is.
    return finer(value.databaseType) ? byMillisecond(operator, at, compare) : compare(operator, at);
  };

  /** The first and the last day a condition's bounds name; undefined where one is open. */
  const daysOf = (
    condition: Extract<Condition, { kind: "point" | "range" }>,
  ): [from: string | undefined, to: string | undefined] => {
    if (condition.kind === "point") {
      const day = formatDay(condition.at, report);
      return [day, day];
    }
    const { from, to } = condition;
    return [from && formatDay(from.at, report), to && formatDay(to.at, report)];
  };

  /**
   * The test that a value a condition's bounds let through reads
   * (`Compiled.present`), or undefined where each that they do surely
   * does: a typed calendar proves it by a pair of bounds within the years
   * people write. An open bound and a dynamically typed column need the
   * test.
   */
  const presentWithin = (
    condition: Extract<Condition, { kind: "point" | "range" }>,
    value: Compiled,
  ): Sql | undefined => {
    const written = (day: string | undefined) =>
      day !== undefined && /^\d{4}-/.test(day) && day >= "0001";
    return t.readableWithinCalendar && daysOf(condition).every(written)
      ? undefined
      : presence(value);
  };

  /**
   * A condition on a stored column compared as stored, with the check that
   * it is present (`StoredRead.present`) once for the whole range, or not
   * at all where the range holds only days that are (`presentBetween`) or
   * is one day, and the test that it reads where the range needs it.
   * Undefined where the column is not compared as stored.
   */
  const storedCondition = (condition: Condition, value: Compiled): Sql | undefined => {
    const read = value.storedRead;
    if (
      value.stored === undefined ||
      (!read?.present && !presence(value)) ||
      condition.kind === "none"
    ) {
      return undefined;
    }
    const compare = (operator: Comparison, at: number) =>
      compareStored(
        operator,
        value.stored as NonNullable<Compiled["stored"]>,
        at,
        value.databaseType,
      );
    const parts: Sql[] = [];
    if (condition.kind === "point") {
      const part = compare("=", condition.at);
      if (part === undefined) return undefined;
      parts.push(part);
    } else {
      for (const [bound, operator] of [
        [condition.from, condition.from?.inclusive ? ">=" : ">"],
        [condition.to, condition.to?.inclusive ? "<=" : "<"],
      ] as const) {
        if (bound === undefined) continue;
        const part = compare(operator, bound.at);
        if (part === undefined) return undefined;
        parts.push(part);
      }
    }
    const dates = value.stored.storage === "date";
    if (read?.present && !(dates && read.presentBetween?.(...daysOf(condition)))) {
      parts.push(read.present);
    }
    const reads = presentWithin(condition, value);
    if (reads !== undefined) parts.push(reads);
    return parts.length === 1 ? (parts[0] as Sql) : sql`(${join(parts, " AND ")})`;
  };

  /** A condition on a value, as SQL. */
  const conditionSql = (
    condition: Condition,
    value: Compiled,
    compareAt: (operator: Comparison, value: Compiled, at: number) => Sql,
  ): Sql => {
    if (compareAt === compareInstant) {
      const stored = storedCondition(condition, value);
      if (stored !== undefined) return stored;
    }
    if (condition.kind === "none") return FALSE();
    const parts: Sql[] = [];
    if (condition.kind === "point") parts.push(compareAt("=", value, condition.at));
    else {
      const { from, to } = condition;
      if (from) parts.push(compareAt(from.inclusive ? ">=" : ">", value, from.at));
      if (to) parts.push(compareAt(to.inclusive ? "<=" : "<", value, to.at));
      if (parts.length === 0) parts.push(sql`(${value.sql} IS NOT NULL)`);
    }
    const reads = presentWithin(condition, value);
    if (reads !== undefined) parts.push(reads);
    return parts.length === 1 ? (parts[0] as Sql) : sql`(${join(parts, " AND ")})`;
  };

  /** A time compared with a date or time constant. */
  const compareConstant = (operator: Comparison, value: Compiled, constant: Compiled): Sql => {
    const condition = constantCondition(operator, value, constant);
    if (condition === undefined) return FALSE();
    // A date and time against a day is its day in the report zone against it (R4).
    const byDay = constant.literal?.as === "date" && value.time !== "date" && value.type !== "date";
    return conditionOn(condition, value, byDay);
  };

  /**
   * `written`, a condition on `value` that stands for one on its bucket or
   * day in the report zone, kept to the instants the engine reads in a zone
   * (`TimeDialect.zoneRange`), so it holds exactly where the bucket is
   * shown: as bounds on the stored column where its storage has them, else
   * as the reading itself being present. Nothing is added where the
   * condition's instants all lie in the span every server converts, or no
   * zone but UTC reads the value.
   */
  const inZoneRange = (written: Sql, condition: Condition, value: Compiled): Sql => {
    const range = t.zoneRange;
    const zoned = report !== "UTC" || (value.time === "source-local" && source !== "UTC");
    if (range === null || !zoned || condition.kind === "none" || value.time === "date") {
      return written;
    }
    const [first, last] = range.surely;
    // The condition's first and last instants, either open.
    const lowest =
      condition.kind === "point"
        ? condition.at
        : condition.from === undefined
          ? Number.NEGATIVE_INFINITY
          : condition.from.at + (condition.from.inclusive ? 0 : 1);
    const highest =
      condition.kind === "point"
        ? condition.at
        : condition.to === undefined
          ? Number.POSITIVE_INFINITY
          : condition.to.at - (condition.to.inclusive ? 0 : 1);
    if (lowest >= first && highest <= last) return written;
    if (range.exact === true && (highest < first || lowest > last)) return FALSE();
    const bounds = storedBounds(value, range);
    const kept = bounds ?? sql`(${toReportLocal(value)} IS NOT NULL)`;
    return sql`(${written} AND ${kept})`;
  };

  /** The range a zone converts (`TimeDialect.zoneRange`) on a stored column, or undefined for a storage without one. */
  const storedBounds = (
    value: Compiled,
    range: NonNullable<TimeDialect["zoneRange"]>,
  ): Sql | undefined => {
    const { from, to } = range;
    const stored = value.stored;
    if (stored === undefined) return undefined;
    const column = stored.column;
    const within = (low: Sql, high: Sql) => sql`((${column} >= ${low}) AND (${column} < ${high}))`;
    const seconds = (instant: Sql) => t.epochSeconds(instant, "instant");
    switch (stored.storage) {
      case "instant":
        return within(from, to);
      case "local": {
        if (source === "UTC") return within(from, to);
        const readings = range.readings(source);
        return within(readings.from, readings.to);
      }
      case "epoch-seconds":
        return within(seconds(from), seconds(to));
      case "epoch-ms":
        return within(sql`(${seconds(from)} * 1000)`, sql`(${seconds(to)} * 1000)`);
      default:
        return undefined;
    }
  };

  /** The condition `value op constant` puts on the value, or undefined where the constant names no time. */
  const constantCondition = (
    operator: Comparison,
    value: Compiled,
    constant: Compiled,
  ): Condition | undefined => {
    const literal = constant.literal as NonNullable<Compiled["literal"]>;
    let at = instantOf(literal);
    if (at === null) return undefined;
    // A date compared with an instant is compared with the instant's day (R4).
    if (value.time === "date" && literal.as === "datetime")
      at = startOf(at, "day", report, weekStart);
    let condition: Condition;
    if (literal.as === "date" && value.time !== "date" && value.type !== "date") {
      // By the day: from its first moment to the next day's.
      const next = shiftBucket(at, 1, "day", report, weekStart);
      const day: Record<Comparison, Condition> = {
        "=": { kind: "range", from: { at, inclusive: true }, to: { at: next, inclusive: false } },
        "<": { kind: "range", to: { at, inclusive: false } },
        "<=": { kind: "range", to: { at: next, inclusive: false } },
        ">": { kind: "range", from: { at: next, inclusive: true } },
        ">=": { kind: "range", from: { at, inclusive: true } },
      };
      condition = day[operator];
    } else condition = conditionOf(operator, at);
    return condition;
  };

  /**
   * A condition on a time as SQL: through the buckets it was made from,
   * where it can be. `byDay`: the condition is one on the time's day.
   */
  const conditionOn = (given: Condition, value: Compiled, byDay = false): Sql => {
    let condition = given;
    let subject = value;
    let zoned = byDay;
    while (subject.bucket) {
      const { unit, of } = subject.bucket;
      const through = throughBuckets(condition, timeBuckets(unit));
      // A condition on buckets is one on the times in them where each bound
      // is an edge no change of the clock sends readings back across; and a
      // bucket a step before made is compared where it was made, if at all.
      if (of !== undefined && boundsExact(through, unit)) {
        condition = through;
        subject = of;
        zoned = zoned || unit !== "minute";
        continue;
      }
      // The labels hold the condition exactly, but no range of the stored
      // column does: a range that surely holds every time in the buckets is
      // written beside them, so what the engine reads by that column (an
      // index, a partition, a sort key, InfluxDB's files) is narrowed by it.
      // The range tests that the time reads, where it needs to.
      const cover = of !== undefined && readsStored(of) ? coveringRange(through) : undefined;
      if (of === undefined || cover === undefined) return labelCondition(through, subject, unit);
      const labels = labelCondition(through, { ...subject, present: undefined }, unit);
      return sql`(${labels} AND ${conditionOn(cover, of, true)})`;
    }
    const written = conditionSql(condition, subject, compareInstant);
    return zoned ? inZoneRange(written, condition, subject) : written;
  };

  /** Whether a value is a stored column, or buckets made from one: what a range of the column narrows. */
  const readsStored = (value: Compiled): boolean => {
    let subject = value;
    while (subject.bucket?.of !== undefined) subject = subject.bucket.of;
    return subject.stored !== undefined;
  };

  /**
   * A range of times that surely holds every time in the buckets a
   * condition on buckets holds for (one whose bounds are buckets' starts):
   * each bound moved out by as far as the report zone's clock moves within
   * two days of it, the most a change can send a reading back across a
   * bucket's edge. Undefined where the condition holds for no time.
   */
  const coveringRange = (condition: Condition): Condition | undefined => {
    const reach = (at: number): number => {
      let low = Number.POSITIVE_INFINITY;
      let high = Number.NEGATIVE_INFINITY;
      for (let hour = -48; hour <= 48; hour++) {
        const offset = zoneOffset(at + hour * HOUR, report);
        low = Math.min(low, offset);
        high = Math.max(high, offset);
      }
      return high - low;
    };
    switch (condition.kind) {
      case "none":
        return undefined;
      case "point":
        return {
          kind: "range",
          from: { at: condition.at - reach(condition.at), inclusive: true },
          to: { at: condition.at + reach(condition.at), inclusive: true },
        };
      case "range": {
        const { from, to } = condition;
        return {
          kind: "range",
          from: from === undefined ? undefined : { ...from, at: from.at - reach(from.at) },
          to: to === undefined ? undefined : { ...to, at: to.at + reach(to.at) },
        };
      }
    }
  };

  /** Whether every bound of a condition on times through buckets is an exact edge (`bucketEdgeIsExact`). */
  const boundsExact = (condition: Condition, unit: TimeUnit): boolean => {
    if (condition.kind !== "range") return true;
    return [condition.from, condition.to].every(
      (bound) => bound === undefined || bucketEdgeIsExact(bound.at, unit, report),
    );
  };

  /**
   * A condition on buckets, written on the buckets themselves: each bound,
   * a bucket's start, as the bucket's first reading, which is what the
   * grouping truncated to and compares in the buckets' order. Exact for any
   * bucket, and not a range of the stored column.
   */
  const labelCondition = (condition: Condition, bucket: Compiled, unit: TimeUnit): Sql => {
    const label = (at: number): Sql => {
      const reading = bucketReading(at, unit, report, weekStart);
      return bucket.time === "date"
        ? param(reading.slice(0, 10), "date")
        : bucket.time === "instant"
          ? param(at, "instant")
          : param(reading, "local");
    };
    const compareLabel = (operator: Comparison, _value: Compiled, at: number): Sql =>
      sql`(${bucket.sql} ${raw(operator)} ${label(at)})`;
    return conditionSql(condition, bucket, compareLabel);
  };

  const between = (value: Compiled, from: Compiled, to: Compiled): Sql => {
    const low = constantCondition(">=", value, from);
    const high = constantCondition("<", value, to);
    if (low === undefined || high === undefined) return FALSE();
    if (low.kind === "none" || high.kind === "none") return FALSE();
    // `>=` gives a range from its constant on, `<` one up to its constant.
    if (
      low.kind !== "range" ||
      high.kind !== "range" ||
      low.to !== undefined ||
      high.from !== undefined
    ) {
      return sql`(${conditionOn(low, value)} AND ${conditionOn(high, value)})`;
    }
    if (low.from !== undefined && high.to !== undefined && low.from.at >= high.to.at)
      return FALSE();
    return conditionOn({ kind: "range", from: low.from, to: high.to }, value);
  };

  const isTimeConstant = (value: Compiled): boolean =>
    value.literal !== undefined &&
    typeof value.literal.value === "string" &&
    (value.literal.as === "date" || value.literal.as === "datetime");

  const compare = (operator: Comparison, left: Compiled, right: Compiled): Sql => {
    if (isTimeConstant(right) && !isTimeConstant(left)) {
      return compareConstant(operator, left, right);
    }
    if (isTimeConstant(left) && !isTimeConstant(right)) {
      return compareConstant(FLIPPED[operator], right, left);
    }
    const compared = compareTimes(operator, left, right);
    const reads = [presence(left), presence(right)].filter((test) => test !== undefined);
    return reads.length === 0 ? compared : sql`(${join([compared, ...reads], " AND ")})`;
  };

  /** Two times compared as they are kept, neither a constant the other is compared with. */
  const compareTimes = (operator: Comparison, left: Compiled, right: Compiled): Sql => {
    const op = raw(operator);
    const leftDate = left.time === "date";
    const rightDate = right.time === "date";
    if (leftDate !== rightDate) {
      // A date and time against a date: its day in the report zone against the date.
      const day = (value: Compiled) =>
        value.time === "date" ? value.sql : t.localToDate(toReportLocal(value));
      return sql`(${day(left)} ${op} ${day(right)})`;
    }
    // Readings of one kind compare as they read where that is their instants'
    // order: a bucket's first reading against another's, not against a
    // reading shown, which its first moment may show later (R3).
    const same =
      left.time === right.time &&
      (left.time === "date" ||
        ((left.time === "report-local" || left.time === "source-local") &&
          timeOrdered(left) &&
          timeOrdered(right) &&
          (report === "UTC" || left.reading === right.reading)));
    if (same) return sql`(${left.sql} ${op} ${right.sql})`;
    if (left.time === undefined || right.time === undefined)
      return sql`(${left.sql} ${op} ${right.sql})`;
    return sql`(${toInstant(left)} ${op} ${toInstant(right)})`;
  };

  const storedEqual = (value: Compiled, constant: Compiled): ListChoice | "none" | undefined => {
    if (
      value.stored === undefined ||
      value.bucket !== undefined ||
      value.storedRead?.present !== undefined ||
      !isTimeConstant(constant)
    ) {
      return undefined;
    }
    // As `compare` writes it: a point in time is compared as stored (`compareStored`).
    const condition = constantCondition("=", value, constant);
    if (condition === undefined || condition.kind === "none") return "none";
    if (condition.kind !== "point") return undefined;
    return storedPoint(value.stored, condition.at, value.databaseType);
  };

  const moveInstant = (value: Compiled, amount: Sql, unit: "day" | "month"): Sql | undefined =>
    t.moveInstant?.(toInstant(value), amount, unit, report);

  return { toInstant, toReportLocal, shown, compare, between, sortable, storedEqual, moveInstant };
}

/**
 * Numbers put in bins compared with a constant, as a range of the numbers
 * (`bin`) between edges of `@novi/core`'s bins, the edges the grouping
 * compares with: exact edges as decimal text for bins found exactly, double
 * edges for bins found in doubles. Undefined where a range would not select
 * exactly the bins' rows, so the computed bin is compared instead: an edge
 * the column's type cannot hold (past a 64-bit whole number, or 38 digits),
 * or doubles where the edges round together (`binIsRange`).
 */
export function compareBinned(
  operator: Comparison,
  value: Compiled,
  constant: number | string,
): Sql | undefined {
  const binned = value.binned;
  if (!binned) return undefined;
  // Exact digits compare with bins of doubles only where a double holds them.
  const at = typeof constant === "number" ? constant : Number(constant);
  if (!binned.exact && typeof constant === "string" && compareDecimal(String(at), constant) !== 0) {
    return undefined;
  }
  // Bins of a whole number or decimal found in doubles (a width that is not
  // whole) have double edges the column's type does not hold.
  if (!binned.exact && binned.of.type !== "float") return undefined;
  const condition = binned.exact
    ? exactCondition(operator, constant, binned, binned.of.type === "integer")
    : doubleCondition(operator, at, binned);
  if (condition === undefined) return undefined;
  // The column as stored where it is read through an expression (`StoredRead`).
  const compareNumber = (op: Comparison, bound: Sql) =>
    binned.of.storedRead?.compare?.(op, { sql: bound, type: binned.of.type }) ??
    sql`(${binned.of.sql} ${raw(op)} ${bound})`;
  switch (condition.kind) {
    case "none":
      return FALSE();
    case "range": {
      const parts: Sql[] = [];
      if (condition.from !== undefined) parts.push(compareNumber(">=", condition.from));
      if (condition.to !== undefined) parts.push(compareNumber("<", condition.to));
      if (parts.length === 0) return sql`(${binned.of.sql} IS NOT NULL)`;
      return parts.length === 1 ? (parts[0] as Sql) : sql`(${join(parts, " AND ")})`;
    }
  }
}

/** A condition on numbers in bins as a range of the numbers, with each bound bound as the dialect holds it. */
type BinCondition =
  | { kind: "none" }
  | { kind: "range"; from?: Sql | undefined; to?: Sql | undefined };

/** `bin op at` for bins found in doubles; undefined where a bound is not an edge that holds exactly. */
function doubleCondition(
  operator: Comparison,
  at: number,
  binning: { width: number; origin: number },
): BinCondition | undefined {
  // Where bins are not ranges, which bin a number names says nothing of the
  // bins beside it (a name need not be its own bin's start): compare the bin.
  if (!binIsRange(binStart(at, binning), binning)) return undefined;
  const buckets: Buckets = {
    start: (number) => binStart(number, binning),
    next: (start) => binEnd(start, binning),
  };
  const condition = throughBuckets(conditionOf(operator, at), buckets);
  if (condition.kind === "none") return condition;
  if (condition.kind === "point") return undefined;
  // A bound is the start of a bin that is a range, or the end of one.
  const exact = (bound: number) => {
    if (binIsRange(bound, binning)) return true;
    const before = binStart(nextDown(bound), binning);
    return binIsRange(before, binning) && binEnd(before, binning) === bound;
  };
  const bounds = [condition.from, condition.to].filter((bound) => bound !== undefined);
  if (!bounds.every((bound) => exact(bound.at))) return undefined;
  return {
    kind: "range",
    from: condition.from === undefined ? undefined : param(condition.from.at, "number"),
    to: condition.to === undefined ? undefined : param(condition.to.at, "number"),
  };
}

/** The double just below `value`. */
function nextDown(value: number): number {
  if (value === 0) return -Number.MIN_VALUE;
  const view = new DataView(new ArrayBuffer(8));
  view.setFloat64(0, value);
  view.setBigInt64(0, view.getBigInt64(0) + (value > 0 ? -1n : 1n));
  return view.getFloat64(0);
}

const INT64_LOW = -(2n ** 63n);
const INT64_HIGH = 2n ** 63n - 1n;

/**
 * `bin op at` for bins found exactly, with edges in exact arithmetic
 * (`exactBin`); undefined where an edge is past what the column's type
 * holds: a 64-bit whole number for whole numbers, 38 digits for decimals.
 */
function exactCondition(
  operator: Comparison,
  at: number | string,
  binning: { width: number; origin: number },
  whole: boolean,
): BinCondition | undefined {
  const bin = exactBin(at, binning);
  if (bin === null) return undefined;
  const isStart = compareDecimal(bin.start, String(at)) === 0;
  const holds = (text: string) => {
    const digits = text
      .replace(/^-/, "")
      .replace(".", "")
      .replace(/^0+(?=\d)/, "");
    if (!whole) return digits.length <= 38;
    if (text.includes(".") && !/\.0*$/.test(text)) return true;
    const value = BigInt(text.replace(/\.0*$/, ""));
    return value >= INT64_LOW && value <= INT64_HIGH;
  };
  const bound = (text: string): Sql | undefined => {
    if (!holds(text)) return undefined;
    const number = Number(text);
    return Number.isSafeInteger(number) && String(number) === text.replace(/\.0*$/, "")
      ? param(number, "integer")
      : param(text, "exact");
  };
  const range = (from: string | undefined, to: string | undefined): BinCondition | undefined => {
    const low = from === undefined ? undefined : bound(from);
    const high = to === undefined ? undefined : bound(to);
    if ((from !== undefined && low === undefined) || (to !== undefined && high === undefined)) {
      return undefined;
    }
    return { kind: "range", from: low, to: high };
  };
  // The first bin at or after `at`, and the first after it.
  const ceil = isStart ? bin.start : bin.end;
  switch (operator) {
    case "=":
      return isStart ? range(bin.start, bin.end) : { kind: "none" };
    case ">=":
      return range(ceil, undefined);
    case ">":
      return range(bin.end, undefined);
    case "<=":
      return range(undefined, bin.end);
    case "<":
      return range(undefined, ceil);
  }
}

/** The sign of `a - b` for two decimals as text. */
function compareDecimal(a: string, b: string): number {
  const parse = (text: string) => {
    const match = /^(-?)(\d*)(?:\.(\d*))?(?:e([+-]?\d+))?$/i.exec(text.trim());
    if (match === null) return null;
    const [, sign = "", whole = "", fraction = "", power = "0"] = match;
    return {
      units: BigInt(`${sign}${whole}${fraction}` || "0"),
      scale: fraction.length - Number(power),
    };
  };
  const x = parse(a);
  const y = parse(b);
  if (x === null || y === null) return Number.NaN;
  const scale = Math.max(x.scale, y.scale, 0);
  const at = (value: { units: bigint; scale: number }) =>
    scale - value.scale >= 0
      ? value.units * 10n ** BigInt(scale - value.scale)
      : value.units / 10n ** BigInt(value.scale - scale);
  const difference = at(x) - at(y);
  return difference === 0n ? 0 : difference > 0n ? 1 : -1;
}

const FLIPPED: Record<Comparison, Comparison> = {
  "=": "=",
  "<": ">",
  "<=": ">=",
  ">": "<",
  ">=": "<=",
};

const nextDay = (day: string): string => {
  const date = new Date(0);
  const [year, month, dayOfMonth] = day.split("-").map(Number) as [number, number, number];
  date.setUTCFullYear(year, month - 1, dayOfMonth + 1);
  return date.toISOString().slice(0, 10);
};

/**
 * A date compared with an instant. A day stands for its midnight in the
 * report zone, so `day >= instant` holds from the first day whose midnight
 * is not before the instant.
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
    // A day equals an instant only at its midnight; otherwise no day does.
    case "=":
      return exact ? sql`(${column} = ${date(day)})` : FALSE();
  }
}

/** The kind of time value a temporal result has, from its type. */
const timeResult = (call: CallContext["call"], local: Sql, date: (local: Sql) => Sql): Compiled =>
  call.type === "date"
    ? { sql: date(local), type: "date", time: "date" }
    : { sql: local, type: "datetime", time: "report-local" };

const weekStartParam = (context: CallContext): Sql => param(context.settings.weekStart, "integer");

/**
 * The start of the bucket a time is in. Hours and longer are clock buckets
 * in the report zone; minutes are exact spans, truncated on the instant.
 */
const timeBucket: FunctionWriter = (context) => {
  const [value] = context.args as [Compiled];
  const unit = context.call.options.unit as TimeUnit;
  const t = context.dialect.time;
  const bucket = { unit, of: value };
  if (unit === "minute" && value.time !== "date") {
    const utc = t.toLocal(context.time.toInstant(value), "UTC");
    return {
      sql: t.fromLocal(t.truncate(utc, "minute", raw("0")), "UTC"),
      type: "datetime",
      time: "instant",
      bucket,
      present: value.present,
    };
  }
  // A date's day is the date as it is read: grouped as stored, so an index
  // or a sort key on the column still serves it.
  if (unit === "day" && value.time === "date" && context.call.type === "date") {
    return { ...value, type: "date", bucket, reading: "ordered" };
  }
  const local = context.time.toReportLocal(value);
  const truncated = t.truncate(local, unit, weekStartParam(context));
  return {
    ...timeResult(context.call, truncated, t.localToDate),
    bucket,
    reading: "ordered",
    present: value.present,
  };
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
      return integer(sql`(((${t.part(local, "dow")} + 7 - ${weekStartParam(context)}) % 7) + 1)`);
    case "week-of-year": {
      // Week 1 holds January 1st; weeks start on the configured day.
      const doy = t.part(local, "doy");
      const dow = t.part(local, "dow");
      const offset = sql`((((${dow} - ${doy} + 1 - ${weekStartParam(context)}) % 7) + 7) % 7)`;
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

/**
 * A time moved by whole units, as `addUnits` of `@novi/core` moves it:
 * minutes and hours are spans of the instant; days and longer move the
 * reading on the report zone's clock, which is then read as the instant it
 * stands for (R2), so a reading the move lands on that the zone skips is
 * never kept as a time. Where the dialect shows a reading as the zone
 * does in one step (`shownLocal`), the result is that reading; elsewhere
 * a reading shown is the instant read back, and the result is the instant:
 * a later move, an aggregate, or a comparison takes it as it is, and it is
 * read on the report zone's clock once, where it is shown. A date moved by
 * days or longer stays a date.
 */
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
  if (context.call.type !== "date") {
    const inOneCall = context.time.moveInstant(value, steps, step);
    if (inOneCall !== undefined) return { sql: inOneCall, type: "datetime", time: "instant" };
  }
  const moved = t.addLocal(context.time.toReportLocal(value), steps, step);
  if (context.call.type === "date")
    return { sql: t.localToDate(moved), type: "date", time: "date" };
  // Where the engine shows a reading as the zone does in one step
  // (`shownLocal`), the reading is kept: it takes fewer conversions, and
  // repeats the moved reading fewer times, than reading it as an instant.
  if (t.shownLocal !== undefined) {
    return {
      sql: context.time.shown(moved),
      type: "datetime",
      time: "report-local",
      reading: "shown",
    };
  }
  return { sql: context.time.toInstant(asReading(moved)), type: "datetime", time: "instant" };
};

/** A reading of the report zone's clock Novi computed, as a value. */
const asReading = (local: Sql): Compiled => ({
  sql: local,
  type: "datetime",
  time: "report-local",
});

/** A time in a half-open range: from (included) up to (not included). */
const timeRange: FunctionWriter = (context) => {
  const [value, from, to] = context.args as [Compiled, Compiled, Compiled];
  const constant = (end: Compiled) =>
    typeof end.literal?.value === "string" &&
    (end.literal.as === "date" || end.literal.as === "datetime");
  if (constant(from) && constant(to) && value.literal === undefined) {
    return { sql: context.time.between(value, from, to), type: "boolean", condition: true };
  }
  const conditions: Sql[] = [];
  if (from.literal?.value !== null) conditions.push(context.time.compare(">=", value, from));
  if (to.literal?.value !== null) conditions.push(context.time.compare("<", value, to));
  if (conditions.length === 0) {
    return {
      sql: sql`(${readable(value).sql} IS NOT NULL)`,
      type: "boolean",
      condition: true,
    };
  }
  return { sql: sql`(${join(conditions, " AND ")})`, type: "boolean", condition: true };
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

/** `AS_INSTANT` of `share.ts`: a stored time as the instant it stands for. */
export const asInstant: FunctionWriter = (context) => {
  const [value] = context.args as [Compiled];
  return { sql: context.time.toInstant(value), type: "datetime", time: "instant" };
};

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
