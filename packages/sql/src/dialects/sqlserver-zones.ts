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
 * written as bytes, bound as values of at most `TABLE_LIMIT`: a fixed
 * number for each slot of so many months (`Run`), few enough that a slot
 * holds one change. The statement picks a slot's bytes out by the month,
 * and compares with that change alone. Where SQL Server copies a value into
 * each place that reads it, a lookup read by the next grows by the places a
 * lookup reads its time in, so the layout keeps those few.
 *
 * From the year on that a zone changes its clock by one rule, its table has
 * one year of each of the calendar's fourteen kinds (`yearKind`), and the
 * statement finds a year's kind in a table every zone shares: the calendar
 * repeats after 400 years. So every time a `datetime2` holds is read by its
 * zone's rule, 9999-12-31 like any other day, which is how a table says
 * that a row has no end.
 *
 * Near the ends of what a `datetime2` holds a zone's clock may show a
 * reading it does not: a time in the first two days of year 1, and one
 * whose reading would be in year 10000, is read as if on UTC.
 */

const DAY = 86_400_000;

const yearOf = (at: number): number => new Date(at).getUTCFullYear();

/** The time seconds and months are counted from, and the constant that says so. */
const TABLE_EPOCH = CLOCK_CHANGES_SPAN[0];
const EPOCH_TEXT = "'18000101'";
/** The last year a zone's changes are found in. */
const LAST_YEAR = yearOf(CLOCK_CHANGES_SPAN[1]) - 1;
/** The first instant past what a `datetime2` holds. */
const YEAR_10000 = 253_402_300_800_000;

/** The most bytes a table has: what a `varbinary` holds without becoming a large object. */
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
    first: zoneOffset(TABLE_EPOCH, zone) / 1000,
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
    first: zoneOffset(TABLE_EPOCH, zone) / 1000,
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
 * The first year from which on the steps of a year depend on its kind alone,
 * and a year of each kind; null where the steps end, or follow no such rule
 * up to `LAST_YEAR`, after which the last value holds. A rule names a day of
 * the week in a month, so it gives years of one kind the same steps; the 28
 * years up to `LAST_YEAR` have a year of every kind.
 */
function yearlyRule(
  years: ReadonlyMap<number, YearSteps>,
): { from: number; kinds: readonly YearSteps[] } | null {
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
  const found = Array.from({ length: KINDS }, (_, kind) => kinds.get(kind));
  const all = found.filter((year) => year !== undefined);
  return all.length === KINDS && all.some(({ steps }) => steps.length > 0)
    ? { from, kinds: all }
    : null;
}

// ---------------------------------------------------------------------------
// Tables
// ---------------------------------------------------------------------------

/**
 * A run of years whose steps are written the same way, in slots of `months`
 * months, each with at most `most` of them; or, with none, the one value
 * the years all have (`seconds`).
 *
 * A slot's bytes are the value it starts with, and then for each of its
 * steps the time and the value from it on. In a run of years as they came
 * the last of those values is left out, since it is the one the next slot
 * starts with. A run of years by one rule (`byKind`) has the slots of a
 * year of each kind, and holds for every year after.
 *
 * Steps that say how far the readings a clock skips move (`StepTable.skips`)
 * have a shorter form: the times the skipped readings begin at, since they
 * last as long as each moves, which is `seconds` in the whole run.
 */
interface Run {
  from: number;
  byKind: boolean;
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
  skips: boolean;
  runs: readonly Run[];
}

/** Bytes of a step's time, in seconds: since `TABLE_EPOCH`, or in a run by kind since the year began. */
const atBytes = (byKind: boolean): number => (byKind ? 4 : 5);
/** The lengths a slot may have, in months. */
const SLOTS = [12, 6, 4, 3, 2, 1] as const;
/** What each place a statement reads its time in costs, in bytes of a table. */
const READ_COST = 1_000;

/** The bytes of a slot with at most `most` steps. */
const slotBytes = (
  { skips, width }: Pick<StepTable, "skips" | "width">,
  most: number,
  byKind: boolean,
) => (skips ? most * atBytes(byKind) : most * (atBytes(byKind) + width) + (byKind ? width : 0));

/**
 * The places a run reads its time in: its test, each step's time, the
 * value from the last of them on, and the seconds each step is compared
 * with, which read it twice in a run by kind.
 */
const reads = (skips: boolean, most: number, byKind: boolean): number =>
  most === 0 ? 1 : 1 + most + (skips ? 0 : 1) + most * (byKind ? 2 : 1);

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

/** The one number of seconds `years`' skipped readings move by; undefined where they differ, 0 where none is skipped. */
function movedBy(years: readonly YearSteps[]): number | undefined {
  const [moved = 0, ...others] = new Set(
    years
      .flatMap(({ steps }) => steps.map((step) => step.seconds))
      .filter((seconds) => seconds > 0),
  );
  return others.length === 0 ? moved : undefined;
}

/** The steps a slot has, each with its time in seconds as the table counts it. */
type Slot = readonly { at: number; seconds: number }[];

