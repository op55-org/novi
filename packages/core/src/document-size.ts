import { MAX_QUESTION_BYTES, type Visualization } from "./api/questions.ts";
import { NoviError } from "./errors.ts";
import type { Query } from "./query.ts";

/** The size of a stored document as UTF-8 JSON. */
export function documentBytes(document: unknown): number {
  return new TextEncoder().encode(JSON.stringify(document)).byteLength;
}

/** A size in kilobytes, as messages say it. */
export function kilobytes(bytes: number): string {
  return `${Math.ceil(bytes / 1024).toLocaleString("en")} KB`;
}

/**
 * Refuses a question whose query and drawing take more than
 * `MAX_QUESTION_BYTES`, naming it by `name` (null for one a dashboard's
 * draft holds without one). Combine stored parts with submitted ones
 * only for a question the person may see.
 */
export function checkQuestionSize(
  name: string | null,
  parts: { query: Query; visualization?: Visualization | undefined },
): void {
  const bytes = documentBytes(parts);
  if (bytes <= MAX_QUESTION_BYTES) return;
  const question = name === null ? "A question of this dashboard" : `The question “${name}”`;
  throw new NoviError(
    "invalid-request",
    `${question} is too large to save: its query and chart settings take ${kilobytes(bytes)}, and a question can take up to ${kilobytes(MAX_QUESTION_BYTES)}. Make it smaller.`,
  );
}
