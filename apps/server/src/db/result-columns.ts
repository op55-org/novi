import { type QueryColumn, queryColumnSchema, resultColumnsSchema } from "@novi/core";
import { z } from "zod";

/** At saturation every ordinary name is reserved. No old reference can become valid again. */
export const RESERVATION_LIMIT = 4096;

const digests = queryColumnSchema.shape.retiredNames.unwrap();
const history = z.strictObject({
  generation: z.number().int().nonnegative(),
  retiredNames: digests.max(RESERVATION_LIMIT).nullable(),
});
// A pair reserves the name for one directly selected table field.
// A bare digest reserves it unconditionally. Both count as one name.
const digest = digests.element;
const reservationsSchema = history.extend({
  retiredNames: z
    .array(z.union([digest, z.tuple([digest, digest])]))
    .max(RESERVATION_LIMIT)
    .nullable(),
});

/** The high water mark of generated names and the digests of retired ordinary names. */
export type Reservations = z.infer<typeof reservationsSchema>;

/** An edited SQL question keeps its last layout for comparison only. */
export const storedColumnsSchema = z.union([
  resultColumnsSchema,
  z.strictObject({ version: z.literal(1), retiredNames: digests }),
  history.extend({ version: z.literal(2), columns: resultColumnsSchema, pending: z.boolean() }),
  reservationsSchema.extend({
    version: z.literal(3),
    columns: resultColumnsSchema,
    pending: z.boolean(),
  }),
]);

/** The private result_columns document, compared as a whole when a run saves columns. */
export type StoredColumns = z.infer<typeof storedColumnsSchema>;

/** The last known layout, including the one before a SQL edit. */
export function previousColumns(stored: StoredColumns): QueryColumn[] {
  if (Array.isArray(stored)) return stored;
  return stored.version === 1 ? [] : stored.columns;
}

/** Whether the columns are those of a query before this one, waiting for a run to tell which survived. */
export function awaitsRun(stored: StoredColumns): boolean {
  return !Array.isArray(stored) && (stored.version === 1 || stored.pending);
}

/** Raw layout of the current revision. Readers use availableColumns to enforce reservations. */
export function currentLayout(stored: StoredColumns): QueryColumn[] {
  return awaitsRun(stored) ? [] : previousColumns(stored);
}

/** Read both forms of saved digests, including on questions awaiting a first run after an edit. */
export function reservations(stored: StoredColumns): Reservations {
  if (!Array.isArray(stored) && stored.version !== 1)
    return { generation: stored.generation, retiredNames: stored.retiredNames };
  const names = Array.isArray(stored) ? (stored[0]?.retiredNames ?? []) : stored.retiredNames;
  return { generation: 0, retiredNames: names.length > RESERVATION_LIMIT ? null : names };
}

/**
 * What a document says, in the oldest form that can say it. How a layout
 * is stored changes with the release. What it says does not, so documents
 * are compared by this, and a digest kept from before an upgrade still
 * stands after it. For comparison only: never written back.
 */
export function plainForm(stored: StoredColumns) {
  const { generation, retiredNames } = reservations(stored);
  const pending = awaitsRun(stored);
  const [first, ...rest] = previousColumns(stored);
  const columns: QueryColumn[] = [];
  if (first) {
    const { retiredNames: _, ...column } = first;
    columns.push(column, ...rest);
  }
  if (!generation && retiredNames?.every((name) => typeof name === "string")) {
    if (pending && !first) return { version: 1, retiredNames };
    if (!pending && !retiredNames.length) return columns;
    if (!pending && columns[0]) return [{ ...columns[0], retiredNames }, ...rest];
  }
  return { generation, retiredNames, pending, columns };
}

/** A versioned layout must never revert to an array that a writer
 * from before the migration could still have in flight. */
export function withReservations(
  columns: QueryColumn[],
  state: Reservations,
  layout: "known" | "pending" | "saved" = "known",
): StoredColumns {
  if (layout === "known" && !state.generation && state.retiredNames?.length === 0) return columns;
  return { ...state, version: 3, columns, pending: layout === "pending" };
}
