import { NoviError } from "@novi/core";

/** Limit an engine answer to approved names before caching or returning it.
 * A repeated name cannot say which of the two values was approved. */
export function confirmedColumns<T extends { name: string }>(
  columns: readonly T[],
  names: readonly string[],
) {
  const approved = new Set(names);
  const seen = new Set<string>();
  const result = columns.filter(({ name }) => {
    if (!approved.has(name)) return false;
    if (seen.has(name))
      throw new NoviError(
        "invalid-query",
        "The SQL returned a column more than once. Give each column a different name.",
      );
    seen.add(name);
    return true;
  });
  if (!seen.size) throw new NoviError("invalid-query", "The SQL returned no confirmed columns.");
  return result;
}

/** Apply the engine's projection check to the names available at review
 * or when inspecting a stored SQL copy without starting a statement. */
export function checkConfirmedNames(names: readonly string[]) {
  confirmedColumns(
    names.map((name) => ({ name })),
    names,
  );
}
