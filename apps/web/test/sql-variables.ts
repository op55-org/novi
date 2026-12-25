import type {
  NativeQuery,
  Parameter,
  ParameterTarget,
  ParameterValue,
  ParameterValues,
} from "@novi/core";
import { applyParameters, hasValue } from "@novi/query";

/**
 * What a run gives the variables of a card's SQL, as the server does: the
 * value of the filter wired to each, or the variable's own default where
 * none was given for it; or why the run is refused.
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
  const waits = query.tags.find((tag) => tag.required && !hasValue(bound.get(tag.name)));
  return waits ? { refused: `${waits.displayName ?? waits.name} needs a value.` } : { bound };
}
