import { NoviError } from "@novi/core";
import type { Logger } from "../platform/logger.ts";

/**
 * A question or dashboard whose stored documents this version of Novi
 * cannot read (saved by a newer version, or damaged) fails only what reads
 * it whole: listings leave it out and log it once; its page, and a card
 * that shows it, say what is wrong to whoever may see it; and putting it
 * in the trash, taking it out, and moving it read only where it is, so an
 * administrator can still put it away.
 */

export type StoredKind = "question" | "dashboard";

/** What opening a thing that cannot be read answers. */
export function newerVersion(kind: StoredKind): NoviError {
  return new NoviError(
    "unsupported",
    `This ${kind} was saved by a newer version of Novi. Update Novi to open it.`,
  );
}

/** What a card says of a question that cannot be read, to someone who may see it. */
export const NEWER_QUESTION =
  "This question was saved by a newer version of Novi. Update Novi to open it.";

const logged = new WeakMap<Logger, Set<string>>();

/**
 * Logs, once for each logger, that a listing left out a thing it could not
 * read: its kind and id, never its documents.
 */
export function noteLeftOut(
  logger: Logger,
  kind: StoredKind | "data source" | "delivery channel",
  id: string,
): void {
  let seen = logged.get(logger);
  if (!seen) {
    seen = new Set();
    logged.set(logger, seen);
  }
  const key = `${kind}/${id}`;
  if (seen.has(key)) return;
  seen.add(key);
  logger.warn("A listing left out something this version of Novi cannot read.", { kind, id });
}
