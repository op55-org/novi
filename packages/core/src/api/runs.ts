import { z } from "zod";
import { errorCodeSchema } from "../errors.ts";
import { idSchema } from "../ids.ts";
import {
  parameterSchema,
  parameterValuesSchema,
  querySchema,
  structuredQuerySchema,
} from "../query.ts";
import { runEventSchema, SEALED_COLUMNS_LENGTH } from "../result.ts";
import { defineRoute } from "../route.ts";
import { textUse } from "../storable.ts";
import { tableViewSchema, viewSortSchema, viewWindowSchema } from "../view.ts";
import { idParamsSchema, instantSchema } from "./common.ts";
import { cardWiringSchema } from "./dashboards.ts";

/**
 * Running queries. There are three ways to run one, and they are separate
 * routes with separate rules (see "Running a query" in the architecture):
 *
 * | Route | Runs | Needs |
 * | --- | --- | --- |
 * | `questions/:id/run` | A saved question exactly as saved, with values for its own parameters | `view` on its collection and on the data it reads |
 * | `dashboards/:id/run` | Cards' questions, with the dashboard's filters through each card's wiring | `view` on the dashboard; each card is then judged as its question |
 * | `dashboards/:id/run` with `draft` | The cards of the editor's draft as it holds them, with its filters through their wiring | What saving the dashboard needs: `edit` on it; each card judged as what it is, and each wire that is not the stored card's own as a save would judge it |
 * | `queries/run` | A query the client sends (the builder, the SQL editor, a drill) | `query` on every table it reads; `native` on the source for SQL |
 *
 * Beside each, a window route reads a window of a table's reading of the
 * same thing ("Large tables" in the architecture): needing what the run
 * needs, streamed as a run is, its `result` followed by a `window` event
 * with the reading and where the window leaves its list.
 *
 * Runs answer with a stream of `RunEvent`s, one JSON object per line
 * (`application/x-ndjson`): `started`, a `heartbeat` every few seconds while
 * the data source works (saying whether the run waits for a place or runs),
 * then `result` (a large one after its values in `result-values` lines) or
 * `error`. A run sent with `fresh` skips the cache. A dashboard's stream
 * carries each card's events under its card id (`key`), results in the
 * order they finish, and ends with `done`. Closing the connection cancels
 * what is still running. Whatever goes wrong once a run has been accepted is
 * an `error` event, never a failed response.
 */

/** A value a filter widget offers: what it filters by, and what to show if not the value itself. */
export const filterValueSchema = z.strictObject({
  value: z.union([z.string(), z.number(), z.boolean()]),
  label: z.string().optional(),
});
export type FilterValue = z.infer<typeof filterValueSchema>;

/**
 * The values a filter widget offers, without missing values. A complete list
 * is sorted; an incomplete one (`truncated`) is in no particular order, and
 * the widget offers a search instead.
 */
export const filterValuesSchema = z.strictObject({
  values: z.array(filterValueSchema),
  /** Whether there may be more values than were listed: narrow them with a search. */
  truncated: z.boolean(),
  /**
   * Whether listing took longer than allowed. The list is then incomplete
   * (and `truncated`); the widget becomes a search box. Never an error.
   */
  timedOut: z.boolean(),
  /** Whether the values of some of the columns the filter is wired to could not be listed. */
  someFailed: z.boolean(),
  /**
   * When the oldest of them was read, where some were kept from before (a
   * kept result, a field's profile): the data may hold others since. Absent
   * where every value was read now.
   */
  readAt: instantSchema.optional(),
});
export type FilterValues = z.infer<typeof filterValuesSchema>;

/** What a filter widget asks for: values containing `search` (ignoring case), at most `limit`. */
const valuesRequestShape = {
  search: textUse("source", z.string().trim().max(1000)).optional(),
  limit: z.coerce.number().int().min(1).max(1000).optional(),
};

const statementParamsSchema = z.array(z.union([z.string(), z.number(), z.boolean(), z.null()]));

/**
 * A statement as the data source receives it: its text, and the values
 * bound to its placeholders. For a question over several data sources,
 * `inputs` holds each input's statement as its data source receives it,
 * under that source's name and the input's, and `text` is the statement
 * that combines them; such a question cannot be converted to SQL.
 */
export const sqlStatementSchema = z.strictObject({
  text: z.string(),
  params: statementParamsSchema,
  inputs: z
    .array(
      z.strictObject({
        /** The input's data source, as people read it. */
        source: z.string(),
        /** The input, as people read it: its table's or saved question's name. */
        name: z.string(),
        text: z.string(),
        params: statementParamsSchema,
      }),
    )
    .optional(),
});
export type SqlStatement = z.infer<typeof sqlStatementSchema>;

