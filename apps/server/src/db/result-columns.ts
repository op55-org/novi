import { type QueryColumn, queryColumnSchema, resultColumnsSchema } from "@novi/core";
import { z } from "zod";

/** At saturation every ordinary name is reserved. No old reference can become valid again. */
export const RESERVATION_LIMIT = 4096;

const digests = queryColumnSchema.shape.retiredNames.unwrap();
const history = z.strictObject({
  generation: z.number().int().nonnegative(),
  retiredNames: digests.max(RESERVATION_LIMIT).nullable(),
});

/** The high water mark of generated names and the digests of retired ordinary names. */
export type Reservations = z.infer<typeof history>;

/** An edited SQL question keeps its last layout for comparison only. */
export const storedColumnsSchema = z.union([
  resultColumnsSchema,
  z.strictObject({ version: z.literal(1), retiredNames: digests }),
  history.extend({ version: z.literal(2), columns: resultColumnsSchema, pending: z.boolean() }),
]);

/** The private result_columns document, compared as a whole when a run saves columns. */
export type StoredColumns = z.infer<typeof storedColumnsSchema>;

/** The last known layout, including the one before a SQL edit. */
export function previousColumns(stored: StoredColumns): QueryColumn[] {
  if (Array.isArray(stored)) return stored;
  return stored.version === 2 ? stored.columns : [];
}

/** Raw layout of the current revision. Readers use availableColumns to enforce reservations. */
export function currentLayout(stored: StoredColumns): QueryColumn[] {
  if (!Array.isArray(stored) && stored.version === 2 && stored.pending) return [];
  return previousColumns(stored);
}

/** Read both forms of saved digests, including on questions awaiting a first run after an edit. */
export function reservations(stored: StoredColumns): Reservations {
  if (!Array.isArray(stored) && stored.version === 2)
    return { generation: stored.generation, retiredNames: stored.retiredNames };
  const names = Array.isArray(stored) ? (stored[0]?.retiredNames ?? []) : stored.retiredNames;
  return { generation: 0, retiredNames: names.length > RESERVATION_LIMIT ? null : names };
}

/** Keep a marker when leaving SQL, even if every ordinary name survives.
 * A builder edit must keep tracking those names across later revisions. */
export function withReservations(
  columns: QueryColumn[],
  state: Reservations,
  layout: "known" | "pending" | "builder" = "known",
): StoredColumns {
  if (layout === "known" && !state.generation && state.retiredNames?.length === 0) return columns;
  return { ...state, version: 2, columns, pending: layout === "pending" };
}
