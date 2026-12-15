import {
  type DateRange,
  dateRangeSchema,
  type Parameter,
  type ParameterType,
  type ParameterValue,
  type ParameterValues,
  parameterValuesSchema,
  TIME_UNITS,
} from "@novi/core";
import { hasValue, numberLiteral } from "@novi/query";
import { t } from "../../i18n/index.ts";

/**
 * A dashboard's filters in the page's address, so a filtered dashboard is
 * a link and the back button undoes a filter. Each filter is under its
 * slug:
 *
 * | In the address | Means |
 * | --- | --- |
 * | absent | The filter's default (none: not filtered) |
 * | empty text | Cleared, though it has a default |
 * | a value | That value: text, a number, a list of either, true or false, a day, or a range (below) |
 *
 * A number is kept as the text it was written as wherever a double would
 * change it (`9007199254740993`, `0.12345678901234567891`), from the address
 * and the controls to the server, which reads such text exactly.
 *
 * A range of dates is written `last-30-day` (relative: direction, amount,
 * unit, and `-incl` when the current one counts) or `2026-01-01~2026-01-31`
 * (between two days or instants, either end open). A value that does not
 * fit its filter is left out, so the filter falls back on its default.
 */

/**
 * Keys of the address the page itself keeps: the tab shown, the
 * auto-refresh interval, a question being placed, and a card expanded.
 * Each starts with `~`, which a filter's slug never holds (`[a-z0-9_-]`,
 * `parameterSchema`), so what the page keeps never meets a filter's value,
 * whatever a filter is called.
 */
export const PAGE_KEYS = {
  tab: "~tab",
  refresh: "~refresh",
  add: "~add",
  expand: "~expand",
} as const;

/** One of the page's own values in the address. */
export type PageKey = keyof typeof PAGE_KEYS;

/**
 * The keys an older address kept the tab and the auto-refresh under: read
 * where no filter of the dashboard has one as its slug, so a link from
 * before (a wall display refreshing itself) still works, and never given
 * to a new filter.
 */
const OLDER_PAGE_KEYS: Partial<Record<PageKey, string>> = { tab: "tab", refresh: "refresh" };

/** Where `search` holds the page's own `key` from an older address; undefined when a filter has it. */
function olderKey(
  search: Record<string, unknown>,
  key: PageKey,
  parameters: readonly Pick<Parameter, "slug">[],
): string | undefined {
  const older = OLDER_PAGE_KEYS[key];
  if (older === undefined || !Object.hasOwn(search, older)) return undefined;
  return parameters.some((parameter) => parameter.slug === older) ? undefined : older;
}

/** The page's own value for `key` in the address, as the address has it. */
export function pageValue(
  search: Record<string, unknown>,
  key: PageKey,
  parameters: readonly Pick<Parameter, "slug">[],
): unknown {
  if (Object.hasOwn(search, PAGE_KEYS[key])) return search[PAGE_KEYS[key]];
  const older = olderKey(search, key, parameters);
  return older === undefined ? undefined : search[older];
}

/**
 * The address with the page's own `key` set to `value`, or taken out
 * (undefined), and out from under an older address's key too; filters'
 * values untouched.
 */
export function withPageValue(
  search: Record<string, unknown>,
  key: PageKey,
  value: string | number | undefined,
  parameters: readonly Pick<Parameter, "slug">[],
): Record<string, unknown> {
  const next = { ...search };
  const older = olderKey(search, key, parameters);
  if (older !== undefined) delete next[older];
  if (value === undefined) delete next[PAGE_KEYS[key]];
  else next[PAGE_KEYS[key]] = value;
  return next;
}

const DAY = /^\d{4}-\d{2}-\d{2}$/;

/** A range of dates as the address writes it. */
export function encodeRange(range: DateRange): string {
  if (range.type === "relative") {
    return `${range.direction}-${range.amount}-${range.unit}${range.includeCurrent ? "-incl" : ""}`;
  }
  return `${range.from ?? ""}~${range.to ?? ""}`;
}

/** A range of dates from the address; undefined when the text is not one. */
export function decodeRange(text: string): DateRange | undefined {
  const relative = /^(last|next|current)-(\d{1,5})-([a-z]+?)(-incl)?$/.exec(text);
  if (relative) {
    const parsed = dateRangeSchema.safeParse({
      type: "relative",
      direction: relative[1],
      amount: Number(relative[2]),
      unit: TIME_UNITS.find((unit) => unit === relative[3]),
      includeCurrent: relative[4] !== undefined,
    });
    return parsed.success ? parsed.data : undefined;
  }
  const at = text.indexOf("~");
  if (at === -1) return undefined;
  const from = text.slice(0, at) || null;
  const to = text.slice(at + 1) || null;
  if (from === null && to === null) return undefined;
  const parsed = dateRangeSchema.safeParse({ type: "absolute", from, to });
  return parsed.success ? parsed.data : undefined;
}

/**
 * A number given as a number, or as text that is one: the number, or the
 * text as written (trimmed); undefined for anything else. Text is never
 * read through a double, so no digit is lost.
 */
export function numberValue(item: unknown): string | number | undefined {
  if (typeof item === "number") return Number.isFinite(item) ? item : undefined;
  if (typeof item !== "string") return undefined;
  const text = item.trim();
  return numberLiteral(text) === undefined ? undefined : text;
}

