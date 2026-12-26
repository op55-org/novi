import type { BaseType, Expr, MetadataProvider, StructuredQuery, TimeUnit } from "@novi/core";
import { AUTOMATIC_UNIT, call, TIME_UNITS } from "@novi/core";
import { automaticUnit } from "./automatic.ts";
import type { FunctionDef } from "./functions/registry.ts";
import { unitWord } from "./functions/time.ts";
import { functionsFor, type ListingOptions } from "./listing.ts";
import { outputNames, uniqueName } from "./names.ts";
import { type ResolveOptions, resolve } from "./resolve.ts";
import { familyOf } from "./types.ts";

/**
 * What the builder offers to make from a column: the summaries of one
 * column ("Sum of Total"), and the ways to group by one ("Created at:
 * Month", "Total: about 10 bins"). The question page lists these; it never
 * decides which functions summarize or group a type.
 */

/** A summary the builder offers. */
export interface MeasureChoice {
  /** The aggregate it calls. */
  fn: string;
  /** What the list says: "Count of rows", "Sum", "Average". */
  displayName: string;
  /** Whether it summarizes a column (and the list then asks which); "Count of rows" does not. */
  needsColumn: boolean;
}

/**
 * The summaries the builder offers, in its order: those of the rows
 * themselves first (`FunctionDef.ofRows`: "Count of rows"), then the
 * aggregates of one column people use most (`FunctionDef.listedAt`: sum,
 * average, minimum, maximum, distinct values), then the others that take
 * one column and nothing else. Given a type, only those that can summarize
 * a column of that type (and those of the rows, which need none).
 */
export function measuresFor(type?: BaseType, options: ListingOptions = {}): MeasureChoice[] {
  const choices: MeasureChoice[] = functionsFor({ ...options, kind: "aggregate" }).flatMap((def) =>
    def.ofRows === undefined ? [] : [{ fn: def.name, displayName: def.ofRows, needsColumn: false }],
  );
  const ofOneColumn = functionsFor({ ...options, kind: "aggregate", type }).filter((def) => {
    const [first, ...rest] = def.params;
    return (
      def.options === undefined &&
      first !== undefined &&
      !first.optional &&
      !first.literal &&
      !first.variadic &&
      first.type !== "boolean" &&
      rest.every((param) => param.optional)
    );
  });
  // Sorting is stable: those with no place of their own keep the registry's order, after the others.
  const place = (def: FunctionDef) => def.listedAt ?? Number.MAX_VALUE;
  for (const def of ofOneColumn.sort((a, b) => place(a) - place(b))) {
    choices.push({ fn: def.name, displayName: def.displayName, needsColumn: true });
  }
  return choices;
}

/** The summary `choice` of a column (`ref`), or of the rows when it needs none. */
export function measureExpr(choice: MeasureChoice, ref?: Expr): Expr {
  return call(choice.fn, choice.needsColumn && ref ? [ref] : []);
}

/** A way to group by a column. */
export interface GroupingChoice {
  /**
   * `value` groups by the column as it is; `time` by a unit of time it
   * falls in; `bins` by ranges of equal width.
   */
  kind: "value" | "time" | "bins";
  /** What the choice says: "Month", "About 10 bins", "Not binned"; empty for `value` on a column that has no other. */
  label: string;
  /** The grouping's expression. */
  expr: Expr;
  /** The choice made when the person picks the column alone. */
  preferred: boolean;
}

/** What `groupingsFor` needs of a column. */
export interface GroupingColumn {
  ref: Expr;
  baseType: BaseType;
  /** A key or a reference to one is grouped by its values only: its numbers name rows, they do not measure. */
  semanticType?: string | null | undefined;
}

/** The units a date is cut in; a time is in any (`TIME_UNITS`), as an automatic grouping of one is. */
const DATE_UNITS = TIME_UNITS.slice(TIME_UNITS.indexOf("day"));
const BIN_COUNTS = [10, 50, 100] as const;

/**
 * The ways the builder offers to group by a column. A date or a time is
 * grouped by the unit that fits the period shown (`automatic.ts`),
 * preferred, or by one a person names (day to year; and minute and hour
 * for a time); a number by its values or in about 10, 50, or 100 bins;
 * a key and any other column by its values. Units and bins are offered
 * only where the data source can compute them (`supports`).
 */
export function groupingsFor(
  column: GroupingColumn,
  options: ListingOptions = {},
): GroupingChoice[] {
  const family = familyOf(column.baseType);
  const supported = (name: string) =>
    !options.supports || options.supports.has(name, column.baseType);
  if (family === "temporal" && supported("time-bucket")) {
    const units = column.baseType === "date" ? DATE_UNITS : TIME_UNITS;
    return [AUTOMATIC_UNIT, ...units].map((unit) => ({
      kind: "time",
      label: unitWord(unit),
      expr: call("time-bucket", [column.ref], { unit }),
      preferred: unit === AUTOMATIC_UNIT,
    }));
  }
  const key = column.semanticType === "key" || column.semanticType === "foreign-key";
  if (family === "number" && !key && supported("bin")) {
    return [
      { kind: "value", label: "Not binned", expr: column.ref, preferred: true },
      ...BIN_COUNTS.map((count) => ({
        kind: "bins" as const,
        label: `About ${count} bins`,
        expr: call("bin", [column.ref], { count }),
        preferred: false,
      })),
    ];
  }
  return [{ kind: "value", label: "", expr: column.ref, preferred: true }];
}

/**
 * The unit an automatic grouping by `expr` takes in a step of the question
 * as it stands: in the place of the grouping at `index`, or added to the
 * step's. Undefined where `expr` is not one, there is no such step, or what
 * decides it is not all at hand (`isCertain`): a page then says none, and
 * the answer says the one taken.
 */
export function unitNow(
  query: StructuredQuery,
  at: { stage: number; index?: number | undefined },
  expr: Expr,
  metadata: MetadataProvider,
  options?: ResolveOptions,
): TimeUnit | undefined {
  const step = query.stages[at.stage];
  if (step === undefined) return undefined;
  const breakouts = [...(step.breakouts ?? [])];
  const index = at.index ?? breakouts.length;
  const name = breakouts[index]?.name ?? uniqueName("automatic", outputNames(step));
  breakouts[index] = { name, expr };
  const stages = query.stages.map((stage, s) => (s === at.stage ? { ...step, breakouts } : stage));
  const grouping = resolve({ ...query, stages }, metadata, options).stages[at.stage]?.breakouts[
    index
  ];
  if (grouping?.expr.kind !== "call" || !grouping.expr.automatic?.certain) return undefined;
  return automaticUnit(grouping.expr);
}
