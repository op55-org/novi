/** The parts Novi ships, as its own lists handed them out. */
const OWN = new WeakSet<object>();

/**
 * Marks parts as Novi's own: called by the lists Novi ships its engines,
 * functions, charts, tools, channels, and sign-in providers in, and by
 * nothing else. A build passes them on beside its own, and the server then
 * tells one of Novi's from one that has taken its name, which would be
 * given what was saved for it.
 */
export function novisOwn<P extends readonly object[]>(parts: P): P {
  for (const part of parts) OWN.add(part);
  return parts;
}

/** Whether a list of Novi's handed `part` out (`novisOwn`): this very object, not one like it. */
export const isNovisOwn = (part: object): boolean => OWN.has(part);
