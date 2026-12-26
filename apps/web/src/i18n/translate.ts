/**
 * Translation. Every string a person reads is written in English in the code
 * and passed through `t`, which looks it up in the active catalog and fills
 * in its values:
 *
 * ```ts
 * t("Save question")
 * t("Moved {name} to the trash", { name })
 * t("{count} rows", { count })   // "1 row", "2,000 rows"
 * ```
 *
 * A message whose wording depends on a number is keyed by its plural English
 * form and given its forms in the catalog, by the categories of
 * `Intl.PluralRules` (`one`, `few`, `many`, `other`, ...). The count comes
 * from the value named `count`.
 */

/** A message's translation: one text, or one text per plural category (`other` required). */
export type Message = string | ({ other: string } & Partial<Record<Intl.LDMLPluralRule, string>>);

/** Messages by their English source text. */
export type Catalog = Readonly<Record<string, Message>>;

/** Values a message's `{name}` placeholders take. Numbers are written for the locale. */
export type MessageValues = Readonly<Record<string, string | number>>;

export type Translate = (source: string, values?: MessageValues) => string;

/**
 * Makes a translation function for a locale and its catalog. A source the
 * catalog lacks is shown as written, so English needs entries only for its
 * plurals.
 */
export function createTranslator(locale: string, catalog: Catalog): Translate {
  const plurals = new Intl.PluralRules(locale);
  const numbers = new Intl.NumberFormat(locale);
  return (source, values) => {
    // A source can be a name a plain object already has.
    const entry = (Object.hasOwn(catalog, source) ? catalog[source] : undefined) ?? source;
    let text: string;
    if (typeof entry === "string") {
      text = entry;
    } else {
      const count = values?.count;
      const category = typeof count === "number" ? plurals.select(count) : "other";
      text = entry[category] ?? entry.other;
    }
    if (values === undefined) return text;
    return text.replace(/\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (match, name: string) => {
      const value = values[name];
      if (value === undefined) return match;
      return typeof value === "number" ? numbers.format(value) : value;
    });
  };
}
