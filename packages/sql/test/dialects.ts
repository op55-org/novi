import type { Dialect } from "../src/index.ts";
import { DESCRIPTORS } from "./engines/index.ts";

/**
 * Every dialect the statement-text suites hold to the rules (stored columns
 * compared as stored, values bound, names quoted): each registered engine's
 * (`engines/index.ts`).
 */
export const DIALECTS: readonly Dialect[] = DESCRIPTORS.map((descriptor) => descriptor.dialect);

/** A dialect of the list, by id. */
export function dialect(id: string): Dialect {
  const found = DIALECTS.find((candidate) => candidate.id === id);
  if (found === undefined) throw new Error(`No dialect ${id} in the test list.`);
  return found;
}