/** A year's steps in slots of `months` months; skipped readings are in each slot they last into. */
function slotsOf(own: YearSteps, months: number, skips: boolean, byKind: boolean): Slot[] {
  const began = Date.UTC(own.year, 0, 1);
  const slot = (at: number) => Math.floor(new Date(began + at).getUTCMonth() / months);
  const from = byKind ? 0 : (began - TABLE_EPOCH) / 1000;
  const slots: { at: number; seconds: number }[][] = Array.from({ length: 12 / months }, () => []);
  for (const { at, seconds } of own.steps) {
    if (skips && seconds === 0) continue;
    const last = skips ? slot(at + seconds * 1000 - 1) : slot(at);
    for (let each = slot(at); each <= last; each++) {
      slots[each]?.push({ at: from + at / 1000, seconds });
    }
  }
  return slots;
}

/** The table of steps that change in many years. */
export function stepTable(steps: Steps): StepTable {
  const values = [steps.first, ...steps.steps.map((step) => step.seconds)];
  const bias = Math.min(...values);
  // A zone that never crossed the date line moves its clock by less than 18 hours.
  const width = Math.max(...values) - bias < 2 ** 16 ? 2 : 3;
  const years = byYear(steps);
  const rule = yearlyRule(years);
  const skips = areSkips(steps, years.values()) && movedBy(rule?.kinds ?? []) !== undefined;
  const last = steps.steps.at(-1) as { at: number; seconds: number };
  /** The first year whose steps are not written as they came. */
  const end = rule?.from ?? yearOf(last.at) + 1;
  const written = [...years.values()].filter(({ year }) => year < end);

  /** The most steps a slot of `months` months has in any of `of`. */
  const mostOf = (of: readonly YearSteps[], months: number, byKind: boolean): number =>
    Math.max(
      0,
      ...of.flatMap((own) => slotsOf(own, months, skips, byKind).map((slot) => slot.length)),
    );
  /** The bytes of a run of `of`. */
  const table = (
    of: readonly YearSteps[],
    months: number,
    most: number,
    byKind: boolean,
  ): string => {
    let text = "";
    let current = 0;
    for (const own of of) {
      current = own.start;
      for (const slot of slotsOf(own, months, skips, byKind)) {
        if (!skips) text += bytesOf(current - bias, width);
        for (let place = 0; place < most; place++) {
          const step = slot[place];
          // The time of a step the slot has no use for is later than any.
          text +=
            step === undefined ? "ff".repeat(atBytes(byKind)) : bytesOf(step.at, atBytes(byKind));
          current = step?.seconds ?? current;
          if (!skips && (byKind || place < most - 1)) text += bytesOf(current - bias, width);
        }
      }
    }
    return skips || byKind ? text : text + bytesOf(current - bias, width);
  };

  // The cheapest way to cut the years as they came into runs: `best[i]` for the first `i` years.
  interface Cut {
    cost: number;
    from: number;
    months: number;
    most: number;
  }
  const mostIn = SLOTS.map((months) => written.map((own) => mostOf([own], months, false)));
  const best: Cut[] = [{ cost: 0, from: 0, months: 12, most: 0 }];
  for (let to = 1; to <= written.length; to++) {
    let chosen: Cut = { cost: Number.POSITIVE_INFINITY, from: 0, months: 12, most: 0 };
    SLOTS.forEach((months, index) => {
      let most = 0;
      for (let from = to - 1; from >= 0; from--) {
        most = Math.max(most, mostIn[index]?.[from] ?? 0);
        const slots = ((to - from) * 12) / months;
        const own = most === 0 ? 0 : slots * slotBytes({ skips, width }, most, false) + width;
        if (own > TABLE_LIMIT) break;
        if (skips && movedBy(written.slice(from, to)) === undefined) break;
        const cost = (best[from] as Cut).cost + own + reads(skips, most, false) * READ_COST;
        if (cost < chosen.cost) chosen = { cost, from, months, most };
      }
    });
    best.push(chosen);
  }
  const run = (of: readonly YearSteps[], months: number, most: number, byKind: boolean): Run => ({
    from: byKind ? end : (of[0]?.year ?? end),
    byKind,
    months,
    most,
    bytes: most === 0 ? "" : table(of, months, most, byKind),
    seconds: (skips ? movedBy(of) : of[0]?.start) ?? 0,
  });
  const runs: Run[] = [];
  for (let to = written.length; to > 0; ) {
    const { from, months, most } = best[to] as Cut;
    runs.unshift(run(written.slice(from, to), months, most, false));
    to = from;
  }
  if (rule === null) {
    runs.push({ from: end, byKind: false, months: 12, most: 0, bytes: "", seconds: last.seconds });
    return { bias, width, skips, runs };
  }
  const [cheapest] = SLOTS.map((months) => {
    const most = mostOf(rule.kinds, months, true);
    const own = (KINDS * 12 * slotBytes({ skips, width }, most, true)) / months;
    return { months, most, cost: own + reads(skips, most, true) * READ_COST };
  }).sort((a, b) => a.cost - b.cost);
  if (cheapest !== undefined) runs.push(run(rule.kinds, cheapest.months, cheapest.most, true));
  return { bias, width, skips, runs };
}

