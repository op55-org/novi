import "./filters.css";
import { settingsRoutes, type WeekStart } from "@novi/core";
import { type RelativeOptions, UNIT_WORDS } from "@novi/query";
import { useQuery } from "@tanstack/react-query";
import { apiQuery } from "../../api/index.ts";
import { t } from "../../i18n/index.ts";
import { Checkbox, DateField, NumberField, Select } from "../../ui/index.ts";

/**
 * Time in filters: the quick periods offered first, two days on the
 * calendar, and "the previous N units". The question builder and a
 * dashboard's date filters show the same controls with the same words.
 */

import {
  type DayRange,
  pickPeriods as periods,
  quickPeriods as quick,
  rangeDays,
} from "@novi/query";

export { type DayRange, type QuickPeriod, rangeDays, samePeriod } from "@novi/query";

/** Preset periods labeled in the active language. */
export const quickPeriods = () => quick(t);
/** Presets in the requested order. */
export const pickPeriods = (ids: readonly string[]) => periods(ids, t);

/**
 * The instance's report zone: undefined while it is read, which is only
 * where `needed`, and UTC where it could not be.
 */
export function useInstanceZone(needed = true): string | undefined {
  const settings = useQuery({ ...apiQuery(settingsRoutes.get), enabled: needed });
  return settings.data?.reportTimeZone ?? (settings.isError ? "UTC" : undefined);
}

/**
 * The zone a report's days are in, for the calendar and the words of its
 * time filters: the zone its answers are in (`answered`), else the one its
 * data source has (`named`), else the instance's report zone; UTC until
 * that is known.
 */
export function useReportZone(answered: string | undefined, named?: string | undefined): string {
  const instance = useInstanceZone(answered === undefined && named === undefined);
  return answered ?? named ?? instance ?? "UTC";
}

/**
 * The day the report's weeks start on: the one its query names, else the
 * instance's; Monday until that is known.
 */
export function useWeekStart(named?: WeekStart | undefined): WeekStart {
  const settings = useQuery({ ...apiQuery(settingsRoutes.get), enabled: named === undefined });
  return named ?? (settings.data?.weekStart as WeekStart | undefined) ?? 1;
}

/**
 * Two days on the calendar, either of which may be left open. An end
 * given as an instant (of a bucket drilled into, a range brushed on a
 * chart, a row policy) shows as its day in `timeZone`. Changing an end
 * writes that end alone: the other stays exactly as it was given, an
 * instant that instant, so nobody lets rows in or out at an end they did
 * not touch. `inclusiveEnd` says how an instant that ends the range reads
 * (see `rangeDays`).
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
  const change = (end: "from" | "to", day: string | null) => {
    // A day left half typed and put back as it was shown is no change.
    if (day !== shown[end]) onChange({ ...input, [end]: day });
  };
  return (
    <div className="filter-pair">
      <DateField
        size="compact"
        aria-label={t("First day")}
        day={shown.from}
        onDayChange={(day) => change("from", day)}
      />
      <span aria-hidden>–</span>
      <DateField
        size="compact"
        aria-label={t("Last day")}
        day={shown.to}
        onDayChange={(day) => change("to", day)}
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
          needed
          onValueChange={(amount) => onChange({ ...value, amount })}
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
