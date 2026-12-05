import { en } from "./en.ts";
import { type Catalog, createTranslator, type MessageValues, type Translate } from "./translate.ts";

export type { Catalog, Message, MessageValues, Translate } from "./translate.ts";
export { createTranslator } from "./translate.ts";

let active: Translate = createTranslator("en", en);
let activeLocale = "en";

/**
 * Translates a message to the active language and fills in its values.
 * See `translate.ts` for how messages and plurals are written.
 */
export function t(source: string, values?: MessageValues): string {
  return active(source, values);
}

/** Switches the language `t` translates to. Call before the app renders. */
export function setLocale(locale: string, catalog: Catalog): void {
  active = createTranslator(locale, catalog);
  activeLocale = locale;
}

/** The active locale, for formatting dates and numbers outside messages. */
export function locale(): string {
  return activeLocale;
}
