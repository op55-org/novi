import { t } from "../../../i18n/index.ts";

/** The words of the data source screens' choices, so the form and the source's page say them alike. */

/** Who may use a new data source: the grant Everyone starts with. */
export type InitialAccess = "query" | "view" | "none";

/** The choices for who may use a new source, in the order they are offered. */
export function accessChoices(): { value: InitialAccess; label: string }[] {
  return [
    { value: "query", label: t("Everyone can build questions") },
    { value: "view", label: t("Everyone can see saved questions") },
    { value: "none", label: t("Administrators only") },
  ];
}

/** The sync intervals offered, in minutes. */
const SYNC_INTERVALS = [15, 60, 360, 1440, 10_080] as const;

function intervalLabel(minutes: number): string {
  switch (minutes) {
    case 15:
      return t("Every 15 minutes");
    case 60:
      return t("Every hour");
    case 360:
      return t("Every 6 hours");
    case 1440:
      return t("Every day");
    case 10_080:
      return t("Every week");
    default:
      return t("Every {count} minutes", { count: minutes });
  }
}

/** The choices for how often to sync, with the current one even when it is not a usual one. */
export function syncIntervalChoices(
  current: number,
  least = 0,
): { value: string; label: string }[] {
  // A source Novi copies may not sync more often than its service allows.
  const values: number[] = SYNC_INTERVALS.filter((minutes) => minutes >= least);
  if (!values.includes(current)) values.push(current);
  return values
    .sort((a, b) => a - b)
    .map((minutes) => ({ value: String(minutes), label: intervalLabel(minutes) }));
}

/** The time zones the browser knows, with UTC first, which its own list may leave out. */
export function timeZones(): string[] {
  let zones: string[] = [];
  try {
    zones = Intl.supportedValuesOf("timeZone");
  } catch {
    zones = [];
  }
  return ["UTC", ...zones.filter((zone) => zone !== "UTC")];
}
