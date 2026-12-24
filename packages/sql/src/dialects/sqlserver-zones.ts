import { CLOCK_CHANGES_SPAN, clockChanges, zoneOffset } from "@novi/core";
import { join, once, raw, type Sql, sql, tableParam } from "../sql.ts";

/**
 * Time zones on SQL Server. Its own `AT TIME ZONE` reads Windows' zones by
 * names of their own, with rules that come from the server's operating
 * system, are "subject to occasional change", and leave out most of what a
 * zone's clock did before its present rules. A bucket would then start
 * where the server says and not where Novi's axis, filters, and other
 * engines do. So the dialect asks SQL Server for no zone: it works a zone's
 * offsets out from the zone database of the Node that runs Novi
 * (`clockChanges`), and writes them into the statement as a function of
 * time that changes in steps.
 *
 * Four functions are needed, each a number of seconds to add to a
 * `datetime2` (`Steps`):
 *
 * | Of | Gives |
 * | --- | --- |
 * | an instant (its UTC reading) | the zone's offset at it |
 * | a reading of the zone's clock | the offset it is read with: one shown twice as its first occurrence, one skipped with the offset before the change |
 * | a reading of the zone's clock | how far a skipped reading moves to be one the clock shows; 0 for any other |
 * | a reading of the zone's clock | how far another zone's clock is from it at the instant it stands for |
 *
 * A zone that changed its clock a few times is written as a `CASE` over the
 * changes. One that changes them every year has hundreds, so they are
 * written as digits, a fixed number for each year, bound as text of at
 * most `TABLE_LIMIT` characters: the statement picks a year's digits out by
 * the year, and compares with the changes of that year alone.
 *
 * Times from 2100-01-01 UTC on read as missing in every zone but UTC
 * (`ZONES_END`): the table ends there. A time in the first two days of year
 * 1 is read as if on UTC, since a reading before it is one `datetime2`
 * does not hold.
 */

const DAY = 86_400_000;

/** The first instant no zone but UTC is read at, in epoch milliseconds. */
export const ZONES_END = CLOCK_CHANGES_SPAN[1];

/** The time seconds are counted from in a table, and the constant that says so. */
const TABLE_EPOCH = CLOCK_CHANGES_SPAN[0];
const EPOCH_TEXT = "'18000101'";

/** The most characters a table has: what a `varchar` holds without becoming a large object. */
const TABLE_LIMIT = 8_000;

/** A zone written as a `CASE` over its changes, rather than a table, has at most this many. */
const FEW = 6;

/** A number of seconds that depends on a time: `first` before the first step, then each step's from its time on. */
export interface Steps {
  first: number;
  /** In order. `at` is a time as epoch milliseconds, a reading read as if on UTC. */
  steps: readonly { at: number; seconds: number }[];
  /** From here on, the value is missing. */
  end: number;
}

/** The offset of `zone` at each instant. */
export function offsetsAt(zone: string): Steps {
  return {
    first: zoneOffset(TABLE_EPOCH, zone) / 1000,
    steps: clockChanges(zone).map(({ at, after }) => ({ at, seconds: after / 1000 })),
    end: ZONES_END,
  };
}

/** The end of the readings a zone is read by: what its clock shows at `ZONES_END`. */
export const readingsEnd = (zone: string): number => ZONES_END + zoneOffset(ZONES_END, zone);

/**
 * The offset each reading of `zone`'s clock is read with. A change at `T`
 * from `before` to `after` takes effect on the readings from `T + before`
 * or `T + after`, whichever is later: up to there a reading shown twice is
 * its first occurrence, and one skipped has the offset before the change.
 */
export function offsetsRead(zone: string): Steps {
  return {
    first: zoneOffset(TABLE_EPOCH, zone) / 1000,
    steps: clockChanges(zone).map(({ at, before, after }) => ({
      at: at + Math.max(before, after),
      seconds: after / 1000,
    })),
    end: readingsEnd(zone),
  };
}

/** How far each reading of `zone`'s clock moves to be one it shows: a skipped one past the change. */
export function skippedBy(zone: string): Steps {
  const steps: { at: number; seconds: number }[] = [];
  for (const { at, before, after } of clockChanges(zone)) {
    if (after <= before) continue;
    steps.push({ at: at + before, seconds: (after - before) / 1000 });
    steps.push({ at: at + after, seconds: 0 });
  }
  return { first: 0, steps, end: readingsEnd(zone) };
}

/**
 * How far the clock of `to` is from a reading of `from`'s clock, at the
 * instant that reading stands for: a skipped reading moves past the change
 * and to the other zone in one step.
 */
