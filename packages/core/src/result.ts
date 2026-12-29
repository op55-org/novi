import { z } from "zod";
import { temporalStorageSchema } from "./metadata.ts";
import { viewWindowEventSchema } from "./reading.ts";
import {
  type BaseType,
  baseTypeSchema,
  fieldDisplaySchema,
  semanticTypeSchema,
  timeUnitSchema,
  weekStartSchema,
} from "./types.ts";

/** The version of the result documents this release writes. */
export const RESULT_VERSION = 1;

/**
 * The longest a sealed list of an answer's columns may be, in characters
 * (`ResultSet.sealedColumns`): a thousand columns' names and types, sealed.
 */
export const SEALED_COLUMNS_LENGTH = 1_048_576;

/**
 * How one column's values travel. The encoding is chosen per column, never
 * per value, from the column's base type:
 *
 * | Encoding | Values | Used for |
 * | --- | --- | --- |
 * | `f64` | `(number \| null)[]` | Numbers. `lossy` is set when a value could not be held exactly. |
 * | `epoch-ms` | `(number \| null)[]` | Dates and datetimes, as instants. A date is midnight of the day in the result's time zone. |
 * | `bool` | `(boolean \| null)[]` | Booleans. |
 * | `string` | `(string \| null)[]` | Text; also integers too large for a double (identifiers), in digits. |
 * | `dict` | `{ codes, dictionary }` | Text with few distinct values: `codes[i]` indexes `dictionary`, -1 for missing. |
 *
 * Not-a-number and infinite values arrive as null, with `nonFinite` set:
 * an engine's infinite dates and times outside the range of epoch
 * milliseconds among them.
 */
export const COLUMN_ENCODINGS = ["f64", "epoch-ms", "bool", "string", "dict"] as const;
export const columnEncodingSchema = z.enum(COLUMN_ENCODINGS);
export type ColumnEncoding = z.infer<typeof columnEncodingSchema>;

/** The field a column's values come from, when they come from one unchanged, truncated, or binned. */
export const fieldOriginSchema = z.object({
  schema: z.string().nullable(),
  table: z.string(),
  column: z.string(),
  /** The foreign keys followed from the query's source to reach the table, if any. */
  via: z.array(z.string()).optional(),
  /**
   * The data source of the table, where it is not the query's own: a table
   * a join reads of another data source, or one a question of another data
   * source reads. Its foreign keys lead within that data source only.
   */
  datasourceId: z.string().optional(),
});
export type FieldOrigin = z.infer<typeof fieldOriginSchema>;

/**
 * A column a query returns, described before it runs. `describe()` in
 * `@novi/query` computes these from a structured query; for a native query
 * they come from what the driver reports. Results match them by position.
 */
