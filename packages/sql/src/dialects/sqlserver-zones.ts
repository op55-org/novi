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
 * written as bytes, bound as values of about `TABLE_LIMIT` at most: a
 * fixed number for each slot of so many months (`Form`), few enough that a
 * slot holds one change, or two or three. The statement picks a slot's
 * bytes out by the month, and compares with its changes alone. Where SQL
 * Server copies a value into each place that reads it, a lookup read by the
 * next grows by the places a lookup reads its time in, so the layout keeps
 * those few (`costOf`).
 *
 * From the year on that a zone changes its clock by one rule, its table
 * goes on for 400 years, after which the calendar repeats, days of the week
 * included, and the statement reads those again as often as it takes. So
 * every time a `datetime2` holds is read by its zone's rule, 9999-12-31
 * like any other day, which is how a table says that a row has no end.
 *
 * Near the ends of what a `datetime2` holds a zone's clock may show a
 * reading it does not: a time in the first two days of year 1, and one
 * whose reading would be in year 10000, is read as if on UTC.
 */

const DAY = 86_400_000;

const yearOf = (at: number): number => new Date(at).getUTCFullYear();

/** The last year a zone's changes are found in. */
const LAST_YEAR = yearOf(CLOCK_CHANGES_SPAN[1]) - 1;
/** The first instant past what a `datetime2` holds. */
const YEAR_10000 = 253_402_300_800_000;

/**
 * The most bytes a table should have: what a `varbinary` holds without
 * becoming a large object. One of the changes of two zones at once may have
 * more, which SQL Server reads alike, only slower.
 */
const TABLE_LIMIT = 8_000;

/** A zone written as a `CASE` over its changes, rather than a table, has at most this many. */
const FEW = 6;

/** A number of seconds that depends on a time: `first` before the first step, then each step's from its time on. */
export interface Steps {
  first: number;
  /** In order. `at` is a time as epoch milliseconds, a reading read as if on UTC. */
  steps: readonly { at: number; seconds: number }[];
}

/** The offset of `zone` at each instant. */
export function offsetsAt(zone: string): Steps {
  return {
    first: zoneOffset(CLOCK_CHANGES_SPAN[0], zone) / 1000,
    steps: clockChanges(zone).map(({ at, after }) => ({ at, seconds: after / 1000 })),
  };
}

/**
 * The offset each reading of `zone`'s clock is read with. A change at `T`
 * from `before` to `after` takes effect on the readings from `T + before`
 * or `T + after`, whichever is later: up to there a reading shown twice is
 * its first occurrence, and one skipped has the offset before the change.
 */
export function offsetsRead(zone: string): Steps {
  return {
    first: zoneOffset(CLOCK_CHANGES_SPAN[0], zone) / 1000,
    steps: clockChanges(zone).map(({ at, before, after }) => ({
      at: at + Math.max(before, after),
      seconds: after / 1000,
    })),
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
  return { first: 0, steps };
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
  };
}

// ---------------------------------------------------------------------------
// Years, and their kinds
// ---------------------------------------------------------------------------

/** The kinds of year: a year begins on one of seven days of the week, and is a leap year or not. */
const KINDS = 14;
/** The years after which the calendar repeats, days of the week included. */
const CYCLE = 400;
/** The seconds of so many years, wherever they begin. */
const CYCLE_SECONDS = 12_622_780_800;

/** Which of the kinds a year is. Years of one kind have the same dates on the same days of the week. */
export function yearKind(year: number): number {
  const leap = (year % 4 === 0 && year % 100 !== 0) || year % CYCLE === 0;
  return new Date(Date.UTC(year, 0, 1)).getUTCDay() + (leap ? 7 : 0);
}

/** A year's steps, each at a time in milliseconds since the year began, and the value it begins with. */
interface YearSteps {
  year: number;
  start: number;
  steps: readonly { at: number; seconds: number }[];
}

