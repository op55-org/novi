import "./filters.css";
import { formatDay, isDateOnly, parseTime, settingsRoutes } from "@novi/core";
import { type RelativeOptions, UNIT_WORDS } from "@novi/query";
import { useQuery } from "@tanstack/react-query";
import { apiQuery } from "../../api/index.ts";
import { t } from "../../i18n/index.ts";
import { Checkbox, NumberField, Select } from "../../ui/index.ts";

/**
 * Time in filters: the quick periods offered first, two days on the
 * calendar, and "the previous N units". The question builder and a
 * dashboard's date filters show the same controls with the same words.
 */

/** A period relative to now, offered as one button. */
export interface QuickPeriod {
  id: string;
  label: string;
  period: RelativeOptions;
}

const period = (
  direction: RelativeOptions["direction"],
  amount: number,
  unit: RelativeOptions["unit"],
): RelativeOptions => ({ direction, amount, unit, includeCurrent: false });

/** Every quick period, by id; each page offers the ones that suit it, in its order. */
export function quickPeriods(): Record<string, QuickPeriod> {
  const list: QuickPeriod[] = [
    { id: "today", label: t("Today"), period: period("current", 1, "day") },
    { id: "yesterday", label: t("Yesterday"), period: period("last", 1, "day") },
    { id: "previous-7-days", label: t("Previous 7 days"), period: period("last", 7, "day") },
    { id: "previous-30-days", label: t("Previous 30 days"), period: period("last", 30, "day") },
    { id: "this-month", label: t("This month"), period: period("current", 1, "month") },
    { id: "previous-month", label: t("Previous month"), period: period("last", 1, "month") },
    { id: "this-quarter", label: t("This quarter"), period: period("current", 1, "quarter") },
    { id: "this-year", label: t("This year"), period: period("current", 1, "year") },
  ];
  return Object.fromEntries(list.map((entry) => [entry.id, entry]));
}

/** The quick periods in an order, by id. */
export function pickPeriods(ids: readonly string[]): QuickPeriod[] {
  const all = quickPeriods();
  return ids.flatMap((id) => (all[id] ? [all[id]] : []));
}

/** Whether two periods are the same period. */
export function samePeriod(a: RelativeOptions, b: RelativeOptions): boolean {
  return (
    a.direction === b.direction &&
    a.amount === b.amount &&
    a.unit === b.unit &&
    a.includeCurrent === b.includeCurrent
  );
}

/** Two days, either of which may be left open. */
export interface DayRange {
  from: string | null;
  to: string | null;
}

/**
 * A range's ends as the calendar shows them, in the report's zone: the
 * day it starts on, and the last day it includes. An end is a day
 * (`YYYY-MM-DD`) or an instant. An instant that ends the range is where
 * it stops, so one at midnight shows the day before; with `inclusiveEnd`
 * ("is between"), it is the last instant included. An end that names no
 * time shows as open.
 */
export function rangeDays(range: DayRange, timeZone: string, inclusiveEnd = false): DayRange {
  const day = (text: string | null, end: boolean): string | null => {
    if (text === null) return null;
    const trimmed = text.trim();
    if (isDateOnly(trimmed)) return trimmed;
    const instant = parseTime(trimmed, timeZone);
    if (instant === null) return null;
    // The last instant a range that stops at `instant` includes is the millisecond before.
    return formatDay(end && !inclusiveEnd ? instant - 1 : instant, timeZone);
  };
  return { from: day(range.from, false), to: day(range.to, true) };
}

/**
 * The zone a report's days are in, for the calendar and the words of its
 * time filters: the zone its answers are in once one has come, else the
 * zone its query names, else the instance's report zone; UTC until that is
 * known.
 */
export function useReportZone(answered: string | undefined, named?: string | undefined): string {
  const settings = useQuery({
    ...apiQuery(settingsRoutes.get),
    enabled: answered === undefined && named === undefined,
  });
  return answered ?? named ?? settings.data?.reportTimeZone ?? "UTC";
}

/**
 * Two days on the calendar, either of which may be left open. A range
 * given with instants (a bucket drilled into, a range brushed on a chart)
 * shows as its days in `timeZone` and stays as it is until a day is
 * changed; then the range becomes those whole days. `inclusiveEnd` says
 * how an instant that ends it reads (see `rangeDays`).
 */
export function DateRange<R extends DayRange>({
  input,
  onChange,
  timeZone,
  inclusiveEnd = false,
}: {
  input: R;
  onChange: (input: R) => void;
  timeZone: string;
  inclusiveEnd?: boolean;
}) {
  const shown = rangeDays(input, timeZone, inclusiveEnd);
  const change = (end: "from" | "to", day: string) =>
    onChange({ ...input, ...shown, [end]: day || null });
  return (
    <div className="filter-pair">
      <input
        type="date"
        className="ui-input"
        data-size="compact"
        aria-label={t("First day")}
        value={shown.from ?? ""}
        onChange={(event) => change("from", event.target.value)}
      />
      <span aria-hidden>–</span>
      <input
        type="date"
        className="ui-input"
        data-size="compact"
        aria-label={t("Last day")}
        value={shown.to ?? ""}
        onChange={(event) => change("to", event.target.value)}
      />
    </div>
  );
}

const PERIOD_UNITS = ["day", "week", "month", "quarter", "year"] as const;

/** "The previous 3 months": a direction, a number, a unit, and whether the current one counts. */
export function RelativePeriod({
  period: value,
  onChange,
}: {
  period: RelativeOptions;
  onChange: (period: RelativeOptions) => void;
}) {
  const current = value.unit === "day" ? t("Include today") : t("Include the current one");
  return (
    <div className="filter-relative">
      <div className="filter-pair">
        <Select
          aria-label={t("Direction")}
          size="compact"
          value={value.direction === "next" ? "next" : "last"}
          onValueChange={(next) =>
            onChange({ ...value, direction: next === "next" ? "next" : "last" })
          }
          options={[
            { value: "last", label: t("Previous") },
            { value: "next", label: t("Next") },
          ]}
        />
        <NumberField
          aria-label={t("How many")}
          size="compact"
          value={value.amount}
          min={1}
          max={10_000}
          integer
          onValueChange={(amount) => {
            // An emptied field keeps the last amount until a new one is typed.
            if (amount !== null) onChange({ ...value, amount });
          }}
        />
        <Select
          aria-label={t("Unit")}
          size="compact"
          value={value.unit}
          onValueChange={(next) => {
            const unit = PERIOD_UNITS.find((candidate) => candidate === next);
            if (unit) onChange({ ...value, unit });
          }}
          options={PERIOD_UNITS.map((unit) => ({ value: unit, label: UNIT_WORDS[unit].many }))}
        />
      </div>
      <Checkbox
        checked={value.includeCurrent}
        onCheckedChange={(includeCurrent) => onChange({ ...value, includeCurrent })}
      >
        {current}
      </Checkbox>
    </div>
  );
}