export const queryColumnSchema = z.object({
  /** Its stable name, unique among the query's columns. */
  name: z.string(),
  /** The driver's original name, including blanks and duplicates, where recorded for a native query. */
  reportedName: z.string().optional(),
  /** On the first remembered SQL column, digests of builder names reserved for lost positions. */
  retiredNames: z.array(z.string().length(64)).optional(),
  /** What people see: the field's display name, or one made from the expression. */
  displayName: z.string(),
  baseType: baseTypeSchema,
  semanticType: semanticTypeSchema.optional(),
  /** What made it: a grouping, an aggregation, or neither (a table's column, a custom column, SQL). */
  kind: z.enum(["breakout", "aggregation", "raw"]),
  /** Whether charts should treat it as something to group by or something to measure. */
  role: z.enum(["dimension", "measure"]),
  /** The unit a time was truncated to, when it was. */
  unit: timeUnitSchema.optional(),
  /** The bins a number was put in, when it was: values are each bin's lower edge. */
  binning: z.object({ width: z.number(), origin: z.number() }).optional(),
  /**
   * Set on an aggregation whose values add up: its value over several groups
   * together is the sum of theirs (sums and counts, not averages or distinct
   * counts). Charts and tables total only such columns.
   */
  additive: z.boolean().optional(),
  field: fieldOriginSchema.optional(),
  /** How values are written, from the field's metadata. */
  display: fieldDisplaySchema.optional(),
  /** A formula chosen by the author, distinct from a raw output of unknown type. */
  calculated: z.literal(true).optional(),
  /** Which reading of a transferred time preserves its original key. */
  keyReading: z.string().optional(),
  /** Evidence about the stored representation from the source of a loaded input. */
  keyForm: z
    .object({
      storage: temporalStorageSchema.optional(),
      spelling: z.string().optional(),
      /** No value was loaded, so none of its spelling is known. */
      empty: z.literal(true).optional(),
      lost: z.literal(true).optional(),
    })
    .optional(),
  /** The combining engine groups this loaded column by exact equality. */
  exactGrouping: z.literal(true).optional(),
  /**
   * Set on a SQL question's column of `unknown` type whose values were of more
   * than one kind. Without it, none was there to read a kind from.
   */
  mixed: z.literal(true).optional(),
  /**
   * Set on a SQL question's column of whole numbers where one was past 2^53, so
   * a double does not hold it: with a fraction beside it, the column is `mixed`.
   */
  digits: z.literal(true).optional(),
  /** The type as the database names it, where known. */
  databaseType: z.string().optional(),
});
export type QueryColumn = z.infer<typeof queryColumnSchema>;

/** A column of a result: its description, and how its values travel. */
export const resultColumnSchema = queryColumnSchema.extend({
  encoding: columnEncodingSchema,
  /**
   * Set when a value could not be held exactly: a number with more digits
   * than a double holds, or a value that could not be read (`unread`).
   */
  lossy: z.boolean().optional(),
  /**
   * Set beside `lossy` when a value could not be read as the column's type
   * and arrived as null, as text in a column of numbers.
   */
  unread: z.boolean().optional(),
  /** Set when not-a-number or infinite values were replaced by null. */
  nonFinite: z.boolean().optional(),
});
export type ResultColumn = z.infer<typeof resultColumnSchema>;

/** What a result's column is, without how the values of this one answer travelled. */
export function asQueryColumn(column: ResultColumn): QueryColumn {
  const { encoding: _e, lossy: _l, unread: _u, nonFinite: _n, ...described } = column;
  return described;
}

/**
 * What the compiler promises about a column of a statement it wrote, so that
 * a driver's values can be turned into a result's without trusting the type
 * the engine reports (SQLite reports none for an expression):
 *
 * | `time` | The driver's value is |
 * | --- | --- |
 * | `instant` | A point in time: epoch milliseconds, or text with an offset. |
 * | `report-local` | A date and time on the report zone's clock (a truncated bucket). |
 * | `source-local` | A date and time on the data source zone's clock (a column stored without a zone). |
 * | `date` | A calendar day, which becomes its midnight in the report zone. |
 */
export interface ColumnDecoding {
  baseType: BaseType;
  /** A check of an input key. Its name and position are part of the statement cache key. */
  transferCheck?: string;
  time?: "instant" | "report-local" | "source-local" | "date" | undefined;
}

/** A named test on the values handed over by the source, before any conversion. */
export interface TransferCheck {
  /** A source can return a lossless reading tied to one spelling. The
   * spelling must agree throughout a column and across both inputs. */
  accepts(
    value: unknown,
    sourceZone: string,
  ): boolean | { value: string | number; spelling: string };
  /**
   * What the check's own statement adds to each text to carry its evidence:
   * the most UTF-8 bytes it adds to one, and how to take them off again
   * before the text is loaded. It is Novi's and not the person's, so it is
   * never charged to a limit a person set; the driver is given room for it
   * apart.
   */
  marker?: { bytes: number; remove(text: string): string };
}

export const columnDataSchema = z.union([
  z.array(z.number().nullable()),
  z.array(z.string().nullable()),
  z.array(z.boolean().nullable()),
  z.object({ codes: z.array(z.number().int()), dictionary: z.array(z.string()) }),
]);
export type ColumnData = z.infer<typeof columnDataSchema>;

