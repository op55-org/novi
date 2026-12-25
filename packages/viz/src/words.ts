import { ownValue } from "./records.ts";

/**
 * The words a drawing writes itself: the empty group's name, the slice
 * that gathers small ones, and what a drawing says of rows it leaves out.
 * They are written in English and go through a translation an app gives
 * (`VizContext.translate`), keyed by their English text, as the names of
 * groups, visualizations, and settings do in the app. Without one they
 * are written in English.
 */

/** Values a message's `{name}` placeholders take; numbers are written for the locale. */
export type MessageValues = Readonly<Record<string, string | number>>;

/**
 * Translates a message, keyed by its English text, and fills in its
 * values. A message that counts takes the count as `count`: its English
 * plural forms are in `VIZ_MESSAGES`.
 */
export type Translate = (source: string, values?: MessageValues) => string;

/**
 * The English forms of this package's messages whose wording depends on a
 * count, by their source: what an app's English catalog needs beside the
 * sources themselves. Every other message is its own English text.
 */
export const VIZ_MESSAGES: Readonly<Record<string, { one: string; other: string }>> = {
  "{count} rows": { one: "{count} row", other: "{count} rows" },
  "{count} values": { one: "{count} value", other: "{count} values" },
  "{count} slices": { one: "{count} slice", other: "{count} slices" },
  "{count} spokes": { one: "{count} spoke", other: "{count} spokes" },
  "{count} flows": { one: "{count} flow", other: "{count} flows" },
  "{count} rows have no {column} and are not shown.": {
    one: "{count} row has no {column} and is not shown.",
    other: "{count} rows have no {column} and are not shown.",
  },
  "{count} rows have a {column} too large to draw and are not shown.": {
    one: "{count} row has a {column} too large to draw and is not shown.",
    other: "{count} rows have a {column} too large to draw and are not shown.",
  },
  "{count} rows have an infinite {column} and are not shown.": {
    one: "{count} row has an infinite {column} and is not shown.",
    other: "{count} rows have an infinite {column} and are not shown.",
  },
  "{count} rows have a negative {column} and are not shown.": {
    one: "{count} row has a negative {column} and is not shown.",
    other: "{count} rows have a negative {column} and are not shown.",
  },
  "{count} rows have a {column} of zero or less and are not shown.": {
    one: "{count} row has a {column} of zero or less and is not shown.",
    other: "{count} rows have a {column} of zero or less and are not shown.",
  },
  "{setting} could not be used as saved; {count} bands cover no part of the dial and are not shown.":
    {
      one: "{setting} could not be used as saved; {count} band covers no part of the dial and is not shown.",
      other:
        "{setting} could not be used as saved; {count} bands cover no part of the dial and are not shown.",
    },
  "{setting} could not be used as saved; {count} bands' colors cannot be used, and the automatic ones are shown.":
    {
      one: "{setting} could not be used as saved; a band's color cannot be used, and the automatic one is shown.",
      other:
        "{setting} could not be used as saved; {count} bands' colors cannot be used, and the automatic ones are shown.",
    },
  "{count} rows have a {column} that is not on the map and are not shown.": {
    one: "{count} row has a {column} that is not on the map and is not shown.",
    other: "{count} rows have a {column} that is not on the map and are not shown.",
  },
  "{count} rows have a {column} that no place has and are not shown.": {
    one: "{count} row has a {column} that no place has and is not shown.",
    other: "{count} rows have a {column} that no place has and are not shown.",
  },
  "{count} rows have no other {column} to compare with and are not shown.": {
    one: "{count} row has no other {column} to compare with and is not shown.",
    other: "{count} rows have no other {column} to compare with and are not shown.",
  },
  "{count} rows have the same {place} as a later row; the later one is shown.": {
    one: "{count} row has the same {place} as a later row; the later one is shown.",
    other: "{count} rows have the same {place} as a later row; the later one is shown.",
  },
  "{count} rows flow back to where they came from and are not shown.": {
    one: "{count} row flows back to where it came from and is not shown.",
    other: "{count} rows flow back to where they came from and are not shown.",
  },
  "{count} rows have an open or close outside their low and high and are not shown.": {
    one: "{count} row has an open or close outside its low and high and is not shown.",
    other: "{count} rows have an open or close outside their low and high and are not shown.",
  },
  "Only the first of {count} rows is shown.": {
    one: "Only the first of {count} rows is shown.",
    other: "Only the first of {count} rows is shown.",
  },
  "{count} earlier periods are not shown.": {
    one: "{count} earlier period is not shown.",
    other: "{count} earlier periods are not shown.",
  },
  "{count} rows end before they start and are not shown.": {
    one: "{count} row ends before it starts and is not shown.",
    other: "{count} rows end before they start and are not shown.",
  },
  "{count} earlier days are not shown, for want of room.": {
    one: "{count} earlier day is not shown, for want of room.",
    other: "{count} earlier days are not shown, for want of room.",
  },
  "{count} rows are not shown, for want of room.": {
    one: "{count} row is not shown, for want of room.",
    other: "{count} rows are not shown, for want of room.",
  },
  "{count} rows have no {column} and are drawn as still open.": {
    one: "{count} row has no {column} and is drawn as still open.",
    other: "{count} rows have no {column} and are drawn as still open.",
  },
  "{count} rows go past the ends set for the axis and are cut off.": {
    one: "{count} row goes past the ends set for the axis and is cut off.",
    other: "{count} rows go past the ends set for the axis and are cut off.",
  },
  "{count} rows go past the ends set for the dial and are cut off.": {
    one: "{count} row goes past the ends set for the dial and is cut off.",
    other: "{count} rows go past the ends set for the dial and are cut off.",
  },
  "{count} rows share a cell, and values of {column} cannot be combined.": {
    one: "{count} row shares a cell, and values of {column} cannot be combined.",
    other: "{count} rows share a cell, and values of {column} cannot be combined.",
  },
  "{count} saved settings could not be used.": {
    one: "{count} saved setting could not be used.",
    other: "{count} saved settings could not be used.",
  },
  "{count} smaller slices are gathered as “{other}”.": {
    one: "{count} smaller slice is gathered as “{other}”.",
    other: "{count} smaller slices are gathered as “{other}”.",
  },
  "{count} rows are not shown: their {column} is not among the {limit} with the most rows.": {
    one: "{count} row is not shown: its {column} is not among the {limit} with the most rows.",
    other:
      "{count} rows are not shown: their {column} is not among the {limit} with the most rows.",
  },
  "{count} rows are drawn in their group alone: their {column} is not among the {limit} largest.": {
    one: "{count} row is drawn in its group alone: its {column} is not among the {limit} largest.",
    other:
      "{count} rows are drawn in their group alone: their {column} is not among the {limit} largest.",
  },
  "{count} rows are not shown: their links are not among the {limit} widest.": {
    one: "{count} row is not shown: its link is not among the {limit} widest.",
    other: "{count} rows are not shown: their links are not among the {limit} widest.",
  },
  "{count} rows link something to itself and are not shown.": {
    one: "{count} row links something to itself and is not shown.",
    other: "{count} rows link something to itself and are not shown.",
  },
  "{count} rows have no {column}: what they name is drawn with no link.": {
    one: "{count} row has no {column}: what it names is drawn with no link.",
    other: "{count} rows have no {column}: what they name is drawn with no link.",
  },
  "Showing the first {count} rows.": {
    one: "Showing the first row.",
    other: "Showing the first {count} rows.",
  },
  "Showing the first {count} rows the database returned.": {
    one: "Showing the first row the database returned.",
    other: "Showing the first {count} rows the database returned.",
  },
  "Showing {count} rows, in no particular order.": {
    one: "Showing {count} row, in no particular order.",
    other: "Showing {count} rows, in no particular order.",
  },
};

/** The English translation: plural forms from `VIZ_MESSAGES`, numbers written for `locale`. */
export function english(locale = "en-US"): Translate {
  const plurals = new Intl.PluralRules("en-US");
  const numbers = new Intl.NumberFormat(locale);
  return (source, values) => {
    const forms = ownValue(VIZ_MESSAGES, source);
    const count = values?.count;
    const text =
      forms === undefined
        ? source
        : typeof count === "number" && plurals.select(count) === "one"
          ? forms.one
          : forms.other;
    if (values === undefined) return text;
    return text.replace(/\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (match, name: string) => {
      const value = values[name];
      if (value === undefined) return match;
      return typeof value === "number" ? numbers.format(value) : value;
    });
  };
}

/** The translation a context gives, else English in its locale. */
export function wordsOf(context: { translate?: Translate | undefined; locale: string }): Translate {
  return context.translate ?? english(context.locale);
}
