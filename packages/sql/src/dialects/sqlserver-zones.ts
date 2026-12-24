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
 * Six functions are needed, each a number of seconds to add to a
 * `datetime2` (`Steps`):
 *
 * | Of | Gives |
 * | --- | --- |
 * | an instant (its UTC reading) | the zone's offset at it |
 * | a reading of the zone's clock | the offset it is read with: one shown twice as its first occurrence, one skipped with the offset before the change |
 * | a reading of the zone's clock | how far a skipped reading moves to be one the clock shows; 0 for any other |
 * | a reading of the zone's clock | how far another zone's clock is from it at the instant it stands for |
 * | a bucket's first reading | the offset that gives the bucket's first moment, and how far that moment's own reading is from it |
 *
 * A zone that changed its clock a few times is written as a `CASE` over the
 * changes. One that changes them every year has hundreds, so they are
 * written as bytes, bound as one value of at most `TABLE_LIMIT`: a fixed
 * number for each slot of so many months (`Run`), few enough that a slot
 * holds one change. The statement picks a slot's bytes out by the month,
 * and compares with that change alone. Where SQL Server copies a value into
 * each place that reads it, a lookup read by the next grows by the places a
 * lookup reads its time in, so the layout keeps those few.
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

/** The most bytes a table has: what a `varbinary` holds without becoming a large object. */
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

const HOUR = 3_600_000;

/**
 * The readings a bucket may start at that `zone` skips, though the bucket
 * holds readings after the change: the midnights within each change, and
 * the start of the hour it ends in. Each with the change and where its
 * clock goes on from, all as epoch milliseconds.
 */
function skippedLabels(zone: string): { label: number; at: number; resumes: number }[] {
  return clockChanges(zone).flatMap(({ at, before, after }) => {
    const [stops, resumes] = [at + before, at + after];
    const labels = new Set<number>();
    for (let day = Math.ceil(stops / DAY) * DAY; day < resumes; day += DAY) labels.add(day);
    labels.add(Math.floor(resumes / HOUR) * HOUR);
    return [...labels]
      .filter((label) => label >= stops && label < resumes)
      .sort((a, b) => a - b)
      .map((label) => ({ label, at, resumes }));
  });
}

/** The offset that takes a bucket's first reading to its first moment: a skipped one to the change. */
export function bucketOffsets(zone: string): Steps {
  const read = offsetsRead(zone);
  const labels = skippedLabels(zone);
  if (labels.length === 0) return read;
  const steps = [
    ...read.steps,
    ...labels.map(({ label, at }) => ({ at: label, seconds: (label - at) / 1000 })),
  ].sort((a, b) => a.at - b.at);
  return { ...read, steps };
}