/**
 * What a query returned, column by column: `data[i]` holds the values of
 * `columns[i]` in its encoding, each `rowCount` long.
 */
export const resultSetSchema = z.object({
  version: z.literal(RESULT_VERSION),
  /** Identifies this run: in the execution log, and as a cache key for what is built from the result. */
  runId: z.string(),
  /** The zone times were truncated in and dates stand in. Charts and tables write times in it. */
  timeZone: z.string(),
  /**
   * The day weeks started on in this run: the query's own, else the
   * installation's. A chart that lays days out in weeks starts them on it.
   * Absent in a result nobody ran (an example), where weeks start on Monday.
   */
  weekStart: weekStartSchema.optional(),
  columns: z.array(resultColumnSchema),
  data: z.array(columnDataSchema),
  rowCount: z.number().int().min(0),
  /** Whether a row or size limit cut the result short. */
  truncated: z.boolean(),
  /**
   * Set where the rows come in no particular order: the question's last
   * step has no sort, so a limit on it takes some rows, the ones the engine
   * gave first. `of` is how many rows the table holds, from the engine's
   * statistics, where the question reads one table whole, no row policy
   * narrows it, and the engine keeps a count; null otherwise. Absent for
   * rows in an order and for a question written in SQL.
   */
  someRows: z.object({ of: z.number().nullable() }).optional(),
  /**
   * For a result a limit cut: whether its table reads on past it, a window
   * at a time, in the order its rows came in ("Large tables" in the
   * architecture): `true`, or why not, in the code and words a window of
   * it would be refused with (its rows come in no particular order, which
   * a header's sort reads on; a limit of its own picks them; a column the
   * database cannot sort; a language that cannot be read so). Absent where
   * nothing was cut.
   */
  readsOn: z
    .union([
      z.literal(true),
      z.strictObject({ code: z.string().max(64), message: z.string().max(1000) }),
    ])
    .optional(),
  /**
   * Beside `readsOn`: how the database the table reads on in finds two
   * texts equal, as its dialect declares (`textOrderTotal`): only when they
   * are the same text (`identical`), or by a collation of its own that sets
   * case, accents, or blanks aside (`source`), so groups of its text are
   * made by it. Absent, a table takes it to be the database's own.
   */
  textEquality: z.enum(["identical", "source"]).optional(),
  /**
   * Beside `readsOn` for an answer of SQL: its columns as the server read
   * them, sealed for the person and the statement that ran. A window of
   * its table sends it back (`columns` of the window routes), so the
   * columns a window reads are the statement's own, never what a page
   * says they are.
   */
  sealedColumns: z.string().min(1).max(SEALED_COLUMNS_LENGTH).optional(),
  /** How long the data source took, in milliseconds. */
  durationMs: z.number().min(0),
  /**
   * When the data source answered: the instant the rows are of (an ISO
   * 8601 instant). For a result from the cache, when it was computed; for
   * one shared with another run's execution, when that execution's source
   * answered.
   */
  computedAt: z.string(),
  /**
   * Whether the rows were kept from an earlier execution (the cache) and may
   * be older than their data; over several data sources, whether any input's
   * were, and `computedAt` is then the oldest's. False where they were read now, and for an
   * answer kept with the copy it was read from (`asOf`), which that copy
   * would give again.
   */
  fromCache: z.boolean(),
  /**
   * For a data source Novi copies from a service and queries in a store of
   * its own: when the copy the statement read was taken (an ISO 8601
   * instant). Absent for a database queried where it is.
   */
  asOf: z.string().optional(),
});
export type ResultSet = z.infer<typeof resultSetSchema>;

/**
 * What a result says of its rows where they come in no particular order
 * (`someRows`): `of`, the rows they are some of where that is known and
 * more than the result holds, else null (they are the rows the database
 * returned first). Undefined for rows in an order. The line under an
 * answer and a drawing's notice both say it, from this one rule.
 */
