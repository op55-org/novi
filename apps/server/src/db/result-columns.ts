import { type QueryColumn, queryColumnSchema, resultColumnsSchema } from "@novi/core";
import { z } from "zod";

/** An edited SQL question has no current columns to carry its reservations. */
export const storedColumnsSchema = z.union([
  resultColumnsSchema,
  z.strictObject({
    version: z.literal(1),
    retiredNames: queryColumnSchema.shape.retiredNames.unwrap(),
  }),
]);

/** The private result_columns document, compared as a whole when a run saves columns. */
export type StoredColumns = z.infer<typeof storedColumnsSchema>;

/** What the current revision can offer to a builder, a snapshot or a reader. */
export function knownColumns(stored: StoredColumns): QueryColumn[] {
  return Array.isArray(stored) ? stored : [];
}

/** Reserved builder names follow the question even while its columns are unknown. */
export function reservations(stored: StoredColumns): string[] {
  return Array.isArray(stored) ? (stored[0]?.retiredNames ?? []) : stored.retiredNames;
}

/** Store the reservations once, even if a query ran without returning columns. */
export function withReservations(columns: QueryColumn[], retiredNames: string[]): StoredColumns {
  if (!retiredNames.length) return columns;
  const [first, ...rest] = columns;
  return first ? [{ ...first, retiredNames }, ...rest] : { version: 1, retiredNames };
}
