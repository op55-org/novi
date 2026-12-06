import { type AttributeValue, type UserAttributes, userAttributesSchema } from "@novi/core";
import { t } from "../../../i18n/index.ts";

/**
 * A person's attributes as the form edits them: one row per attribute, its
 * value as typed. Several values are typed with commas between them; a value
 * left as it was keeps the type it had (a number, true or false).
 */

export interface AttributeRow {
  /** Stable across edits, for React. */
  key: string;
  name: string;
  text: string;
  /** The saved value and how it was written, so an untouched value is sent back unchanged. */
  saved?: { value: AttributeValue; text: string };
}

let next = 0;
const newKey = () => `attribute-${++next}`;

/** A value as the form writes it: a list with commas between its values. */
export function attributeText(value: AttributeValue): string {
  return Array.isArray(value) ? value.join(", ") : String(value);
}

/** A whole number or decimal written plainly, without leading zeros (which an identifier keeps). */
const PLAIN_NUMBER = /^-?(0|[1-9]\d*)(\.\d+)?$/;

function oneValue(text: string): string | number {
  return PLAIN_NUMBER.test(text) && Number.isSafeInteger(Math.trunc(Number(text)))
    ? Number(text)
    : text;
}

/** A value from what was typed: a list where there are commas, a number where it is one. */
export function parseAttribute(text: string): AttributeValue {
  const parts = text
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part !== "");
  if (parts.length > 1) return parts.map(oneValue);
  return oneValue(text.trim());
}

/** A person's attributes as rows, by name. */
export function attributeRows(attributes: UserAttributes): AttributeRow[] {
  return Object.entries(attributes)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, value]) => ({
      key: newKey(),
      name,
      text: attributeText(value),
      saved: { value, text: attributeText(value) },
    }));
}

/** A row for a new attribute. */
export function emptyAttributeRow(): AttributeRow {
  return { key: newKey(), name: "", text: "" };
}

/** What is wrong with each row, by its key: a missing or repeated name, a missing value. */
export function attributeErrors(rows: readonly AttributeRow[]): Map<string, string> {
  const errors = new Map<string, string>();
  const seen = new Set<string>();
  for (const row of rows) {
    const name = row.name.trim();
    if (name === "") errors.set(row.key, t("Give the attribute a name."));
    else if (!userAttributesSchema.safeParse({ [name]: "" }).success)
      errors.set(row.key, t("Attribute names are letters, digits, _, . and -."));
    else if (seen.has(name)) errors.set(row.key, t("Each attribute needs its own name."));
    else if (row.text.trim() === "") errors.set(row.key, t("Give {name} a value.", { name }));
    seen.add(name);
  }
  return errors;
}

/** The attributes the rows hold. */
export function attributesOf(rows: readonly AttributeRow[]): UserAttributes {
  const attributes: Record<string, AttributeValue> = {};
  for (const row of rows) {
    const name = row.name.trim();
    if (name === "") continue;
    attributes[name] =
      row.saved && row.saved.text === row.text ? row.saved.value : parseAttribute(row.text);
  }
  return attributes;
}

/** Whether two sets of attributes hold the same names and values. */
export function sameAttributes(a: UserAttributes, b: UserAttributes): boolean {
  const keys = Object.keys(a);
  if (keys.length !== Object.keys(b).length) return false;
  return keys.every((key) => JSON.stringify(a[key]) === JSON.stringify(b[key]));
}
