import {
  type BaseType,
  type FieldVisibility,
  type KnownSemanticType,
  SEMANTIC_TYPES,
  type TemporalStorage,
  typeFamily,
} from "@novi/core";
import { locale, t } from "../../../i18n/index.ts";

/**
 * How the data model screen names what the contract offers: the meanings
 * a field can have, where it is shown, and how a column stores times.
 */

/** A meaning's label and the group it is listed under. */
interface Meaning {
  label: string;
  group: string;
}

/** Every meaning the contract offers, with its label and group. */
export function meanings(): Record<KnownSemanticType, Meaning> {
  const keys = t("Keys");
  const text = t("Text");
  const numbers = t("Numbers");
  const places = t("Places");
  const times = t("Times");
  return {
    key: { label: t("Key of this table"), group: keys },
    "foreign-key": { label: t("Foreign key: points to another table"), group: keys },
    name: { label: t("Name"), group: text },
    title: { label: t("Title"), group: text },
    description: { label: t("Description"), group: text },
    category: { label: t("Category"), group: text },
    email: { label: t("Email address"), group: text },
    url: { label: t("Link"), group: text },
    "image-url": { label: t("Link to an image"), group: text },
    currency: { label: t("Currency amount"), group: numbers },
    percentage: { label: t("Percentage"), group: numbers },
    quantity: { label: t("Quantity"), group: numbers },
    score: { label: t("Score"), group: numbers },
    duration: { label: t("Duration"), group: numbers },
    latitude: { label: t("Latitude"), group: places },
    longitude: { label: t("Longitude"), group: places },
    country: { label: t("Country"), group: places },
    region: { label: t("Region or state"), group: places },
    city: { label: t("City"), group: places },
    "postal-code": { label: t("Postal code"), group: places },
    "created-at": { label: t("When it was created"), group: times },
    "updated-at": { label: t("When it last changed"), group: times },
    "birth-date": { label: t("Birth date"), group: times },
  };
}

/** The value a meaning select holds for "no particular meaning". */
export const NO_MEANING = "";

/** The meanings as a list of choices, keeping one the server sent that this version does not know. */
export function meaningChoices(
  current: string | null,
): { value: string; label: string; group?: string; keywords?: string }[] {
  const known = meanings();
  const choices: { value: string; label: string; group?: string; keywords?: string }[] = [
    { value: NO_MEANING, label: t("No particular meaning") },
    ...SEMANTIC_TYPES.map((type) => ({
      value: type,
      label: known[type].label,
      group: known[type].group,
      keywords: type,
    })),
  ];
  if (current !== null && !SEMANTIC_TYPES.some((type) => type === current)) {
    choices.push({ value: current, label: current, group: t("Other") });
  }
  return choices;
}

/** A meaning's label, or the meaning itself when this version does not know it. */
export function meaningLabel(type: string | null): string {
  if (type === null) return t("No particular meaning");
  const known = meanings() as Record<string, Meaning | undefined>;
  return known[type]?.label ?? type;
}

/** Where a field may be shown, as offered to administrators. */
export function visibilityChoices(): {
  value: FieldVisibility;
  label: string;
  description: string;
}[] {
  return [
    { value: "visible", label: t("Shown"), description: t("Offered everywhere.") },
    {
      value: "details",
      label: t("Only in details"),
      description: t("Offered in the builder, left out of a table's first columns."),
    },
    { value: "hidden", label: t("Hidden"), description: t("Not offered or shown.") },
  ];
}

/** Each way a column can store times, with a sentence and an example value. */
export function storageChoices(): Record<TemporalStorage, { label: string; description: string }> {
  return {
    instant: {
      label: t("A moment, with its time zone"),
      description: t("Such as 2026-03-01 14:30:00+01:00. The same instant everywhere."),
    },
    local: {
      label: t("A date and time, without a zone"),
      description: t("Such as 2026-03-01 14:30:00, read as a time in the data source's time zone."),
    },
    date: {
      label: t("A calendar day"),
      description: t("Such as 2026-03-01, with no time of day."),
    },
    "iso-text": {
      label: t("Text in ISO 8601 form"),
      description: t("Such as “2026-03-01T14:30:00Z”, stored as text."),
    },
    "epoch-seconds": {
      label: t("Seconds since 1970"),
      description: t("Such as 1772371800: a count of seconds since 1 January 1970, UTC."),
    },
    "epoch-ms": {
      label: t("Milliseconds since 1970"),
      description: t("Such as 1772371800000: a count of milliseconds since 1 January 1970, UTC."),
    },
  };
}

/** The value a storage select holds for "this column does not hold times". */
export const NOT_TIME = "none";

/**
 * The storage kinds that fit a column's type: a time column's own kinds;
 * for numbers and text, the kinds that make them hold times, or none.
 */
export function storagesFor(baseType: BaseType): { kinds: TemporalStorage[]; optional: boolean } {
  const family = typeFamily(baseType);
  if (family === "temporal") {
    return {
      kinds: ["instant", "local", "date", "iso-text", "epoch-seconds", "epoch-ms"],
      optional: false,
    };
  }
  if (family === "number") return { kinds: ["epoch-seconds", "epoch-ms"], optional: true };
  if (family === "string") return { kinds: ["iso-text"], optional: true };
  return { kinds: [], optional: true };
}

/** A row estimate as people read it: "about 1.2 billion rows". Never an exact count. */
export function rowEstimateText(estimate: number | null): string | null {
  if (estimate === null || !Number.isFinite(estimate) || estimate < 0) return null;
  if (estimate < 1000) return t("about {count} rows", { count: Math.round(estimate) });
  const amount = new Intl.NumberFormat(locale(), {
    notation: "compact",
    compactDisplay: "long",
    maximumSignificantDigits: 2,
  }).format(estimate);
  return t("about {amount} rows", { amount });
}

/** A table's name in the database, with its schema where it has one. */
export function databaseName(table: { schema: string | null; name: string }): string {
  return table.schema === null ? table.name : `${table.schema}.${table.name}`;
}