/** Each year from the first step's to `LAST_YEAR`, with its steps. */
function byYear({ first, steps }: Steps): Map<number, YearSteps> {
  const years = new Map<number, YearSteps>();
  let start = first;
  let index = 0;
  for (let year = yearOf(steps[0]?.at ?? CLOCK_CHANGES_SPAN[1]); year <= LAST_YEAR; year++) {
    const own: { at: number; seconds: number }[] = [];
    for (; ; index++) {
      const step = steps[index];
      if (step === undefined || yearOf(step.at) !== year) break;
      own.push({ at: step.at - Date.UTC(year, 0, 1), seconds: step.seconds });
    }
    years.set(year, { year, start, steps: own });
    start = own.at(-1)?.seconds ?? start;
  }
  return years;
}

const sameSteps = (a: YearSteps, b: YearSteps): boolean =>
  a.start === b.start &&
  a.steps.length === b.steps.length &&
  a.steps.every(({ at, seconds }, i) => at === b.steps[i]?.at && seconds === b.steps[i]?.seconds);

/**
 * The `CYCLE` years from the first on from which the steps of a year depend
 * on its kind alone; null where the steps end, or follow no such rule up to
 * `LAST_YEAR`, after which the last value holds. A rule names a day of the
 * week in a month, so it gives years of one kind the same steps; the 28
 * years up to `LAST_YEAR` have a year of every kind.
 */
function yearsByRule(years: ReadonlyMap<number, YearSteps>): readonly YearSteps[] | null {
  const kinds = new Map<number, YearSteps>();
  let from = LAST_YEAR + 1;
  for (let year = LAST_YEAR; ; year--) {
    const own = years.get(year);
    const kind = yearKind(year);
    const known = kinds.get(kind);
    if (own === undefined || (known !== undefined && !sameSteps(own, known))) break;
    if (known === undefined) {
      // A kind first met this far back tells nothing of the years after it.
      if (year <= LAST_YEAR - 28) break;
      kinds.set(kind, own);
    }
    from = year;
  }
  if (kinds.size < KINDS || [...kinds.values()].every(({ steps }) => steps.length === 0)) {
    return null;
  }
  return Array.from({ length: CYCLE }, (_, index) => {
    const year = from + index;
    return { ...(kinds.get(yearKind(year)) as YearSteps), year };
  });
}

// ---------------------------------------------------------------------------
// Tables
// ---------------------------------------------------------------------------

/** The lengths a slot may have, in months. */
const SLOTS = [12, 6, 4, 3, 2, 1] as const;

/**
 * How a run of years has its steps written: in slots of `months` months,
 * each with at most `most` of them; or, with none, as the one value the
 * years all have (`low`).
 *
 * A slot's bytes are the value it starts with, and then for each of its
 * steps the time and the value from it on, less the last of those values:
 * the next slot starts with it, and after the last slot it follows the
 * table. Times are counted from the run's first year, and values from the
 * least of them (`low`), both in the coarsest unit that says each.
 *
 * Steps that say how far the readings a clock skips move (`areSkips`) have
 * a shorter form: the times the skipped readings begin at, since they
 * last as long as each moves, which is `low` in the whole run.
 */
interface Form {
  months: number;
  most: number;
  /** The seconds a time is counted in, and its bytes. */
  timeUnit: number;
  timeBytes: number;
  /** The seconds a value is counted in, and its bytes: none in the shorter form. */
  valueUnit: number;
  valueBytes: number;
  low: number;
}

/** Years without a step, whose value is always `low`. */
const ONE_VALUE: Form = {
  months: 12,
  most: 0,
  timeUnit: 1,
  timeBytes: 0,
  valueUnit: 1,
  valueBytes: 0,
  low: 0,
};

/** A run of years written one way. */
interface Run extends Form {
  /** Its first year. */
  from: number;
  /** The years before those its table repeats; null where it repeats none. */
  lead: number | null;
  /** The bytes, two hexadecimal digits each. */
  bytes: string;
}

