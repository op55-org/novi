/**
 * What a draft holds once its save is answered. The answer is what was
 * sent, saved; the draft may have changed since it was sent, by any path.
 * Every part changed since then stays changed, putting a part back to what
 * it was included, and every other part is as the answer has it. Every
 * screen that saves a draft takes its answer through this module (the
 * people, groups, permissions, and settings forms, the question page, and
 * the dashboard's editor, whose merge of someone else's save is the same
 * rule), so none applies an answer to the read it started from instead of
 * to what it sent.
 */

/** A value as JSON with its objects' keys sorted, so equal values are equal text. */
function canonical(value: unknown): string {
  return JSON.stringify(value, (_, inner: unknown) =>
    inner !== null && typeof inner === "object" && !Array.isArray(inner)
      ? Object.fromEntries(
          Object.entries(inner as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)),
        )
      : inner,
  );
}

/** Whether two values say the same, whatever order their objects' properties were written in. */
export function sameValue(a: unknown, b: unknown): boolean {
  return Object.is(a, b) || canonical(a) === canonical(b);
}

/**
 * One part after a save is answered: what `held` has, when it changed
 * since `sent`; otherwise what `saved` has.
 */
export function keptValue<V>(
  sent: V,
  held: V,
  saved: V,
  same: (a: V, b: V) => boolean = sameValue,
): V {
  return same(held, sent) ? saved : held;
}

/**
 * The parts of a thing after its save is answered, by key: those `held`
 * changed since `sent` (added, removed, or different) as `held` has them,
 * the rest as `saved` has them.
 */
export function keepChangesSince<K, V>(
  sent: ReadonlyMap<K, V>,
  held: ReadonlyMap<K, V>,
  saved: ReadonlyMap<K, V>,
  same: (a: V, b: V) => boolean = sameValue,
): Map<K, V> {
  const next = new Map(saved);
  for (const key of new Set([...sent.keys(), ...held.keys()])) {
    const inSent = sent.has(key);
    const inHeld = held.has(key);
    const changed =
      inSent !== inHeld || (inSent && inHeld && !same(sent.get(key) as V, held.get(key) as V));
    if (!changed) continue;
    if (inHeld) next.set(key, held.get(key) as V);
    else next.delete(key);
  }
  return next;
}

/**
 * A form's fields after its save is answered: each field the form changed
 * since `sent` keeps what the form holds, and the others take what was
 * saved. Fields are compared with `sameValue`.
 */
export function keepFieldChangesSince<T extends object>(sent: T, held: T, saved: T): T {
  const entries = (value: T) => new Map(Object.entries(value) as [string, unknown][]);
  return Object.fromEntries(keepChangesSince(entries(sent), entries(held), entries(saved))) as T;
}

/** The counts a read carries, each one higher at every change of what it counts. */
interface Counted {
  revision: number;
  settingsVersion?: number;
}

/**
 * Whether a form on `base` may move to `read`, another read of the thing.
 * As a save is answered, the page can still hold the read from before it
 * for a moment: taken, that would undo what was just saved, and with it
 * what was typed since.
 */
export function mayMoveTo(base: Counted, read: Counted): boolean {
  return (
    read !== base &&
    read.revision >= base.revision &&
    (read.settingsVersion ?? 0) >= (base.settingsVersion ?? 0)
  );
}
