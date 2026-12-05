import type { EngineCapabilities } from "@novi/core";
import { t } from "../../../i18n/index.ts";

/**
 * The sentences the data source screens say about what a setting means,
 * so the form and the source's page say them alike.
 */

/** Who may use a new data source: the grant Everyone starts with. */
export type InitialAccess = "query" | "view" | "none";

/** The choices for who may use a new source, in the order they are offered. */
export function accessChoices(): { value: InitialAccess; label: string; description: string }[] {
  return [
    {
      value: "query",
      label: t("Everyone can build questions"),
      description: t(
        "Everyone can explore its tables and build their own questions and dashboards on it.",
      ),
    },
    {
      value: "view",
      label: t("Everyone can see saved questions"),
      description: t(
        "Everyone can see questions and dashboards built on it, but only administrators can build new ones.",
      ),
    },
    {
      value: "none",
      label: t("Administrators only"),
      description: t("Nobody else can use it until you give their groups access in Permissions."),
    },
  ];
}

/** How firmly the engine keeps Novi from writing, in a sentence. */
export function readOnlySentence(readOnly: EngineCapabilities["readOnly"]): string {
  switch (readOnly) {
    case "transaction":
      return t(
        "Novi also runs every query in a read-only transaction that it rolls back, so even an account that could write cannot change data through Novi.",
      );
    case "connection":
      return t(
        "Novi also opens this kind of database read-only, so nothing can be written through Novi.",
      );
    case "statement":
      return t(
        "Novi also runs every query in this kind of database's read-only mode, so nothing can be written through Novi.",
      );
    case "none":
      return t(
        "This kind of database cannot be told to only read, so an account that can only read is what keeps its data safe.",
      );
  }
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
export function syncIntervalChoices(current: number): { value: string; label: string }[] {
  const values: number[] = [...SYNC_INTERVALS];
  if (!values.includes(current)) values.push(current);
  return values
    .sort((a, b) => a - b)
    .map((minutes) => ({ value: String(minutes), label: intervalLabel(minutes) }));
}

/** The time zones the browser knows, for "read dates and times in". */
export function timeZones(): string[] {
  try {
    return Intl.supportedValuesOf("timeZone");
  } catch {
    return [];
  }
}
