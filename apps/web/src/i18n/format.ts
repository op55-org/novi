import { locale } from "./index.ts";

const UNITS: [Intl.RelativeTimeFormatUnit, number][] = [
  ["year", 365 * 24 * 3600],
  ["month", 30 * 24 * 3600],
  ["week", 7 * 24 * 3600],
  ["day", 24 * 3600],
  ["hour", 3600],
  ["minute", 60],
];

/**
 * When something happened, relative to now: "5 minutes ago", "yesterday".
 * Older than a month, the date itself.
 */
export function formatRelative(iso: string, now: Date = new Date()): string {
  const then = new Date(iso);
  const seconds = (then.getTime() - now.getTime()) / 1000;
  const age = Math.abs(seconds);
  if (age >= 30 * 24 * 3600) return formatDate(iso);
  const relative = new Intl.RelativeTimeFormat(locale(), { numeric: "auto" });
  for (const [unit, size] of UNITS) {
    if (age >= size) return relative.format(Math.round(seconds / size), unit);
  }
  return relative.format(0, "second");
}

/** A date, written for the locale: "5 Dec 2026". */
export function formatDate(iso: string): string {
  return new Intl.DateTimeFormat(locale(), { dateStyle: "medium" }).format(new Date(iso));
}

/** A date and time, written for the locale. */
export function formatDateTime(iso: string): string {
  return new Intl.DateTimeFormat(locale(), { dateStyle: "medium", timeStyle: "short" }).format(
    new Date(iso),
  );
}

/**
 * When data was taken, as briefly as it is clear: the time alone on the
 * same day ("14:05"), the date and time otherwise ("9 Dec, 14:05").
 */
export function formatAsOf(iso: string, now: Date = new Date()): string {
  const then = new Date(iso);
  const sameDay = then.toDateString() === now.toDateString();
  return new Intl.DateTimeFormat(
    locale(),
    sameDay
      ? { timeStyle: "short" }
      : {
          day: "numeric",
          month: "short",
          ...(then.getFullYear() === now.getFullYear() ? {} : { year: "numeric" }),
          hour: "numeric",
          minute: "2-digit",
        },
  ).format(then);
}
