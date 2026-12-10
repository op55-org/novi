import { type AttributeValue, type UserAttributes, userAttributesSchema } from "@novi/core";
import { t } from "../../../i18n/index.ts";

/**
 * A person's attributes as the form edits them: one row per attribute, and
 * each of its values an entry of its own, as the filter editors' value
 * lists hold them. One entry is one value; two or more are a list. Values
 * are kept exactly as written: text keeps its blanks and its commas, and a
 * number stays the text it was typed as unless it is known to survive as a
 * number. A value left as it came is sent back as it came.
 */

/** One value of an attribute. */
export interface AttributeEntry {
  /** Stable across edits, for React. */
  key: string;
  /** The value as shown and typed. */
  text: string;
  /** The value as it came from the server, when it did: sent back as it is. */
  saved?: string | number | boolean;
}

export interface AttributeRow {
  /** Stable across edits, for React. */
  key: string;
  name: string;
  /** Its values, each entered on its own. */
  entries: AttributeEntry[];
  /** What is typed in its field and not yet an entry: a value too, when it is not blank. */
  typing: string;
  /** The value as it came from the server, sent back unchanged while its entries are untouched. */
  saved?: { value: AttributeValue; entries: readonly AttributeEntry[] };
}

let next = 0;
const newKey = () => `attribute-${++next}`;

/** A value as the form shows it. */
function textOf(value: string | number | boolean): string {
  return typeof value === "string" ? value : String(value);
}

/**
 * A typed value: a number when the text is one a JavaScript number holds
 * exactly as written (`12`, `-0.5`), else the text as typed, blanks and
 * all (`040`, `1.50`, `9007199254740993`, ` North `).
 */
export function typedValue(text: string): string | number {
  const number = Number(text);
  if (text.trim() === "" || !Number.isFinite(number) || String(number) !== text) return text;
  return Number.isInteger(number) && !Number.isSafeInteger(number) ? text : number;
}

/** An entry for a value typed in the form. */
export function typedEntry(text: string): AttributeEntry {
  return { key: newKey(), text };
}

/** A person's attributes as rows, by name. */
export function attributeRows(attributes: UserAttributes): AttributeRow[] {
  return Object.entries(attributes)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, value]) => {
      const entries = (Array.isArray(value) ? value : [value]).map((one) => ({
        key: newKey(),
        text: textOf(one),
        saved: one,
      }));
      return { key: newKey(), name, entries, typing: "", saved: { value, entries } };
    });
}

/** A row for a new attribute. */
export function emptyAttributeRow(): AttributeRow {
  return { key: newKey(), name: "", entries: [], typing: "" };
}

/** A row's entries with what is typed in its field, if anything is: blanks alone are a value. */
function allEntries(row: AttributeRow): AttributeEntry[] {
  return row.typing === "" ? row.entries : [...row.entries, typedEntry(row.typing)];
}

/**
 * What is wrong with each row, by its key: a missing or repeated name, a
 * name a provider gives (`given`, by attribute name, the provider's name),
 * a missing value.
 */
export function attributeErrors(
  rows: readonly AttributeRow[],
  given: ReadonlyMap<string, string> = new Map(),
): Map<string, string> {
  const errors = new Map<string, string>();
  const seen = new Set<string>();
  for (const row of rows) {
    const name = row.name.trim();
    const provider = given.get(name);
    if (name === "") errors.set(row.key, t("Give the attribute a name."));
    else if (!userAttributesSchema.safeParse({ [name]: "" }).success)
      errors.set(row.key, t("Attribute names are letters, digits, _, . and -."));
    else if (seen.has(name)) errors.set(row.key, t("Each attribute needs its own name."));
    else if (provider !== undefined)
      errors.set(row.key, t("{provider} gives {name}.", { provider, name }));
    else if (allEntries(row).length === 0) errors.set(row.key, t("Give {name} a value.", { name }));
    seen.add(name);
  }
  return errors;
}

/** A row's value: as it came while untouched; else one value, or a list of several. */
function rowValue(row: AttributeRow): AttributeValue | undefined {
  const entries = allEntries(row);
  if (
    row.saved &&
    entries.length === row.saved.entries.length &&
    entries.every((entry, index) => entry === row.saved?.entries[index])
  ) {
    return row.saved.value;
  }
  if (entries.length === 0) return undefined;
  const values = entries.map((entry) => entry.saved ?? typedValue(entry.text));
  const [only] = values;
  if (values.length === 1 && only !== undefined) return only;
  // A list holds text and numbers.
  return values.map((value) => (typeof value === "boolean" ? String(value) : value));
}

/** The attributes the rows hold. */
export function attributesOf(rows: readonly AttributeRow[]): UserAttributes {
  const attributes: Record<string, AttributeValue> = {};
  for (const row of rows) {
    const name = row.name.trim();
    const value = rowValue(row);
    if (name === "" || value === undefined) continue;
    attributes[name] = value;
  }
  return attributes;
}

/** Whether two sets of attributes hold the same names and values, of the same types. */
export function sameAttributes(a: UserAttributes, b: UserAttributes): boolean {
  const keys = Object.keys(a);
  if (keys.length !== Object.keys(b).length) return false;
  return keys.every((key) => JSON.stringify(a[key]) === JSON.stringify(b[key]));
}
