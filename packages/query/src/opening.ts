import type {
  ColumnInfo,
  Expr,
  InstanceSettings,
  MetadataProvider,
  RelationInfo,
  StructuredQuery,
} from "@novi/core";
import { col } from "@novi/core";
import type { PartRef } from "./edits.ts";
import { sameExpr } from "./equal.ts";
import { buildFilter } from "./filters.ts";
import { relativeOptionsSchema, relativeText } from "./functions/time.ts";
import { columnType, familyOf } from "./types.ts";

/**
 * How a question on a table opens. A large table that has a main time
 * column opens on a recent period of it: an ordinary filter, which the
 * sentence shows and the person changes or removes like any other. What
 * counts as large, and the period, are the instance's settings; nothing
 * else decides it. The server, which knows every table's estimate, says
 * which are large (`isLargeTable`, told as `TableMetadata.large`); whoever
 * starts a question (`newQuery`, and `setSource` for one still untouched)
 * asks here what it holds.
 */

/** The instance's setting that says what a large table opens on. */
export type OpeningSettings = Pick<InstanceSettings, "largeTablePeriod">;

/**
 * Whether a table counts as large: its engine's estimate reaches the
 * setting. A table whose engine gives no estimate is not known to be.
 */
export function isLargeTable(
  table: Pick<RelationInfo, "rowEstimate">,
  settings: Pick<InstanceSettings, "largeTableRows">,
): boolean {
  const { rowEstimate } = table;
  return (
    settings.largeTableRows !== null &&
    typeof rowEstimate === "number" &&
    rowEstimate >= settings.largeTableRows
  );
}

/** Whether a column holds dates or dates and times, as queries read it. */
export function holdsTimes(column: Pick<ColumnInfo, "baseType" | "temporalStorage">): boolean {
  return familyOf(columnType(column)) === "temporal";
}

/**
 * A table's main time column where a question can use it: one of its
 * columns today, holding times, and not hidden (a hidden field is neither
 * offered nor shown, so no question starts with one).
 */
export function mainTimeColumn(
  table: Pick<RelationInfo, "mainTime" | "columns">,
): ColumnInfo | undefined {
  if (table.mainTime === undefined || table.mainTime === null) return undefined;
  const column = table.columns.find((each) => each.name === table.mainTime);
  return column && column.visibility !== "hidden" && holdsTimes(column) ? column : undefined;
}

/** The filter a question on `table` opens with; undefined where it opens on the whole table. */
export function openingFilter(table: RelationInfo, settings: OpeningSettings): Expr | undefined {
  if (table.large !== true) return undefined;
  const column = mainTimeColumn(table);
  if (!column) return undefined;
  const filter = buildFilter(
    { ref: col(column.name), baseType: columnType(column) },
    "time-relative",
    {
      editor: "relative",
      period: { direction: "last", ...settings.largeTablePeriod, includeCurrent: true },
    },
  );
  return "error" in filter ? undefined : filter;
}

/** The period that alone decides which of a table's rows a question reads. */
export interface OnlyPeriod {
  /** The filter, for removing it. */
  ref: PartRef;
  /** The period in words: "the previous 30 days and today". */
  text: string;
}

/**
 * The relative period on its table's main time column that is the only
 * filter of a question: an answer without rows is then empty because of
 * the period (or the table is), and removing it is the way to the rest.
 * Undefined for any other question.
 */
export function onlyPeriod(
  query: StructuredQuery,
  metadata: Pick<MetadataProvider, "table">,
): OnlyPeriod | undefined {
  const { source, stages } = query;
  if (source.type !== "table") return undefined;
  const filters = stages.flatMap((stage, at) =>
    (stage.filters ?? []).map((filter, index) => ({ filter, at, index })),
  );
  const [only, ...others] = filters;
  if (only === undefined || others.length > 0 || only.at !== 0) return undefined;
  const table = metadata.table({ schema: source.schema, table: source.table });
  const column = table && mainTimeColumn(table);
  const { filter } = only;
  if (!column || filter.type !== "call" || filter.fn !== "time-relative") return undefined;
  if (filter.args.length !== 1 || !sameExpr(filter.args[0], col(column.name))) return undefined;
  const period = relativeOptionsSchema.safeParse(filter.options);
  if (!period.success) return undefined;
  return {
    ref: { stage: 0, clause: "filters", index: only.index },
    text: relativeText(period.data),
  };
}
