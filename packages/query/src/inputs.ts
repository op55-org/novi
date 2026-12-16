import type { FieldOrigin, Parameter, ParameterTarget, Query } from "@novi/core";
import type { ResolvedExpr, ResolvedQuery, ResolvedStage } from "./resolved.ts";

type Question = (id: string) => ResolvedQuery | null | undefined;

/** A field qualified even when the query reading it belongs to another source. */
export type InputField = Required<
  Pick<FieldOrigin, "datasourceId" | "schema" | "table" | "column">
>;

function trace(question?: Question) {
  // Definitions can be shared by many references in the same expression.
  const known = new Map<ResolvedExpr, InputField[]>();
  function fields(query: ResolvedQuery, stage: ResolvedStage, expr: ResolvedExpr): InputField[] {
    const found = known.get(expr);
    if (found) return found;
    const result = inputs(query, stage, expr);
    known.set(expr, result);
    return result;
  }
  function inputs(query: ResolvedQuery, stage: ResolvedStage, expr: ResolvedExpr): InputField[] {
    if (expr.kind === "custom") return fields(query, stage, expr.definition);
    if (expr.kind === "call") {
      const unique = new Map<string, InputField>();
      for (const arg of expr.args)
        for (const field of fields(query, stage, arg)) unique.set(JSON.stringify(field), field);
      return [...unique.values()];
    }
    if (expr.kind !== "column") return [];
    const { from, read, field } = expr.column;
    if (read.type === "table") {
      if (!field) return [];
      const { schema, table, column, datasourceId = query.query.datasourceId } = field;
      return [{ datasourceId, schema, table, column }];
    }
    const relation =
      from.kind === "join" ? stage.joins.find((j) => j.alias === from.alias)?.source : stage.input;
    const source = relation?.type === "question" ? question?.(relation.questionId) : query;
    const before =
      relation?.type === "stage" ? source?.stages[relation.index] : source?.stages.at(-1);
    const output = before?.outputs[read.index];
    return source && before && output ? fields(source, before, output.expr) : [];
  }
  return fields;
}

/** Fields supplying each result, excluding fields used only for matching,
 * ordering or filtering rows. Native sources remain opaque. */
export function outputFields(query: ResolvedQuery, question?: Question) {
  const stage = query.stages.at(-1);
  const fields = trace(question);
  return stage
    ? stage.outputs.map(({ name, expr }) => ({ name, fields: fields(query, stage, expr) }))
    : [];
}

/** Trace the one target added by withFilterTargets, including a column
 * the question does not select and a calculation made before grouping. */
export function choiceFields(
  query: ResolvedQuery,
  target: Extract<ParameterTarget, { type: "column" }>,
  question?: Question,
) {
  const stage = query.stages[target.stage];
  const filter = stage?.filters.at(-1);
  return stage && filter ? trace(question)(query, stage, filter) : [];
}

/** Only target-backed controls that list values request a field from the source. */
export function listsTargets(parameter: Parameter) {
  return (
    parameter.values?.source === "targets" &&
    parameter.type !== "date" &&
    parameter.type !== "date-range"
  );
}

/** A list reads one stage of a builder, or the field bound to a SQL filter.
 * A plain SQL variable has no list to read. */
export function choiceSource(query: Query, target: ParameterTarget) {
  if (target.type === "column")
    return query.type === "structured" ? { type: "column" as const, query, target } : null;
  if (query.type !== "native") return null;
  const tag = query.tags.find((t) => t.name === target.name);
  if (tag?.kind !== "field-filter" || !tag.field) return null;
  const { schema, table, column } = tag.field;
  return {
    type: "field" as const,
    field: { datasourceId: query.datasourceId, schema, table, column },
  };
}