export function shiftsBetween(from: string, to: string): Steps {
  const read = offsetsRead(from);
  const shown = offsetsAt(to);
  const steps: { at: number; seconds: number }[] = [];
  // Each run of readings read with one offset is a run of instants.
  const runs = [{ at: Number.NEGATIVE_INFINITY, seconds: read.first }, ...read.steps];
  runs.forEach((run, index) => {
    const start = run.at - run.seconds * 1000;
    const end = (runs[index + 1]?.at ?? Number.POSITIVE_INFINITY) - run.seconds * 1000;
    const before = shown.steps.filter((step) => step.at <= start).at(-1);
    if (index > 0) {
      steps.push({ at: run.at, seconds: (before?.seconds ?? shown.first) - run.seconds });
    }
    for (const step of shown.steps) {
      if (step.at <= start || step.at >= end) continue;
      steps.push({ at: step.at + run.seconds * 1000, seconds: step.seconds - run.seconds });
    }
  });
  const first = shown.first - read.first;
  return {
    first,
    steps: steps.filter((step, index) => step.seconds !== (steps[index - 1]?.seconds ?? first)),
    end: read.end,
  };
}

/**
 * A run of years whose steps are written the same way: `most` steps for
 * each year, as `digits`; or, with none, the one value they all have.
 */
interface Run {
  from: number;
  most: number;
  digits: string;
  seconds: number;
}

/** Steps as digits, and how a statement reads them. */
export interface StepTable {
  /** What is subtracted from every number of seconds in the table, so none is negative. */
  bias: number;
  runs: readonly Run[];
}

/** Digits of a number of seconds (less the bias), and of a step's time, in a table. */
const SECONDS_DIGITS = 6;
const AT_DIGITS = 10;
const STEP_DIGITS = AT_DIGITS + SECONDS_DIGITS;
/** Digits of a year whose steps are at most `most`: the value it starts with, then each step's time and value. */
const yearDigits = (most: number): number => SECONDS_DIGITS + most * STEP_DIGITS;
/** The time of a step a year has no use for: later than any time. */
const NO_STEP = "9".repeat(AT_DIGITS);
/** What another run costs a statement, in digits of a table: its test, and its own reading of its digits. */
const RUN_COST = 1_500;

const yearOf = (at: number): number => new Date(at).getUTCFullYear();

/** The table of steps that change in many years. */
export function stepTable(steps: Steps): StepTable {
  const values = [steps.first, ...steps.steps.map((step) => step.seconds)];
  const bias = Math.min(...values);
  const digits = (value: number, width: number): string => {
    const text = String(value);
    if (!Number.isInteger(value) || value < 0 || text.length > width) {
      throw new Error(`A zone's table cannot hold ${value} in ${width} digits.`);
    }
    return text.padStart(width, "0");
  };
  const byYear = new Map<number, { at: number; seconds: number }[]>();
  for (const step of steps.steps) {
    const year = yearOf(step.at);
    byYear.set(year, [...(byYear.get(year) ?? []), step]);
  }
  const first = yearOf((steps.steps[0] as { at: number }).at);
  const last = Math.max(...byYear.keys());
  const count = last - first + 1;
  const stepsIn = (index: number) => byYear.get(first + index)?.length ?? 0;
  // The cheapest way to cut the years into runs: `best[i]` for the first `i` years.
  const best: { cost: number; from: number; most: number }[] = [{ cost: 0, from: 0, most: 0 }];
  for (let end = 1; end <= count; end++) {
    let most = 0;
    let chosen = { cost: Number.POSITIVE_INFINITY, from: 0, most: 0 };
    for (let from = end - 1; from >= 0; from--) {
      most = Math.max(most, stepsIn(from));
      const own = most === 0 ? 0 : (end - from) * yearDigits(most);
      if (own > TABLE_LIMIT) break;
      const cost = (best[from] as { cost: number }).cost + own + RUN_COST;
      if (cost < chosen.cost) chosen = { cost, from, most };
    }
    best.push(chosen);
  }
  const cuts: { from: number; to: number; most: number }[] = [];
  for (let end = count; end > 0; ) {
    const cut = best[end] as { from: number; most: number };
    cuts.unshift({ from: cut.from, to: end - 1, most: cut.most });
    end = cut.from;
  }
  let current = steps.first;
  const runs = cuts.map((cut): Run => {
    const from = first + cut.from;
    const starts = current;
    let text = "";
    for (let year = from; cut.most > 0 && year <= first + cut.to; year++) {
      text += digits(current - bias, SECONDS_DIGITS);
      const own = byYear.get(year) ?? [];
      for (let index = 0; index < cut.most; index++) {
        const step = own[index];
        text +=
          step === undefined
            ? NO_STEP + digits(0, SECONDS_DIGITS)
            : digits((step.at - TABLE_EPOCH) / 1000, AT_DIGITS) +
              digits(step.seconds - bias, SECONDS_DIGITS);
        if (step !== undefined) current = step.seconds;
      }
    }
    return { from, most: cut.most, digits: text, seconds: starts };
  });
  runs.push({ from: last + 1, most: 0, digits: "", seconds: current });
  return { bias, runs };
}

