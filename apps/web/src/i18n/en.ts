import type { Catalog } from "./translate.ts";

/**
 * English, the source language. Sources are English already, so only
 * messages whose wording depends on a count need an entry here.
 */
export const en: Catalog = {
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
};