const kindTables = new Map<number, string>();

/** For each slot of `months` months of `CYCLE` years from `TABLE_EPOCH`, a byte: which of a run's by kind is its. */
function kindTable(months: number): string {
  const known = kindTables.get(months);
  if (known !== undefined) return known;
  const slots = 12 / months;
  const from = yearOf(TABLE_EPOCH);
  const bytes = Array.from({ length: CYCLE * slots }, (_, slot) =>
    bytesOf(yearKind(from + Math.floor(slot / slots)) * slots + (slot % slots), 1),
  ).join("");
  kindTables.set(months, bytes);
  return bytes;
}

const number = (value: number): Sql => raw(String(value));

/** A `datetime2` constant, from epoch milliseconds of a whole second, read as if on UTC. */
const at = (time: number): Sql =>
  raw(`CAST('${new Date(time).toISOString().slice(0, 19)}' AS datetime2(0))`);

const tables = new WeakMap<Steps, StepTable>();

/**
 * The seconds `steps` gives for `time`, a `datetime2`, as SQL: a whole
 * number, which is added to the time or, with `back`, taken from it.
 */
export function secondsAt(steps: Steps, time: Sql, back = false): Sql {
  // Where moving a time could leave what the type holds, it is not moved: back in the first days
  // of year 1, and on near the end of year 9999, on whose last day no clock changes.
  const sign = back ? -1 : 1;
  const last = (steps.steps.at(-1)?.seconds ?? steps.first) * sign;
  const around = (cases: readonly Sql[], value: Sql, zero: Sql): Sql => {
    const all = [...cases];
    if (last > 0) {
      all.unshift(sql`WHEN ${time} >= ${at(YEAR_10000 - last * 1000)} THEN ${zero}`);
    }
    if (steps.first * sign < 0) {
      all.push(sql`WHEN ${time} < CAST('00010103' AS datetime2(0)) THEN ${zero}`);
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
  const biased = (value: number) => number(value - table.bias);
  const epoch = raw(EPOCH_TEXT);
  const month = sql`DATEDIFF(month, ${epoch}, ${time})`;
  const read = ({ from, byKind, months, most, bytes: digits, seconds }: Run): Sql => {
    if (most === 0) return biased(seconds);
    const bytes = tableParam(digits, "zone");
    const length = slotBytes(table, most, byKind);
    /** Where the time's slot begins, from 0. */
    const place = once(
      byKind
        ? sql`CAST(SUBSTRING(${tableParam(kindTable(months), "zone")}, ${month} / ${number(months)} % ${number((CYCLE * 12) / months)} + 1, 1) AS int) * ${number(length)}`
        : sql`(${month} / ${number(months)} - ${number(((from - yearOf(TABLE_EPOCH)) * 12) / months)}) * ${number(length)}`,
    );
    const since = once(
      byKind
        ? sql`DATEDIFF(second, DATEADD(year, DATEDIFF(year, ${epoch}, ${time}), CAST(${epoch} AS datetime2(0))), ${time})`
        : sql`DATEDIFF_BIG(second, ${epoch}, ${time})`,
    );
    /** The time of a step whose bytes begin at `from` in its slot. */
    const step = (from: number) =>
      sql`CAST(SUBSTRING(${bytes}, ${place} + ${number(from + 1)}, ${number(atBytes(byKind))}) AS bigint)`;
    const last = Array.from({ length: most }, (_, index) => most - 1 - index);
    if (table.skips) {
      // Within `seconds` of the first reading skipped, asked in one reading of the time.
      const cases = last.map(
        (index) =>
          sql`WHEN (${since} - ${step(index * atBytes(byKind))} + ${number(seconds)}) / ${number(seconds)} = 1 THEN ${number(seconds)}`,
      );
      return sql`(CASE ${join(cases, " ")} ELSE 0 END)`;
    }
    // The value after the last step of the slot that is not later than the time.
    const stride = atBytes(byKind) + table.width;
    const cases = last.map(
      (index) =>
        sql`WHEN ${since} >= ${step(table.width + index * stride)} THEN ${number((index + 1) * stride + 1)}`,
    );
    return sql`CAST(SUBSTRING(${bytes}, ${place} + CASE ${join(cases, " ")} ELSE 1 END, ${number(table.width)}) AS int)`;
  };
  const cases = [...table.runs]
    .reverse()
    .map((run) => sql`WHEN ${time} >= ${at(Date.UTC(run.from, 0, 1))} THEN ${read(run)}`);
  const all = around(cases, biased(steps.first), biased(0));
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
export const DATETIME2_RANGE: readonly [number, number] = [-62_135_596_800_000, YEAR_10000 - 1];

/** The whole days `datetime2` and `date` hold, counted from 0001-01-01. */
export const LAST_DAY = (DATETIME2_RANGE[1] + 1 - DATETIME2_RANGE[0]) / DAY - 1;