/**
 * What times and values are counted in, in seconds, the coarsest first:
 * clocks go by quarters of an hour, but for a few that changed a minute
 * past midnight, and those that went by the sun.
 */
const UNITS = [900, 60, 1] as const;

const unitOf = (seconds: readonly number[]): number =>
  UNITS.find((unit) => seconds.every((value) => value % unit === 0)) ?? 1;

/** The bytes that hold every whole number below `limit`, and one that is not below it. */
const bytesBelow = (limit: number): number => {
  let bytes = 1;
  while (256 ** bytes <= limit) bytes++;
  return bytes;
};

/** What decides how years are written: joined with another's (`joined`), what decides it for both. */
interface Extent {
  years: number;
  /** The most steps of a slot, for each of `SLOTS`. */
  most: readonly number[];
  timeUnit: number;
  valueUnit: number;
  low: number;
  high: number;
}

const joined = (a: Extent, b: Extent): Extent => ({
  years: a.years + b.years,
  most: SLOTS.map((_, index) => Math.max(a.most[index] ?? 0, b.most[index] ?? 0)),
  timeUnit: Math.min(a.timeUnit, b.timeUnit),
  valueUnit: Math.min(a.valueUnit, b.valueUnit),
  low: Math.min(a.low, b.low),
  high: Math.max(a.high, b.high),
});

/** How years of `extent` are written in slots of `SLOTS[index]` months. */
function formOf({ years, most, timeUnit, ...values }: Extent, index: number, skips: boolean): Form {
  return {
    months: SLOTS[index] ?? 12,
    most: most[index] ?? 0,
    timeUnit,
    timeBytes: bytesBelow((years * 366 * DAY) / 1000 / timeUnit),
    valueUnit: values.valueUnit,
    valueBytes: skips ? 0 : bytesBelow((values.high - values.low) / values.valueUnit),
    // No reading skipped in all of them: none is moved.
    low: Number.isFinite(values.low) ? values.low : 0,
  };
}

const slotBytes = ({ most, timeBytes, valueBytes }: Form): number =>
  most * (timeBytes + valueBytes);

/** The bytes of `years` years, without the value that follows them. */
const tableBytes = (form: Form, years: number): number =>
  ((years * 12) / form.months) * slotBytes(form);

/** What each place a statement reads its time in costs, in bytes of a table. */
const READ_COST = 2_000;

/**
 * What a run costs: its bytes, and the places it reads its time in, which
 * are its test, for each step the step's time and the seconds it is
 * compared with, and the value from the last of them on.
 */
const costOf = (form: Form, years: number): number =>
  tableBytes(form, years) +
  READ_COST * (form.most === 0 ? 1 : 1 + 2 * form.most + (form.valueBytes === 0 ? 0 : 1));

/** A whole number of `count` bytes, as hexadecimal digits. */
function bytesOf(value: number, count: number): string {
  const text = value.toString(16);
  if (!Number.isInteger(value) || value < 0 || text.length > count * 2) {
    throw new Error(`A zone's table cannot hold ${value} in ${count} bytes.`);
  }
  return text.padStart(count * 2, "0");
}

/** Whether steps come in pairs, of which the first moves every reading up to the second by as long as the two are apart. */
const areSkips = (steps: Steps, years: Iterable<YearSteps>): boolean =>
  steps.first === 0 &&
  steps.steps.every(({ at, seconds }, index) =>
    index % 2 === 1
      ? seconds === 0
      : seconds > 0 && steps.steps[index + 1]?.at === at + seconds * 1000,
  ) &&
  [...years].every(({ start }) => start === 0);

/** The steps a slot has, each with its time in seconds since its year began. */
type Slot = readonly { at: number; seconds: number }[];