export function someRowsOf(
  result: Pick<ResultSet, "someRows" | "rowCount">,
): { of: number | null } | undefined {
  const some = result.someRows;
  if (some === undefined) return undefined;
  const of = some.of;
  return { of: of !== null && Number.isFinite(of) && of > result.rowCount ? of : null };
}

const clickedColumnValue = z.union([z.string(), z.number(), z.boolean(), z.null()]);

const clickedRangeSchema = z.object({
  column: z.string(),
  from: z.union([z.string(), z.number()]),
  to: z.union([z.string(), z.number()]),
  closed: z.literal(true).optional(),
});

/**
 * What a clicked item stands for in one grouping of its result: the
 * column's value (times as epoch milliseconds), or a range from `from`
 * (included) to `to` (not included, unless `closed`: the last bin of a
 * chart's own binning, which holds its largest value) for a time bucket
 * or a bin.
 */
export const clickedGroupingSchema = z.union([
  z.object({ column: z.string(), value: clickedColumnValue }),
  clickedRangeSchema,
]);
export type ClickedGrouping = z.infer<typeof clickedGroupingSchema>;

/** The groups a clicked number counts, where the click's other values do not say them by themselves. */
const countedGroups = {
  /**
   * The groups of the result the number is of, each by the values of its
   * groupings: a day's hours, the two years an arrow goes between. In a
   * question of rows, which has no groups, each number its rows hold, where
   * a chart leaves out others that hold the click's other values. Empty
   * where what was clicked cannot say them.
   */
  of: z.array(z.array(clickedGroupingSchema)),
  /** They are every group of the result that holds the click's other values. */
  whole: z.literal(true).optional(),
};

/**
 * What a click on a chart or table stands for in one column of its result:
 * a grouping's value or range (`clickedGroupingSchema`), or the number the
 * clicked item shows. A number of one row of the result is its value. One
 * of several rows, or of a part of what the click's other values name (the
 * one hour of a day the result holds), says the groups it counts (`of`), so
 * a drill opens their rows and no others.
 *
 * `@novi/viz` reads clicks into these; `@novi/query` turns them into drills.
 */
export const clickedValueSchema = z.union([
  z.object({
    column: z.string(),
    value: clickedColumnValue,
    of: countedGroups.of.optional(),
    whole: countedGroups.whole,
  }),
  clickedRangeSchema,
  z.object({ column: z.string(), ...countedGroups }),
]);
export type ClickedValue = z.infer<typeof clickedValueSchema>;

/** The value at `row` of a column's data, whatever its encoding. */
export function valueAt(data: ColumnData, row: number): string | number | boolean | null {
  if (Array.isArray(data)) return data[row] ?? null;
  const code = data.codes[row];
  return code === undefined || code < 0 ? null : (data.dictionary[code] ?? null);
}

/** The rows of a result as objects, for code that wants them that way (tests, small tables). */
export function resultRows(result: ResultSet): Record<string, string | number | boolean | null>[] {
  const rows: Record<string, string | number | boolean | null>[] = [];
  for (let r = 0; r < result.rowCount; r++) {
    const row: Record<string, string | number | boolean | null> = {};
    result.columns.forEach((column, c) => {
      const data = result.data[c];
      row[column.name] = data === undefined ? null : valueAt(data, r);
    });
    rows.push(row);
  }
  return rows;
}

/**
 * A slice of one column's values, sent ahead of a large result so that no
 * line of the stream holds the whole result. Exactly one of `values`
 * (an array encoding's values from row `start`), `codes` (a `dict` column's
 * codes from row `start`), or `dictionary` (its words from entry `start`).
 */
export const resultValuesEventSchema = z.object({
  type: z.literal("result-values"),
  key: z.string().optional(),
  column: z.number().int().min(0),
  start: z.number().int().min(0),
  values: z
    .union([
      z.array(z.number().nullable()),
      z.array(z.string().nullable()),
      z.array(z.boolean().nullable()),
    ])
    .optional(),
  codes: z.array(z.number().int()).optional(),
  dictionary: z.array(z.string()).optional(),
});
export type ResultValuesEvent = z.infer<typeof resultValuesEventSchema>;

