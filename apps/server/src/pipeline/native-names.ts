import { NoviError, type QueryColumn } from "@novi/core";
import { changedQualifications, type Dialect } from "@novi/sql";
import { digestOf } from "./readings.ts";

/** Distinct from labels shown to people, even for a SQL alias in this namespace. */
export const generatedName = (name: string) => /^__novi_[a-f0-9]{64}$/.test(name);

function counts(list: readonly string[]) {
  const map = new Map<string, number>();
  for (const name of list) map.set(name, (map.get(name) ?? 0) + 1);
  return map;
}

function sameLayout(before: string[], after: string[]) {
  return after.length === before.length && after.every((name, i) => name === before[i]);
}

/** An unchanged SQL text may have had different columns when it was published.
 * Only accept a shared builder name for the same output, including when the
 * question was edited away from this SQL and then restored.
 */
export function publishedColumns(
  saved: QueryColumn[],
  live: QueryColumn[],
  confirmed: readonly string[],
): QueryColumn[] {
  const original = saved.map((c) => c.reportedName ?? c.displayName);
  const current = live.map((c) => c.reportedName ?? c.displayName);
  const same = sameLayout(original, current);
  const before = counts(original);
  const after = counts(current);
  const indices = new Map(live.map((column, i) => [column.name, i]));
  for (const [i, column] of saved.entries()) {
    const j = indices.get(column.name);
    if (j === undefined) continue;
    const name = original[i] ?? "";
    if (
      name === current[j] &&
      ((same && i === j) || (name.trim() !== "" && before.get(name) === 1 && after.get(name) === 1))
    )
      continue;
    throw new NoviError("invalid-query", "This question cannot be shown.");
  }
  // Check identity against the complete layout before dropping unreviewed
  // outputs. A signed-in refresh may teach a kind, never another key.
  const keys = new Set(saved.map((c) => c.name));
  const allowed = new Set(confirmed);
  return live.filter((c) => keys.has(c.name) && allowed.has(c.reportedName ?? c.name));
}

/** A direct SQL result has its own current types. Keep only exact, unambiguous
 * matches to the names reviewed, while the complete list is still available.
 */
export function confirmedColumns<T extends { name: string }>(
  confirmed: readonly string[],
  columns: T[],
  dialect: Dialect | null,
): T[] {
  const approved = counts(confirmed);
  const names = columns.map((c) => c.name);
  const qualified = dialect && changedQualifications(confirmed, names, dialect);
  const seen = new Set<string>();
  const kept = columns.filter(({ name }) => {
    if (!approved.has(name)) return false;
    if (approved.get(name) !== 1 || seen.has(name) || qualified?.has(name))
      throw new NoviError("invalid-query", "The SQL did not return a single matching column.");
    seen.add(name);
    return true;
  });
  if (!kept.length) throw new NoviError("invalid-query", "The SQL returned no confirmed columns.");
  return kept;
}

/**
 * Keep a real name for its sole output. A place gets an identity tied to
 * the ordered names, in a namespace escaped for real names. Keep an old
 * positional identity only while that very list stands. Once it changes
 * even a later run that brings back the spelling must not reuse it.
 */
export function nativeNames(
  names: string[],
  previous: readonly QueryColumn[],
  dialect: Dialect | null,
) {
  const before = previous.map((c) => c.reportedName ?? c.displayName);
  const same = sameLayout(before, names);
  const retired = new Set(previous[0]?.retiredNames);

  const current = counts(names);
  const siblings = new Map<string, string[]>();
  const unqualify = dialect?.nativeColumns.unqualifiedName;
  if (unqualify)
    for (const name of names) {
      const base = unqualify(name);
      if (!base) continue;
      const group = siblings.get(base) ?? [];
      group.push(name);
      siblings.set(base, group);
    }
  if (!same) {
    const prior = counts(before);
    for (const column of previous) {
      const label = column.reportedName ?? column.displayName;
      if (
        generatedName(column.name)
          ? column.name === label
          : column.name !== label || !label.trim() || prior.get(label) !== 1
      ) {
        retired.add(digestOf(column.name));
      }
    }
    if (dialect)
      for (const name of changedQualifications(before, names, dialect)) retired.add(digestOf(name));
  }
  const shape = digestOf(names);
  const keys = names.map((real, index) => {
    const unique = real.trim() !== "" && current.get(real) === 1;
    let name = same ? previous[index]?.name : undefined;
    if (!name) {
      if (unique && !generatedName(real) && (!retired.size || !retired.has(digestOf(real))))
        name = real;
      else {
        const identity = unique
          ? ["name", real, siblings.get(real)?.sort() ?? []]
          : ["place", shape, index];
        let salt = 0;
        do {
          name = `__novi_${digestOf(identity, salt++)}`;
        } while (current.has(name) || (retired.size && retired.has(digestOf(name))));
      }
    }

    return name;
  });
  return { keys, retired: [...retired] };
}