/** A year's steps in slots of `months` months; skipped readings are in each slot they last into. */
function slotsOf(own: YearSteps, months: number, skips: boolean): Slot[] {
  const began = Date.UTC(own.year, 0, 1);
  const slot = (at: number) => Math.floor(new Date(began + at).getUTCMonth() / months);
  const slots: { at: number; seconds: number }[][] = Array.from({ length: 12 / months }, () => []);
  for (const { at, seconds } of own.steps) {
    if (skips && seconds === 0) continue;
    const last = skips ? slot(at + seconds * 1000 - 1) : slot(at);
    for (let each = slot(at); each <= last; each++) slots[each]?.push({ at: at / 1000, seconds });
  }
  return slots;
}

function extentOf(own: YearSteps, skips: boolean): Extent {
  const steps = own.steps.map(({ seconds }) => seconds);
  const values = skips ? steps.filter((seconds) => seconds > 0) : [own.start, ...steps];
  return {
    years: 1,
    most: SLOTS.map((months) =>
      Math.max(...slotsOf(own, months, skips).map((slot) => slot.length)),
    ),
    timeUnit: unitOf(own.steps.map(({ at }) => at / 1000)),
    valueUnit: unitOf(values),
    low: Math.min(...values),
    high: Math.max(...values),
  };
}

/** The bytes of `years` written in `form`. */
function bytesIn(form: Form, years: readonly YearSteps[], skips: boolean): string {
  const { months, most, timeUnit, timeBytes, valueUnit, valueBytes, low } = form;
  if (most === 0) return "";
  const from = Date.UTC(years[0]?.year ?? 0, 0, 1);
  const value = (seconds: number) =>
    skips ? "" : bytesOf((seconds - low) / valueUnit, valueBytes);
  let text = "";
  let current = 0;
  for (const own of years) {
    current = own.start;
    const began = (Date.UTC(own.year, 0, 1) - from) / 1000;
    for (const slot of slotsOf(own, months, skips)) {
      for (let place = 0; place < most; place++) {
        const step = slot[place];
        text += value(current);
        // The time of a step the slot has no use for is later than any.
        text +=
          step === undefined
            ? "ff".repeat(timeBytes)
            : bytesOf((began + step.at) / timeUnit, timeBytes);
        current = step?.seconds ?? current;
      }
    }
  }
  return text + value(current);
}

/** The runs that write a zone's years at the least cost, and what they cost. */
interface Cut {
  cost: number;
  runs: readonly Run[];
}

/**
 * The cheapest cut of `written`, years written as they came, into runs, and
 * of the years after them: `after`, which the last run repeats, or none,
 * from `end` on, with the one value `last`. Null where `skips` and a year
 * has no one length for a run to say: it skips an hour and, later, a day.
 */