/**
 * A download's format: `xlsx` (an Excel workbook of one sheet, with a
 * header), `csv` (RFC 4180, UTF-8 with a byte order mark, with a header) or
 * `jsonl` (one JSON object per row). Each uses the display labels, numbered
 * where they repeat.
 */
export const downloadFormatSchema = z.enum(["xlsx", "csv", "jsonl"]);
export type DownloadFormat = z.infer<typeof downloadFormatSchema>;

/**
 * What one sheet of Excel's holds, whatever the server's limits are: rows of
 * an answer (its 1,048,576 less the header), columns, and characters and line
 * feeds in a cell. An `xlsx` ends before a row past one of them (`DownloadCut`:
 * `format`), and is refused for too many columns.
 */
export const EXCEL_LIMITS = {
  rows: 1_048_575,
  columns: 16_384,
  characters: 32_767,
  lineFeeds: 253,
} as const;

/**
 * The header of every file a download route answers with: the download's
 * id, which `runRoutes.downloadOutcome` takes once the file has ended.
 */
export const DOWNLOAD_ID_HEADER = "X-Novi-Download";

/**
 * The limit that ended a download's file before its answer's last row:
 *
 * - `rows`: the most rows a download writes;
 * - `bytes`: the most it reads of its answer;
 * - `value`: the most one row may hold, which the next row is past;
 * - `format`: what its format holds (`EXCEL_LIMITS`), which the next row is
 *   past: another format holds it.
 */
export const downloadCutSchema = z.enum(["rows", "bytes", "value", "format"]);
export type DownloadCut = z.infer<typeof downloadCutSchema>;

/**
 * How a download ended, and how many rows its file holds: every row of its
 * answer (`whole`); the first of them, in a file that is valid and ends at
 * a limit (`cut`); or as many as were written before it stopped, in a file
 * whose stream broke (`failed`), of which its reader may have fewer. A file
 * cannot say it is cut, or why it broke, and its headers are sent before
 * the server knows.
 */
export const downloadOutcomeSchema = z.discriminatedUnion("state", [
  z.strictObject({ state: z.literal("whole"), rows: z.number().int().min(0) }),
  z.strictObject({
    state: z.literal("cut"),
    rows: z.number().int().min(0),
    cut: downloadCutSchema,
  }),
  z.strictObject({
    state: z.literal("failed"),
    rows: z.number().int().min(0),
    code: errorCodeSchema,
  }),
]);
export type DownloadOutcome = z.infer<typeof downloadOutcomeSchema>;

/**
 * A question card of a dashboard's draft, as a run of the draft takes it:
 * the card's question by id, run as saved, or, for a question of the
 * dashboard's own that the draft made or changed, its query as the draft
 * holds it, run as a query the person composed. `questionId` names the
 * question either way: a wire is the stored card's own only on the same
 * card showing the same question.
 */
export const draftRunCardSchema = z.strictObject({
  id: idSchema,
  questionId: idSchema,
  query: querySchema.optional(),
  wiring: z.array(cardWiringSchema).max(100),
});
export type DraftRunCard = z.infer<typeof draftRunCardSchema>;

/** A dashboard's draft as a run takes it: its filters, and its question cards as it holds them. */
export const dashboardDraftRunSchema = z.strictObject({
  parameters: z.array(parameterSchema).max(50),
  cards: z.array(draftRunCardSchema).min(1).max(500),
});
export type DashboardDraftRun = z.infer<typeof dashboardDraftRunSchema>;

/**
 * What every window route takes: the view, the window, and the reading's
 * token from an earlier window's answer (null starts a reading). `fresh`
 * skips the cache, for Refresh, which starts a reading. For a table of
 * SQL, `columns` is the answer's `sealedColumns`, as its run gave it: the
 * columns its windows read, which the reading holds from its first window.
 */
const windowShape = {
  view: tableViewSchema,
  window: viewWindowSchema,
  reading: z.string().min(1).max(4096).nullable(),
  fresh: z.boolean().optional(),
  columns: z.string().min(1).max(SEALED_COLUMNS_LENGTH).optional(),
};

/**
 * What every download route takes besides, for a table that reads on and
 * that a person sorted: `sort`, the order on screen (`TableView.sort`),
 * which the file's rows are in, made total with the result's key as the
 * table's windows are, and refused as a window in that order would be; for
 * a table of SQL, `columns`, the answer's `sealedColumns`, as for its
 * windows. Without `sort`, the rows are in the question's own order.
 */
const downloadOrderShape = {
  sort: z.array(viewSortSchema).min(1).max(8).optional(),
  columns: z.string().min(1).max(SEALED_COLUMNS_LENGTH).optional(),
};

/**
 * What a run asks: nothing of it is saved, so what its values and its SQL
 * may hold is for the data source to say (`textUse` in `storable.ts`).
 */
