import {
  type NativeQuery,
  neededTags,
  type Parameter,
  type ParameterTarget,
  type ParameterValue,
  type ParameterValues,
} from "@novi/core";
import { applyParameters, hasValue, templateTags } from "@novi/query";
import { datasource } from "./questions/fixtures.tsx";

/**
 * What a run gives the variables of a card's SQL, as the server does: the
 * value of the filter wired to each, or the variable's own default where
 * none was given for it; or why the run is refused. A variable needs a value
 * where it is marked so, and where the SQL uses it outside every optional
 * part, as the lexical rules of its language read it.
 */
export function boundVariables(
  query: NativeQuery,
  wiring: readonly { parameterId: string; target: ParameterTarget }[],
  parameters: readonly Parameter[],
  values: ParameterValues,
): { bound: Map<string, ParameterValue> } | { refused: string } {
  const wires = wiring.flatMap(({ parameterId, target }) => {
    const parameter = parameters.find((each) => each.id === parameterId);
    return parameter ? [{ parameter, target }] : [];
  });
  const { tagValues, diagnostics } = applyParameters(query, wires, values);
  if (diagnostics[0]) return { refused: diagnostics[0].message };
  const bound = new Map(
    query.tags.map((tag) => [
      tag.name,
      Object.hasOwn(tagValues, tag.name) ? (tagValues[tag.name] ?? null) : (tag.default ?? null),
    ]),
  );
  const language = datasource.languages?.find(({ id }) => id === query.language);
  if (!language) throw new Error(`The data source has no language “${query.language}”.`);
  const needed = neededTags(query.tags, templateTags(query.text, language.syntax).uses);
  const waits = query.tags.find(
    (tag) => (tag.required || needed.has(tag.name)) && !hasValue(bound.get(tag.name)),
  );
  return waits ? { refused: `${waits.displayName ?? waits.name} needs a value.` } : { bound };
}