const number = (value: number): Sql => raw(String(value));

/** A `datetime2` constant, from epoch milliseconds of a whole second, read as if on UTC. */
const at = (time: number): Sql =>
  raw(`CAST('${new Date(time).toISOString().slice(0, 19)}' AS datetime2(0))`);

const tables = new WeakMap<Steps, StepTable>();

/**
 * The seconds `steps` gives for `time`, a `datetime2`, as SQL: a whole
 * number, or missing past the steps' end.
 */
export function secondsAt(steps: Steps, time: Sql): Sql {
  const missing = sql`WHEN ${time} >= ${at(steps.end)} THEN NULL`;
  // The first days of year 1 are read as if on UTC, where moving them could leave what the type holds.
  const early = (value: Sql, zero: Sql) =>
    steps.first === 0
      ? sql`ELSE ${value}`
      : sql`WHEN ${time} < CAST('00010103' AS datetime2(0)) THEN ${zero} ELSE ${value}`;
  if (steps.steps.length <= FEW) {
    const cases = [...steps.steps]
      .reverse()
      .map((step) => sql`WHEN ${time} >= ${at(step.at)} THEN ${number(step.seconds)}`);
    return sql`(CASE ${join([missing, ...cases, early(number(steps.first), raw("0"))], " ")} END)`;
  }
  const table = tables.get(steps) ?? stepTable(steps);
  tables.set(steps, table);
  const seconds = once(sql`DATEDIFF_BIG(second, ${raw(EPOCH_TEXT)}, ${time})`);
  const biased = (value: number) => number(value - table.bias);
  const read = (run: Run): Sql => {
    if (run.most === 0) return biased(run.seconds);
    const width = yearDigits(run.most);
    const digits = tableParam(run.digits, "zone");
    // Characters count from 1, and years from the run's first.
    const part = (offset: number, length: number, type: "int" | "bigint") =>
      sql`CAST(SUBSTRING(${digits}, YEAR(${time}) * ${number(width)} - ${number(run.from * width - offset - 1)}, ${number(length)}) AS ${raw(type)})`;
    const cases: Sql[] = [];
    for (let index = run.most - 1; index >= 0; index--) {
      const offset = SECONDS_DIGITS + index * STEP_DIGITS;
      cases.push(
        sql`WHEN ${seconds} >= ${part(offset, AT_DIGITS, "bigint")} THEN ${part(offset + AT_DIGITS, SECONDS_DIGITS, "int")}`,
      );
    }
    return sql`(CASE ${join(cases, " ")} ELSE ${part(0, SECONDS_DIGITS, "int")} END)`;
  };
  const cases = [...table.runs]
    .reverse()
    .filter((run) => Date.UTC(run.from, 0, 1) < steps.end)
    .map((run) => sql`WHEN ${time} >= ${at(Date.UTC(run.from, 0, 1))} THEN ${read(run)}`);
  const all = sql`(CASE ${join([missing, ...cases, early(biased(steps.first), biased(0))], " ")} END)`;
  if (table.bias === 0) return all;
  return table.bias < 0
    ? sql`(${all} - ${number(-table.bias)})`
    : sql`(${all} + ${number(table.bias)})`;
}

/** One zone's own functions of time, worked out once. */
interface ZoneSteps {
  offsets: Steps;
  read: Steps;
  skipped: Steps;
}

const known = new Map<string, ZoneSteps>();

/** `zone`'s functions of time (`offsetsAt`, `offsetsRead`, `skippedBy`), worked out once. */
export function zoneSteps(zone: string): ZoneSteps {
  const found = known.get(zone);
  if (found !== undefined) return found;
  const steps = { offsets: offsetsAt(zone), read: offsetsRead(zone), skipped: skippedBy(zone) };
  known.set(zone, steps);
  return steps;
}

const pairs = new Map<string, Steps>();

/** `shiftsBetween` two zones, worked out once. */
export function shiftSteps(from: string, to: string): Steps {
  const key = `${from}\u0000${to}`;
  const found = pairs.get(key);
  if (found !== undefined) return found;
  const steps = shiftsBetween(from, to);
  pairs.set(key, steps);
  return steps;
}

/** The first instant of year 1 and the last of year 9999, in epoch milliseconds: what `datetime2` holds. */
export const DATETIME2_RANGE: readonly [number, number] = [
  -62_135_596_800_000,
  253_402_300_800_000 - 1,
];

/** The whole days `datetime2` and `date` hold, counted from 0001-01-01. */
export const LAST_DAY = (DATETIME2_RANGE[1] + 1 - DATETIME2_RANGE[0]) / DAY - 1;