/** How far a bucket's first reading moves to be the one its first moment shows. */
export function bucketSkips(zone: string): Steps {
  const steps = skippedLabels(zone).flatMap(({ label, resumes }) => [
    { at: label, seconds: (resumes - label) / 1000 },
    { at: resumes, seconds: 0 },
  ]);
  // Two labels in one change: only the last goes on to the reading after it.
  return {
    first: 0,
    steps: steps.sort((a, b) => a.at - b.at).filter((step, i) => step.at !== steps[i + 1]?.at),
    end: readingsEnd(zone),
  };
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
 * A run of years whose steps are written the same way: in slots of `months`
 * months from its first January, each with at most `most` steps; or, with
 * none, the one value they all have.
 *
 * A slot's bytes are the value it starts with, then the time of each of
 * its steps, each but the last with its value: after its last step a slot
 * has the value the next one starts with, which follows it.
 */
interface Run {
  from: number;
  months: number;
  most: number;
  /** The bytes, two hexadecimal digits each. */
  bytes: string;
  seconds: number;
}

/** Steps as bytes, and how a statement reads them. */
export interface StepTable {
  /** What is subtracted from every number of seconds in the table, so none is negative. */
  bias: number;
  /** The bytes of a number of seconds. */
  width: number;
  runs: readonly Run[];
}

/** Bytes of a step's time, in seconds since `TABLE_EPOCH`. */
const AT_BYTES = 5;
/** The time of a step a slot has no use for: later than any time. */
const NO_STEP = "ff".repeat(AT_BYTES);
/** The lengths a slot may have, in months. */
const SLOTS = [12, 6, 4, 3, 2, 1] as const;
/** What each place a statement reads its time in costs, in bytes of a table. */
const READ_COST = 1_000;
/** The places a run of at most `most` steps a slot reads its time in: its test, each comparison, time, and value. */
const reads = (most: number): number => (most === 0 ? 1 : 2 + 3 * most);

const yearOf = (at: number): number => new Date(at).getUTCFullYear();

/** The table of steps that change in many years. */
export function stepTable(steps: Steps): StepTable {
  const values = [steps.first, ...steps.steps.map((step) => step.seconds)];
  const bias = Math.min(...values);
  const bytes = (value: number, count: number): string => {
    const text = value.toString(16);
    if (!Number.isInteger(value) || value < 0 || text.length > count * 2) {
      throw new Error(`A zone's table cannot hold ${value} in ${count} bytes.`);
    }
    return text.padStart(count * 2, "0");
  };
  // A zone that never crossed the date line moves its clock by less than 18 hours.
  const width = Math.max(...values) - bias < 2 ** 16 ? 2 : 3;
  const first = yearOf((steps.steps[0] as { at: number }).at);
  const last = yearOf((steps.steps.at(-1) as { at: number }).at);
  const count = last - first + 1;
  /** The steps of each month, counted from the first January. */
  const byMonth: { at: number; seconds: number }[][] = Array.from({ length: count * 12 }, () => []);
  for (const step of steps.steps) {
    const date = new Date(step.at);
    byMonth[(date.getUTCFullYear() - first) * 12 + date.getUTCMonth()]?.push(step);
  }
  const slot = (from: number, months: number) => byMonth.slice(from, from + months).flat();
  /** The most steps a slot of each length has, for each year. */
  const mostIn = SLOTS.map((months) =>
    Array.from({ length: count }, (_, year) => {
      let most = 0;
      for (let from = year * 12; from < year * 12 + 12; from += months) {
        most = Math.max(most, slot(from, months).length);
      }
      return most;
    }),
  );
  // The cheapest way to cut the years into runs: `best[i]` for the first `i` years.
  interface Cut {
    cost: number;
    from: number;
    months: number;
    most: number;
  }
  const best: Cut[] = [{ cost: 0, from: 0, months: 12, most: 0 }];
  for (let end = 1; end <= count; end++) {
    let chosen: Cut = { cost: Number.POSITIVE_INFINITY, from: 0, months: 12, most: 0 };
    SLOTS.forEach((months, index) => {
      let most = 0;
      for (let from = end - 1; from >= 0; from--) {
        most = Math.max(most, mostIn[index]?.[from] ?? 0);
        const slots = ((end - from) * 12) / months;
        const own = most === 0 ? 0 : slots * most * (AT_BYTES + width) + width;
        if (own > TABLE_LIMIT) break;
        const cost = (best[from] as Cut).cost + own + reads(most) * READ_COST;
        if (cost < chosen.cost) chosen = { cost, from, months, most };
      }
    });
    best.push(chosen);
  }
  const cuts: (Cut & { to: number })[] = [];
  for (let end = count; end > 0; ) {
    const cut = best[end] as Cut;
    cuts.unshift({ ...cut, to: end });
    end = cut.from;
  }
  let current = steps.first;
  const runs = cuts.map(({ from, to, months, most }): Run => {
    const starts = current;
    let text = "";
    for (let month = from * 12; most > 0 && month < to * 12; month += months) {
      const own = slot(month, months);
      text += bytes(current - bias, width);
      for (let index = 0; index < most; index++) {
        const step = own[index];
        text += step === undefined ? NO_STEP : bytes((step.at - TABLE_EPOCH) / 1000, AT_BYTES);
        if (step !== undefined) current = step.seconds;
        if (index < most - 1) text += bytes(current - bias, width);
      }
    }
    if (most > 0) text += bytes(current - bias, width);
    return { from: first + from, months, most, bytes: text, seconds: starts };
  });
  runs.push({ from: last + 1, months: 12, most: 0, bytes: "", seconds: current });
  return { bias, width, runs };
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
    const stride = AT_BYTES + table.width;
    const length = run.most * stride;
    const bytes = tableParam(run.bytes, "zone");
    const place = sql`DATEDIFF(month, ${raw(EPOCH_TEXT)}, ${time}) / ${number(run.months)} * ${number(length)}`;
    // Bytes count from 1, and slots from the run's first January.
    const start = (((run.from - yearOf(TABLE_EPOCH)) * 12) / run.months) * length;
    const part = (offset: number, count: number, type: "int" | "bigint") =>
      sql`CAST(SUBSTRING(${bytes}, ${place} - ${number(start - offset - 1)}, ${number(count)}) AS ${raw(type)})`;
    const cases: Sql[] = [];
    for (let index = run.most - 1; index >= 0; index--) {
      const offset = table.width + index * stride;
      cases.push(
        sql`WHEN ${seconds} >= ${part(offset, AT_BYTES, "bigint")} THEN ${part(offset + AT_BYTES, table.width, "int")}`,
      );
    }
    return sql`(CASE ${join(cases, " ")} ELSE ${part(0, table.width, "int")} END)`;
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
  bucketOffsets: Steps;
  bucketSkips: Steps;
}

const known = new Map<string, ZoneSteps>();

/** `zone`'s functions of time, worked out once. */
export function zoneSteps(zone: string): ZoneSteps {
  const found = known.get(zone);
  if (found !== undefined) return found;
  const steps = {
    offsets: offsetsAt(zone),
    read: offsetsRead(zone),
    skipped: skippedBy(zone),
    bucketOffsets: bucketOffsets(zone),
    bucketSkips: bucketSkips(zone),
  };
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
