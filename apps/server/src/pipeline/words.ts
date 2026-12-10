import type { NoviError } from "@novi/core";

/**
 * Errors whose message is Novi's own words, with nothing a person, a data
 * source, or a database wrote in it. An agent's tool passes such a message
 * on as it is; any other, it says in words of its own for the error's code
 * (`agents/registry.ts`).
 */
const ownWords = new WeakSet<NoviError>();

/** Marks `error`'s message as Novi's own words; returns it. */
export function inOwnWords(error: NoviError): NoviError {
  ownWords.add(error);
  return error;
}

/** Whether `error`'s message is Novi's own words (`inOwnWords`). */
export function isInOwnWords(error: NoviError): boolean {
  return ownWords.has(error);
}