/** A value as the address holds it; undefined when the filter is at its default. */
export function encodeValue(parameter: Parameter, value: ParameterValue): unknown {
  if (!hasValue(value)) return "";
  if (parameter.type === "date-range") {
    const range = dateRangeSchema.safeParse(value);
    return range.success ? encodeRange(range.data) : "";
  }
  if (parameter.type === "number") {
    // A number a double holds exactly is written as one; any other stays its text.
    const plain = (item: unknown) => {
      const literal = typeof item === "string" ? numberLiteral(item.trim()) : undefined;
      return literal !== undefined && literal.as === undefined ? literal.value : item;
    };
    return Array.isArray(value) ? value.map(plain) : plain(value);
  }
  return value;
}

/** A value of the address read for its filter; undefined when it is not one. */
export function decodeValue(parameter: Parameter, raw: unknown): ParameterValue | undefined {
  if (raw === "" || raw === null) return null;
  const list = Array.isArray(raw) ? raw : [raw];
  switch (parameter.type) {
    case "text": {
      const texts = list.filter(
        (item): item is string | number => typeof item === "string" || typeof item === "number",
      );
      if (texts.length !== list.length) return undefined;
      const values = texts.map(String);
      return Array.isArray(raw) ? values : values[0];
    }
    case "number": {
      const numbers = list.map(numberValue);
      if (numbers.some((item) => item === undefined)) return undefined;
      const kept = numbers as (string | number)[];
      return Array.isArray(raw) ? kept : kept[0];
    }
    case "boolean":
      if (raw === true || raw === "true") return true;
      if (raw === false || raw === "false") return false;
      return undefined;
    case "date":
      return typeof raw === "string" && DAY.test(raw) ? raw : undefined;
    case "date-range":
      return typeof raw === "string" ? decodeRange(raw) : undefined;
  }
}

/** The values the address sets, by parameter id: only filters it names. */
export function readValues(
  parameters: readonly Parameter[],
  search: Readonly<Record<string, unknown>>,
): ParameterValues {
  const values: ParameterValues = {};
  const report = parameterValuesSchema.safeParse(search["~values"]).data;
  for (const parameter of parameters) {
    if (report && Object.hasOwn(report, parameter.id))
      values[parameter.id] = report[parameter.id] ?? null;
    if (!Object.hasOwn(search, parameter.slug)) continue;
    const value = decodeValue(parameter, search[parameter.slug]);
    if (value !== undefined) values[parameter.id] = value;
  }
  return values;
}

/**
 * The address's search with a filter set: its value, or its default
 * (`undefined`, which leaves it out).
 */
export function writeValue(
  search: Readonly<Record<string, unknown>>,
  parameter: Parameter,
  value: ParameterValue | undefined,
): Record<string, unknown> {
  const next: Record<string, unknown> = { ...search };
  const report = parameterValuesSchema.safeParse(next["~values"]).data;
  if (report) {
    delete report[parameter.id];
    next["~values"] = report;
  }
  if (value === undefined || (!hasValue(value) && !hasValue(parameter.default ?? null))) {
    delete next[parameter.slug];
  } else next[parameter.slug] = encodeValue(parameter, value);
  return next;
}

/** The address's search with every filter back to its default. */
export function resetValues(
  search: Readonly<Record<string, unknown>>,
  parameters: readonly Parameter[],
): Record<string, unknown> {
  const next: Record<string, unknown> = { ...search };
  delete next["~values"];
  for (const parameter of parameters) delete next[parameter.slug];
  return next;
}

/** The value a filter has now: the one set, or its default. */
export function currentValue(parameter: Parameter, values: ParameterValues): ParameterValue {
  return Object.hasOwn(values, parameter.id)
    ? (values[parameter.id] ?? null)
    : (parameter.default ?? null);
}

/** Whether a required filter is waiting for a value. */
export function needsValue(parameter: Parameter, values: ParameterValues): boolean {
  return parameter.required === true && !hasValue(currentValue(parameter, values));
}

/** The kinds of filter "Add a filter" offers, in its order. */
export function filterKinds(): { type: ParameterType; label: string }[] {
  return [
    { type: "text", label: t("Category or text") },
    { type: "number", label: t("Number") },
    { type: "date-range", label: t("Date range") },
    { type: "date", label: t("Single date") },
    { type: "boolean", label: t("Yes or no") },
  ];
}

/** A filter's kind, in words. */
export function kindName(type: ParameterType): string {
  return filterKinds().find((kind) => kind.type === type)?.label ?? type;
}

/** A slug for a filter's name: lower case, dashes, unique among the others and an older address's page keys. */
export function slugFor(name: string, taken: Iterable<string>): string {
  const base =
    name
      .normalize("NFKD")
      .replace(/[̀-ͯ]/g, "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 48) || "filter";
  const used = new Set([...taken, ...Object.values(OLDER_PAGE_KEYS)]);
  if (!used.has(base)) return base;
  for (let n = 2; ; n++) {
    const candidate = `${base}-${n}`;
    if (!used.has(candidate)) return candidate;
  }
}

/** A name not used by another filter: "Status", then "Status 2". */
export function uniqueName(name: string, taken: Iterable<string>): string {
  const used = new Set([...taken].map((each) => each.toLowerCase()));
  if (!used.has(name.toLowerCase())) return name;
  for (let n = 2; ; n++) {
    const candidate = `${name} ${n}`;
    if (!used.has(candidate.toLowerCase())) return candidate;
  }
}

/** The values to send for a run: those the address sets, for the filters the server knows. */
export function valuesFor(values: ParameterValues, known: ReadonlySet<string>): ParameterValues {
  return Object.fromEntries(Object.entries(values).filter(([id]) => known.has(id)));
}