const unsaved = <S extends z.ZodType>(request: S): S => textUse("unsaved", request);

const dashboardRunShape = {
  /** The question cards to run, such as those in view: the draft's, when it carries one. */
  cardIds: z.array(idSchema).min(1).max(500),
  /** The filters' values, by parameter id. */
  parameters: parameterValuesSchema.optional(),
  /** Skip the cache and replace its entries (Refresh, auto-refresh). Access is decided as always. */
  fresh: z.boolean().optional(),
};

export const runRoutes = {
  question: defineRoute({
    method: "POST",
    path: "/api/v1/questions/:id/run",
    params: idParamsSchema,
    body: unsaved(
      z.strictObject({
        /** Values for a native question's tags, by tag name. A structured question takes none. */
        parameters: parameterValuesSchema.optional(),
        /** Skip the cache and replace its entry (Refresh). Access is decided as always. */
        fresh: z.boolean().optional(),
      }),
    ),
    response: runEventSchema,
    stream: "ndjson",
    summary:
      "Runs a saved question as saved. Needs `view` on its collection and on what it reads; streams `RunEvent`s.",
  }),
  dashboard: defineRoute({
    method: "POST",
    path: "/api/v1/dashboards/:id/run",
    params: idParamsSchema,
    body: unsaved(
      z.strictObject({
        ...dashboardRunShape,
        /**
         * The editor's draft: its filters, and its cards as it holds them,
         * run in place of the saved ones. Needs what saving the dashboard
         * needs; a wire that is not the stored card's own fails its card,
         * in the words the save would refuse it with.
         */
        draft: dashboardDraftRunSchema.optional(),
      }),
    ),
    response: runEventSchema,
    stream: "ndjson",
    summary:
      "Runs dashboard cards with the dashboard's filters, or the cards of a `draft` with its filters. Needs `view` on the dashboard (`edit`, with a draft); a card whose question the person may not see fails alone with `forbidden`.",
  }),
  newDashboard: defineRoute({
    method: "POST",
    path: "/api/v1/collections/:id/dashboard-run",
    params: idParamsSchema,
    body: unsaved(z.strictObject({ ...dashboardRunShape, draft: dashboardDraftRunSchema })),
    response: runEventSchema,
    stream: "ndjson",
    summary:
      "Runs the draft of a new dashboard. Needs edit access to the collection. Every wire is judged as a new one.",
  }),
  adHoc: defineRoute({
    method: "POST",
    path: "/api/v1/queries/run",
    body: unsaved(
      z.strictObject({
        query: querySchema,
        /**
         * The saved question this query is a draft of. The answer to SQL then
         * names its columns as the question will once it is saved with this
         * query, so a chart keeps the columns chosen from the draft. One that
         * is gone or not the person's to see changes nothing.
         */
        draftOf: idSchema.optional(),
        /** Values for a native query's tags, by tag name. A structured query takes none. */
        parameters: parameterValuesSchema.optional(),
        /** Skip the cache and replace its entry. Access is decided as always. */
        fresh: z.boolean().optional(),
      }),
    ),
    response: runEventSchema,
    stream: "ndjson",
    summary:
      "Runs a query the client composed. Needs `query` on every table it reads, and `native` for SQL; streams `RunEvent`s.",
  }),
  questionWindow: defineRoute({
    method: "POST",
    path: "/api/v1/questions/:id/window",
    params: idParamsSchema,
    body: unsaved(
      z.strictObject({
        /** The revision of the question the table shows; another is refused with `conflict`. */
        revision: z.number().int().min(1),
        /** Values for a native question's tags, by tag name. */
        parameters: parameterValuesSchema.optional(),
        ...windowShape,
      }),
    ),
    response: runEventSchema,
    stream: "ndjson",
    summary:
      "A window of a saved question's table, read in the database. Needs what running it as saved needs; refused with `conflict` at another revision or for an expired reading.",
  }),
  cardWindow: defineRoute({
    method: "POST",
    path: "/api/v1/dashboards/:id/cards/:cardId/window",
    params: z.strictObject({ id: idSchema, cardId: idSchema }),
    body: unsaved(
      z.strictObject({
        /** The revision of the dashboard the page shows. */
        revision: z.number().int().min(1),
        /** The revision of the card's question the page shows. */
        questionRevision: z.number().int().min(1),
        /** The filters' values, by parameter id. */
        parameters: parameterValuesSchema.optional(),
        ...windowShape,
      }),
    ),
    response: runEventSchema,
    stream: "ndjson",
    summary:
      "A window of a dashboard card's table under the dashboard's filters. Needs what running the card needs; refused with `conflict` at other revisions or for an expired reading.",
  }),
  queryWindow: defineRoute({
    method: "POST",
    path: "/api/v1/queries/window",
    body: unsaved(
      z.strictObject({
        query: querySchema,
        /** Values for a native query's tags, by tag name. */
        parameters: parameterValuesSchema.optional(),
        ...windowShape,
      }),
    ),
    response: runEventSchema,
    stream: "ndjson",
    summary:
      "A window of the table of a query the client composed. Needs what running it needs: `query` on every table it reads, and `native` for SQL.",
  }),
  downloadQuestion: defineRoute({
    method: "POST",
    path: "/api/v1/questions/:id/download",
    params: idParamsSchema,
    body: unsaved(
      z.strictObject({
        format: downloadFormatSchema,
        /** The revision of the question the download is for: the one the page shows. */
        revision: z.number().int().min(1),
        /** Values for a native question's tags, by tag name. */
        parameters: parameterValuesSchema.optional(),
        ...downloadOrderShape,
      }),
    ),
    /** The file, which for an `xlsx` is no text: read its bytes. */
    response: z.string(),
    stream: "file",
    summary:
      "Every row of a saved question as a file, up to the download limits (`downloadOutcome` says afterwards whether one cut it), read from the data source as it is written. Needs what running it as saved needs; refused with `conflict` when the question is no longer at `revision`.",
  }),
  downloadCard: defineRoute({
    method: "POST",
    path: "/api/v1/dashboards/:id/cards/:cardId/download",
    params: z.strictObject({ id: idSchema, cardId: idSchema }),
    body: unsaved(
      z.strictObject({
        format: downloadFormatSchema,
        /** The revision of the dashboard the download is for: the one the page shows. */
        revision: z.number().int().min(1),
        /** The revision of the card's question the page shows. */
        questionRevision: z.number().int().min(1),
        /** The filters' values, by parameter id. */
        parameters: parameterValuesSchema.optional(),
        ...downloadOrderShape,
      }),
    ),
    response: z.string(),
    stream: "file",
    summary:
      "Every row of a dashboard card, with the dashboard's filters, as a file, up to the download limits. Needs what running the card needs; refused with `conflict` when the dashboard is no longer at `revision` or the card's question at `questionRevision`.",
  }),
  downloadAdHoc: defineRoute({
    method: "POST",
    path: "/api/v1/queries/download",
    body: unsaved(
      z.strictObject({
        query: querySchema,
        format: downloadFormatSchema,
        /** Values for a native query's tags, by tag name. */
        parameters: parameterValuesSchema.optional(),
        ...downloadOrderShape,
      }),
    ),
    response: z.string(),
    stream: "file",
    summary:
      "Every row of a query the client composed, as a file, up to the download limits. Needs what running it needs: `query` on every table it reads, and `native` for SQL.",
  }),
  downloadOutcome: defineRoute({
    method: "GET",
    path: "/api/v1/downloads/:id",
    params: idParamsSchema,
    response: downloadOutcomeSchema,
    summary:
      "How a download ended: whether its file holds every row, and if not, how many, and what cut it or why it broke. `id` is the file's `X-Novi-Download` header. It answers once the file has ended or broken, and only to the person who downloaded it; anything else is `not-found`.",
  }),
  sql: defineRoute({
    method: "POST",
    path: "/api/v1/queries/sql",
    body: unsaved(z.strictObject({ query: structuredQuerySchema })),
    response: sqlStatementSchema,
    summary:
      "The statement a structured query compiles to, for “View the SQL” and “Convert to SQL”. Needs `native` on its data source; over several data sources, on each, and each input's statement is given too.",
  }),
  fieldValues: defineRoute({
    method: "GET",
    path: "/api/v1/fields/:id/values",
    params: idParamsSchema,
    query: unsaved(
      z.strictObject({
        ...valuesRequestShape,
        /** Ask the data source, not what was kept from it (Refresh). */
        fresh: z.literal("true").optional(),
      }),
    ),
    response: filterValuesSchema,
    summary:
      "Distinct values of a field, for filter widgets while building. Needs `query` on its table; the person's row policies apply.",
  }),
  parameterValues: defineRoute({
    method: "POST",
    path: "/api/v1/dashboards/:id/parameters/:parameterId/values",
    params: z.strictObject({ id: idSchema, parameterId: z.string().min(1).max(64) }),
    body: unsaved(
      z.strictObject({
        ...valuesRequestShape,
        /** Ask the data sources, not what was kept from them (Refresh). */
        fresh: z.boolean().optional(),
        /** The other filters' current values, by parameter id: each card's values are those they leave. */
        parameters: parameterValuesSchema.optional(),
      }),
    ),
    response: filterValuesSchema,
    summary:
      "The values a dashboard filter offers, from the columns it is wired to on cards the person may see, within the other filters' values; their row policies apply.",
  }),
};
