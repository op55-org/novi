import { VIZ_MESSAGES } from "@novi/viz";
import type { Catalog } from "./translate.ts";

/**
 * English, the source language. Sources are English already, so only
 * messages whose wording depends on a count need an entry here: the app's,
 * and those of the words drawings write themselves (`VIZ_MESSAGES`).
 */
export const en: Catalog = {
  ...VIZ_MESSAGES,
  "{count} rows": { one: "{count} row", other: "{count} rows" },
  "{count} items": { one: "{count} item", other: "{count} items" },
  "{count} selected": { one: "{count} selected", other: "{count} selected" },
  "Showing the first {count} rows": {
    one: "Showing the first row",
    other: "Showing the first {count} rows",
  },
  "First {count} rows": { one: "First row", other: "First {count} rows" },
  "Try again in {count} minutes.": {
    one: "Try again in {count} minute.",
    other: "Try again in {count} minutes.",
  },
  "Try again in {count} seconds.": {
    one: "Try again in {count} second.",
    other: "Try again in {count} seconds.",
  },
  "{count} tables": { one: "{count} table", other: "{count} tables" },
  "{count} fields": { one: "{count} field", other: "{count} fields" },
  "{count} of {total} tables match": {
    one: "{count} of {total} tables matches",
    other: "{count} of {total} tables match",
  },
  "about {count} rows": { one: "about {count} row", other: "about {count} rows" },
  "All {count} rows, read {date}": {
    one: "The only row, read {date}",
    other: "All {count} rows, read {date}",
  },
  "{count} rows sampled {date}": {
    one: "{count} row sampled {date}",
    other: "{count} rows sampled {date}",
  },
};
