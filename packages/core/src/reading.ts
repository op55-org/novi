import { z } from "zod";

/**
 * What a window of a table's reading carries beside its rows ("Large
 * tables" in the architecture; the view and the window are `view.ts`): the
 * reading it belongs to, and where its list goes on. Apart from `view.ts`
 * so that a run's stream (`result.ts`) can carry it.
 */

/**
 * A place the server gave: where a list of a reading goes on after a
 * window. It holds the shown values of the window's last row (or group)
 * in the reading's order, up to its first time, and how many rows before
 * it have them. Sealed with the installation's key and bound to its
 * reading, its list, and its order: opaque to the client, and refused
 * anywhere else.
 */
export const viewPlaceSchema = z.string().min(1).max(4096);

/**
 * A reading: the windows of one answer, read one after another as the
 * person scrolls. Its `token` is sealed by the server and bound to the
 * person and to what is read (a question at a revision with its values, a
 * card under its filters, a query); it holds the instant the answer's
 * relative periods are computed from and what the rows are of (a synced
 * source's copy, or a database's settings and metadata as they were). A
 * window of an expired reading is refused with `conflict`, and the table
 * starts a new one.
 */
export const viewReadingSchema = z.strictObject({
  token: z.string().min(1).max(4096),
  /** When the reading's first window was read (an ISO 8601 instant). */
  startedAt: z.string(),
  /** For a synced source: when the copy read was taken. Absent for a database queried where it is. */
  asOf: z.string().optional(),
  /**
   * How many rows the answer holds by the engine's statistics, where the
   * question reads one table whole and no row policy narrows it; null
   * otherwise. Never a count Novi ran.
   */
  estimate: z.number().nullable(),
  /**
   * The most rows a window may skip past a place: the server's setting. A
   * table stands for no more rows than this past the furthest it read, so
   * every row it shows can be read.
   */
  maxSkip: z.number().int().min(0),
});
export type ViewReading = z.infer<typeof viewReadingSchema>;

/**
 * Where a window leaves its list: `more` whether the list goes on past it;
 * `next` the place the window after it starts from, or null where there
 * is none to give (the list ended; or the window was read past rows it
 * skipped and all its rows tie, so a later window starts from an earlier
 * place); `stop` why the list cannot be read on past it at all, in words
 * for the person (its last row's values are too long to hold as a place,
 * or a value of the order cannot be compared exactly). A window of groups
 * says, for each group, how many rows it holds (`rows`) and how many rows
 * or groups opening it lists (`children`).
 */
export const viewWindowEndSchema = z.strictObject({
  reading: viewReadingSchema,
  more: z.boolean(),
  next: viewPlaceSchema.nullable(),
  stop: z.string().max(1000).optional(),
  groups: z
    .strictObject({
      rows: z.array(z.number().int().min(0)),
      children: z.array(z.number().int().min(0)),
    })
    .optional(),
});
export type ViewWindowEnd = z.infer<typeof viewWindowEndSchema>;

/** The event a window's stream ends with, after its `result`. */
export const viewWindowEventSchema = viewWindowEndSchema.extend({ type: z.literal("window") });
export type ViewWindowEvent = z.infer<typeof viewWindowEventSchema>;
