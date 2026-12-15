import { NoviError } from "@novi/core";
import { changedQualifications, type Dialect } from "@novi/sql";

/** Limit an engine answer to approved names before caching or returning it.
 * A repeated name cannot say which of the two values was approved. */
export function confirmedColumns<T extends { name: string }>(
  columns: readonly T[],
  names: readonly string[],
  dialect: Dialect | null = null,
) {
  const approved = new Set<string>();
  const repeated = new Set<string>();
  for (const name of names) {
    if (approved.has(name)) repeated.add(name);
    approved.add(name);
  }
  const qualified =
    dialect &&
    changedQualifications(
      names,
      columns.map((c) => c.name),
      dialect,
    );
  const seen = new Set<string>();
  const result = columns.filter(({ name }) => {
    if (!approved.has(name)) return false;
    if (qualified?.has(name))
      throw new NoviError("invalid-query", "The SQL returned an ambiguous column name.");
    if (repeated.has(name) || seen.has(name))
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
