import type { ParameterTarget } from "@novi/core";
import { choiceFields, choiceSource, outputFields, rowFields } from "@novi/query";
import type { SourceGraph } from "../pipeline/sources.ts";
import { publishedNames } from "./visit.ts";

/** Fields behind a visitor's approved outputs or the choices of one wire.
 * For a builder wire the graph includes that target via withFilterTargets. */
export function publishedFields(
  graph: SourceGraph,
  where: { outputs: readonly string[] } | { target: ParameterTarget },
) {
  const question = (id: string) => graph.questions.get(id)?.resolved;
  const { resolved, query } = graph.root;
  if ("outputs" in where) {
    if (!resolved) return [];
    const outputs = outputFields(resolved, question);
    publishedNames(outputs, where.outputs);
    return [
      ...outputs,
      { name: null, fields: rowFields(resolved, question), calculation: undefined },
    ];
  }
  const source = choiceSource(query, where.target);
  if (!source) return [];
  const fields =
    source.type === "field"
      ? [source.field]
      : resolved
        ? choiceFields(resolved, source.target, question)
        : [];
  return [{ name: null, fields, calculation: undefined }];
}