function cutOf(
  written: readonly YearSteps[],
  after: readonly YearSteps[] | null,
  { end, last, skips }: { end: number; last: number; skips: boolean },
): Cut | null {
  const extents = written.map((own) => extentOf(own, skips));
  const repeated = after?.map((own) => extentOf(own, skips)).reduce(joined) ?? null;
  const writable = (extent: Extent) => !skips || extent.low >= extent.high;
  if (![...extents, ...(repeated === null ? [] : [repeated])].every(writable)) return null;

  /** The cheapest last run of the first `to` years, with those of `behind` after them. */
  const lastRun = (to: number, behind: Extent | null) => {
    let chosen = { cost: Number.POSITIVE_INFINITY, from: 0, form: ONE_VALUE };
    SLOTS.forEach((_, index) => {
      let extent = behind;
      for (let from = behind === null ? to - 1 : to; from >= 0; from--) {
        const own = from < to ? extents[from] : undefined;
        if (own !== undefined) extent = extent === null ? own : joined(extent, own);
        if (extent === null || !writable(extent)) break;
        const form = formOf(extent, index, skips);
        const large = tableBytes(form, extent.years) + form.valueBytes > TABLE_LIMIT;
        // The years repeated are written whatever their size.
        if (large && own !== undefined) break;
        const cost = (best[from] ?? 0) + costOf(form, extent.years) + (large ? TABLE_LIMIT : 0);
        if (cost < chosen.cost) chosen = { cost, from, form };
      }
    });
    return chosen;
  };
  /** What the first so many years cost, and their last run. */
  const best: number[] = [0];
  const cuts: { from: number; form: Form }[] = [{ from: 0, form: ONE_VALUE }];
  for (let to = 1; to <= written.length; to++) {
    const { cost, ...cut } = lastRun(to, null);
    best.push(cost);
    cuts.push(cut);
  }

  const runs: Run[] = [];
  const run = (form: Form, own: readonly YearSteps[], lead: number | null) =>
    runs.unshift({ ...form, from: own[0]?.year ?? end, lead, bytes: bytesIn(form, own, skips) });
  let left = written.length;
  let cost = (best[left] ?? 0) + READ_COST;
  if (after === null) run({ ...ONE_VALUE, low: last }, [], null);
  else {
    const cut = lastRun(left, repeated);
    run(cut.form, [...written.slice(cut.from), ...after], left - cut.from);
    left = cut.from;
    cost = cut.cost;
  }
  while (left > 0) {
    const { from, form } = cuts[left] as { from: number; form: Form };
    run(form, written.slice(from, left), null);
    left = from;
  }
  return { cost, runs };
}

/** The runs that steps which change in many years are written in. */
export function stepTable(steps: Steps): readonly Run[] {
  const years = byYear(steps);
  const cycle = yearsByRule(years);
  const { at, seconds: last } = steps.steps.at(-1) as { at: number; seconds: number };
  /** The first year whose steps are not written as they came. */
  const end = cycle?.[0]?.year ?? yearOf(at) + 1;
  const written = [...years.values()].filter(({ year }) => year < end);
  const long = cutOf(written, cycle, { end, last, skips: false }) as Cut;
  if (!areSkips(steps, years.values())) return long.runs;
  const short = cutOf(written, cycle, { end, last, skips: true });
  return short !== null && short.cost <= long.cost ? short.runs : long.runs;
}

/** A whole number. Written plainly, one past an `int` is a decimal, whose divisions keep a fraction. */
const number = (value: number): Sql =>
  raw(Math.abs(value) < 2 ** 31 ? String(value) : `CAST(${value} AS bigint)`);

/** A `datetime2` constant, from epoch milliseconds of a whole second, read as if on UTC. */
const at = (time: number): Sql =>
  raw(`CAST('${new Date(time).toISOString().slice(0, 19)}' AS datetime2(0))`);

const tables = new WeakMap<Steps, readonly Run[]>();

/**
 * The seconds `steps` gives for `time`, a `datetime2`, as SQL: a whole
 * number, which is added to the time or, with `back`, taken from it.
 */
export function secondsAt(steps: Steps, time: Sql, back = false): Sql {
  // A time that moving would take past what the type holds is not moved: back in the first hours
  // of year 1, and on in the last of year 9999, on whose last day no clock changes.
  const sign = back ? -1 : 1;
  const last = (steps.steps.at(-1)?.seconds ?? steps.first) * sign;
  const around = (cases: readonly Sql[], value: Sql, zero: Sql): Sql => {
    const all = [...cases];
    if (last > 0) {
      all.unshift(sql`WHEN ${time} >= ${at(YEAR_10000 - last * 1000)} THEN ${zero}`);
    }
    if (steps.first * sign < 0) {
      const moved = Math.abs(steps.first) * 1000;
      all.push(sql`WHEN ${time} < ${at(DATETIME2_RANGE[0] + moved)} THEN ${zero}`);
    }
    return all.length === 0 ? value : sql`(CASE ${join(all, " ")} ELSE ${value} END)`;
  };
  if (steps.steps.length <= FEW) {
    const cases = [...steps.steps]
      .reverse()
      .map((step) => sql`WHEN ${time} >= ${at(step.at)} THEN ${number(step.seconds)}`);
    return around(cases, number(steps.first), raw("0"));
  }
  const table = tables.get(steps) ?? stepTable(steps);
  tables.set(steps, table);
  const cases = [...table]
    .reverse()
    .map((run) => sql`WHEN ${time} >= ${at(Date.UTC(run.from, 0, 1))} THEN ${readIn(run, time)}`);
  return around(cases, number(steps.first), raw("0"));
}