/** What a run is doing while a heartbeat is sent. */
export const RUN_STATES = ["waiting", "running"] as const;
export type RunState = (typeof RUN_STATES)[number];

/**
 * What a query run streams back, one JSON object per line: `started`, any
 * number of `heartbeat`s while the data source works (so proxies keep the
 * connection), then `result` or `error`. Closing the connection cancels the
 * statement.
 *
 * - A heartbeat's `state` says whether the run waits for a place at its data
 *   source (`waiting`: other questions are running) or is being worked on
 *   (`running`). In a stream of several runs, `waiting` lists the keys of
 *   those that wait, and `state` is `waiting` only when none is running.
 * - A large result's values come first, in `result-values` events of the
 *   same key, and its `result` then has an empty `data`: the values are
 *   those of the slices, in their places (`ResultAssembler` puts them
 *   together). A small result comes whole in its `result`.
 */
export const runEventSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("started"), runId: z.string(), key: z.string().optional() }),
  z.object({
    type: z.literal("heartbeat"),
    state: z.enum(RUN_STATES).optional(),
    waiting: z.array(z.string()).optional(),
  }),
  resultValuesEventSchema,
  z.object({
    type: z.literal("result"),
    key: z.string().optional(),
    result: resultSetSchema,
    /**
     * For a run of a saved question (on its page, or as a dashboard's
     * card): the revision of the question that ran. An answer for another
     * revision than the one shown is out of date.
     */
    revision: z.number().int().min(1).optional(),
  }),
  z.object({
    type: z.literal("error"),
    key: z.string().optional(),
    error: z.object({
      code: z.string(),
      message: z.string(),
      details: z.record(z.string(), z.unknown()).optional(),
    }),
  }),
  /** The last line of a stream that ran several queries (a dashboard's cards). */
  z.object({ type: z.literal("done") }),
  /** After a window's `result`: its reading, and where it leaves its list (`reading.ts`). */
  viewWindowEventSchema,
]);
export type RunEvent = z.infer<typeof runEventSchema>;

/**
 * Puts results together from a run's events: each `result-values` slice is
 * kept under its key until the key's `result`, which then gets its values
 * in place. `add` returns the whole result on a `result` event, and null
 * for every other event.
 */
export class ResultAssembler {
  readonly #slices = new Map<string, ResultValuesEvent[]>();

  add(event: RunEvent): ResultSet | null {
    const key = "key" in event ? (event.key ?? "") : "";
    if (event.type === "result-values") {
      const list = this.#slices.get(key) ?? [];
      list.push(event);
      this.#slices.set(key, list);
      return null;
    }
    if (event.type !== "result") return null;
    const slices = this.#slices.get(key) ?? [];
    this.#slices.delete(key);
    const result = event.result;
    if (result.data.length > 0 || result.columns.length === 0) return result;
    return {
      ...result,
      data: result.columns.map((column, index) => assemble(column, index, slices, result.rowCount)),
    };
  }
}

function assemble(
  column: ResultColumn,
  index: number,
  slices: readonly ResultValuesEvent[],
  rowCount: number,
): ColumnData {
  const own = slices.filter((slice) => slice.column === index);
  if (column.encoding === "dict") {
    const codes = new Array<number>(rowCount).fill(-1);
    const dictionary: string[] = [];
    for (const slice of own) {
      slice.codes?.forEach((code, offset) => {
        codes[slice.start + offset] = code;
      });
      slice.dictionary?.forEach((word, offset) => {
        dictionary[slice.start + offset] = word;
      });
    }
    return { codes, dictionary };
  }
  const values = new Array<string | number | boolean | null>(rowCount).fill(null);
  for (const slice of own) {
    slice.values?.forEach((value, offset) => {
      values[slice.start + offset] = value;
    });
  }
  return values as ColumnData;
}
