import {
  exactGroupingSchema,
  fieldRefSchema,
  isNoviError,
  type Json,
  jsonSchema,
  NoviError,
  temporalStorageSchema,
} from "@novi/core";
import { customType } from "drizzle-orm/pg-core";
import { z } from "zod";

/**
 * JSON columns that hold documents with a shape `core` owns: queries,
 * visualizations, parameters, grants' row policies, settings. Each is
 * checked by its schema when written and again when read, so a document
 * from a newer release (an unknown `version`) or a damaged one is refused
 * rather than guessed at. A refused read fails only what reads that one
 * thing: listings leave it out, and its own page says what is wrong
 * (`content/unreadable.ts`).
 */

function check<T>(schema: z.ZodType<T>, value: unknown, what: string, when: "read" | "write"): T {
  const parsed = schema.safeParse(value);
  if (parsed.success) return parsed.data;
  const where = parsed.error.issues[0]?.path.join(".") || "(top)";
  const issues = parsed.error.issues.slice(0, 5).map((issue) => issue.message);
  if (when === "read") {
    throw new NoviError(
      "unsupported",
      "Something here was saved by a newer version of Novi. Update Novi to open it.",
      { details: { document: what, at: where, issues } },
    );
  }
  throw new NoviError("internal", `A ${what} could not be saved: it is not valid (at ${where}).`, {
    details: { issues },
  });
}

/** Whether `error` is a stored document's refusal to be read (`check`, when reading). */
export function isUnreadableDocument(error: unknown): boolean {
  return (
    isNoviError(error) &&
    error.code === "unsupported" &&
    typeof error.details?.document === "string"
  );
}

/** Whether a stored document's value is one `schema` reads. */
export function readsAs<T>(schema: z.ZodType<T>, value: unknown): value is T {
  return schema.safeParse(value).success;
}

/**
 * A `jsonb` column whose values `schema` checks both ways. `what` names the
 * document in error messages ("query", "row policy").
 */
export function document<T>(schema: z.ZodType<T>, what: string) {
  return customType<{ data: T; driverData: unknown }>({
    dataType: () => "jsonb",
    toDriver: (value) => JSON.stringify(check(schema, value, what, "write")),
    // Both drivers decode jsonb themselves, so a JSON string arrives as a JS string: never parse it again.
    fromDriver: (value) => check(schema, value, what, "read"),
  });
}

/** Any JSON object, for documents whose shape is open (audit details, job payloads). */
export const jsonObjectSchema: z.ZodType<Record<string, Json>> = z.record(z.string(), jsonSchema);

/** A list of property names, for what an administrator has edited. */
export const editedSchema = z.array(z.string().max(64)).max(64);

/**
 * What the last sync read from the database for a table's properties that
 * come from there, so an administrator's edit can be put back. A key that is
 * absent has not been read since this was first recorded.
 */
export const foundTableSchema = z.strictObject({
  description: z.string().nullable().optional(),
  mainTime: z.string().nullable().optional(),
  /** Why the last sync could not read the table: the rest is then what an earlier one found. */
  unread: z.string().optional(),
});
export type FoundTable = z.infer<typeof foundTableSchema>;

/**
 * For a field, its comment, time storage, proof of exact grouping,
 * the declared key with whether the database checks it, and the
 * database's spelling of its name where that is not the field's.
 */
export const foundFieldSchema = z.strictObject({
  storedAs: z.string().optional(),
  exactGrouping: exactGroupingSchema.optional(),
  description: z.string().nullable().optional(),
  temporalStorage: temporalStorageSchema.nullable().optional(),
  foreignKey: fieldRefSchema.extend({ enforced: z.boolean().optional() }).nullable().optional(),
});
export type FoundField = z.infer<typeof foundFieldSchema>;