/** The value a run gives for `time`, a `datetime2` not before its first year. */
function readIn(run: Run, time: Sql): Sql {
  const { from, lead, months, most, timeUnit, timeBytes, valueUnit, valueBytes, low } = run;
  if (most === 0) return number(low);
  const bytes = tableParam(run.bytes, "zone");
  const length = slotBytes(run);
  const began = raw(`'${from}0101'`);
  /** What is counted from the run's first year, `before` of it before the years its table repeats, as the table counts it. */
  const inTable = (counted: Sql, before: number, cycle: number): Sql => {
    if (lead === null) return counted;
    if (lead === 0) return sql`${counted} % ${number(cycle)}`;
    // What is left of a negative number is negative, so years before the first repeated stay.
    return sql`((${counted} - ${number(before)}) % ${number(cycle)} + ${number(before)})`;
  };
  const years = lead ?? 0;
  /** Where the time's slot begins, from 0. */
  const place = once(
    sql`${inTable(sql`DATEDIFF(month, ${began}, ${time})`, years * 12, CYCLE * 12)} / ${number(months)} * ${number(length)}`,
  );
  const seconds = sql`DATEDIFF_BIG(second, ${began}, ${time})`;
  const since = once(
    inTable(
      timeUnit === 1 ? seconds : sql`${seconds} / ${number(timeUnit)}`,
      (Date.UTC(from + years, 0, 1) - Date.UTC(from, 0, 1)) / 1000 / timeUnit,
      CYCLE_SECONDS / timeUnit,
    ),
  );
  /** The time of a step whose bytes begin at `start` in its slot, from 1. */
  const step = (start: number) =>
    sql`CAST(SUBSTRING(${bytes}, ${place} + ${number(start)}, ${number(timeBytes)}) AS bigint)`;
  const last = Array.from({ length: most }, (_, index) => most - 1 - index);
  const stride = timeBytes + valueBytes;
  if (valueBytes === 0) {
    // Within `low` seconds of the first reading skipped, asked in one reading of the time.
    const long = number(low / timeUnit);
    const cases = last.map(
      (index) =>
        sql`WHEN (${since} - ${step(index * stride + 1)} + ${long}) / ${long} = 1 THEN ${number(low)}`,
    );
    return sql`(CASE ${join(cases, " ")} ELSE 0 END)`;
  }
  // The value after the last step of the slot that is not later than the time.
  const cases = last.map(
    (index) =>
      sql`WHEN ${since} >= ${step(index * stride + valueBytes + 1)} THEN ${number((index + 1) * stride + 1)}`,
  );
  const found = sql`CAST(SUBSTRING(${bytes}, ${place} + CASE ${join(cases, " ")} ELSE 1 END, ${number(valueBytes)}) AS int)`;
  const scaled = valueUnit === 1 ? found : sql`${found} * ${number(valueUnit)}`;
  return low < 0 ? sql`${scaled} - ${number(-low)}` : sql`${scaled} + ${number(low)}`;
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
export const DATETIME2_RANGE: readonly [number, number] = [-62_135_596_800_000, YEAR_10000 - 1];

/** The whole days `datetime2` and `date` hold, counted from 0001-01-01. */
export const LAST_DAY = (DATETIME2_RANGE[1] + 1 - DATETIME2_RANGE[0]) / DAY - 1;
