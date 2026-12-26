import { z } from "zod";

/** Any JSON value. Used for settings and options whose shape another schema owns. */
export type Json = string | number | boolean | null | Json[] | { [key: string]: Json };

/** Whether a value is a JSON object: not a list, not null. */
export const isJsonObject = (value: Json | undefined): value is { [key: string]: Json } =>
  value !== null && value !== undefined && typeof value === "object" && !Array.isArray(value);

export const jsonSchema: z.ZodType<Json> = z.lazy(() =>
  z.union([
    z.string(),
    z.number(),
    z.boolean(),
    z.null(),
    z.array(jsonSchema),
    z.record(z.string(), jsonSchema),
  ]),
);

/**
 * JSON text with every object's keys in order, so that two values which say
 * the same give the same text whatever order they were written or read back
 * in (`jsonb` keeps an order of its own). A property that is undefined is
 * left out.
 */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (typeof value === "object" && value !== null) {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, each]) => each !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([key, each]) => `${JSON.stringify(key)}:${canonicalJson(each)}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

/**
 * What a column holds, as Novi sees it. Drivers map each database type to one
 * of these. How its values travel in a result is the column's `encoding`
 * (see `ResultColumn`).
 *
 * | Base type | Holds |
 * | --- | --- |
 * | `string` | Text. |
 * | `integer`, `float`, `decimal` | Numbers. |
 * | `boolean` | True or false. |
 * | `date` | A calendar day. |
 * | `datetime` | An instant, or a date and time without a zone, read in the data source's zone. |
 * | `time` | A time of day, as `HH:MM:SS`. |
 * | `json` | A JSON document, as text. |
 * | `binary` | Bytes; results carry a placeholder such as `<12 bytes>`. |
 * | `unknown` | Anything else, in the database's text form. |
 */
export const BASE_TYPES = [
  "string",
  "integer",
  "float",
  "decimal",
  "boolean",
  "date",
  "datetime",
  "time",
  "json",
  "binary",
  "unknown",
] as const;
export const baseTypeSchema = z.enum(BASE_TYPES);
export type BaseType = z.infer<typeof baseTypeSchema>;

/** The broad kind of a base type, which is what most of the app branches on. */
export type TypeFamily = "number" | "string" | "temporal" | "boolean" | "other";

const FAMILIES: Record<BaseType, TypeFamily> = {
  string: "string",
  integer: "number",
  float: "number",
  decimal: "number",
  boolean: "boolean",
  date: "temporal",
  datetime: "temporal",
  time: "other",
  json: "other",
  binary: "other",
  unknown: "other",
};

export function typeFamily(type: BaseType): TypeFamily {
  return FAMILIES[type];
}

export const isTemporal = (type: BaseType): boolean => FAMILIES[type] === "temporal";

/**
 * What a column means, beyond its type. Sync infers it; admins may change it.
 * It drives defaults: which column is a chart's x axis, how a value is
 * written, which columns a dashboard filter can be wired to. The list is open:
 * unknown values are kept and treated as no semantic type.
 */
export const SEMANTIC_TYPES = [
  "key",
  "foreign-key",
  "name",
  "title",
  "description",
  "category",
  "email",
  "url",
  "image-url",
  "currency",
  "percentage",
  "quantity",
  "score",
  "duration",
  "latitude",
  "longitude",
  "country",
  "region",
  "city",
  "postal-code",
  "created-at",
  "updated-at",
  "birth-date",
] as const;
export type KnownSemanticType = (typeof SEMANTIC_TYPES)[number];
export const semanticTypeSchema = z.string().min(1).max(64);
export type SemanticType = KnownSemanticType | (string & {});

/** Units a time can be truncated to, and counted in. */
export const TIME_UNITS = ["minute", "hour", "day", "week", "month", "quarter", "year"] as const;
export const timeUnitSchema = z.enum(TIME_UNITS);
export type TimeUnit = z.infer<typeof timeUnitSchema>;

/**
 * What a time grouping (`time-bucket`) says in place of a unit to take the
 * one that fits the period being shown: decided by `@novi/query` (its
 * `automatic.ts`) when a run is prepared. It is what was asked, never what
 * was done: a compiler and a result's column only ever hold a `TimeUnit`.
 *
 * The query's version does not step for it. A release that does not know it
 * finds no such unit where it checks the call's options, and refuses the
 * question; every query written before reads as it did.
 */
export const AUTOMATIC_UNIT = "auto";

/** Parts of a time that can be extracted as a number ("hour of day"). */
export const TIME_PARTS = [
  "minute-of-hour",
  "hour-of-day",
  "day-of-week",
  "day-of-month",
  "day-of-year",
  "week-of-year",
  "month-of-year",
  "quarter-of-year",
  "year",
] as const;
export const timePartSchema = z.enum(TIME_PARTS);
export type TimePart = z.infer<typeof timePartSchema>;

/**
 * The day a week starts on, 0 for Sunday to 6 for Saturday. Days of the week
 * are numbered 1 to 7 from that day, on every engine.
 */
export const weekStartSchema = z.number().int().min(0).max(6);
export type WeekStart = 0 | 1 | 2 | 3 | 4 | 5 | 6;

/** An IANA time zone name such as `Europe/Podgorica`, or `UTC`. */
export const timeZoneSchema = z
  .string()
  .min(1)
  .max(64)
  .refine(
    (zone) => {
      try {
        new Intl.DateTimeFormat("en-US", { timeZone: zone });
        return true;
      } catch {
        return false;
      }
    },
    { message: "Not a time zone this server knows." },
  );

export const sortDirectionSchema = z.enum(["asc", "desc"]);

/**
 * How a field's values are written and colored for people: Herceg's field
 * display settings (`format`, `missing`, `mappings`, `thresholds`, `link`,
 * `min`, `max`), stored as they are so that one vocabulary serves chart axes,
 * tooltips, legends, grid cells, and tiles. `@novi/viz` checks them against
 * Herceg and turns them into field rules; see Herceg's "Field displays" guide.
 */
export const fieldDisplaySchema = z.record(z.string().max(32), jsonSchema);
export type FieldDisplay = z.infer<typeof fieldDisplaySchema>;
