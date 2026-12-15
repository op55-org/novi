import { NoviError, type QueryColumn } from "@novi/core";
import { type Dialect, newlyQualified } from "@novi/sql";
import { digestOf } from "./readings.ts";

function counts(list: string[]) {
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
export function publishedColumns(saved: QueryColumn[], live: QueryColumn[]): QueryColumn[] {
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
  return live;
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
  const reserved = /^__novi_[a-f0-9]{64}$/;
  if (!same) {
    const prior = counts(before);
    for (const column of previous) {
      const label = column.reportedName ?? column.displayName;
      if (
        !reserved.test(column.name) &&
        (column.name !== label || !label.trim() || prior.get(label) !== 1)
      ) {
        retired.add(digestOf(column.name));
      }
    }
    if (dialect)
      for (const name of newlyQualified(before, names, dialect)) retired.add(digestOf(name));
  }
  const shape = digestOf(names);
  const keys = names.map((real, index) => {
    const unique = real.trim() !== "" && current.get(real) === 1;
    let name = same ? previous[index]?.name : undefined;
    if (!name) {
      if (unique && !reserved.test(real) && (!retired.size || !retired.has(digestOf(real))))
        name = real;
      else {
        const identity = unique ? ["name", real] : ["place", shape, index];
        let salt = 0;
        do {
          name = `__novi_${digestOf(identity, salt++)}`;
        } while (current.has(name));
      }
    }

    return name;
  });
  return { keys, retired: [...retired] };
}
