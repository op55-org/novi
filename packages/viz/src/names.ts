/**
 * A name told apart from others: the title itself where it is free, else
 * the first of "Sales (2)", "Sales (3)" that is.
 */
export function numberedName(title: string, taken: (name: string) => boolean): string {
  let name = title;
  for (let next = 2; taken(name); next++) name = `${title} (${next})`;
  return name;
}

/**
 * The names a chart's measures are told apart by, in its order: each its
 * title, numbered where one before it has the same. An axis of a measure's
 * own, the choice of whose a goal is, and what is said of a goal all name a
 * measure so.
 */
export function measureNames(
  measures: readonly string[],
  title: (measure: string) => string,
): Map<string, string> {
  const names = new Map<string, string>();
  const taken = new Set<string>();
  for (const measure of measures) {
    const name = numberedName(title(measure).trim() || measure, (each) => taken.has(each));
    taken.add(name);
    names.set(measure, name);
  }
  return names;
}
