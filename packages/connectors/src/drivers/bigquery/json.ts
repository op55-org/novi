import { UnreadableAnswer } from "../../json-rows.ts";

/**
 * Reading Google's JSON. A member that is not there, or is null, reads as
 * absent, which the reference allows of most; one that is there and is not
 * what the reference says fails the answer (`UnreadableAnswer`), so that no
 * malformed part is ever taken for an empty one. A 64-bit number arrives as
 * text.
 */

export type JsonObject = Record<string, unknown>;

export { UnreadableAnswer };

/**
 * An answer that holds what Novi signs in with (the token it was asked
 * with, a part of the key), which is shown, kept, and logged nowhere.
 */
export class SaidBack extends UnreadableAnswer {
  constructor() {
    super("The answer says back a secret Novi signs in with.");
  }
}

/** Refuses (`SaidBack`) an answer that holds one of `secrets` in any of its names or texts, as they read once decoded. */
export function refuseEcho(answer: unknown, secrets: readonly string[]): void {
  // Not by calling itself: an answer may be nested as deep as it is long.
  const waiting: unknown[] = [answer];
  while (waiting.length > 0) {
    const value = waiting.pop();
    if (typeof value === "string") {
      if (secrets.some((secret) => value.includes(secret))) throw new SaidBack();
    } else if (Array.isArray(value)) {
      for (const item of value) waiting.push(item);
    } else if (typeof value === "object" && value !== null) {
      for (const [name, member] of Object.entries(value)) waiting.push(name, member);
    }
  }
}

const isAbsent = (value: unknown): value is null | undefined =>
  value === undefined || value === null;

/** An object's members; none for one that is not there. */
export function objectOf(value: unknown): JsonObject {
  if (isAbsent(value)) return {};
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new UnreadableAnswer("A part of the answer is not an object.");
  }
  return value as JsonObject;
}

/**
 * A whole answer's members. One that holds an `error`, of whatever form, is
 * refused: the reference gives an answer that went well none, so what else
 * it says is not to be read as if it had.
 */
export function answerOf(value: unknown): JsonObject {
  const answer = objectOf(value);
  if (!isAbsent(answer.error)) throw new UnreadableAnswer("The answer holds an error.");
  return answer;
}

/** A list's items; none for one that is not there. */
export function listOf(value: unknown): unknown[] {
  if (isAbsent(value)) return [];
  if (!Array.isArray(value)) throw new UnreadableAnswer("A part of the answer is not a list.");
  return value;
}

/** Text; undefined for one that is not there or is empty. */
export function textOf(value: unknown): string | undefined {
  if (isAbsent(value) || value === "") return undefined;
  if (typeof value !== "string") throw new UnreadableAnswer("A part of the answer is not text.");
  return value;
}

/** A whole number of zero or more, as a number or as its digits; undefined for one that is not there. */
export function countOf(value: unknown): number | undefined {
  if (isAbsent(value)) return undefined;
  const count = typeof value === "string" && /^\d{1,19}$/.test(value) ? Number(value) : value;
  if (typeof count !== "number" || !Number.isInteger(count) || count < 0) {
    throw new UnreadableAnswer("A part of the answer is not a count.");
  }
  return count;
}

/** True or false; undefined for one that is not there. */
export function flagOf(value: unknown): boolean | undefined {
  if (isAbsent(value)) return undefined;
  if (typeof value !== "boolean") {
    throw new UnreadableAnswer("A part of the answer is neither true nor false.");
  }
  return value;
}
