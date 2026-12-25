/**
 * Records keyed by a name a person or a database chose: a column's, a
 * series value's, an axis'. Such a name can be one every plain object
 * already answers to ("constructor", "toString", "valueOf"), or the one
 * that sets an object's prototype ("__proto__"), so it is never put into,
 * or looked up on, a plain object: a record of them is made here, and one
 * that came from elsewhere (parsed settings, a caller's own) is read here.
 */

/**
 * A record that holds the entries put into it and nothing else, so any
 * name can be a key, and one it does not hold reads as undefined. Spread
 * into a plain object it is a plain object again: copy it with
 * `recordByName(Object.entries(record))`.
 */
export function recordByName<T>(entries: Iterable<readonly [string, T]> = []): Record<string, T> {
  const record: Record<string, T> = Object.create(null);
  for (const [name, value] of entries) record[name] = value;
  return record;
}

/** What a record holds under a name itself, never what every object has; undefined where it holds nothing. */
export function ownValue<T>(
  record: Readonly<Record<string, T>> | undefined,
  name: string,
): T | undefined {
  return record !== undefined && Object.hasOwn(record, name) ? record[name] : undefined;
}
